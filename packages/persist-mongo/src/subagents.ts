/**
 * [子代理](../../../docs/terms.md)父子会话关联记录的 MongoDB 实现。
 */
import type {
  SubagentEscalation,
  SubagentLink,
  SubagentLinkStore,
  SubagentStatus,
} from "@runko/agent";
import type { Usage } from "@runko/core";
import type { Db } from "mongodb";

import type { SubagentLinkDoc } from "./collections.js";
import { SUBAGENT_LINKS_COLLECTION, toBson } from "./collections.js";
import { ignoringDuplicateKey } from "./errors.js";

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

function toLink(doc: SubagentLinkDoc): SubagentLink {
  if (!isSubagentStatus(doc.status)) {
    throw new Error(`agent_subagent_links doc ${doc.childConversationId} has invalid status: ${doc.status}`);
  }
  const escalation = doc.escalation === null ? undefined : parseEscalation(doc.escalation);
  const usage = doc.usage === null ? undefined : parseUsage(doc.usage);
  return {
    childConversationId: doc.childConversationId,
    parentConversationId: doc.parentConversationId,
    rootConversationId: doc.rootConversationId,
    parentCallId: doc.parentCallId,
    agentName: doc.agentName,
    depth: doc.depth,
    status: doc.status,
    ...(escalation !== undefined ? { escalation } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(doc.summary !== null ? { summary: doc.summary } : {}),
    createdAt: doc.createdAt,
    ...(doc.settledAt !== null ? { settledAt: doc.settledAt } : {}),
  };
}

export function createSubagentLinkStore(db: Db): SubagentLinkStore {
  const col = db.collection<SubagentLinkDoc>(SUBAGENT_LINKS_COLLECTION);

  return {
    async create(link): Promise<void> {
      // 同 `childConversationId` 重复登记幂等；`$setOnInsert` 不重复写过滤字段。
      await ignoringDuplicateKey(() =>
        col.updateOne(
          { childConversationId: link.childConversationId },
          {
            $setOnInsert: {
              parentConversationId: link.parentConversationId,
              rootConversationId: link.rootConversationId,
              parentCallId: link.parentCallId,
              agentName: link.agentName,
              depth: link.depth,
              status: link.status,
              escalation: link.escalation === undefined ? null : toBson(link.escalation),
              usage: link.usage === undefined ? null : toBson(link.usage),
              summary: link.summary ?? null,
              createdAt: link.createdAt,
              settledAt: link.settledAt ?? null,
            },
          },
          { upsert: true },
        ),
      );
    },

    async get(childConversationId): Promise<SubagentLink | undefined> {
      const doc = await col.findOne({ childConversationId }, { projection: { _id: 0 } });
      return doc === null ? undefined : toLink(doc);
    },

    async getByParentCall(parentConversationId, parentCallId): Promise<SubagentLink[]> {
      const docs = await col
        .find({ parentConversationId, parentCallId }, { projection: { _id: 0 } })
        .sort({ createdAt: 1 })
        .toArray();
      return docs.map(toLink);
    },

    async getMany(childConversationIds): Promise<SubagentLink[]> {
      if (childConversationIds.length === 0) {
        return [];
      }
      const docs = await col
        .find({ childConversationId: { $in: childConversationIds } }, { projection: { _id: 0 } })
        .sort({ createdAt: 1 })
        .toArray();
      return docs.map(toLink);
    },

    async listByParent(parentConversationId): Promise<SubagentLink[]> {
      const docs = await col
        .find({ parentConversationId }, { projection: { _id: 0 } })
        .sort({ createdAt: 1 })
        .toArray();
      return docs.map(toLink);
    },

    async listActiveByParent(parentConversationId): Promise<SubagentLink[]> {
      const docs = await col
        .find(
          { parentConversationId, status: { $in: [...ACTIVE_STATUSES] } },
          { projection: { _id: 0 } },
        )
        .sort({ createdAt: 1 })
        .toArray();
      return docs.map(toLink);
    },

    async countActiveByRoot(rootConversationId): Promise<number> {
      return await col.countDocuments({
        rootConversationId,
        status: { $in: [...ACTIVE_STATUSES] },
      });
    },

    async updateStatus(childConversationId, patch): Promise<boolean> {
      const setFields: Partial<SubagentLinkDoc> = {};
      if (patch.status !== undefined) {
        setFields.status = patch.status;
      }
      if ("escalation" in patch) {
        setFields.escalation = patch.escalation === undefined ? null : toBson(patch.escalation);
      }
      if (patch.usage !== undefined) {
        setFields.usage = toBson(patch.usage);
      }
      if (patch.summary !== undefined) {
        setFields.summary = patch.summary;
      }
      if (patch.settledAt !== undefined) {
        setFields.settledAt = patch.settledAt;
      }

      if (Object.keys(setFields).length === 0) {
        const existing = await col.findOne({ childConversationId }, { projection: { _id: 1 } });
        return existing !== null;
      }
      const result = await col.updateOne({ childConversationId }, { $set: setFields });
      // Mongo 对「匹配到但值未变」也报 modifiedCount=0，必须看 matchedCount。
      return result.matchedCount > 0;
    },

    async deleteByParent(parentConversationId): Promise<void> {
      await col.deleteMany({ parentConversationId });
    },
  };
}
