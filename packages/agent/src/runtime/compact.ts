/**
 * 手动上下文压缩（`runtime.compact()`）：走标准归属抢占与登记表占位，
 * 拦截运行中/挂起/交权态，写入检查点并支持 `continueWith` 复用同一归属直接续跑下一轮。
 *
 * 设计见 docs/logic/engine/tech/compaction.md §4.3 与 §7.2。
 */
import { randomUUID } from "node:crypto";
import type { TurnPreparation } from "../prepare.js";
import { describeError } from "../logger.js";
import type { CompactOutcome, RuntimeCompactOptions } from "../types.js";
import type { RuntimeContext } from "./context.js";
import { classifyPendingCalls, needsContinuation, readLedgerEnd } from "./interrupted-marker.js";
import { backOut, runToCompletion, settleDisplacedTurn } from "./queue.js";
import { OWNERSHIP_LOST_MESSAGE } from "./reasons.js";
import { createActiveTurn } from "./registry.js";
import {
  buildAgentDefinition,
  buildResumeState,
  buildSessionOptions,
  nextTurnNumber,
  runDispose,
} from "./turn.js";

const LOG_SCOPE = "agent:compact";

function publishCompactionStatus(
  ctx: RuntimeContext,
  conversationId: string,
  data: {
    compactionId: string;
    phase: "started" | "completed" | "failed" | "aborted";
    tokensBefore?: number;
    tokensAfter?: number;
    durationMs?: number;
  },
): void {
  ctx.stream.publish(conversationId, {
    kind: "chunk",
    chunk: {
      type: "data-compaction-status",
      id: data.compactionId,
      data: {
        compactionId: data.compactionId,
        phase: data.phase,
        trigger: "manual",
        ...(data.tokensBefore !== undefined ? { tokensBefore: data.tokensBefore } : {}),
        ...(data.tokensAfter !== undefined ? { tokensAfter: data.tokensAfter } : {}),
        ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
      },
      transient: true,
    },
  });
}

export async function runCompact(
  ctx: RuntimeContext,
  conversationId: string,
  opts: RuntimeCompactOptions = {},
): Promise<CompactOutcome> {
  if (ctx.isShuttingDown()) {
    return { status: "rejected", reason: "shutting_down" };
  }
  if (ctx.registry.has(conversationId)) {
    return { status: "rejected", reason: "busy" };
  }

  const acquired = await ctx.arbitration.acquire(conversationId, {
    seedSeq: () => ctx.persistence.ledger.maxSeq(conversationId),
  });
  if (!acquired.ok) {
    return ctx.registry.has(conversationId)
      ? { status: "rejected", reason: "busy" }
      : {
          status: "rejected",
          reason: "held_by_other",
          ...(acquired.holder !== undefined ? { holder: acquired.holder } : {}),
        };
  }

  ctx.registry.lastHolder = acquired.grant.holder;
  const turn = createActiveTurn({
    conversationId,
    grant: acquired.grant,
    input: { text: "" },
    turnNumber: 1,
    ...(acquired.takeover !== undefined ? { takeover: acquired.takeover } : {}),
  });
  ctx.registry.set(turn);

  const onCallerAbort = (): void => {
    if (turn.aborted) {
      return;
    }
    turn.aborted = true;
    turn.abortReason = "Compaction aborted by caller.";
    turn.abortController.abort(new Error(turn.abortReason));
  };
  const onOwnershipLost = (): void => {
    if (turn.aborted) {
      return;
    }
    turn.aborted = true;
    turn.abortReason = OWNERSHIP_LOST_MESSAGE;
    turn.abortController.abort(new Error(OWNERSHIP_LOST_MESSAGE));
  };

  opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
  turn.grant.signal.addEventListener("abort", onOwnershipLost, { once: true });
  if (opts.signal?.aborted === true) {
    onCallerAbort();
  }
  if (turn.grant.signal.aborted) {
    onOwnershipLost();
  }

  const compactionId = randomUUID();
  let publishedActivity = false;
  let publishedStarted = false;
  let preparation: TurnPreparation | undefined;
  let releasedOrHandedOff = false;

  const finishIdle = async (): Promise<void> => {
    if (releasedOrHandedOff) {
      return;
    }
    releasedOrHandedOff = true;
    if (preparation !== undefined) {
      const toDispose = preparation;
      preparation = undefined;
      await runDispose(ctx, toDispose, conversationId);
    }
    if (publishedActivity) {
      ctx.stream.publish(conversationId, { kind: "activity", active: false });
    }
    await backOut(ctx, turn);
  };

  try {
    if (turn.takeover !== undefined) {
      await settleDisplacedTurn(ctx, turn);
      delete turn.takeover;
    }

    const tail = await readLedgerEnd(ctx.persistence, conversationId);
    const pendingKind = classifyPendingCalls(tail);
    if (pendingKind !== "none") {
      await finishIdle();
      return { status: "rejected", reason: pendingKind === "awaiting_subagent" ? "awaiting_subagent" : "awaiting_human" };
    }
    if (needsContinuation(tail)) {
      await finishIdle();
      return { status: "rejected", reason: "unfinished" };
    }

    const entries = await ctx.persistence.ledger.read(conversationId);
    const resume = buildResumeState(conversationId, entries);
    const hasCompactableMessage = resume.messages.some((msg) => msg.metadata?.compaction === undefined);
    if (!hasCompactableMessage) {
      await finishIdle();
      return { status: "skipped", reason: "nothing_to_compact" };
    }

    if (ctx.isShuttingDown()) {
      await finishIdle();
      return { status: "rejected", reason: "shutting_down" };
    }
    if (turn.aborted) {
      await finishIdle();
      return { status: "failed", message: turn.abortReason ?? "Compaction aborted." };
    }

    turn.turnNumber = nextTurnNumber(entries);
    publishedActivity = true;
    ctx.stream.publish(conversationId, {
      kind: "activity",
      active: true,
      ...(acquired.grant.holder !== "" ? { holder: acquired.grant.holder } : {}),
    });

    preparation = await ctx.prepareTurn({
      conversationId,
      input: { text: "" },
      turnNumber: turn.turnNumber,
      signal: turn.abortController.signal,
      compaction: true,
    });

    if (turn.aborted || ctx.isShuttingDown()) {
      await finishIdle();
      return { status: "failed", message: turn.abortReason ?? "Compaction aborted." };
    }

    const subagentLink =
      ctx.persistence.subagents === undefined ? undefined : await ctx.persistence.subagents.get(conversationId);
    const session = await ctx.sessionFactory(
      buildAgentDefinition(ctx, turn, preparation, { subagentLink }),
      buildSessionOptions(ctx, turn, preparation, resume, { subagentLink }),
    );
    if (session.compact === undefined) {
      throw new Error("This session factory's sessions do not support compact().");
    }

    publishedStarted = true;
    publishCompactionStatus(ctx, conversationId, { compactionId, phase: "started" });

    const result = await session.compact({
      ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
      signal: turn.abortController.signal,
    });

    if (turn.aborted || turn.grant.signal.aborted) {
      publishCompactionStatus(ctx, conversationId, { compactionId, phase: "aborted" });
      await finishIdle();
      return { status: "failed", message: turn.abortReason ?? "Compaction aborted." };
    }

    if (!result.compacted || result.entry === undefined) {
      publishCompactionStatus(ctx, conversationId, {
        compactionId,
        phase: "completed",
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        durationMs: result.durationMs,
      });
      await finishIdle();
      return { status: "skipped", reason: "nothing_to_compact" };
    }

    const allocated = await turn.grant.nextSeq();
    if (!allocated.ok) {
      throw new Error(OWNERSHIP_LOST_MESSAGE);
    }
    const appended = await ctx.persistence.ledger.append({
      conversationId,
      seq: allocated.seq,
      message: result.entry,
      ts: Date.now(),
    });
    if (!appended.ok) {
      throw new Error("Ledger rejected compaction checkpoint append.");
    }

    ctx.stream.publish(conversationId, {
      kind: "message",
      seq: allocated.seq,
      message: result.entry,
    });
    publishCompactionStatus(ctx, conversationId, {
      compactionId,
      phase: "completed",
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      durationMs: result.durationMs,
    });

    if (preparation !== undefined) {
      const toDispose = preparation;
      preparation = undefined;
      await runDispose(ctx, toDispose, conversationId);
    }

    // 携带 continueWith 时不释放归属、不发 activity:false，在同一条流上紧接着跑下一轮。
    if (
      opts.continueWith !== undefined &&
      !ctx.isShuttingDown() &&
      !turn.aborted &&
      !turn.grant.signal.aborted
    ) {
      releasedOrHandedOff = true;
      const next = createActiveTurn({
        conversationId,
        grant: turn.grant,
        input: opts.continueWith,
        turnNumber: turn.turnNumber,
      });
      ctx.registry.set(next);
      turn.done = true;
      turn.markSettled();
      void runToCompletion(ctx, next).catch((error: unknown) => {
        ctx.logger.error(LOG_SCOPE, "continueWith turn settle path rejected unexpectedly", {
          conversationId,
          error: describeError(error),
        });
      });
      return {
        status: "compacted",
        entry: result.entry,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        summarizedMessageCount: result.summarizedMessageCount,
        durationMs: result.durationMs,
        continued: { mode: "started" },
      };
    }

    await finishIdle();
    return {
      status: "compacted",
      entry: result.entry,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      summarizedMessageCount: result.summarizedMessageCount,
      durationMs: result.durationMs,
    };
  } catch (error) {
    const message = describeError(error);
    if (publishedStarted) {
      publishCompactionStatus(ctx, conversationId, {
        compactionId,
        phase: turn.aborted ? "aborted" : "failed",
      });
    }
    ctx.logger.warn(LOG_SCOPE, "manual compaction failed", { conversationId, error: message });
    await finishIdle();
    return { status: "failed", message };
  } finally {
    opts.signal?.removeEventListener("abort", onCallerAbort);
    turn.grant.signal.removeEventListener("abort", onOwnershipLost);
  }
}
