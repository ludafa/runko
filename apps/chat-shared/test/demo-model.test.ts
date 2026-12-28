import { describe, expect, it } from 'vitest';

import { parseSubagentDemoCommand } from '../src/agent/demo-model.js';

describe('parseSubagentDemoCommand', () => {
  it('parses synchronous spawn:', () => {
    expect(
      parseSubagentDemoCommand('spawn: research | check auth flow'),
    ).toEqual([
      {
        toolName: 'spawn-agent',
        input: { agent: 'research', prompt: 'check auth flow' },
      },
    ]);
  });

  it('parses case-insensitive spawn-async: after non-command lines', () => {
    const text = [
      'Here is context',
      '  SPAWN-ASYNC: coder | patch routes/chat.ts  ',
    ].join('\n');
    expect(parseSubagentDemoCommand(text)).toEqual([
      {
        toolName: 'spawn-agent',
        input: {
          agent: 'coder',
          prompt: 'patch routes/chat.ts',
          mode: 'async',
        },
      },
    ]);
  });

  it('parses spawn-parallel: including nested run: and ask: colons', () => {
    const text =
      'spawn-parallel: coder: run: echo hello || reviewer: ask: ship this change?';
    expect(parseSubagentDemoCommand(text)).toEqual([
      {
        toolName: 'spawn-agent',
        input: { agent: 'coder', prompt: 'run: echo hello' },
      },
      {
        toolName: 'spawn-agent',
        input: { agent: 'reviewer', prompt: 'ask: ship this change?' },
      },
    ]);
  });

  it('parses msg-agent:, wait-agents:, stop-agent:, and list-agents:', () => {
    expect(parseSubagentDemoCommand('msg-agent: child-1 | keep going')).toEqual(
      [
        {
          toolName: 'message-agent',
          input: { agentId: 'child-1', message: 'keep going' },
        },
      ],
    );

    expect(
      parseSubagentDemoCommand('wait-agents: child-1,  child-2 , , child-3'),
    ).toEqual([
      {
        toolName: 'wait-agent',
        input: { agentIds: ['child-1', 'child-2', 'child-3'] },
      },
    ]);

    expect(parseSubagentDemoCommand('stop-agent: all')).toEqual([
      {
        toolName: 'stop-agent',
        input: { agentId: 'all' },
      },
    ]);

    expect(parseSubagentDemoCommand('list-agents:')).toEqual([
      {
        toolName: 'list-agents',
        input: {},
      },
    ]);
  });

  it('returns undefined for plain text or malformed directives', () => {
    expect(parseSubagentDemoCommand('run: ls -la')).toBeUndefined();
    expect(
      parseSubagentDemoCommand('spawn: missing-separator'),
    ).toBeUndefined();
    expect(parseSubagentDemoCommand('spawn-async: coder |   ')).toBeUndefined();
    expect(
      parseSubagentDemoCommand('spawn-parallel: valid: ok || malformed'),
    ).toBeUndefined();
    expect(parseSubagentDemoCommand('wait-agents: , , ')).toBeUndefined();
    expect(parseSubagentDemoCommand('stop-agent:   ')).toBeUndefined();
    expect(parseSubagentDemoCommand('msg-agent: only-id')).toBeUndefined();
  });
});
