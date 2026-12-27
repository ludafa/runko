import base from '../eslint.config.base.js';

// 黑盒 E2E 门禁（.agents/rules/testing-and-e2e.md）：
// 1. 继承全仓基线（curly 强制花括号）；
// 2. 禁止导入业务源码或内部工作区包；
// 3. 禁止无理由 skip / only 与裸 waitForTimeout。
export default [
  ...base,
  {
    files: ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/apps/*/src/**',
                '**/packages/*/src/**',
                '../apps/**',
                '../packages/**',
                '@runko/*',
                '@runko-chat/*',
              ],
              message:
                '黑盒 E2E 禁止导入业务源码或内部 workspace 包，请只通过浏览器界面与公开 HTTP 接口交互。',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(test|describe)$/][callee.property.name='skip']",
          message: '禁止使用 test.skip / describe.skip 跳过用例凑绿。',
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(test|describe)$/][callee.property.name='only']",
          message: '禁止提交 test.only / describe.only。',
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='waitForTimeout']",
          message: '禁止使用裸 waitForTimeout 盲等，请用 waitFor 或 expect.poll。',
        },
      ],
    },
  },
];
