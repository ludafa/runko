/**
 * [子代理](../../../docs/terms.md)父子会话关联记录的 Kysely 实现，落在独立表
 * `agent_subagent_links`。
 *
 * `updateStatus` 先查存在性再执行 UPDATE，不依赖 MySQL 的 affectedRows。
 */
import type {
  SubagentEscalation,
  SubagentLink,
  SubagentLinkStore,
  SubagentStatus,
} from "@runko/agent";
import type { Usage } from "@runko/core";
import type { Kysely, Updateable } from "kysely";

import type { FlavorTraits } from "./flavor.js";
import { decodeJson, encodeJson, toNumber } from "./flavor.js";
import { insertOrIgnore } from "./idempotent-insert.js";
import type { RunkoDatabase, SubagentLinksTable } from "./schema.js";
import { SUBAGENT_LINKS_TABLE } from "./schema.js";

const ACTIVE_STATUSES: readonly SubagentStatus[] = ["running", "awaiting-human", "awaiting-parent"];

function isSubagentStatus(value: string): value is SubagentStatus {
  return (
    value === "running" ||
    value === "awaiting-human" ||
    value === "awaiting-parent" ||
    value === "completed" ||
    value === "failed" ||
    value === "aborted"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseEscalation(value: unknown): SubagentEscalation | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { childCallId, question, options, requestedAt } = value;
  if (typeof childCallId !== "string" || typeof question !== "string" || typeof requestedAt !== "number") {
    return undefined;
  }
  if (options !== undefined && !isStringArray(options)) {
    return undefined;
  }
  return {
    childCallId,
    question,
    ...(options !== undefined ? { options: [...options] } : {}),
    requestedAt,
  };
}

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { inputTokens, outputTokens, totalTokens, cachedInputTokens } = value;
  if (inputTokens !== undefined && typeof inputTokens !== "number") {
    return undefined;
  }
  if (outputTokens !== undefined && typeof outputTokens !== "number") {
    return undefined;
  }
  if (totalTokens !== undefined && typeof totalTokens !== "number") {
    return undefined;
  }
  if (cachedInputTokens !== undefined && typeof cachedInputTokens !== "number") {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
  };
}

function decodeEscalation(traits: FlavorTraits, column: string | null): SubagentEscalation | undefined {
  if (column === null) {
    return undefined;
  }
  return parseEscalation(decodeJson(traits, column));
}

function decodeUsage(traits: FlavorTraits, column: string | null): Usage | undefined {
  if (column === null) {
    return undefined;
  }
  return parseUsage(decodeJson(traits, column));
}

export function createSubagentLinkStore(db: Kysely<RunkoDatabase>, traits: FlavorTraits): SubagentLinkStore {
  const toLink = (row: SubagentLinksTable): SubagentLink => {
    if (!isSubagentStatus(row.status)) {
      throw new Error(`agent_subagent_links row ${row.child_conversation_id} has invalid status: ${row.status}`);
    }
    const escalation = decodeEscalation(traits, row.escalation);
    const usage = decodeUsage(traits, row.usage);
    return {
      childConversationId: row.child_conversation_id,
      parentConversationId: row.parent_conversation_id,
      rootConversationId: row.root_conversation_id,
      parentCallId: row.parent_call_id,
      agentName: row.agent_name,
      depth: toNumber(row.depth),
      status: row.status,
      ...(escalation !== undefined ? { escalation } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(row.summary !== null ? { summary: row.summary } : {}),
      createdAt: toNumber(row.created_at),
      ...(row.settled_at !== null ? { settledAt: toNumber(row.settled_at) } : {}),
    };
  };

  return {
    async create(link): Promise<void> {
      await insertOrIgnore(
        traits,
        db.insertInto(SUBAGENT_LINKS_TABLE).values({
          child_conversation_id: link.childConversationId,
          parent_conversation_id: link.parentConversationId,
          root_conversation_id: link.rootConversationId,
          parent_call_id: link.parentCallId,
          agent_name: link.agentName,
          depth: link.depth,
          status: link.status,
          escalation: link.escalation === undefined ? null : encodeJson(link.escalation),
          usage: link.usage === undefined ? null : encodeJson(link.usage),
          summary: link.summary ?? null,
          created_at: link.createdAt,
          settled_at: link.settledAt ?? null,
        }),
        ["child_conversation_id"],
      ).execute();
    },

    async get(childConversationId): Promise<SubagentLink | undefined> {
      const row = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .selectAll()
        .where("child_conversation_id", "=", childConversationId)
        .executeTakeFirst();
      return row === undefined ? undefined : toLink(row);
    },

    async getByParentCall(parentConversationId, parentCallId): Promise<SubagentLink[]> {
      const rows = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .selectAll()
        .where("parent_conversation_id", "=", parentConversationId)
        .where("parent_call_id", "=", parentCallId)
        .orderBy("created_at", "asc")
        .execute();
      return rows.map(toLink);
    },

    async getMany(childConversationIds): Promise<SubagentLink[]> {
      if (childConversationIds.length === 0) {
        return [];
      }
      const rows = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .selectAll()
        .where("child_conversation_id", "in", childConversationIds)
        .orderBy("created_at", "asc")
        .execute();
      return rows.map(toLink);
    },

    async listByParent(parentConversationId): Promise<SubagentLink[]> {
      const rows = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .selectAll()
        .where("parent_conversation_id", "=", parentConversationId)
        .orderBy("created_at", "asc")
        .execute();
      return rows.map(toLink);
    },

    async listActiveByParent(parentConversationId): Promise<SubagentLink[]> {
      const rows = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .selectAll()
        .where("parent_conversation_id", "=", parentConversationId)
        .where("status", "in", ACTIVE_STATUSES)
        .orderBy("created_at", "asc")
        .execute();
      return rows.map(toLink);
    },

    async countActiveByRoot(rootConversationId): Promise<number> {
      const row = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .select((eb) => eb.fn.countAll().as("count"))
        .where("root_conversation_id", "=", rootConversationId)
        .where("status", "in", ACTIVE_STATUSES)
        .executeTakeFirst();
      return toNumber(row?.count);
    },

    async updateStatus(childConversationId, patch): Promise<boolean> {
      const existing = await db
        .selectFrom(SUBAGENT_LINKS_TABLE)
        .select("child_conversation_id")
        .where("child_conversation_id", "=", childConversationId)
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const updates: Updateable<SubagentLinksTable> = {};
      if (patch.status !== undefined) {
        updates.status = patch.status;
      }
      if ("escalation" in patch) {
        updates.escalation = patch.escalation === undefined ? null : encodeJson(patch.escalation);
      }
      if (patch.usage !== undefined) {
        updates.usage = encodeJson(patch.usage);
      }
      if (patch.summary !== undefined) {
        updates.summary = patch.summary;
      }
      if (patch.settledAt !== undefined) {
        updates.settled_at = patch.settledAt;
      }

      if (Object.keys(updates).length > 0) {
        await db
          .updateTable(SUBAGENT_LINKS_TABLE)
          .set(updates)
          .where("child_conversation_id", "=", childConversationId)
          .execute();
      }
      return true;
    },

    async deleteByParent(parentConversationId): Promise<void> {
      await db
        .deleteFrom(SUBAGENT_LINKS_TABLE)
        .where("parent_conversation_id", "=", parentConversationId)
        .execute();
    },
  };
}
