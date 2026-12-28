/**
 * 会话级授权（session grant，docs/terms.md §四 / docs/ingress/tech/chat-webapp.md §2.2c）：
 * 人在审批卡片上点「会话内都允许」后记一条放行——同一会话内**同一用户**的同样
 * 调用后续直接放行、不再弹卡片；没记过的仍照常走审批链。
 *
 * ---- 记账粒度：bash 走分段授权（docs/logic/engine/tech/approval-grant-split.md） ----
 *
 * bash 调用按[命令段](../../../../docs/terms.md)记账：一条复合命令拆成 N 段、记
 * N 行；后续调用**每一段都记过**才放行。这样 `cd X && rm -rf y && npm i a` 授权
 * 之后，`cd X && npm i a` 直接放行，只有真正新出现的段才再弹卡片——整串指纹时代
 * 「命令稍变即重新审批」的组合爆炸就消掉了。
 *
 * 段的键是**去引号后的 argv 数组** + cwd + 重定向，不是命令名、也不是段的字符串
 * 原文：按命令名记会让 `rm -rf node_modules` 的授权放行 `rm -rf /`（授权的语义是
 * 「我认可这个具体动作」，不是「我认可这个程序」）；按字符串原文记会让
 * `rm -rf "my dir"` 与 `rm -rf my dir` 撞同一个键（一个目录 vs 两个）。`cwd` 进键
 * （同一条 `rm -rf build` 在 `/` 与在 `/repo` 危险程度不同），`timeout_ms` 不进键
 * （不影响这条命令做什么，进键只会平白增加重复审批）。
 *
 * **拆不动就退回整串**：`splitCommand` 对任何看不透的构造返回 `undefined`
 * （命令替换、heredoc、控制结构……见该模块的拒绝清单），此时按整条调用指纹记/查，
 * 与本功能上线前逐字一致。非 bash 工具同样走整串。两种键形态**并存且都参与查询**，
 * 所以上线前已存在的授权行继续有效，无需迁移。
 *
 * 三条纪律：
 *
 * 1. **持久化到会话（DB，非内存耗材）**：落 `conversation_grants` 表，随会话存续、
 *    跨进程重启存活。这与「单次授权」（本轮内存态、答复即消费）分工不同——会话级是
 *    刻意要跨轮、跨重启记住的：「会话结束即失效」指的是会话被删，不是进程重启。
 *
 *    **这张表没有外键**（库里所有按 `conversation_id` 挂的表都没有，含框架那四张）。
 *    今天没有「删除会话」这条路；真要加的时候，得由那段代码自己把这几张表一并清掉：
 *    `conversation_grants`、`chat_presence`、`local_workspaces`，以及框架的四张
 *    （走它的接口，别直接删表）。`clearConversationGrants` 就是这里的那个入口。
 * 2. **按 (会话, **用户**, 记账键) 记账**：`user_id` = 做出授权的人（点按钮的
 *    已认证用户）。查时按**本轮发起者**匹配（routes/chat.ts）——单用户下
 *    发起者≡审批人≡唯一用户，行为无差；将来一个 conversation 多用户时天然是
 *    「每人管自己的授权」，A 的授权不放行 B 的操作。粒度按**具体命令**而非工具名，
 *    是为 bash 安全：授权 `rm -rf build` 不等于放行之后任意 bash（`git push -f` 仍拦）。
 * 3. **只影响会话分类器的放行**：授权命中即在 `onApproval`（routes/chat.ts）里
 *    短路成 `allow`、不弹卡片；未命中回落到现有危险命令分类。产品功能不依赖它——
 *    清空只是「又开始问了」，不影响任何账本数据。
 */
import type { JsonValue } from '@runko/core';

import type { Db } from '../db/schema.js';
import { splitCommand } from './split-command.js';

/**
 * 稳定序列化：对象键递归排序，保证同一 JSON 值无论键序都得到同一字符串。
 * 用它而不是 `JSON.stringify` 直接算指纹，是因为模型两次发出的同一调用，其
 * 入参对象的键顺序不保证一致。
 */
function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map(
      (key) => `${JSON.stringify(key)}:${stableStringify(value[key] ?? null)}`,
    )
    .join(',')}}`;
}

/** (toolName + 入参指纹) → 整串记账键（`conversation_grants.grant_key`）。` ` 分隔，工具名里不会出现。 */
function grantKey(toolName: string, input: JsonValue): string {
  return `${toolName} ${stableStringify(input)}`;
}

const BASH_TOOL_NAME = 'bash';

/**
 * 分段键的前缀。`#` 不是合法工具名字符（工具名是 kebab-case 标识符），因此分段键
 * 与整串键 `${toolName} ...` 永不撞车——两种形态可以同住一个 `grant_key` 文本列，
 * 不需要加列、也不需要 DB 迁移。
 */
const SEGMENT_KEY_PREFIX = `${BASH_TOOL_NAME}#seg `;

/** bash 入参里与授权相关的两个字段。`timeout_ms` 刻意不取（见本文件头）。 */
interface BashCall {
  command: string;
  cwd: string | null;
}

/** 结构化提取 bash 的 `{ command, cwd? }`——形状检查收窄 `JsonValue`，不用 any/断言（同 approval-policy.ts 的 `extractBashCommand`）。 */
function extractBashCall(
  toolName: string,
  input: JsonValue,
  defaultCwd?: string,
): BashCall | undefined {
  if (toolName !== BASH_TOOL_NAME) {
    return undefined;
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return undefined;
  }
  const command = input.command;
  if (typeof command !== 'string') {
    return undefined;
  }
  const rawCwd = typeof input.cwd === 'string' ? input.cwd : undefined;
  const cwd =
    rawCwd !== undefined && rawCwd.length > 0 ? rawCwd : (defaultCwd ?? null);
  return { command, cwd };
}

/**
 * 这次调用的分段键（去重后）。返回 `undefined` = **不能分段**（非 bash 工具、
 * 入参形状不符、或 `splitCommand` 认怂），调用方必须退回整串键——绝不可把它当成
 * 「没有段 = 放行」。
 *
 * 传入 `defaultCwd`（如本地沙盒的 `'/'`）时，未填或空串 `cwd` 会归一化到该目录，
 * 使省略 `cwd` 与显式传入默认目录的同一命令命中同一分段键。
 */
function segmentKeys(
  toolName: string,
  input: JsonValue,
  defaultCwd?: string,
): string[] | undefined {
  const call = extractBashCall(toolName, input, defaultCwd);
  if (call === undefined) {
    return undefined;
  }
  const segments = splitCommand(call.command);
  if (segments === undefined) {
    return undefined;
  }

  const keys = segments.map(
    (segment) =>
      SEGMENT_KEY_PREFIX +
      stableStringify({
        argv: segment.argv,
        cwd: call.cwd,
        redirects: segment.redirects,
      }),
  );
  // `a && a` 只记一行；也让 hasConversationGrant 的「命中数 === 键数」比较成立。
  return [...new Set(keys)];
}

/**
 * 记一条会话级放行（人点「会话内都允许」时，routes/chat.ts 经 `resolveReview` 调）。
 * `userId` = 审批人。幂等（PK 冲突即忽略）。
 *
 * 拆得动的 bash 记 N 行分段键（可选 `defaultCwd` 仅归一化分段键的缺省 `cwd`），
 * 其余（非 bash、形状不符、拆不动）记 1 行整串键。
 */
export async function grantConversationApproval(
  db: Db,
  conversationId: string,
  userId: string,
  toolName: string,
  input: JsonValue,
  defaultCwd?: string,
): Promise<void> {
  const keys = segmentKeys(toolName, input, defaultCwd) ?? [
    grantKey(toolName, input),
  ];
  const createdAt = Date.now();
  await db
    .insertInto('conversation_grants')
    .values(
      keys.map((key) => ({
        conversation_id: conversationId,
        user_id: userId,
        grant_key: key,
        created_at: createdAt,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
}

async function hasGrantInConversation(
  db: Db,
  conversationId: string,
  userId: string,
  wholeKey: string,
  segKeys: readonly string[] | undefined,
  candidates: readonly string[],
): Promise<boolean> {
  const rows = await db
    .selectFrom('conversation_grants')
    .select('grant_key')
    .where('conversation_id', '=', conversationId)
    .where('user_id', '=', userId)
    .where('grant_key', 'in', candidates)
    .execute();
  const matched = new Set(rows.map((row) => row.grant_key));

  if (matched.has(wholeKey)) {
    return true;
  }
  if (segKeys === undefined) {
    return false;
  }
  return segKeys.every((key) => matched.has(key));
}

/**
 * 这次调用是否已被会话级授权（`onApproval` 分类前先查它）。`userId` = 本轮发起者。
 *
 * 两条命中路径，取并集（一次 `IN` 查询同时覆盖，不做 N 次往返）：
 *
 * 1. **整串键命中** —— 非 bash 工具、拆不动的 bash，以及本功能上线**前**落下的
 *    历史授权行（向后兼容，无需迁移回填）。
 * 2. **全部分段键命中** —— 拆得动的 bash：每一段都记过才放行；有任何一段是新的
 *    就返回 false、照常弹卡片。
 *
 * 子会话可传入 `fallbackConversationIds`（通常是 `[parentConversationId, rootConversationId]`）：
 * 先查自身，未命中再只读回查父/根会话；子内新增授权仍只写入子会话自身。
 * 可选 `defaultCwd`（如本地沙盒的 `'/'`）仅用于归一化分段键的缺省 `cwd`，`wholeKey` 不变。
 */
export async function hasConversationGrant(
  db: Db,
  conversationId: string,
  userId: string,
  toolName: string,
  input: JsonValue,
  fallbackConversationIds?: readonly string[],
  defaultCwd?: string,
): Promise<boolean> {
  const wholeKey = grantKey(toolName, input);
  const segKeys = segmentKeys(toolName, input, defaultCwd);
  const candidates =
    segKeys === undefined ? [wholeKey] : [wholeKey, ...segKeys];

  if (
    await hasGrantInConversation(
      db,
      conversationId,
      userId,
      wholeKey,
      segKeys,
      candidates,
    )
  ) {
    return true;
  }
  if (
    fallbackConversationIds === undefined ||
    fallbackConversationIds.length === 0
  ) {
    return false;
  }

  const visited = new Set<string>([conversationId]);
  for (const fallbackId of fallbackConversationIds) {
    if (visited.has(fallbackId)) {
      continue;
    }
    visited.add(fallbackId);
    if (
      await hasGrantInConversation(
        db,
        fallbackId,
        userId,
        wholeKey,
        segKeys,
        candidates,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** 清空某会话的全部授权（所有用户）。删会话、或者「重置本会话授权」都走它——没有外键级联替你做这件事。 */
export async function clearConversationGrants(
  db: Db,
  conversationId: string,
): Promise<void> {
  await db
    .deleteFrom('conversation_grants')
    .where('conversation_id', '=', conversationId)
    .execute();
}
