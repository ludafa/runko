/**
 * `OverlayFS` 三方合并与冲突检测（docs/logic/orchestration/tech/subagent.md §5.2）。
 *
 * 在并发子代理各自的 `OverlayFS` 跑完后，对比派发前快照、当前 `base` 与 `overlay.diff()`：
 * - 无冲突路径按 `created` / `modified` / `deleted` 精准应用到 `target`（默认 `base`）；
 * - 冲突路径绝不静默覆盖 `target`，原样保留在 `conflicts` 中交由调用方裁决。
 */
import type { RunkoFS } from "@runko/core";
import type { FileDiff } from "./diff.js";
import { NotFoundError } from "./memory.js";
import type { OverlayFS } from "./overlay.js";
import { normalizePath } from "./path.js";

const textDecoder = new TextDecoder();

export type OverlayMergeConflictReason =
  | "modified_both"
  | "deleted_base_modified_overlay"
  | "modified_base_deleted_overlay";

export interface OverlayMergeConflict {
  path: string;
  reason: OverlayMergeConflictReason;
}

export interface OverlayMergeResult {
  applied: FileDiff[];
  conflicts: OverlayMergeConflict[];
}

export interface MergeOverlayOptions {
  /** 派发前通过 `captureBaseSnapshot` 采集的 base 文件文本快照；不存在的路径记为 `undefined`。 */
  baseSnapshot?: Readonly<Record<string, string | undefined>>;
  /** 合并写入的目标文件系统；缺省直接写入 `base`。 */
  target?: RunkoFS;
  /** 为 `true` 时只计算 `applied` 与 `conflicts`，不修改 `target`。 */
  dryRun?: boolean;
}

/** 读取 `fs` 中指定路径的普通文件文本；不存在或非普通文件（目录/reference）返回 `undefined`。 */
async function readBaseFileText(fs: RunkoFS, path: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(path);
    if (stat.type !== "file") {return undefined;}
    const bytes = await fs.readFile(path);
    return textDecoder.decode(bytes);
  } catch (error) {
    if (error instanceof NotFoundError) {return undefined;}
    throw error;
  }
}

/**
 * 记录派发前 `base` 文件系统的文本快照：
 * - 未传 `paths` 时通过 `base.glob("**")` 枚举全部文件；
 * - 传入 `paths` 时逐路径记录，不存在或非普通文件的路径记为 `undefined`。
 */
export async function captureBaseSnapshot(
  base: RunkoFS,
  paths?: readonly string[],
): Promise<Record<string, string | undefined>> {
  const snapshot: Record<string, string | undefined> = {};
  const targetPaths = paths ?? (await base.glob("**"));
  const visited = new Set<string>();
  for (const rawPath of targetPaths) {
    const normalized = normalizePath(rawPath);
    if (visited.has(normalized)) {continue;}
    visited.add(normalized);
    snapshot[normalized] = await readBaseFileText(base, normalized);
  }
  return snapshot;
}

function detectConflictReason(
  change: FileDiff,
  snapshotContent: string | undefined,
  currentBaseContent: string | undefined,
): OverlayMergeConflictReason | undefined {
  if (currentBaseContent === snapshotContent) {return undefined;}
  if (change.kind === "deleted") {return "modified_base_deleted_overlay";}
  if (change.kind === "created") {return "deleted_base_modified_overlay";}
  return "modified_both";
}

async function applyFileDiff(target: RunkoFS, change: FileDiff): Promise<void> {
  if (change.kind === "deleted") {
    try {
      await target.rm(change.path);
    } catch (error) {
      if (!(error instanceof NotFoundError)) {throw error;}
    }
    return;
  }
  await target.writeFile(change.path, change.after ?? "");
}

/**
 * 将 `overlay` 相对 `base` 的差异安全合并至 `target`（默认 `base`）：
 * 传入 `baseSnapshot` 时执行三方冲突检测，冲突路径不写入 `target`。
 */
export async function mergeOverlay(
  base: RunkoFS,
  overlay: OverlayFS,
  opts?: MergeOverlayOptions,
): Promise<OverlayMergeResult> {
  const changes = await overlay.diff();
  const baseSnapshot = opts?.baseSnapshot;
  const applied: FileDiff[] = [];
  const conflicts: OverlayMergeConflict[] = [];

  for (const change of changes) {
    if (baseSnapshot !== undefined) {
      const normalized = normalizePath(change.path);
      const snapshotContent = baseSnapshot[normalized];
      const currentBaseContent = await readBaseFileText(base, normalized);
      const reason = detectConflictReason(change, snapshotContent, currentBaseContent);
      if (reason !== undefined) {
        conflicts.push({ path: normalized, reason });
        continue;
      }
    }
    applied.push(change);
  }

  if (opts?.dryRun !== true) {
    const target = opts?.target ?? base;
    for (const change of applied) {
      await applyFileDiff(target, change);
    }
  }

  return { applied, conflicts };
}
