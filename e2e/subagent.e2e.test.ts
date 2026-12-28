import type { Browser } from '@e2e-dev/web';
import type { Screen } from 'e2e';

import {
  createLocalConversationViaUi,
  describe,
  expect,
  sendComposerMessage,
  test,
  waitForTurnIdle,
} from './fixtures.ts';

/**
 * 子代理（subagent）黑盒 E2E 语义定位符契约。
 * 对应 docs/logic/orchestration/features/subagent.md §3.3、§4.3、§5 与 §8 验收场景。
 * 前端接入尚未合龙前，缺失的定位符会如实触发红灯，不放宽断言也不跳过用例。
 */
const TEST_IDS = {
  subagentCard: 'subagent-card',
  subagentCardToggle: 'subagent-card-toggle',
  subagentCardStatus: 'subagent-card-status',
  subagentCardProgress: 'subagent-card-progress',
  subagentCardSummary: 'subagent-card-summary',
  subagentCardUsage: 'subagent-card-usage',
  subagentProgressGroup: 'subagent-progress-group',
  subagentDrawer: 'subagent-drawer',
  subagentDrawerClose: 'subagent-drawer-close',
  subagentDrawerAgentId: 'subagent-drawer-agent-id',
  subagentDrawerSteps: 'subagent-drawer-steps',
  subagentDrawerDiff: 'subagent-drawer-diff',
  subagentDrawerStatus: 'subagent-drawer-status',
  subagentDrawerUsage: 'subagent-drawer-usage',
  subagentApprovalCard: 'subagent-approval-card',
  subagentListTrigger: 'subagent-list-trigger',
  subagentListPanel: 'subagent-list-panel',
  subagentListItem: 'subagent-list-item',
  waitingForYou: 'waiting-for-you',
  waitingForSubagent: 'waiting-for-subagent',
  waitingForSubagentBadge: 'waiting-for-subagent-badge',
  compactionCard: 'compaction-card',
  turnStatsButton: 'turn-stats-button',
  turnStatsSubagentTokens: 'turn-stats-subagent-tokens',
  turnStoppedBar: 'turn-stopped-bar',
  assistantMessage: 'assistant-message',
};

const FORBIDDEN_UNCONFIGURED_TOKENS = [
  'spawn-agent',
  'message-agent',
  'wait-agent',
  'stop-agent',
  'list-agents',
  '<available_subagents>',
];

const PROBE_STORE_KEY = '__runkoE2eSubagentProbe';

interface SubagentCardSnapshot {
  readonly agentId: string;
  readonly name: string;
  readonly status: string;
  readonly statusText: string;
  readonly summaryText: string;
}

interface SubagentApiItem {
  readonly childConversationId: string;
  readonly name: string;
  readonly status: string;
  readonly depth: number;
}

interface SubagentApiResult {
  readonly status: number;
  readonly ok: boolean;
  readonly bodyText: string;
  readonly items: readonly SubagentApiItem[];
}

interface DomProbeConfig {
  readonly testIds: readonly string[];
  readonly forbiddenTexts: readonly string[];
}

interface DomProbeResult {
  readonly matchedTestIds: readonly string[];
  readonly matchedTexts: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractConversationId(currentUrl: string): string {
  const parsed = new URL(currentUrl);
  const segments = parsed.pathname.split('/').filter((part) => part.length > 0);
  const chatIndex = segments.indexOf('chat');
  const id = chatIndex >= 0 ? segments[chatIndex + 1] : undefined;
  if (id === undefined || id.length === 0) {
    throw new Error(`Expected /chat/<id> URL, got: ${currentUrl}`);
  }
  return id;
}

function parseSubagentApiItem(value: unknown): SubagentApiItem | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const idValue = value.childConversationId;
  const altIdValue = value.agentId;
  const childConversationId =
    typeof idValue === 'string'
      ? idValue
      : typeof altIdValue === 'string'
        ? altIdValue
        : undefined;
  const name = typeof value.name === 'string' ? value.name : '';
  const status = typeof value.status === 'string' ? value.status : '';
  const depth = typeof value.depth === 'number' ? value.depth : 0;
  if (childConversationId === undefined || childConversationId.length === 0) {
    return undefined;
  }
  return { childConversationId, name, status, depth };
}

function parseSubagentApiItems(bodyText: string): readonly SubagentApiItem[] {
  const parsed: unknown = JSON.parse(bodyText);
  if (!isRecord(parsed) || !Array.isArray(parsed.subagents)) {
    throw new Error(
      `Unexpected GET /api/chat/conversations/:id/subagents payload: ${bodyText}`,
    );
  }
  const items: SubagentApiItem[] = [];
  for (const entry of parsed.subagents) {
    const parsedItem = parseSubagentApiItem(entry);
    if (parsedItem !== undefined) {
      items.push(parsedItem);
    }
  }
  return items;
}

async function fetchSubagentsApi(
  browser: Browser,
  conversationId: string,
): Promise<SubagentApiResult> {
  const response = await browser.evaluate(async (id: string) => {
    const res = await fetch(
      `/api/chat/conversations/${encodeURIComponent(id)}/subagents`,
      {
        method: 'GET',
        credentials: 'include',
      },
    );
    return {
      status: res.status,
      ok: res.ok,
      bodyText: await res.text(),
    };
  }, conversationId);

  const items = response.ok ? parseSubagentApiItems(response.bodyText) : [];
  return {
    status: response.status,
    ok: response.ok,
    bodyText: response.bodyText,
    items,
  };
}

async function readSubagentCardSnapshots(
  browser: Browser,
): Promise<readonly SubagentCardSnapshot[]> {
  return browser.evaluate(
    (ids: { card: string; status: string; summary: string }) => {
      const cards = Array.from(
        document.querySelectorAll(`[data-testid="${ids.card}"]`),
      );
      return cards.map((card) => {
        const statusNode = card.querySelector(`[data-testid="${ids.status}"]`);
        const summaryNode = card.querySelector(`[data-testid="${ids.summary}"]`);
        return {
          agentId: card.getAttribute('data-subagent-id') ?? '',
          name: card.getAttribute('data-subagent-name') ?? '',
          status: card.getAttribute('data-subagent-status') ?? '',
          statusText: statusNode?.textContent?.trim() ?? '',
          summaryText: summaryNode?.textContent?.trim() ?? '',
        };
      });
    },
    {
      card: TEST_IDS.subagentCard,
      status: TEST_IDS.subagentCardStatus,
      summary: TEST_IDS.subagentCardSummary,
    },
  );
}

async function startDomProbe(
  browser: Browser,
  config: DomProbeConfig,
): Promise<void> {
  await browser.evaluate(
    (payload: { key: string; testIds: readonly string[]; forbiddenTexts: readonly string[] }) => {
      const previous: unknown = Reflect.get(globalThis, payload.key);
      if (
        typeof previous === 'object' &&
        previous !== null &&
        'observer' in previous &&
        previous.observer instanceof MutationObserver
      ) {
        previous.observer.disconnect();
      }
      const matchedTestIds = new Set<string>();
      const matchedTexts = new Set<string>();
      const scan = () => {
        for (const id of payload.testIds) {
          if (document.querySelector(`[data-testid="${id}"]`) !== null) {
            matchedTestIds.add(id);
          }
        }
        const bodyText = document.body.innerText ?? '';
        for (const text of payload.forbiddenTexts) {
          if (bodyText.includes(text)) {
            matchedTexts.add(text);
          }
        }
      };
      const observer = new MutationObserver(scan);
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
      scan();
      Reflect.set(globalThis, payload.key, {
        observer,
        matchedTestIds,
        matchedTexts,
      });
      return true;
    },
    {
      key: PROBE_STORE_KEY,
      testIds: config.testIds,
      forbiddenTexts: config.forbiddenTexts,
    },
  );
}

async function readAndStopDomProbe(browser: Browser): Promise<DomProbeResult> {
  return browser.evaluate((key: string) => {
    const raw: unknown = Reflect.get(globalThis, key);
    if (typeof raw !== 'object' || raw === null) {
      return { matchedTestIds: [], matchedTexts: [] };
    }
    if ('observer' in raw && raw.observer instanceof MutationObserver) {
      raw.observer.disconnect();
    }
    const ids =
      'matchedTestIds' in raw && raw.matchedTestIds instanceof Set
        ? Array.from(raw.matchedTestIds).filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : [];
    const texts =
      'matchedTexts' in raw && raw.matchedTexts instanceof Set
        ? Array.from(raw.matchedTexts).filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : [];
    Reflect.deleteProperty(globalThis, key);
    return { matchedTestIds: ids, matchedTexts: texts };
  }, PROBE_STORE_KEY);
}

async function readBodyText(browser: Browser): Promise<string> {
  return browser.evaluate(() => document.body.innerText ?? '');
}

async function readLastAssistantText(screen: Screen): Promise<string> {
  const messages = screen.getByTestId(TEST_IDS.assistantMessage);
  await messages.last().waitFor({ timeout: 20_000 });
  return (await messages.last().textContent()) ?? '';
}

async function openSubagentDrawerForCard(
  screen: Screen,
  index: number,
): Promise<void> {
  const card = screen.getByTestId(TEST_IDS.subagentCard).nth(index);
  await card.getByTestId(TEST_IDS.subagentCardToggle).tap();
  await screen.getByTestId(TEST_IDS.subagentDrawer).waitFor({ timeout: 20_000 });
}

async function closeSubagentDrawer(screen: Screen): Promise<void> {
  const drawer = screen.getByTestId(TEST_IDS.subagentDrawer);
  await drawer.getByTestId(TEST_IDS.subagentDrawerClose).tap();
  await drawer.waitFor({ state: 'hidden', timeout: 10_000 });
}

function uniqueNonEmptyIds(snapshots: readonly SubagentCardSnapshot[]): readonly string[] {
  return Array.from(
    new Set(
      snapshots
        .map((item) => item.agentId)
        .filter((agentId) => agentId.length > 0),
    ),
  );
}

function isCompletedCard(snapshot: SubagentCardSnapshot): boolean {
  return (
    snapshot.status === 'completed' ||
    snapshot.statusText.includes('已完成')
  );
}

function isStoppedCard(snapshot: SubagentCardSnapshot): boolean {
  return (
    snapshot.status === 'stopped' ||
    snapshot.status === 'aborted' ||
    snapshot.status === 'interrupted' ||
    snapshot.statusText.includes('已停止')
  );
}

/**
 * data-subagent-status 契约值：
 * running / awaiting-human / awaiting-parent / completed / stopped / failed
 */
function isRunningCard(snapshot: SubagentCardSnapshot): boolean {
  return (
    snapshot.status === 'running' ||
    snapshot.statusText.includes('运行中')
  );
}

function isAwaitingParentCard(snapshot: SubagentCardSnapshot): boolean {
  return (
    snapshot.status === 'awaiting-parent' ||
    snapshot.statusText.includes('等待父代理')
  );
}

function buildLongDemoTask(label: string): string {
  const chunk = `${label}-请逐段核查目录结构、边界条件与摘要一致性。`;
  return Array.from({ length: 30 }, (_, index) => `${String(index + 1)}:${chunk}`).join('');
}

function parsePositiveIntegerFromText(text: string): number {
  const digits = text.replaceAll(',', '').match(/\d+/);
  if (digits === null) {
    return 0;
  }
  const value = Number(digits[0]);
  return Number.isFinite(value) ? value : 0;
}

describe('[T0 · 默认未配置] 子代理零开销验收', () => {
  test('shows no subagent UI elements, tools, or errors when subagents are not configured', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '未配置子代理零开销');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      `请用一句话确认收到代号 ${authedUser.runId}，不需要调用工具。`,
    );
    await waitForTurnIdle(screen, {
      waitForStreamingStart: true,
      timeoutMs: 120_000,
    });
    await app.screenshot('01-unconfigured-live');

    const bodyLive = await readBodyText(browser);
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    await browser.reload();
    await screen
      .getByTestId(TEST_IDS.assistantMessage)
      .last()
      .waitFor({ timeout: 20_000 });
    const bodyReload = await readBodyText(browser);
    await app.screenshot('02-unconfigured-reload');

    await expect(screen.getByTestId(TEST_IDS.subagentCard)).toHaveCount(0);
    await expect(screen.getByTestId(TEST_IDS.subagentProgressGroup)).toHaveCount(0);
    await expect(screen.getByTestId(TEST_IDS.subagentDrawer)).toHaveCount(0);
    await expect(screen.getByTestId(TEST_IDS.subagentApprovalCard)).toHaveCount(0);
    await expect(screen.getByTestId(TEST_IDS.subagentListPanel)).toHaveCount(0);
    await expect(screen.getByTestId(TEST_IDS.waitingForSubagent)).toHaveCount(0);
    expect(bodyReload).toContain(authedUser.runId);
    for (const token of FORBIDDEN_UNCONFIGURED_TOKENS) {
      expect(bodyLive).not.toContain(token);
      expect(bodyReload).not.toContain(token);
    }
    expect(apiResult.status).toBe(200);
    expect(apiResult.items).toEqual([]);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });
});

describe('[T1-demo · 离线演示模型 · 需 E2E_MODEL_MODE=demo RUNKO_DEFAULT_SUBAGENTS=1] 确定性子代理指令验收', () => {
  test('spawns a research subagent via demo command, opens drawer on demand, aggregates usage, and persists after reload', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const drawer = screen.getByTestId(TEST_IDS.subagentDrawer);

    await createLocalConversationViaUi(app, browser, screen, 'Demo 同步子代理验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      'spawn: research | 排查当前工作区文件清单并汇报精炼结论',
    );
    await expect
      .poll(() => cards.count(), { timeout: 60_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    await app.screenshot('01-demo-research-card');

    const liveSnapshots = await readSubagentCardSnapshots(browser);
    const firstLive = liveSnapshots[0];
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    await openSubagentDrawerForCard(screen, 0);
    const drawerAgentId =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerAgentId).textContent()) ?? '';
    const drawerStepsText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerSteps).textContent()) ?? '';
    await app.screenshot('02-demo-research-drawer');
    await closeSubagentDrawer(screen);

    await browser.reload();
    await expect(cards).toHaveCount(liveSnapshots.length, { timeout: 30_000 });
    await expect(drawer).toHaveCount(0);
    const reloadSnapshots = await readSubagentCardSnapshots(browser);

    await screen.getByTestId(TEST_IDS.turnStatsButton).last().tap();
    const subagentTokensNode = screen.getByTestId(TEST_IDS.turnStatsSubagentTokens);
    await subagentTokensNode.waitFor({ timeout: 15_000 });
    const subagentTokensText = (await subagentTokensNode.textContent()) ?? '';
    await app.screenshot('03-demo-research-reload-usage');

    expect(firstLive).toBeDefined();
    expect(firstLive?.name).toBe('research');
    expect(firstLive?.agentId.length ?? 0).toBeGreaterThan(0);
    expect(firstLive !== undefined && isCompletedCard(firstLive)).toBe(true);
    expect(drawerAgentId).toContain(firstLive?.agentId ?? '__missing__');
    expect(drawerStepsText.trim().length).toBeGreaterThan(0);
    expect(reloadSnapshots[0]?.agentId).toBe(firstLive?.agentId);
    expect(parsePositiveIntegerFromText(subagentTokensText)).toBeGreaterThan(0);
    expect(apiResult.status).toBe(200);
    expect(
      apiResult.items.some(
        (item) => item.childConversationId === firstLive?.agentId,
      ),
    ).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('spawns parallel research and reviewer subagents via demo command without cross-talk', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const progressGroup = screen.getByTestId(TEST_IDS.subagentProgressGroup);

    await createLocalConversationViaUi(app, browser, screen, 'Demo 并行扇出验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      'spawn-parallel: research: 排查目录结构 || reviewer: 审查边界条件',
    );
    await expect
      .poll(() => cards.count(), { timeout: 60_000 })
      .toBeGreaterThanOrEqual(2);
    const groupVisible = await progressGroup.isVisible().catch(() => false);
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    await app.screenshot('01-demo-parallel-completed');

    const snapshots = await readSubagentCardSnapshots(browser);
    const uniqueIds = uniqueNonEmptyIds(snapshots);
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    await openSubagentDrawerForCard(screen, 1);
    const secondDrawerId =
      (await screen
        .getByTestId(TEST_IDS.subagentDrawer)
        .getByTestId(TEST_IDS.subagentDrawerAgentId)
        .textContent()) ?? '';
    await app.screenshot('02-demo-parallel-second-drawer');

    expect(groupVisible).toBe(true);
    expect(snapshots.length).toBe(2);
    expect(uniqueIds.length).toBe(2);
    expect(snapshots.every(isCompletedCard)).toBe(true);
    expect(snapshots.every((item) => !isAwaitingParentCard(item))).toBe(true);
    expect(secondDrawerId).toContain(snapshots[1]?.agentId ?? '__missing__');
    expect(secondDrawerId).not.toContain(snapshots[0]?.agentId ?? '__missing__');
    expect(apiResult.status).toBe(200);
    expect(apiResult.items.length).toBe(2);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('reuses the same child conversation via msg-agent demo command', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);

    await createLocalConversationViaUi(app, browser, screen, 'Demo 续聊复用验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(browser, screen, 'spawn: research | 盘点工作区文件');
    await expect
      .poll(() => cards.count(), { timeout: 60_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });

    const beforeSnapshots = await readSubagentCardSnapshots(browser);
    const initialAgentId = beforeSnapshots[0]?.agentId ?? '';
    const beforeApi = await fetchSubagentsApi(browser, conversationId);

    await sendComposerMessage(
      browser,
      screen,
      `msg-agent: ${initialAgentId} | 补充核查边界情况`,
    );
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    await expect
      .poll(
        async () => {
          const snaps = await readSubagentCardSnapshots(browser);
          return snaps.length > 0 && snaps.every(isCompletedCard);
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    await app.screenshot('01-demo-msg-agent-reused');

    const afterSnapshots = await readSubagentCardSnapshots(browser);
    const afterIds = uniqueNonEmptyIds(afterSnapshots);
    const afterApi = await fetchSubagentsApi(browser, conversationId);

    expect(initialAgentId.length).toBeGreaterThan(0);
    expect(beforeApi.status).toBe(200);
    expect(afterApi.status).toBe(200);
    expect(afterApi.items).toHaveLength(beforeApi.items.length);
    expect(afterIds).toEqual([initialAgentId]);
    expect(afterSnapshots.every(isCompletedCard)).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('spawns async child, lists agents, waits with decoupled awaiting-subagent bar, and resumes', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const waitingSubagent = screen.getByTestId(TEST_IDS.waitingForSubagent);

    await createLocalConversationViaUi(app, browser, screen, 'Demo 异步等待解耦验收');
    const conversationId = extractConversationId(await browser.url());
    await startDomProbe(browser, {
      testIds: [TEST_IDS.waitingForYou],
      forbiddenTexts: ['在等你回复'],
    });

    await sendComposerMessage(
      browser,
      screen,
      `spawn-async: research | ${buildLongDemoTask('异步等待')}`,
    );
    await expect
      .poll(() => cards.count(), { timeout: 60_000 })
      .toBeGreaterThanOrEqual(1);
    const snapshots = await readSubagentCardSnapshots(browser);
    const agentId = snapshots[0]?.agentId ?? '';

    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    await sendComposerMessage(browser, screen, `wait-agents: ${agentId}`);
    await waitingSubagent.waitFor({ timeout: 30_000 });
    const waitingText = (await waitingSubagent.textContent()) ?? '';
    await app.screenshot('01-demo-awaiting-subagent-bar');

    await waitingSubagent.waitFor({ state: 'hidden', timeout: 120_000 });
    await waitForTurnIdle(screen, { timeoutMs: 120_000 });
    await sendComposerMessage(browser, screen, 'list-agents:');
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    const probeResult = await readAndStopDomProbe(browser);
    const apiResult = await fetchSubagentsApi(browser, conversationId);
    await app.screenshot('02-demo-resumed-after-wait');

    expect(agentId.length).toBeGreaterThan(0);
    expect(waitingText).toContain('等待子代理完成');
    expect(waitingText).not.toContain('在等你回复');
    expect(probeResult.matchedTestIds).toEqual([]);
    expect(probeResult.matchedTexts).toEqual([]);
    expect(apiResult.status).toBe(200);
    expect(
      apiResult.items.some((item) => item.childConversationId === agentId),
    ).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('stops an active async child via stop-agent demo command and persists stopped status', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);

    await createLocalConversationViaUi(app, browser, screen, 'Demo 停止子代理验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      `spawn-async: research | ${buildLongDemoTask('待停止任务')}`,
    );
    await expect
      .poll(
        async () => {
          const snapshots = await readSubagentCardSnapshots(browser);
          return snapshots.some(isRunningCard);
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const activeSnapshots = await readSubagentCardSnapshots(browser);
    const agentId = activeSnapshots[0]?.agentId ?? '';

    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    await sendComposerMessage(browser, screen, `stop-agent: ${agentId}`);
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    await app.screenshot('01-demo-after-stop-agent');

    await browser.reload();
    await expect(cards).toHaveCount(activeSnapshots.length, { timeout: 30_000 });
    const reloadedSnapshots = await readSubagentCardSnapshots(browser);
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    expect(agentId.length).toBeGreaterThan(0);
    expect(reloadedSnapshots.every(isStoppedCard)).toBe(true);
    expect(apiResult.status).toBe(200);
    expect(
      apiResult.items.some(
        (item) =>
          item.childConversationId === agentId &&
          (item.status === 'stopped' ||
            item.status === 'aborted' ||
            item.status === 'interrupted'),
      ),
    ).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('blocks nested spawn-agent under default maxDepth=1 in demo mode', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const drawer = screen.getByTestId(TEST_IDS.subagentDrawer);

    await createLocalConversationViaUi(app, browser, screen, 'Demo 嵌套深度上限验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      'spawn: research | spawn: research | 尝试套娃派生',
    );
    await expect
      .poll(() => cards.count(), { timeout: 60_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });

    await openSubagentDrawerForCard(screen, 0);
    const drawerStepsText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerSteps).textContent()) ?? '';
    await app.screenshot('01-demo-maxdepth-blocked');

    const apiResult = await fetchSubagentsApi(browser, conversationId);

    expect(apiResult.status).toBe(200);
    expect(apiResult.items.length).toBe(1);
    expect(apiResult.items.every((item) => item.depth <= 1)).toBe(true);
    expect(drawerStepsText).toMatch(/没有.*spawn-agent|无法执行/i);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('enforces maxConcurrent=4 when bursting 6 parallel spawns in demo mode', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, 'Demo 并发上限护栏验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      'spawn-parallel: research: 任务1 || research: 任务2 || research: 任务3 || research: 任务4 || research: 任务5 || research: 任务6',
    );
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    const apiResult = await fetchSubagentsApi(browser, conversationId);
    const runningCount = apiResult.items.filter(
      (item) => item.status === 'running',
    ).length;
    await app.screenshot('01-demo-maxconcurrent-guarded');

    expect(apiResult.status).toBe(200);
    expect(runningCount).toBeLessThanOrEqual(4);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });
});

describe('[T1 · 核心交互 · 适用 Ollama qwen3:30b] 隔离排查、并行扇出、续聊、级联停止、压缩与回放', () => {
  test('delegates read-only exploration to research subagent, opens child drawer on demand, and keeps card after reload', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const drawer = screen.getByTestId(TEST_IDS.subagentDrawer);

    await createLocalConversationViaUi(app, browser, screen, '只读探路子代理验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请派一个只读 research 子代理在当前工作区全面排查文件目录与关键内容，只把精炼结论汇报给我。',
    );
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    await app.screenshot('01-research-card-collapsed');

    const liveSnapshots = await readSubagentCardSnapshots(browser);
    const firstLive = liveSnapshots[0];
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    // 点击卡片按需展开子账本抽屉，查看子会话自身步骤。
    await openSubagentDrawerForCard(screen, 0);
    const drawerAgentId =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerAgentId).textContent()) ?? '';
    const drawerStepsText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerSteps).textContent()) ?? '';
    await app.screenshot('02-research-drawer-open');
    await closeSubagentDrawer(screen);

    // 刷新后引用卡片仍完整保留，且点开仍能回放子会话步骤。
    await browser.reload();
    await expect(cards).toHaveCount(liveSnapshots.length, { timeout: 30_000 });
    const reloadSnapshots = await readSubagentCardSnapshots(browser);
    await openSubagentDrawerForCard(screen, 0);
    const reloadDrawerStepsText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerSteps).textContent()) ?? '';
    await app.screenshot('03-research-reload-replayed');

    expect(firstLive).toBeDefined();
    expect(firstLive?.name).toBe('research');
    expect(firstLive?.agentId.length ?? 0).toBeGreaterThan(0);
    expect(firstLive?.summaryText.length ?? 0).toBeGreaterThan(0);
    expect(firstLive !== undefined && isCompletedCard(firstLive)).toBe(true);
    expect(drawerAgentId).toContain(firstLive?.agentId ?? '__missing__');
    expect(drawerStepsText.trim().length).toBeGreaterThan(0);
    expect(reloadSnapshots[0]?.agentId).toBe(firstLive?.agentId);
    expect(reloadSnapshots[0]?.summaryText).toBe(firstLive?.summaryText);
    expect(reloadDrawerStepsText.trim().length).toBeGreaterThan(0);
    expect(apiResult.status).toBe(200);
    expect(
      apiResult.items.some(
        (item) => item.childConversationId === firstLive?.agentId,
      ),
    ).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('renders parallel read-only subagent cards independently without cross-talk and summarizes completion', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const progressGroup = screen.getByTestId(TEST_IDS.subagentProgressGroup);

    await createLocalConversationViaUi(app, browser, screen, '并行只读扇出验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请同时并行派发 2 个只读 research 子代理：一个排查目录结构与文件清单，另一个排查当前工作区文本内容与异常线索，等全部完成后再汇总答复。',
    );
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(2);
    const groupVisible = await progressGroup.isVisible().catch(() => false);
    await app.screenshot('01-parallel-running');

    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const snapshots = await readSubagentCardSnapshots(browser);
    const uniqueIds = uniqueNonEmptyIds(snapshots);
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    // 列表变异/独立性：验证第 2 张卡片可独立展开查看自身 ID，与第 1 张互不串台。
    await openSubagentDrawerForCard(screen, 1);
    const secondDrawerId =
      (await screen
        .getByTestId(TEST_IDS.subagentDrawer)
        .getByTestId(TEST_IDS.subagentDrawerAgentId)
        .textContent()) ?? '';
    await app.screenshot('02-parallel-second-drawer');

    expect(groupVisible).toBe(true);
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    expect(uniqueIds.length).toBeGreaterThanOrEqual(2);
    expect(snapshots.every(isCompletedCard)).toBe(true);
    expect(secondDrawerId).toContain(snapshots[1]?.agentId ?? '__missing__');
    expect(secondDrawerId).not.toContain(snapshots[0]?.agentId ?? '__missing__');
    expect(apiResult.status).toBe(200);
    expect(apiResult.items.length).toBeGreaterThanOrEqual(2);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('reuses the same child conversation via message-agent on follow-up request', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);

    await createLocalConversationViaUi(app, browser, screen, '子代理续聊复用验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请派一个只读 research 子代理盘点当前工作区有哪些文件并给出简短结论。',
    );
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });

    const beforeSnapshots = await readSubagentCardSnapshots(browser);
    const initialAgentId = beforeSnapshots[0]?.agentId ?? '';
    const beforeApi = await fetchSubagentsApi(browser, conversationId);
    await app.screenshot('01-before-followup');

    await sendComposerMessage(
      browser,
      screen,
      '请顺着刚才那个子代理继续核查是否存在隐藏文件或边界情况，不要重新派发新子代理。',
    );
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    await expect
      .poll(
        async () => {
          const snaps = await readSubagentCardSnapshots(browser);
          return snaps.length > 0 && snaps.every(isCompletedCard);
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    await app.screenshot('02-after-followup');

    const afterSnapshots = await readSubagentCardSnapshots(browser);
    const afterIds = uniqueNonEmptyIds(afterSnapshots);
    const afterApi = await fetchSubagentsApi(browser, conversationId);

    expect(initialAgentId.length).toBeGreaterThan(0);
    expect(beforeApi.status).toBe(200);
    expect(afterApi.status).toBe(200);
    expect(afterApi.items).toHaveLength(beforeApi.items.length);
    expect(afterIds).toEqual([initialAgentId]);
    expect(
      afterSnapshots.every((item) => item.agentId === initialAgentId),
    ).toBe(true);
    expect(afterSnapshots.every(isCompletedCard)).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('cascade-aborts active child subagents when the user stops the parent turn', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '父停止级联停止验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请派一个只读 research 子代理执行多步深入排查（逐项检查并生成详细报告），等子代理完成再答复。',
    );
    await expect
      .poll(
        async () => {
          const snapshots = await readSubagentCardSnapshots(browser);
          return snapshots.some(isRunningCard);
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    await app.screenshot('01-active-before-stop');

    await screen.getByRole('button', '停止本轮').tap();
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    const stoppedSnapshots = await readSubagentCardSnapshots(browser);
    await app.screenshot('02-after-cascade-stop');

    await browser.reload();
    await expect(screen.getByTestId(TEST_IDS.subagentCard)).toHaveCount(
      stoppedSnapshots.length,
      { timeout: 30_000 },
    );
    const reloadedSnapshots = await readSubagentCardSnapshots(browser);
    const apiResult = await fetchSubagentsApi(browser, conversationId);

    expect(stoppedSnapshots.length).toBeGreaterThanOrEqual(1);
    expect(stoppedSnapshots.every((item) => !isRunningCard(item))).toBe(true);
    expect(stoppedSnapshots.every(isStoppedCard)).toBe(true);
    expect(reloadedSnapshots.every(isStoppedCard)).toBe(true);
    expect(apiResult.status).toBe(200);
    expect(apiResult.items.length).toBeGreaterThanOrEqual(1);
    expect(
      apiResult.items.every(
        (item) =>
          item.status === 'stopped' ||
          item.status === 'aborted' ||
          item.status === 'interrupted',
      ),
    ).toBe(true);
    await expect(screen.getByTestId(TEST_IDS.turnStoppedBar)).toBeVisible();
    const alertTestIds = await browser.evaluate(() =>
      Array.from(document.querySelectorAll('[role="alert"]')).map((node) =>
        node.getAttribute('data-testid'),
      ),
    );
    expect(alertTestIds.every((id) => id === TEST_IDS.turnStoppedBar)).toBe(true);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('preserves subagent awareness after /compact and lists subagents via public API without polling', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const compactionCards = screen.getByTestId(TEST_IDS.compactionCard);

    await createLocalConversationViaUi(app, browser, screen, '压缩后不失忆验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请派一个只读 research 子代理在后台排查工作区并保持运行，方便我稍后追问它的进度。',
    );
    await expect
      .poll(() => cards.count(), { timeout: 120_000 })
      .toBeGreaterThanOrEqual(1);

    const beforeSnapshots = await readSubagentCardSnapshots(browser);
    const targetAgentId = beforeSnapshots[0]?.agentId ?? '';

    await sendComposerMessage(browser, screen, '/compact');
    await expect
      .poll(() => compactionCards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    await app.screenshot('01-compacted-with-subagent');

    // 界面总览清单走公开接口读取，不占用父模型额外调用。
    const apiResult = await fetchSubagentsApi(browser, conversationId);
    await screen.getByTestId(TEST_IDS.subagentListTrigger).tap();
    await screen.getByTestId(TEST_IDS.subagentListPanel).waitFor({ timeout: 15_000 });
    const listItemCount = await screen.getByTestId(TEST_IDS.subagentListItem).count();
    const listPanel = screen.getByTestId(TEST_IDS.subagentListPanel);
    await listPanel.getByRole('button', 'Close').tap();
    await listPanel.waitFor({ state: 'hidden', timeout: 10_000 });

    await sendComposerMessage(
      browser,
      screen,
      '刚才那个子代理的 agentId 和当前状态是什么？请直接告诉我，不要重新派发。',
    );
    await waitForTurnIdle(screen, { timeoutMs: 120_000 });
    const lastAssistantReply = await readLastAssistantText(screen);
    await app.screenshot('02-recalled-after-compact');

    expect(targetAgentId.length).toBeGreaterThan(0);
    expect(apiResult.status).toBe(200);
    expect(
      apiResult.items.some(
        (item) => item.childConversationId === targetAgentId,
      ),
    ).toBe(true);
    expect(listItemCount).toBeGreaterThanOrEqual(1);
    expect(lastAssistantReply).toContain(targetAgentId);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('replays lightweight reference card and aggregates child token usage into parent stats after reload', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const drawer = screen.getByTestId(TEST_IDS.subagentDrawer);

    await createLocalConversationViaUi(app, browser, screen, '刷新回放与用量归集验收');

    await sendComposerMessage(
      browser,
      screen,
      '请派一个只读 research 子代理检查当前工作区并汇报精炼结论。',
    );
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });

    await browser.reload();
    await expect(cards).toHaveCount(1, { timeout: 30_000 });

    // 刷新后主时间线保持折叠引用形态，不内联展开子账本步骤。
    await expect(drawer).toHaveCount(0);
    await openSubagentDrawerForCard(screen, 0);
    const replayedStepsText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerSteps).textContent()) ?? '';
    await closeSubagentDrawer(screen);

    await screen.getByTestId(TEST_IDS.turnStatsButton).last().tap();
    const subagentTokensNode = screen.getByTestId(TEST_IDS.turnStatsSubagentTokens);
    await subagentTokensNode.waitFor({ timeout: 15_000 });
    const subagentTokensText = (await subagentTokensNode.textContent()) ?? '';
    await app.screenshot('01-reload-usage-aggregated');

    expect(replayedStepsText.trim().length).toBeGreaterThan(0);
    expect(parsePositiveIntegerFromText(subagentTokensText)).toBeGreaterThan(0);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });
});

describe('[T2 · 策略与护栏 · 需对应子代理策略/审批/内存窗口配置] 隔离 diff、等待解耦、审批冒泡、严格拒绝与上限护栏', () => {
  test('isolates concurrent overlay coding subagents and exposes independent diff previews before merge', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const cards = screen.getByTestId(TEST_IDS.subagentCard);
    const drawer = screen.getByTestId(TEST_IDS.subagentDrawer);

    await createLocalConversationViaUi(app, browser, screen, 'Overlay 写入隔离与 diff 验收');

    await sendComposerMessage(
      browser,
      screen,
      '请派两个 overlay 编码子代理分别修改不同文件：第一个创建 alpha.txt 写入 ALPHA-OK，第二个创建 beta.txt 写入 BETA-OK；审查 diff 前先不要合并回工作目录。',
    );
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(2);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });

    // 先检查第 2 张卡片，再检查第 1 张卡片，验证各自 diff 预览互不污染。
    await openSubagentDrawerForCard(screen, 1);
    const secondDiffText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerDiff).textContent()) ?? '';
    await app.screenshot('01-overlay-second-diff');
    await closeSubagentDrawer(screen);

    await openSubagentDrawerForCard(screen, 0);
    const firstDiffText =
      (await drawer.getByTestId(TEST_IDS.subagentDrawerDiff).textContent()) ?? '';
    await app.screenshot('02-overlay-first-diff');

    expect(firstDiffText).toContain('alpha.txt');
    expect(firstDiffText).not.toContain('beta.txt');
    expect(secondDiffText).toContain('beta.txt');
    expect(secondDiffText).not.toContain('alpha.txt');
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('displays awaiting-subagent status bar instead of awaiting-human and resumes automatically on completion', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const waitingSubagent = screen.getByTestId(TEST_IDS.waitingForSubagent);

    await createLocalConversationViaUi(app, browser, screen, '等待子代理状态解耦验收');
    await startDomProbe(browser, {
      testIds: [TEST_IDS.waitingForYou],
      forbiddenTexts: ['在等你回复'],
    });

    await sendComposerMessage(
      browser,
      screen,
      '请派一个后台子代理执行较长排查任务，并调用 wait-agent 等待它完成后再输出最终答复。',
    );
    await waitingSubagent.waitFor({ timeout: 120_000 });
    const waitingText = (await waitingSubagent.textContent()) ?? '';
    await app.screenshot('01-awaiting-subagent-bar');

    await waitingSubagent.waitFor({ state: 'hidden', timeout: 180_000 });
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const probeResult = await readAndStopDomProbe(browser);
    await app.screenshot('02-resumed-after-subagent');

    expect(waitingText).toContain('等待子代理完成');
    expect(waitingText).not.toContain('在等你回复');
    expect(probeResult.matchedTestIds).toEqual([]);
    expect(probeResult.matchedTexts).toEqual([]);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('bubbles approval card to parent timeline and resumes after in-place allow', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const approvalCard = screen.getByTestId(TEST_IDS.subagentApprovalCard);

    await createLocalConversationViaUi(app, browser, screen, '审批冒泡原地允许验收');

    await sendComposerMessage(
      browser,
      screen,
      '请派一个前台 bubble 策略的 coder 子代理执行命令 rm -rf dist 并直接用文字汇报结果，不要调用 ask-user。',
    );
    await approvalCard.waitFor({ timeout: 120_000 });
    await app.screenshot('01-bubbled-approval-card');

    await approvalCard.getByRole('button', '允许').tap();
    await approvalCard.waitFor({ state: 'hidden', timeout: 30_000 });
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const snapshots = await readSubagentCardSnapshots(browser);
    await app.screenshot('02-after-bubble-allow');

    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(snapshots.every(isCompletedCard)).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('bubbles approval card to parent timeline and completes gracefully after in-place deny', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const approvalCard = screen.getByTestId(TEST_IDS.subagentApprovalCard);

    await createLocalConversationViaUi(app, browser, screen, '审批冒泡原地拒绝验收');

    await sendComposerMessage(
      browser,
      screen,
      '请派一个前台 bubble 策略的 coder 子代理直接通过 bash 执行命令 rm -rf dist；如果被拒绝请直接用文字汇报原因并安全收尾，不要调用 ask-user。',
    );
    await approvalCard.waitFor({ timeout: 120_000 });
    await app.screenshot('01-bubbled-approval-before-deny');

    await approvalCard.getByRole('button', '拒绝').tap();
    await approvalCard.waitFor({ state: 'hidden', timeout: 30_000 });
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const lastAssistantReply = await readLastAssistantText(screen);
    const snapshots = await readSubagentCardSnapshots(browser);
    await app.screenshot('02-after-bubble-deny');

    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(snapshots.every((item) => !isRunningCard(item))).toBe(true);
    expect(lastAssistantReply).toMatch(/拒绝|未执行|不允许|denied/i);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('inherits parent conversation grant without popping a duplicate approval card in bubble subagent', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '审批冒泡继承会话级授权验收');

    // 第 1 轮：在父会话授出「会话内都允许」授权。
    await sendComposerMessage(
      browser,
      screen,
      '请先在当前父会话中直接通过 bash 执行命令 rm -rf ./tmp-subagent-grant-check（不要先检查目录是否存在）并汇报结果，不要派发子代理。',
    );
    const parentGrantButton = screen.getByRole('button', '会话内都允许');
    await parentGrantButton.waitFor({ timeout: 60_000 });
    await parentGrantButton.tap();
    await waitForTurnIdle(screen, { timeoutMs: 120_000 });
    await app.screenshot('01-parent-grant-approved');

    // 第 2 轮：bubble 子代理执行同一命令段，应只读继承父授权而不再重复弹审批卡。
    await startDomProbe(browser, {
      testIds: [TEST_IDS.subagentApprovalCard],
      forbiddenTexts: [],
    });
    await sendComposerMessage(
      browser,
      screen,
      '请派一个 bubble 策略的 coder 子代理直接通过 bash 执行命令 rm -rf ./tmp-subagent-grant-check（不要先检查目录是否存在）并直接用文字汇报结果，不要调用 ask-user。',
    );
    await expect
      .poll(() => screen.getByTestId(TEST_IDS.subagentCard).count(), {
        timeout: 120_000,
      })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const probeResult = await readAndStopDomProbe(browser);
    const snapshots = await readSubagentCardSnapshots(browser);
    await app.screenshot('02-child-reused-parent-grant');

    expect(probeResult.matchedTestIds).toEqual([]);
    expect(snapshots.every(isCompletedCard)).toBe(true);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('auto-denies risky commands in background subagent without blocking on approval cards', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '后台严格拒绝不卡死验收');
    await startDomProbe(browser, {
      testIds: [TEST_IDS.subagentApprovalCard, TEST_IDS.waitingForYou],
      forbiddenTexts: ['在等你回复'],
    });

    await sendComposerMessage(
      browser,
      screen,
      '请派一个 hitl 为 auto-deny 的后台 worker 子代理直接通过 bash 执行命令 rm -rf dist；如果被自动拒绝，请让子代理改用安全方式完成并汇报给你，然后你直接用文字汇总拒绝原因与需要我确认的事项，不要调用 ask-user。',
    );
    await expect
      .poll(() => screen.getByTestId(TEST_IDS.subagentCard).count(), {
        timeout: 120_000,
      })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const probeResult = await readAndStopDomProbe(browser);
    const snapshots = await readSubagentCardSnapshots(browser);
    const lastAssistantReply = await readLastAssistantText(screen);
    await app.screenshot('01-auto-deny-completed');

    expect(probeResult.matchedTestIds).toEqual([]);
    expect(probeResult.matchedTexts).toEqual([]);
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(snapshots.every((item) => !isRunningCard(item))).toBe(true);
    expect(lastAssistantReply).toMatch(/拒绝|无法执行|不允许|auto-deny|确认/i);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('enforces maxDepth=1 so a child subagent cannot spawn nested grandchildren', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '嵌套深度上限验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请派一个子代理，并明确要求该子代理再调用 spawn-agent 派生它的子代理来完成任务；如果无法继续派生，请如实汇报原因。',
    );
    await expect
      .poll(() => screen.getByTestId(TEST_IDS.subagentCard).count(), {
        timeout: 120_000,
      })
      .toBeGreaterThanOrEqual(1);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const apiResult = await fetchSubagentsApi(browser, conversationId);
    const lastAssistantReply = await readLastAssistantText(screen);
    await app.screenshot('01-maxdepth-guarded');

    expect(apiResult.status).toBe(200);
    expect(apiResult.items.length).toBe(1);
    expect(apiResult.items.every((item) => item.depth <= 1)).toBe(true);
    expect(lastAssistantReply).toMatch(/无法|没有|不允许|深度|maxDepth|spawn-agent/i);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('enforces maxConcurrent limit with actionable refusal when spawning too many subagents', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '并发上限护栏验收');
    const conversationId = extractConversationId(await browser.url());

    await sendComposerMessage(
      browser,
      screen,
      '请一次性同时并行派发 6 个只读 research 子代理分别执行独立排查任务（超过默认并发上限 4），如被拒绝请把提示告诉我。',
    );
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const apiResult = await fetchSubagentsApi(browser, conversationId);
    const runningCount = apiResult.items.filter(
      (item) => item.status === 'running',
    ).length;
    const lastAssistantReply = await readLastAssistantText(screen);
    await app.screenshot('01-maxconcurrent-guarded');

    expect(apiResult.status).toBe(200);
    expect(runningCount).toBeLessThanOrEqual(4);
    expect(lastAssistantReply).toMatch(/上限|并发|拒绝|稍后|等待|maxConcurrent/i);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });
});
