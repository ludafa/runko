import {
  test as base,
  type WebApp,
  type Browser,
} from '@e2e-dev/web';
import { expect, type Screen } from 'e2e';

export interface AuthedUser {
  readonly runId: string;
  readonly name: string;
  readonly email: string;
  readonly password: string;
  getPageErrors: () => Promise<string[]>;
}

const PAGE_ERRORS_KEY = '__runkoE2ePageErrors';

function readPageErrorsInPage(key: string): string[] {
  const value: unknown = Reflect.get(globalThis, key);
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

export const test = base.extend<{ authedUser: AuthedUser }>({
  authedUser: async ({ app, browser }, use) => {
    const runId = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
    const name = `E2E User ${runId}`;
    const email = `e2e-${runId}@example.com`;
    const password = `E2ePass!${runId}`;

    await browser.addInitScript((key: string) => {
      const errors: string[] = [];
      Reflect.set(globalThis, key, errors);
      globalThis.addEventListener('error', (event) => {
        errors.push(
          event.message || 'Unhandled error event',
        );
      });
      globalThis.addEventListener('unhandledrejection', (event) => {
        const reason: unknown = event.reason;
        if (reason instanceof Error) {
          errors.push(reason.message);
        } else {
          errors.push(String(reason));
        }
      });
    }, PAGE_ERRORS_KEY);

    await app.open('/login');
    const signUpStatus = await browser.evaluate(
      async (payload: { name: string; email: string; password: string }) => {
        const response = await fetch('/api/auth/sign-up/email', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return response.status;
      },
      { name, email, password },
    );
    if (signUpStatus < 200 || signUpStatus >= 300) {
      throw new Error(`E2E sign-up failed: HTTP ${String(signUpStatus)}`);
    }

    const getPageErrors = async (): Promise<string[]> =>
      browser.evaluate(readPageErrorsInPage, PAGE_ERRORS_KEY);

    await use({
      runId,
      name,
      email,
      password,
      getPageErrors,
    });
  },
});

export async function createLocalConversationViaUi(
  app: WebApp,
  browser: Browser,
  screen: Screen,
  title: string,
): Promise<void> {
  await app.open('/chat');
  await screen.getByRole('button', '新建会话').tap();
  await screen.getByLabel('标题').fill(title);
  await screen.getByRole('button', '建会话并开分支').tap();
  await browser.waitForURL(/\/chat\/.+/, { timeout: 20_000 });
  await screen.getByRole('textbox', '消息输入框').waitFor({ timeout: 20_000 });
}

export async function sendComposerMessage(
  browser: Browser,
  screen: Screen,
  text: string,
): Promise<void> {
  const textbox = screen.getByRole('textbox', '消息输入框');
  await textbox.waitFor({ timeout: 20_000 });
  await textbox.fill(text);

  const sendButton = screen.getByRole('button', '发送');
  const enabledAfterFill = await sendButton.isEnabled().catch(() => false);
  if (!enabledAfterFill) {
    await textbox.tap();
    await browser.keyboard.type(text);
  }

  await expect(sendButton).toBeEnabled({ timeout: 10_000 });
  await sendButton.tap();
}

export async function waitForTurnIdle(
  screen: Screen,
  opts?: { waitForStreamingStart?: boolean; timeoutMs?: number },
): Promise<void> {
  const timeoutMs = opts?.timeoutMs ?? 150_000;
  const stopButton = screen.getByRole('button', '停止本轮');
  if (opts?.waitForStreamingStart === true) {
    await stopButton.waitFor({ timeout: 15_000 });
  }
  await screen
    .getByTestId('awaiting-first-event')
    .waitFor({ state: 'hidden', timeout: timeoutMs });
  await screen
    .getByTestId('compaction-status')
    .waitFor({ state: 'hidden', timeout: timeoutMs });
  await stopButton.waitFor({ state: 'hidden', timeout: timeoutMs });
  await screen.getByRole('button', '发送').waitFor({ timeout: timeoutMs });
}

export { expect };
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
