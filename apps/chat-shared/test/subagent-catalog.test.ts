import { MemoryFS } from '@runko/virtual-fs';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SUBAGENTS,
  loadSubagentsFromWorkspace,
  resolveSubagentLimits,
  SUBAGENTS_DIR,
} from '../src/agent/subagent-catalog.js';
import type { Logger } from '../src/logger.js';

interface LogRecord {
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  message: string;
}

function createRecordingLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const logger: Logger = {
    debug(scope, message) {
      records.push({ level: 'debug', scope, message });
    },
    info(scope, message) {
      records.push({ level: 'info', scope, message });
    },
    warn(scope, message) {
      records.push({ level: 'warn', scope, message });
    },
    error(scope, message) {
      records.push({ level: 'error', scope, message });
    },
  };
  return { logger, records };
}

describe('loadSubagentsFromWorkspace', () => {
  it('returns [] when /.agents/agents is missing and RUNKO_DEFAULT_SUBAGENTS is unset', async () => {
    const fs = new MemoryFS();
    const { logger, records } = createRecordingLogger();

    const subagents = await loadSubagentsFromWorkspace(fs, logger, {});

    expect(subagents).toEqual([]);
    expect(records.some((entry) => entry.level === 'debug')).toBe(true);
    expect(records.some((entry) => entry.level === 'warn')).toBe(false);
  });

  it('returns [] when RUNKO_DEFAULT_SUBAGENTS is not "1"', async () => {
    const fs = new MemoryFS();
    const { logger } = createRecordingLogger();

    expect(
      await loadSubagentsFromWorkspace(fs, logger, {
        RUNKO_DEFAULT_SUBAGENTS: '0',
      }),
    ).toEqual([]);
    expect(
      await loadSubagentsFromWorkspace(fs, logger, {
        RUNKO_DEFAULT_SUBAGENTS: 'true',
      }),
    ).toEqual([]);
  });

  it('skips broken single files with a warning without breaking valid definitions', async () => {
    const fs = new MemoryFS();
    await fs.writeFile(
      `${SUBAGENTS_DIR}/broken-no-desc.md`,
      `---\nname: broken\nmodel: inherit\n---\nMissing description.`,
    );
    await fs.writeFile(
      `${SUBAGENTS_DIR}/broken-mode.md`,
      `---\nname: bad-mode\ndescription: Invalid mode\nworkspaceMode: invalid\n---\nBody.`,
    );
    await fs.writeFile(
      `${SUBAGENTS_DIR}/.hidden.md`,
      `---\ndescription: Should be ignored\n---\nHidden.`,
    );
    await fs.writeFile(`${SUBAGENTS_DIR}/notes.txt`, 'not markdown');
    await fs.writeFile(
      `${SUBAGENTS_DIR}/nested/inside.md`,
      `---\ndescription: Nested file ignored\n---\nNested.`,
    );
    await fs.writeFile(
      `${SUBAGENTS_DIR}/valid.md`,
      `---\nname: valid\ndescription: Valid subagent\ntools: [read-file, grep]\n---\nDo good work.`,
    );
    const { logger, records } = createRecordingLogger();

    const subagents = await loadSubagentsFromWorkspace(fs, logger, {});

    expect(subagents).toEqual([
      {
        name: 'valid',
        description: 'Valid subagent',
        builtinTools: ['read-file', 'grep'],
        instructions: 'Do good work.',
      },
    ]);
    const warnings = records.filter((entry) => entry.level === 'warn');
    expect(warnings).toHaveLength(2);
  });

  it('provides default research/coder/reviewer/worker when RUNKO_DEFAULT_SUBAGENTS=1 and lets workspace override by name', async () => {
    const fs = new MemoryFS();
    const { logger } = createRecordingLogger();

    const defaultsOnly = await loadSubagentsFromWorkspace(fs, logger, {
      RUNKO_DEFAULT_SUBAGENTS: '1',
    });
    expect(defaultsOnly.map((item) => item.name)).toEqual([
      'coder',
      'research',
      'reviewer',
      'worker',
    ]);
    expect(defaultsOnly).toHaveLength(DEFAULT_SUBAGENTS.length);
    expect(defaultsOnly.find((item) => item.name === 'worker')).toMatchObject({
      workspaceMode: 'overlay',
      hitl: 'auto-deny',
    });

    await fs.writeFile(
      `${SUBAGENTS_DIR}/custom-coder.md`,
      `---\nname: coder\ndescription: Workspace override for coder\nworkspaceMode: isolated\nhitl: auto-deny\n---\nUse custom workflow.`,
    );

    const merged = await loadSubagentsFromWorkspace(fs, logger, {
      RUNKO_DEFAULT_SUBAGENTS: '1',
    });
    expect(merged.map((item) => item.name)).toEqual([
      'coder',
      'research',
      'reviewer',
      'worker',
    ]);
    const coder = merged.find((item) => item.name === 'coder');
    expect(coder).toEqual({
      name: 'coder',
      description: 'Workspace override for coder',
      workspaceMode: 'isolated',
      hitl: 'auto-deny',
      instructions: 'Use custom workflow.',
    });
    expect(merged.find((item) => item.name === 'research')).toEqual(
      DEFAULT_SUBAGENTS.find((item) => item.name === 'research'),
    );
    expect(merged.find((item) => item.name === 'reviewer')).toEqual(
      DEFAULT_SUBAGENTS.find((item) => item.name === 'reviewer'),
    );
    expect(merged.find((item) => item.name === 'worker')).toEqual(
      DEFAULT_SUBAGENTS.find((item) => item.name === 'worker'),
    );
    expect(merged.find((item) => item.name === 'worker')).toMatchObject({
      workspaceMode: 'overlay',
      hitl: 'auto-deny',
    });
  });
});

describe('resolveSubagentLimits', () => {
  it('parses valid integer bounds and falls back on invalid inputs', () => {
    expect(
      resolveSubagentLimits({
        RUNKO_SUBAGENT_MAX_DEPTH: '0',
        RUNKO_SUBAGENT_MAX_CONCURRENT: '6',
      }),
    ).toEqual({ maxDepth: 0, maxConcurrent: 6 });

    expect(
      resolveSubagentLimits({
        RUNKO_SUBAGENT_MAX_DEPTH: '-1',
        RUNKO_SUBAGENT_MAX_CONCURRENT: '0',
      }),
    ).toEqual({ maxDepth: 1, maxConcurrent: 4 });
  });
});
