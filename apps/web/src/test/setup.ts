import '@testing-library/jest-dom/vitest';

import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}
globalThis.__UI_SDK_STRICT__ = true;

// `@testing-library/react`'s own auto-cleanup only self-registers against a
// *global* `afterEach` (checked at import time) — this project's tests
// import `afterEach` from `vitest` explicitly rather than enabling
// `test.globals`, so it never fires on its own; without this, every test in
// a file accumulates previous tests' rendered DOM trees, breaking any query
// that expects a single match.
afterEach(() => {
  cleanup();
});

// jsdom has no layout engine, so it doesn't implement `ResizeObserver` at all
// (not even a no-op) — `use-stick-to-bottom` (chat/components/conversation.tsx)
// needs one to observe the scroll container. A no-op stub is all tests need:
// nothing in this suite asserts on actual scroll-position behavior.
class NoopResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

globalThis.ResizeObserver ??= NoopResizeObserver;

// 同理，jsdom 没有 `matchMedia`（它属于 CSSOM View，jsdom 未实现）。`Sidebar`
// 的 `useIsMobile`（hooks/use-mobile.ts）用它订阅断点，缺了它整个 ChatLayout
// 一挂载就抛。这个 stub 恒答「不匹配」= 桌面档，正是这套用例要断言的那一档
// （移动端侧栏走 Sheet，是另一条分支，本套件不覆盖）。
globalThis.matchMedia ??= (query: string): MediaQueryList => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
});

// ui-sdk 与 ScrollArea / 弹窗需要 Popover API、Web Animations API 及布局探测接口；
// jsdom 部分缺失或仅提供空壳，这里直接赋值兜底，并让未隐藏的 `[popover]` 可见。
HTMLElement.prototype.showPopover = function () {};
HTMLElement.prototype.hidePopover = function () {};
Element.prototype.getAnimations = () => [];
Element.prototype.scrollIntoView = function () {};
Element.prototype.checkVisibility = () => true;
Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
document.elementFromPoint = () => null;
document.elementsFromPoint = () => [];
document.head.append(
  Object.assign(document.createElement('style'), {
    textContent: '[popover]:not([hidden]) { display: block !important }',
  }),
);

// 同理，ProseMirror（[composer](../../../../docs/terms.md) 输入区的底层，经 tiptap
// ——docs/ingress/tech/composer-skill-mention.md §2.4）需要几个 CSSOM View 的方法来做光标
// 与选区的坐标换算。jsdom 没有布局引擎，Range 上的这几个方法缺失；返回零尺寸即可。
const emptyRect: DOMRect = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  toJSON: () => ({}),
};

Range.prototype.getClientRects ??= () =>
  Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => emptyRect;
