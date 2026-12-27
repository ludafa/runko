import {
  createLocalConversationViaUi,
  describe,
  expect,
  sendComposerMessage,
  test,
  waitForTurnIdle,
} from './fixtures.ts';

/**
 * 构造一份结构化的中文工程上线规格（约 8,000+ 估算 token），用于在
 * `E2E_CONTEXT_WINDOW=36000`（`triggerTokens=3,616`，`maxTail=7,773`）下自然越过
 * 保留尾巴预算并触发真实自动压缩。
 */
function buildLargeReleaseSpec(): string {
  const baseModules = [
    '用户认证与会话刷新网关',
    '多租户限流与熔断策略中心',
    '账本追加写入与序号一致性校验',
    '直播流断线续传与帧序回放',
    '本地内存工作区快照持久化',
    '斜杠命令分发与上下文水合管线',
    '结构化摘要模板与保留尾巴切分',
    '突发溢出兜底回滚与单步重试',
    '可观测性指标上报与脱敏日志',
    '部署前健康检查与优雅关闭流程',
    '前端折叠分隔卡片与历史完整回放',
    '跨刷新状态恢复与异常错误提示',
  ];
  const phases = ['预发布演练', '灰度放量', '全量核验'];
  const modules = phases.flatMap((phase) =>
    baseModules.map((name) => `${phase} · ${name}`),
  );

  const sections = modules.map((name, index) => {
    const num = String(index + 1);
    return [
      `### ${num}. ${name}`,
      `- 验收目标：确保 ${name} 在高并发请求与异常网络抖动场景下保持数据零损坏、状态可追踪、重试幂等无副作用，且所有对外接口错误码均包含清晰中文说明与可行动排查建议。`,
      `- 边界核查：验证空输入、超大载荷、超时取消、并发重复提交、客户端断线重连以及服务优雅重启六类边界条件，禁止吞掉异常或返回含糊默认值，必要时记录结构化警告供人工回溯。`,
      `- 性能基线：关注热路径上的序列化体积、重复查询次数与内存峰值变化，确保在连续多轮长对话下不出现明显延迟退化、无效重复计算或无界缓存增长，所有临时状态在轮次收尾时完成清理。`,
      `- 回滚预案：如果上线后检测到连续失败率升高、响应耗时异常偏离或账本状态不一致，应能够通过开关安全降级并保留完整历史记录，便于定位根因与复现现场，不丢失任何用户操作痕迹。`,
    ].join('\n');
  });

  return [
    '请阅读下面这份上线核查规格，结合上一轮约定的三项关键参数，给出 3 条最关键的上线检查要点（用中文简短回答，不需要调用任何工具）：',
    '',
    ...sections,
  ].join('\n');
}

describe('上下文压缩（compaction）全链路黑盒验收', () => {
  test('triggers auto-compaction, manual /compact continue/stop, and persists across reload with qwen3:30b', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    const turn1Prompt =
      '请记住本项目的三项关键参数：代号 PROJECT-ORION，监听端口 4390，限流阈值 250 req/s。请用不超过两句中文确认收到，不需要调用任何工具。';
    const turn2Prompt = buildLargeReleaseSpec();
    const compactContinuePrompt =
      '/compact 请保留 PROJECT-ORION 代号、4390 端口和 250 req/s 限流配置，然后用一句话复述这三项关键参数，不需要调用工具';

    const cards = screen.getByTestId('compaction-card');
    const turnStats = screen.getByTestId('turn-stats-button');
    const reasoningButtons = screen.getByRole('button', /思考了|思考过程/);

    await createLocalConversationViaUi(
      app,
      browser,
      screen,
      'Qwen3 上下文压缩验收',
    );

    // 1. 短对话轮：正常完成，不应误触发自动压缩，且应经 openai-compatible 收到真实推理块。
    await sendComposerMessage(browser, screen, turn1Prompt);
    await waitForTurnIdle(screen, {
      waitForStreamingStart: true,
      timeoutMs: 120_000,
    });
    const cardsAfterTurn1 = await cards.count();
    const reasoningCountAfterTurn1 = await reasoningButtons.count();
    await app.screenshot('01-turn1-normal');

    // 2. 长规格轮：跨越自动压缩阈值与保留尾巴预算，触发真实自动压缩并展开查看 qwen3:30b 摘要。
    await sendComposerMessage(browser, screen, turn2Prompt);
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(1);
    await expect
      .poll(() => turnStats.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(2);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    const autoBeforeTurn2Live = await browser.evaluate(() => {
      const card = document.querySelector('[data-testid="compaction-card"]');
      const stats = document.querySelectorAll('[data-testid="turn-stats-button"]');
      const turn2Stat = stats.item(1);
      if (card === null || turn2Stat === null) {
        return false;
      }
      return (
        (card.compareDocumentPosition(turn2Stat) &
          Node.DOCUMENT_POSITION_FOLLOWING) !==
        0
      );
    });
    await cards.nth(0).getByRole('button').tap();
    const autoCardTextAfterTurn2 = (await cards.nth(0).textContent()) ?? '';
    await app.screenshot('02-auto-compaction-expanded');

    // 3. /compact <指令>（压完即续）：在有非检查点消息可压的前提下追加第 2 张卡片，并自动续跑下一轮。
    await sendComposerMessage(browser, screen, compactContinuePrompt);
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(() => turnStats.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(3);
    await waitForTurnIdle(screen, { timeoutMs: 180_000 });
    await cards.nth(1).getByRole('button').tap();
    const continueCardText = (await cards.nth(1).textContent()) ?? '';
    await app.screenshot('03-manual-compact-continue');

    // 4. 裸 /compact（压完即停）：压缩续跑轮产出，追加第 3 张卡片且不触发额外回复轮。
    await sendComposerMessage(browser, screen, '/compact');
    await expect
      .poll(() => cards.count(), { timeout: 180_000 })
      .toBeGreaterThanOrEqual(3);
    await waitForTurnIdle(screen, { timeoutMs: 60_000 });
    const statsAfterBareCompact = await turnStats.count();
    await app.screenshot('04-manual-compact-stop');

    // 5. 刷新持久化：完整历史与 3 张压缩卡片原样保留且可展开查看，顺序与直播一致。
    await browser.reload();
    await expect(cards).toHaveCount(3, { timeout: 30_000 });
    const autoBeforeTurn2Reload = await browser.evaluate(() => {
      const card = document.querySelector('[data-testid="compaction-card"]');
      const stats = document.querySelectorAll('[data-testid="turn-stats-button"]');
      const turn2Stat = stats.item(1);
      if (card === null || turn2Stat === null) {
        return false;
      }
      return (
        (card.compareDocumentPosition(turn2Stat) &
          Node.DOCUMENT_POSITION_FOLLOWING) !==
        0
      );
    });
    await cards.nth(0).getByRole('button').tap();
    const persistedAutoCardText = (await cards.nth(0).textContent()) ?? '';
    const pageBodyText = await browser.evaluate(
      () => document.body.innerText ?? '',
    );
    await app.screenshot('05-reload-persisted');

    // 集中断言。
    expect(cardsAfterTurn1).toBe(0);
    expect(reasoningCountAfterTurn1).toBeGreaterThanOrEqual(1);
    expect(autoBeforeTurn2Live).toBe(true);
    expect(autoBeforeTurn2Reload).toBe(true);
    expect(statsAfterBareCompact).toBe(3);
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText('已自动压缩上下文');
    await expect(cards.nth(1)).toContainText('已手动压缩上下文');
    await expect(cards.nth(2)).toContainText('已手动压缩上下文');
    expect(autoCardTextAfterTurn2.length).toBeGreaterThan(40);
    expect(persistedAutoCardText.length).toBeGreaterThan(40);
    expect(continueCardText).toContain('压缩指令：');
    expect(pageBodyText).toContain('PROJECT-ORION');
    expect(pageBodyText).toContain('4390');
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });

  test('shows friendly notice and writes no checkpoint when running /compact in an empty conversation', async ({
    app,
    authedUser,
    browser,
    screen,
  }) => {
    await createLocalConversationViaUi(app, browser, screen, '空会话压缩提示');

    await sendComposerMessage(browser, screen, '/compact');
    const notice = screen.getByTestId('compaction-notice');
    await notice.waitFor({ timeout: 20_000 });
    await app.screenshot('01-empty-compact-notice');

    await expect(notice).toContainText('暂无可压缩的对话');
    await expect(screen.getByTestId('compaction-card')).toHaveCount(0);
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await authedUser.getPageErrors()).toEqual([]);
  });
});
