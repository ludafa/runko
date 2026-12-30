/**
 * 工作区[子代理](../../../../docs/terms.md)定义发现（docs/logic/orchestration/tech/subagent.md 附录 A）。
 *
 * 与 `skill-catalog.ts` 同构：扫沙盒 `.agents/agents/*.md`（复用 `@runko/core` 的纯解析器
 * `parseSubagentMarkdown`），单个文件坏掉时 warn 并跳过、绝不拖垮整轮。
 *
 * 零隐式默认：未配置 `.agents/agents/*.md` 且未设 `RUNKO_DEFAULT_SUBAGENTS=1` 时返回 `[]`；
 * 设为 `'1'` 时补充四个示例角色（工作区同名角色优先覆盖）。
 */
import type { RunkoFS, SubagentDefinition, SubagentLimits } from '@runko/core';
import {
  DEFAULT_SUBAGENT_MAX_CONCURRENT,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  parseSubagentMarkdown,
  READ_ONLY_TOOLS,
} from '@runko/core';

import type { EnvLike } from '../env.js';
import { processEnv } from '../env.js';
import type { Logger } from '../logger.js';

const LOG_SCOPE = 'subagent-catalog';

export const SUBAGENTS_DIR = '/.agents/agents';

/** `RUNKO_DEFAULT_SUBAGENTS=1` 时启用的内置示例角色。 */
export const DEFAULT_SUBAGENTS: readonly SubagentDefinition[] = [
  {
    name: 'research',
    description:
      '只读检索工作区或通过 web-search 检索公网信息，返回带依据与来源引用的精炼结论（hitl: auto-deny）',
    instructions:
      '你是只读调研子代理。针对工作区问题请充分检索相关文件并汇报精确路径；针对外部或时效性问题（若工具列表中提供 web-search）请执行多轮语义查询并交叉核验多个来源，完整保留标题、发布日期与精确 URL。严禁修改任何文件，严禁编造工具未返回的事实、数字或网址；把关键结论、依据、分歧与未确认缺口精炼汇报给父代理。',
    builtinTools: [...READ_ONLY_TOOLS],
    workspaceMode: 'inherit',
    hitl: 'auto-deny',
    forkContext: false,
    maxTurnsPerRun: 20,
  },
  {
    name: 'coder',
    description:
      '在隔离覆盖层工作区中完成代码修改并汇报改动摘要（hitl: bubble，危险操作冒泡审批）',
    instructions:
      '你是编码子代理。在当前隔离覆盖层工作区完成任务要求的修改，并在结束时简明列出改动的文件与结果。',
    workspaceMode: 'overlay',
    hitl: 'bubble',
    forkContext: false,
    maxTurnsPerRun: 20,
  },
  {
    name: 'reviewer',
    description:
      '以只读视角审查改动与风险，需确认的取舍先上报父代理（hitl: escalate）',
    instructions:
      '你是审查子代理。只读检查相关代码与改动风险；遇到无法自行拍板的取舍时，先用 ask-user 上报父代理。',
    builtinTools: [...READ_ONLY_TOOLS],
    workspaceMode: 'inherit',
    hitl: 'escalate',
    forkContext: false,
    maxTurnsPerRun: 20,
  },
  {
    name: 'worker',
    description:
      '后台无人值守执行子代理（hitl: auto-deny），在隔离覆盖层运行常规任务，遇危险操作自动拒绝并汇报',
    instructions:
      '你是后台无人值守子代理（hitl 为 auto-deny）。在隔离覆盖层完成任务；若某条危险命令被审批策略自动拒绝，不要重复尝试同一危险操作，请改用安全方式完成并把需要用户确认的事项明确汇报给父代理。',
    workspaceMode: 'overlay',
    hitl: 'auto-deny',
    forkContext: false,
    maxTurnsPerRun: 20,
  },
];

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareByName(a: SubagentDefinition, b: SubagentDefinition): number {
  return (
    a.name < b.name ? -1
    : a.name > b.name ? 1
    : 0
  );
}

function readNonNegativeInt(
  env: EnvLike,
  key: string,
  min: number,
  fallback: number,
): number {
  const raw = env[key]?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
}

/** 解析子代理护栏上限（`RUNKO_SUBAGENT_MAX_DEPTH` / `RUNKO_SUBAGENT_MAX_CONCURRENT`）。 */
export function resolveSubagentLimits(
  env: EnvLike = processEnv(),
): SubagentLimits {
  return {
    maxDepth: readNonNegativeInt(
      env,
      'RUNKO_SUBAGENT_MAX_DEPTH',
      0,
      DEFAULT_SUBAGENT_MAX_DEPTH,
    ),
    maxConcurrent: readNonNegativeInt(
      env,
      'RUNKO_SUBAGENT_MAX_CONCURRENT',
      1,
      DEFAULT_SUBAGENT_MAX_CONCURRENT,
    ),
  };
}

/**
 * 扫描并加载沙盒 `.agents/agents/*.md` 下的全部子代理角色定义。
 * 目录缺失或读取失败时返回空数组（除非显式开启 `RUNKO_DEFAULT_SUBAGENTS=1`）。
 */
export async function loadSubagentsFromWorkspace(
  workspace: RunkoFS,
  log: Logger,
  env: EnvLike = processEnv(),
): Promise<SubagentDefinition[]> {
  const byName = new Map<string, SubagentDefinition>();
  if (env.RUNKO_DEFAULT_SUBAGENTS?.trim() === '1') {
    for (const def of DEFAULT_SUBAGENTS) {
      byName.set(def.name, def);
    }
  }

  let fileNames: string[] = [];
  try {
    const entries = await workspace.readdir(SUBAGENTS_DIR);
    fileNames = entries
      .filter(
        (entry) =>
          entry.type === 'file' &&
          !entry.name.startsWith('.') &&
          entry.name.endsWith('.md'),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch (error) {
    log.debug(
      LOG_SCOPE,
      'subagents directory not readable — using defaults if enabled',
      {
        dir: SUBAGENTS_DIR,
        error: describeError(error),
      },
    );
  }

  const decoder = new TextDecoder();
  const loaded = await Promise.all(
    fileNames.map(async (fileName): Promise<SubagentDefinition | undefined> => {
      const path = `${SUBAGENTS_DIR}/${fileName}`;
      try {
        const markdown = decoder.decode(await workspace.readFile(path));
        const fallbackName = fileName.slice(0, -'.md'.length);
        return parseSubagentMarkdown(fallbackName, markdown, path);
      } catch (error) {
        log.warn(LOG_SCOPE, 'skipped an unloadable subagent definition', {
          path,
          error: describeError(error),
        });
        return undefined;
      }
    }),
  );

  for (const def of loaded) {
    if (def !== undefined) {
      byName.set(def.name, def);
    }
  }

  return [...byName.values()].sort(compareByName);
}
