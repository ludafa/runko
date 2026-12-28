/**
 * 纯 TS 的子代理定义 Markdown 解析器（docs/logic/orchestration/tech/subagent.md 附录 A）。
 *
 * 无 Node `fs` 依赖，供 `loadAgent`、`loadAgentFromFS` 与宿主层扫描 `.agents/agents/*.md` 共用。
 * 忽略未知 frontmatter 键与嵌套块，直接兼容仓库内已有的专职角色定义文件。
 */
import type { BuiltinToolName } from "../agent.js";
import { READ_ONLY_TOOLS } from "../agent.js";
import type { SubagentDefinition, SubagentHitlPolicy, SubagentWorkspaceMode } from "../subagent.js";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/;
const LIST_ITEM_PATTERN = /^\s*-\s+(.*)$/;
const INDENTED_PATTERN = /^\s+/;

const ALL_BUILTIN_TOOL_NAMES: readonly BuiltinToolName[] = [
  "read-file",
  "write-file",
  "edit-file",
  "delete-file",
  "move-file",
  "list-dir",
  "glob",
  "grep",
  "update-plan",
];

function isBuiltinToolName(value: string): value is BuiltinToolName {
  return ALL_BUILTIN_TOOL_NAMES.some((name) => name === value);
}

function isWorkspaceMode(value: string): value is SubagentWorkspaceMode {
  return value === "inherit" || value === "overlay" || value === "isolated";
}

function isHitlPolicy(value: string): value is SubagentHitlPolicy {
  return value === "bubble" || value === "auto-deny" || value === "escalate";
}

function stripQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

interface ParsedSubagentFrontmatter {
  scalars: Map<string, string>;
  lists: Map<string, string[]>;
  body: string;
}

function parseFrontmatter(raw: string): ParsedSubagentFrontmatter {
  const match = raw.match(FRONTMATTER_PATTERN);
  const scalars = new Map<string, string>();
  const lists = new Map<string, string[]>();
  if (match === null) {
    return { scalars, lists, body: raw };
  }

  const block = match[1] ?? "";
  const body = raw.slice(match[0].length);
  let currentListKey: string | undefined;

  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const listMatch = line.match(LIST_ITEM_PATTERN);
    if (listMatch !== null) {
      if (currentListKey !== undefined) {
        const items = lists.get(currentListKey);
        const item = stripQuotes((listMatch[1] ?? "").trim());
        if (items !== undefined && item !== "") {
          items.push(item);
        }
      }
      continue;
    }

    if (INDENTED_PATTERN.test(line)) {
      continue;
    }

    const separatorIndex = line.indexOf(":");
    if (separatorIndex === -1) {
      currentListKey = undefined;
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const rawValue = line.slice(separatorIndex + 1).trim();
    if (key === "") {
      currentListKey = undefined;
      continue;
    }

    if (rawValue === "") {
      currentListKey = key;
      if (!lists.has(key)) {
        lists.set(key, []);
      }
      continue;
    }

    currentListKey = undefined;
    scalars.set(key, rawValue);
  }

  return { scalars, lists, body };
}

function parseListValue(rawValue: string): string[] {
  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return [];
  }
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : stripQuotes(trimmed);
  if (inner.trim() === "") {
    return [];
  }
  return inner
    .split(",")
    .map((item) => stripQuotes(item.trim()))
    .filter((item) => item !== "");
}

function readStringList(
  frontmatter: ParsedSubagentFrontmatter,
  key: string,
): { present: boolean; values: string[] } {
  const listValue = frontmatter.lists.get(key);
  if (listValue !== undefined) {
    return { present: listValue.length > 0, values: listValue };
  }
  const scalarValue = frontmatter.scalars.get(key);
  if (scalarValue === undefined) {
    return { present: false, values: [] };
  }
  return { present: true, values: parseListValue(scalarValue) };
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (seen.has(item)) {
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function parseBuiltinTools(
  frontmatter: ParsedSubagentFrontmatter,
): BuiltinToolName[] | false | undefined {
  const scalarRaw = frontmatter.scalars.get("tools");
  if (scalarRaw !== undefined && stripQuotes(scalarRaw).toLowerCase() === "false") {
    return false;
  }
  const list = readStringList(frontmatter, "tools");
  if (!list.present) {
    return undefined;
  }
  if (list.values.length === 0) {
    return false;
  }

  const expanded: BuiltinToolName[] = [];
  const seen = new Set<BuiltinToolName>();
  for (const entry of list.values) {
    if (entry === "READ_ONLY_TOOLS") {
      for (const toolName of READ_ONLY_TOOLS) {
        if (!seen.has(toolName)) {
          seen.add(toolName);
          expanded.push(toolName);
        }
      }
      continue;
    }
    if (!isBuiltinToolName(entry)) {
      // `tools` 只映射内置文件/计划工具；条件内置或宿主工具名不在此列时忽略，避免阻塞加载。
      continue;
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      expanded.push(entry);
    }
  }
  // 显式写了 `tools` 但未命中任何内置工具名时关闭全部内置文件/计划工具，避免意外放宽权限。
  return expanded.length === 0 ? false : expanded;
}

function parseOptionalBoolean(
  frontmatter: ParsedSubagentFrontmatter,
  key: string,
  source: string,
): boolean | undefined {
  const raw = frontmatter.scalars.get(key);
  if (raw === undefined) {
    return undefined;
  }
  const normalized = stripQuotes(raw).toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new Error(`Subagent (${source}): "${key}" must be true or false, got ${JSON.stringify(raw)}.`);
}

function parseOptionalPositiveInt(
  frontmatter: ParsedSubagentFrontmatter,
  key: string,
  source: string,
): number | undefined {
  const raw = frontmatter.scalars.get(key);
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(stripQuotes(raw));
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Subagent (${source}): "${key}" must be a positive integer, got ${JSON.stringify(raw)}.`);
  }
  return value;
}

/**
 * 将单个 `.agents/agents/*.md`（或 `agents/*.md`）解析为 `SubagentDefinition`。
 * `fallbackName` 在 frontmatter 未提供 `name` 时使用（通常取去掉 `.md` 的文件名）。
 */
export function parseSubagentMarkdown(
  fallbackName: string,
  markdown: string,
  sourceLabel?: string,
): SubagentDefinition {
  const frontmatter = parseFrontmatter(markdown);
  const rawName = frontmatter.scalars.get("name");
  const name = rawName !== undefined && stripQuotes(rawName).trim() !== "" ? stripQuotes(rawName).trim() : fallbackName.trim();
  const source = sourceLabel ?? (name !== "" ? name : "unknown");

  if (name === "") {
    throw new Error(`Subagent (${source}): missing required "name" (or non-empty filename).`);
  }

  const rawDescription = frontmatter.scalars.get("description");
  const description = rawDescription !== undefined ? stripQuotes(rawDescription).trim() : "";
  if (description === "") {
    throw new Error(
      `Subagent "${name}" (${source}) is missing the required "description" frontmatter field.`,
    );
  }

  const rawModel = frontmatter.scalars.get("model");
  const parsedModel = rawModel !== undefined ? stripQuotes(rawModel).trim() : "";
  const model = parsedModel === "" || parsedModel === "inherit" ? undefined : parsedModel;

  const rawWorkspaceMode = frontmatter.scalars.get("workspaceMode");
  let workspaceMode: SubagentWorkspaceMode | undefined;
  if (rawWorkspaceMode !== undefined) {
    const candidate = stripQuotes(rawWorkspaceMode).trim();
    if (!isWorkspaceMode(candidate)) {
      throw new Error(
        `Subagent "${name}" (${source}): "workspaceMode" must be "inherit", "overlay", or "isolated", got ${JSON.stringify(rawWorkspaceMode)}.`,
      );
    }
    workspaceMode = candidate;
  }

  const rawHitl = frontmatter.scalars.get("hitl");
  let hitl: SubagentHitlPolicy | undefined;
  if (rawHitl !== undefined) {
    const candidate = stripQuotes(rawHitl).trim();
    if (!isHitlPolicy(candidate)) {
      throw new Error(
        `Subagent "${name}" (${source}): "hitl" must be "bubble", "auto-deny", or "escalate", got ${JSON.stringify(rawHitl)}.`,
      );
    }
    hitl = candidate;
  }

  const builtinTools = parseBuiltinTools(frontmatter);
  const disallowedList = readStringList(frontmatter, "disallowedTools");
  const disallowedTools = disallowedList.present ? dedupeStrings(disallowedList.values) : undefined;
  const canSpawnAgents = parseOptionalBoolean(frontmatter, "canSpawnAgents", source);
  const forkContext = parseOptionalBoolean(frontmatter, "forkContext", source);
  const maxTurnsPerRun = parseOptionalPositiveInt(frontmatter, "maxTurnsPerRun", source);
  const maxContextTokens = parseOptionalPositiveInt(frontmatter, "maxContextTokens", source);
  const timeoutMs = parseOptionalPositiveInt(frontmatter, "timeoutMs", source);
  const trimmedBody = frontmatter.body.trim();

  return {
    name,
    description,
    ...(trimmedBody !== "" ? { instructions: trimmedBody } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(builtinTools !== undefined ? { builtinTools } : {}),
    ...(disallowedTools !== undefined && disallowedTools.length > 0 ? { disallowedTools } : {}),
    ...(workspaceMode !== undefined ? { workspaceMode } : {}),
    ...(forkContext !== undefined ? { forkContext } : {}),
    ...(hitl !== undefined ? { hitl } : {}),
    ...(canSpawnAgents !== undefined ? { canSpawnAgents } : {}),
    ...(maxTurnsPerRun !== undefined ? { maxTurnsPerRun } : {}),
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}
