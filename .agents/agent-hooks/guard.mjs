#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Antigravity Subagent PreToolUse 物理边界守卫。
 *
 * 读取 stdin 的 camelCase PreToolUse JSON 载荷，按 --role 校验文件工具访问路径是否越权。
 * 仅用于各 subagent 的 hooks 配置，切勿挂入工作区全局 .agents/hooks.json。
 */

function parseRole(argv) {
  const idx = argv.indexOf('--role');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  return 'unknown';
}

function findGitRoot(startDir) {
  if (!startDir) {
    return null;
  }
  let dir = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

function resolveRepoRoot(payload) {
  const candidates = [
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    payload?.cwd,
  ];
  for (const dir of candidates) {
    const root = findGitRoot(dir);
    if (root) {
      return root;
    }
  }
  return path.resolve(import.meta.dirname, '..', '..');
}

function extractTargetPath(args) {
  if (!args || typeof args !== 'object') {
    return '';
  }
  const raw = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function isSubpath(target, parent) {
  if (!parent) {
    return false;
  }
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function allow() {
  return { decision: 'allow' };
}

function deny(reason) {
  return { decision: 'deny', reason };
}

function evaluateRole(role, toolName, rel) {
  const isRead = toolName === 'read_file';
  const isWrite = toolName === 'write_file' || toolName === 'edit_file';

  if (role === 'e2e-tester') {
    if (isRead) {
      if (rel === 'apps/chat-shared/src/agent/demo-model.ts' || path.posix.basename(rel) === 'openapi.json') {
        return allow();
      }
      if (/^(?:packages|apps)\/[^/]+\/src\//.test(rel)) {
        return deny(
          `黑盒隔离规则：e2e-tester 禁止阅读业务源码（${rel}）。请只依据 docs/**/features/ 产品手册、docs/terms.md、公开接口契约与浏览器可见 UI 编写端到端测试。`,
        );
      }
      return allow();
    }
    if (isWrite) {
      if (/^e2e\//.test(rel) || /\.e2e\.test\./.test(rel) || /^\.tmp\//.test(rel)) {
        return allow();
      }
      return deny(
        `权限隔离规则：e2e-tester 仅允许编写 e2e/**、*.e2e.test.* 或 .tmp/**（当前目标：${rel}）。如需在产品界面补充语义定位符，请列出清单交主线程转 coder 处理。`,
      );
    }
    return allow();
  }

  if (role === 'coder') {
    if (isWrite) {
      if (
        /^e2e\//.test(rel) ||
        /(?:^|\/)(?:test|__tests__)\//.test(rel) ||
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)
      ) {
        return deny(
          `权限隔离规则：coder 严禁新建或修改测试文件（当前目标：${rel}）。如认为测试或规格存在歧义，请在汇报中提交仲裁说明交由主线程按 features/ 裁决。`,
        );
      }
    }
    return allow();
  }

  if (role === 'tester') {
    if (isWrite) {
      if (/^e2e\//.test(rel) || /\.e2e\.test\./.test(rel)) {
        return deny(
          `职责隔离规则：端到端测试专属 e2e-tester，tester 不得写入 e2e/** 或 *.e2e.test.*（当前目标：${rel}）。`,
        );
      }
      if (
        /(?:^|\/)(?:test|__tests__)\//.test(rel) ||
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel) ||
        /^\.tmp\//.test(rel) ||
        /^packages\/conformance\/src\//.test(rel)
      ) {
        return allow();
      }
      return deny(
        `权限隔离规则：tester 仅允许写入单测/集成测试目录（test/、__tests__/、*.test.*、*.spec.*）、packages/conformance/src/ 或 .tmp/，严禁修改业务源码（当前目标：${rel}）。`,
      );
    }
    return allow();
  }

  if (role === 'orchestrator') {
    if (isWrite) {
      if (/^\.tmp\//.test(rel) || /^docs\/(?:[^/]+\/)+plans\//.test(rel)) {
        return allow();
      }
      return deny(
        `权限隔离规则：orchestrator 仅允许写入 .tmp/ 临时验证脚本或 docs/**/plans/ 施工计划，禁止修改产品源码与测试文件（当前目标：${rel}）。`,
      );
    }
    return allow();
  }

  if (isWrite) {
    return deny(`未知的 subagent 角色 "${role}"，拒绝写入 ${rel}。`);
  }
  return allow();
}

function main() {
  const role = parseRole(process.argv.slice(2));
  const rawInput = readFileSync(0, 'utf8');
  const payload = rawInput.trim() ? JSON.parse(rawInput) : {};

  const toolName = String(payload?.toolCall?.name ?? '').toLowerCase();
  const targetPath = extractTargetPath(payload?.toolCall?.args);

  if (!targetPath) {
    process.stdout.write(JSON.stringify(allow()) + '\n');
    return;
  }

  const repoRoot = resolveRepoRoot(payload);
  const baseDir = payload?.cwd || repoRoot;
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir, targetPath);

  if (payload?.artifactDirectoryPath && isSubpath(resolved, payload.artifactDirectoryPath)) {
    process.stdout.write(JSON.stringify(allow()) + '\n');
    return;
  }

  const rawRel = path.relative(repoRoot, resolved);
  if (rawRel === '' || rawRel === '..' || rawRel.startsWith('..' + path.sep) || path.isAbsolute(rawRel)) {
    process.stdout.write(JSON.stringify(allow()) + '\n');
    return;
  }

  const rel = rawRel.split(path.sep).join('/');
  const result = evaluateRole(role, toolName, rel);
  process.stdout.write(JSON.stringify(result) + '\n');
}

try {
  main();
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  process.stdout.write(JSON.stringify(deny(`guard.mjs 执行异常（fail-closed）：${msg}`)) + '\n');
}
