import type {
  RunkoUIMessage,
  SubagentPhase,
  SubagentRefData,
} from '@runko/core';
import { describe, expect, it } from 'vitest';

import type {
  LiveSubagentProgress,
  SubagentStatus,
  SubagentSummary,
} from '../schema';
import type { SubagentDisplayStatus } from '../subagents';
import {
  buildSubagentCardView,
  buildSubagentOverviewList,
  extractSubagentCardsByMessage,
  extractSubagentDiffs,
  findSubagentPendingCalls,
  formatSubagentUsageCompact,
  formatSubagentUsageDetail,
  isActiveSubagentStatus,
  phaseToSubagentStatus,
  SUBAGENT_STATUS_LABEL,
  toDisplaySubagentStatus,
} from '../subagents';
import {
  findWaitingCallIds,
  findWaitingSubagentCallIds,
  hasDanglingSubagentWaitCall,
} from '../timeline';

function makeSummary(
  overrides: Partial<SubagentSummary> = {},
): SubagentSummary {
  return {
    childConversationId: 'child-1',
    parentConversationId: 'parent-1',
    rootConversationId: 'parent-1',
    parentCallId: 'call-spawn-1',
    agentName: 'researcher',
    depth: 1,
    status: 'running',
    createdAt: 1_000,
    ...overrides,
  };
}

function makeLiveProgress(
  overrides: Partial<LiveSubagentProgress['data']> = {},
  order = 1,
): LiveSubagentProgress {
  return {
    order,
    data: {
      callId: 'call-spawn-1',
      childConversationId: 'child-1',
      agentName: 'researcher',
      phase: 'running',
      text: '正在检索代码',
      ...overrides,
    },
  };
}

function makeRef(overrides: Partial<SubagentRefData> = {}): SubagentRefData {
  return {
    callId: 'call-spawn-1',
    childConversationId: 'child-1',
    agentName: 'researcher',
    status: 'running',
    ...overrides,
  };
}

function makeAssistantMessage(
  id: string,
  parts: RunkoUIMessage['parts'],
  metadata?: RunkoUIMessage['metadata'],
): RunkoUIMessage {
  return {
    id,
    role: 'assistant',
    parts,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

describe('subagent status mapping', () => {
  it('maps wire status aborted to stopped / 已停止 and preserves the other five statuses', () => {
    const cases: readonly {
      wire: SubagentStatus;
      display: SubagentDisplayStatus;
      label: string;
      active: boolean;
    }[] = [
      { wire: 'running', display: 'running', label: '运行中', active: true },
      {
        wire: 'awaiting-human',
        display: 'awaiting-human',
        label: '等待审批',
        active: true,
      },
      {
        wire: 'awaiting-parent',
        display: 'awaiting-parent',
        label: '等待父代理',
        active: true,
      },
      {
        wire: 'completed',
        display: 'completed',
        label: '已完成',
        active: false,
      },
      { wire: 'aborted', display: 'stopped', label: '已停止', active: false },
      { wire: 'failed', display: 'failed', label: '失败', active: false },
    ];

    for (const item of cases) {
      expect(toDisplaySubagentStatus(item.wire)).toBe(item.display);
      expect(SUBAGENT_STATUS_LABEL[item.display]).toBe(item.label);
      expect(isActiveSubagentStatus(item.wire)).toBe(item.active);
    }
  });

  it('maps SubagentPhase started to running and keeps other phases identical', () => {
    const phases: readonly [SubagentPhase, SubagentStatus][] = [
      ['started', 'running'],
      ['running', 'running'],
      ['awaiting-human', 'awaiting-human'],
      ['awaiting-parent', 'awaiting-parent'],
      ['completed', 'completed'],
      ['failed', 'failed'],
      ['aborted', 'aborted'],
    ];

    for (const [phase, expected] of phases) {
      expect(phaseToSubagentStatus(phase)).toBe(expected);
    }
  });

  it('formats compact and detailed usage without locale variance', () => {
    expect(formatSubagentUsageCompact(undefined)).toBeUndefined();
    expect(formatSubagentUsageCompact({})).toBeUndefined();
    expect(
      formatSubagentUsageCompact({ inputTokens: 1200, outputTokens: 345 }),
    ).toBe('1,545 tok');
    expect(
      formatSubagentUsageCompact({
        totalTokens: 9876,
        inputTokens: 100,
        outputTokens: 200,
      }),
    ).toBe('9,876 tok');

    expect(formatSubagentUsageDetail(undefined)).toBeUndefined();
    expect(formatSubagentUsageDetail({})).toBeUndefined();
    expect(
      formatSubagentUsageDetail({
        totalTokens: 4500,
        inputTokens: 3000,
        outputTokens: 1500,
        cachedInputTokens: 1200,
      }),
    ).toBe('共计 4,500 tokens · 输入 3,000 · 输出 1,500 · 缓存 1,200');
  });
});

describe('subagent merging by childConversationId', () => {
  it('prefers newer live progress over stale /subagents snapshot using monotonic order', () => {
    const card = buildSubagentCardView({
      childConversationId: 'child-1',
      ref: makeRef({ status: 'running' }),
      summary: makeSummary({ status: 'running' }),
      liveProgress: makeLiveProgress(
        { phase: 'awaiting-human', text: '等待执行 bash 审批' },
        5,
      ),
      lastFetchedProgressOrder: 3,
    });

    expect(card.wireStatus).toBe('awaiting-human');
    expect(card.displayStatus).toBe('awaiting-human');
    expect(card.statusLabel).toBe('等待审批');
    expect(card.progressText).toBe('等待执行 bash 审批');
  });

  it('prevents older live progress from overwriting a fresher /subagents snapshot', () => {
    const equalOrderCard = buildSubagentCardView({
      childConversationId: 'child-1',
      summary: makeSummary({
        status: 'aborted',
        summary: '已被用户停止',
        createdAt: 1_000,
        settledAt: 5_500,
      }),
      liveProgress: makeLiveProgress({ phase: 'started', text: '刚启动' }, 4),
      lastFetchedProgressOrder: 4,
    });

    expect(equalOrderCard.wireStatus).toBe('aborted');
    expect(equalOrderCard.displayStatus).toBe('stopped');
    expect(equalOrderCard.statusLabel).toBe('已停止');
    expect(equalOrderCard.summary).toBe('已被用户停止');
    expect(equalOrderCard.durationMs).toBe(4_500);

    const olderOrderCard = buildSubagentCardView({
      childConversationId: 'child-1',
      summary: makeSummary({
        status: 'completed',
        summary: '完成调研',
        usage: { totalTokens: 2048 },
      }),
      liveProgress: makeLiveProgress({ phase: 'running', text: '旧阶段' }, 2),
      lastFetchedProgressOrder: 4,
    });

    expect(olderOrderCard.wireStatus).toBe('completed');
    expect(olderOrderCard.displayStatus).toBe('completed');
    expect(olderOrderCard.summary).toBe('完成调研');
    expect(olderOrderCard.usage).toEqual({ totalTokens: 2048 });
  });

  it('falls back across ref, toolOutput, escalation question, and clamps negative duration', () => {
    const awaitingParent = buildSubagentCardView({
      childConversationId: 'child-parent-wait',
      summary: makeSummary({
        childConversationId: 'child-parent-wait',
        status: 'awaiting-parent',
        createdAt: 10_000,
        settledAt: 9_000,
        escalation: {
          childCallId: 'ask-1',
          question: '使用哪种存储方案？',
          requestedAt: 10_500,
        },
      }),
      liveProgress: makeLiveProgress(
        { childConversationId: 'child-parent-wait', text: '   ' },
        1,
      ),
      lastFetchedProgressOrder: 2,
    });

    expect(awaitingParent.progressText).toBe('使用哪种存储方案？');
    expect(awaitingParent.durationMs).toBe(0);

    const terminalFromLive = buildSubagentCardView({
      childConversationId: 'child-term',
      liveProgress: makeLiveProgress(
        {
          childConversationId: 'child-term',
          phase: 'failed',
          text: '沙盒连接失败',
        },
        3,
      ),
      lastFetchedProgressOrder: 1,
    });

    expect(terminalFromLive.wireStatus).toBe('failed');
    expect(terminalFromLive.summary).toBe('沙盒连接失败');
  });

  it('merges data-subagent-ref, spawn-agent/wait-agent outputs, live progress, and /subagents snapshots', () => {
    const messages: RunkoUIMessage[] = [
      makeAssistantMessage('m-1', [
        {
          type: 'tool-spawn-agent',
          toolCallId: 'call-a',
          state: 'output-available',
          input: { agent: 'coder', prompt: '实现模块 A' },
          output: {
            agentId: 'child-a',
            agent: 'coder',
            status: 'running',
            durationMs: 2_300,
            usage: { totalTokens: 600 },
          },
        },
        {
          type: 'data-subagent-ref',
          id: 'ref-a-1',
          data: makeRef({
            callId: 'call-a',
            childConversationId: 'child-a',
            agentName: 'coder',
            status: 'running',
            durationMs: 2_500,
            usage: { totalTokens: 800 },
          }),
        },
        {
          type: 'data-subagent-ref',
          id: 'ref-b-1',
          data: makeRef({
            callId: 'call-b',
            childConversationId: 'child-b',
            agentName: 'reviewer',
            status: 'running',
          }),
        },
      ]),
      makeAssistantMessage('m-2', [
        {
          type: 'data-subagent-ref',
          id: 'ref-a-2',
          data: makeRef({
            callId: 'call-a',
            childConversationId: 'child-a',
            agentName: 'coder',
            status: 'completed',
          }),
        },
        {
          type: 'tool-wait-agent',
          toolCallId: 'call-wait',
          state: 'output-available',
          input: { agentIds: ['child-a', 'child-b'] },
          output: {
            agents: [
              {
                agentId: 'child-a',
                agent: 'coder',
                status: 'completed',
                summary: '模块 A 已完成',
                usage: { totalTokens: 1_200 },
              },
              {
                agentId: 'child-b',
                agent: 'reviewer',
                status: 'completed',
                summary: '审查通过',
                durationMs: 4_100,
                usage: { inputTokens: 900, outputTokens: 300 },
              },
            ],
          },
        },
        {
          type: 'tool-spawn-agent',
          toolCallId: 'call-c',
          state: 'input-available',
          input: { agent: 'tester', prompt: '补充测试' },
        },
      ]),
    ];

    const summaries: SubagentSummary[] = [
      makeSummary({
        childConversationId: 'child-b',
        parentCallId: 'call-b',
        agentName: 'reviewer',
        status: 'running',
      }),
      makeSummary({
        childConversationId: 'child-c',
        parentCallId: 'call-c',
        agentName: 'tester',
        status: 'running',
      }),
    ];

    const progressById = new Map<string, LiveSubagentProgress>([
      [
        'child-b',
        makeLiveProgress(
          {
            callId: 'call-b',
            childConversationId: 'child-b',
            agentName: 'reviewer',
            phase: 'awaiting-human',
            text: '等待审查审批',
          },
          10,
        ),
      ],
      [
        'child-orphan',
        makeLiveProgress(
          {
            callId: 'call-orphan',
            childConversationId: 'child-orphan',
            agentName: 'explorer',
            phase: 'started',
            text: '刚刚启动',
          },
          11,
        ),
      ],
    ]);

    const { cardsByMessageId, allCardsById } = extractSubagentCardsByMessage({
      messages,
      summaries,
      progressById,
      lastFetchedProgressOrder: 5,
    });

    // child-a appears in both m-1 and m-2, so it only mounts once at m-1.
    const m1Cards = cardsByMessageId.get('m-1') ?? [];
    expect(m1Cards.map((card) => card.childConversationId)).toEqual([
      'child-a',
      'child-b',
    ]);
    // child-c is claimed via spawn-agent toolCallId matching summary.parentCallId.
    const m2Cards = cardsByMessageId.get('m-2') ?? [];
    expect(m2Cards.map((card) => card.childConversationId)).toEqual([
      'child-c',
    ]);

    const cardA = allCardsById.get('child-a');
    expect(cardA?.wireStatus).toBe('completed');
    expect(cardA?.summary).toBe('模块 A 已完成');
    expect(cardA?.durationMs).toBe(2_500);
    // Later ref omits usage, so prior ref's usage (800) is preserved ahead of toolOutput (1,200).
    expect(cardA?.usage).toEqual({ totalTokens: 800 });

    const cardB = allCardsById.get('child-b');
    expect(cardB?.wireStatus).toBe('awaiting-human');
    expect(cardB?.progressText).toBe('等待审查审批');
    expect(cardB?.summary).toBe('审查通过');
    expect(cardB?.durationMs).toBe(4_100);
    expect(cardB?.usage).toEqual({ inputTokens: 900, outputTokens: 300 });

    expect(allCardsById.get('child-orphan')?.wireStatus).toBe('running');
  });

  it('builds overview list from summaries while honoring live progress order', () => {
    const overview = buildSubagentOverviewList({
      summaries: [
        makeSummary({ childConversationId: 'child-1', status: 'running' }),
        makeSummary({ childConversationId: 'child-2', status: 'aborted' }),
      ],
      progressById: new Map([
        [
          'child-1',
          makeLiveProgress(
            {
              childConversationId: 'child-1',
              phase: 'completed',
              text: '已完成',
            },
            7,
          ),
        ],
        [
          'child-2',
          makeLiveProgress(
            {
              childConversationId: 'child-2',
              phase: 'running',
              text: '旧的运行中帧',
            },
            3,
          ),
        ],
      ]),
      lastFetchedProgressOrder: 5,
    });

    expect(overview.map((item) => item.displayStatus)).toEqual([
      'completed',
      'stopped',
    ]);
  });
});

describe('extractSubagentDiffs', () => {
  it('aggregates changes and hunks from data-file-change, edit-file, write-file, delete-file, and unified diffs', () => {
    const messages: RunkoUIMessage[] = [
      {
        id: 'u-1',
        role: 'user',
        parts: [{ type: 'text', text: '修改文件' }],
      },
      makeAssistantMessage('a-1', [
        {
          type: 'data-file-change',
          id: 'fc-1',
          data: {
            changes: [
              { path: 'src/existing.ts', kind: 'update' },
              { path: 'src/removed-later.ts', kind: 'add' },
            ],
          },
        },
        {
          type: 'tool-edit-file',
          toolCallId: 'edit-1',
          state: 'output-available',
          input: {
            path: 'src/existing.ts',
            old_string: 'const a = 1;\nconst b = 2;',
            new_string: 'const a = 10;\nconst b = 20;',
          },
          output: { ok: true },
        },
        {
          type: 'tool-edit-file',
          toolCallId: 'edit-2',
          state: 'input-available',
          input: {
            path: 'src/ignored.ts',
            old_string: 'old',
            new_string: 'new',
          },
        },
        {
          type: 'tool-write-file',
          toolCallId: 'write-1',
          state: 'output-available',
          input: {
            path: 'src/new.ts',
            content: 'export const x = 1;',
          },
          output: { ok: true },
        },
        {
          type: 'tool-write-file',
          toolCallId: 'write-2',
          state: 'output-available',
          input: {
            path: 'src/existing.ts',
            content: 'export const rewritten = true;',
          },
          output: { ok: true },
        },
        {
          type: 'tool-delete-file',
          toolCallId: 'del-1',
          state: 'output-available',
          input: { path: 'src/removed-later.ts' },
          output: { ok: true },
        },
        {
          type: 'tool-bash',
          toolCallId: 'bash-diff',
          state: 'output-available',
          input: { command: 'git diff' },
          output:
            '--- a/src/patch.ts\n+++ b/src/patch.ts\n@@ -1,2 +1,2 @@\n-oldLine\n+newLine\n unchanged',
        },
        {
          type: 'tool-custom-diff',
          toolCallId: 'obj-diff',
          state: 'output-available',
          input: {},
          output: {
            path: 'src/obj.ts',
            diff: '@@ -1 +1 @@\n-before\n+after',
          },
        },
      ]),
    ];

    const summary = extractSubagentDiffs(messages);

    expect(summary.changes).toEqual([
      { path: 'src/existing.ts', kind: 'update' },
      { path: 'src/removed-later.ts', kind: 'delete' },
      { path: 'src/new.ts', kind: 'add' },
      { path: 'src/obj.ts', kind: 'update' },
    ]);

    expect(summary.hunks).toHaveLength(5);
    expect(summary.hunks[0]).toEqual({
      path: 'src/existing.ts',
      kind: 'update',
      lines: [
        { kind: 'remove', text: 'const a = 1;' },
        { kind: 'remove', text: 'const b = 2;' },
        { kind: 'add', text: 'const a = 10;' },
        { kind: 'add', text: 'const b = 20;' },
      ],
    });
    expect(summary.hunks[1]).toEqual({
      path: 'src/new.ts',
      kind: 'add',
      lines: [{ kind: 'add', text: 'export const x = 1;' }],
    });
    // Preserves 'update' kind already recorded by data-file-change.
    expect(summary.hunks[2]).toEqual({
      path: 'src/existing.ts',
      kind: 'update',
      lines: [{ kind: 'add', text: 'export const rewritten = true;' }],
    });
    expect(summary.hunks[3]).toEqual({
      path: 'bash',
      kind: 'update',
      lines: [
        { kind: 'context', text: '--- a/src/patch.ts' },
        { kind: 'context', text: '+++ b/src/patch.ts' },
        { kind: 'context', text: '@@ -1,2 +1,2 @@' },
        { kind: 'remove', text: 'oldLine' },
        { kind: 'add', text: 'newLine' },
        { kind: 'context', text: ' unchanged' },
      ],
    });
    expect(summary.hunks[4]).toEqual({
      path: 'src/obj.ts',
      kind: 'update',
      lines: [
        { kind: 'context', text: '@@ -1 +1 @@' },
        { kind: 'remove', text: 'before' },
        { kind: 'add', text: 'after' },
      ],
    });
  });

  it('caps write-file preview hunks at 80 lines', () => {
    const longContent = Array.from(
      { length: 120 },
      (_, idx) => `line-${String(idx + 1)}`,
    ).join('\n');
    const summary = extractSubagentDiffs([
      makeAssistantMessage('a-long', [
        {
          type: 'tool-write-file',
          toolCallId: 'w-long',
          state: 'output-available',
          input: { path: 'src/long.ts', content: longContent },
          output: { ok: true },
        },
      ]),
    ]);

    expect(summary.hunks).toHaveLength(1);
    expect(summary.hunks[0]?.lines).toHaveLength(80);
    expect(summary.hunks[0]?.lines[79]).toEqual({
      kind: 'add',
      text: 'line-80',
    });
  });
});

describe('waiting call decoupling (subagent vs human)', () => {
  it('classifies spawn-agent/wait-agent as subagent wait unless awaiting approval', () => {
    const messages: RunkoUIMessage[] = [
      makeAssistantMessage(
        'm-suspended',
        [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-input',
            state: 'input-available',
            input: { agent: 'coder', prompt: 'run' },
          },
          {
            type: 'tool-wait-agent',
            toolCallId: 'wait-approved',
            state: 'approval-responded',
            input: { agentIds: ['child-1'] },
            approval: { id: 'wait-approved', approved: true },
          },
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-approval',
            state: 'approval-requested',
            input: { agent: 'coder', prompt: 'gated spawn' },
            approval: { id: 'spawn-approval' },
          },
          {
            type: 'tool-wait-agent',
            toolCallId: 'wait-approval',
            state: 'approval-requested',
            input: { agentIds: ['child-2'] },
            approval: { id: 'wait-approval' },
          },
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-denied',
            state: 'approval-responded',
            input: { agent: 'coder', prompt: 'denied' },
            approval: { id: 'spawn-denied', approved: false },
          },
          {
            type: 'tool-wait-agent',
            toolCallId: 'wait-done',
            state: 'output-available',
            input: { agentIds: ['child-3'] },
            output: { agents: [] },
          },
          {
            type: 'tool-ask-user',
            toolCallId: 'ask-human',
            state: 'input-available',
            input: { question: '请确认部署环境' },
          },
        ],
        {
          status: 'suspended',
          suspended: {
            callIds: [
              'spawn-input',
              'wait-approved',
              'spawn-approval',
              'wait-approval',
              'spawn-denied',
              'wait-done',
              'ask-human',
            ],
          },
        },
      ),
    ];

    const subagentWaiting = findWaitingSubagentCallIds(messages);
    const humanWaiting = findWaitingCallIds(messages);

    expect([...subagentWaiting].sort()).toEqual([
      'spawn-input',
      'wait-approved',
    ]);
    expect([...humanWaiting].sort()).toEqual([
      'ask-human',
      'spawn-approval',
      'wait-approval',
    ]);

    for (const id of subagentWaiting) {
      expect(humanWaiting.has(id)).toBe(false);
    }
  });

  it('returns empty waiting sets once the latest turn is completed', () => {
    const messages: RunkoUIMessage[] = [
      makeAssistantMessage(
        'm-done',
        [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-1',
            state: 'input-available',
            input: { agent: 'coder', prompt: 'run' },
          },
        ],
        {
          status: 'completed',
          suspended: { callIds: ['spawn-1'] },
        },
      ),
    ];

    expect(findWaitingSubagentCallIds(messages).size).toBe(0);
    expect(findWaitingCallIds(messages).size).toBe(0);
    expect(hasDanglingSubagentWaitCall(messages)).toBe(false);
  });

  it('detects dangling subagent wait calls only for non-approval awaiting subagent states', () => {
    expect(
      hasDanglingSubagentWaitCall([
        makeAssistantMessage('m-live-spawn', [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-1',
            state: 'input-available',
            input: {},
          },
        ]),
        { id: 'u-tail', role: 'user', parts: [{ type: 'text', text: '继续' }] },
      ]),
    ).toBe(true);

    expect(
      hasDanglingSubagentWaitCall([
        makeAssistantMessage('m-live-approval', [
          {
            type: 'tool-spawn-agent',
            toolCallId: 'spawn-2',
            state: 'approval-requested',
            input: {},
            approval: { id: 'spawn-2' },
          },
        ]),
      ]),
    ).toBe(false);

    expect(
      hasDanglingSubagentWaitCall([
        makeAssistantMessage('m-live-denied', [
          {
            type: 'tool-wait-agent',
            toolCallId: 'wait-denied',
            state: 'approval-responded',
            input: {},
            approval: { id: 'wait-denied', approved: false },
          },
        ]),
      ]),
    ).toBe(false);

    expect(
      hasDanglingSubagentWaitCall([
        makeAssistantMessage('m-live-done', [
          {
            type: 'tool-wait-agent',
            toolCallId: 'wait-done',
            state: 'output-available',
            input: {},
            output: { agents: [] },
          },
        ]),
      ]),
    ).toBe(false);

    expect(
      hasDanglingSubagentWaitCall([
        makeAssistantMessage(
          'm-suspended',
          [
            {
              type: 'tool-wait-agent',
              toolCallId: 'wait-suspended',
              state: 'input-available',
              input: {},
            },
          ],
          { status: 'suspended', suspended: { callIds: ['wait-suspended'] } },
        ),
      ]),
    ).toBe(true);

    expect(
      hasDanglingSubagentWaitCall([
        makeAssistantMessage(
          'm-suspended-approval',
          [
            {
              type: 'tool-spawn-agent',
              toolCallId: 'spawn-suspended-approval',
              state: 'approval-requested',
              input: {},
              approval: { id: 'spawn-suspended-approval' },
            },
          ],
          {
            status: 'suspended',
            suspended: { callIds: ['spawn-suspended-approval'] },
          },
        ),
      ]),
    ).toBe(false);
  });

  it('extracts pending child approvals and ask-user calls without leaking settled or subagent-wait calls', () => {
    const messages: RunkoUIMessage[] = [
      makeAssistantMessage(
        'm-old',
        [
          {
            type: 'tool-bash',
            toolCallId: 'old-approval',
            state: 'approval-requested',
            input: { command: 'echo old' },
            approval: { id: 'old-approval' },
          },
        ],
        { status: 'completed' },
      ),
      makeAssistantMessage(
        'm-suspended',
        [
          {
            type: 'tool-bash',
            toolCallId: 'pending-approval',
            state: 'approval-requested',
            input: { command: 'rm -rf /tmp/x' },
            approval: { id: 'pending-approval' },
          },
          {
            type: 'tool-ask-user',
            toolCallId: 'pending-question',
            state: 'input-available',
            input: { question: '需要继续吗？' },
          },
          {
            type: 'tool-spawn-agent',
            toolCallId: 'nested-spawn',
            state: 'input-available',
            input: {},
          },
        ],
        {
          status: 'suspended',
          suspended: {
            callIds: ['pending-approval', 'pending-question', 'nested-spawn'],
          },
        },
      ),
    ];

    const pending = findSubagentPendingCalls(messages);
    expect(
      pending.map((item) => ({
        kind: item.kind,
        callId: item.part.toolCallId,
      })),
    ).toEqual([
      { kind: 'approval', callId: 'pending-approval' },
      { kind: 'question', callId: 'pending-question' },
    ]);
  });
});
