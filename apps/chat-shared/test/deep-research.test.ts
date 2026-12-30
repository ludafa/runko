import { defineSkill, READ_ONLY_TOOLS } from '@runko/core';
import { describe, expect, it } from 'vitest';

import {
  DEEP_RESEARCH_SKILL,
  PLATFORM_SKILLS,
} from '../src/agent/builtin-skills.js';
import {
  mergePlatformSkills,
  mergePlatformSkillSummaries,
} from '../src/agent/skill-catalog.js';
import { DEFAULT_SUBAGENTS } from '../src/agent/subagent-catalog.js';

describe('deep-research 平台内置 skill', () => {
  it('包含多路子代理并发检索、回收等待、web-search 与汇总规范', () => {
    expect(DEEP_RESEARCH_SKILL.name).toBe('deep-research');
    expect(DEEP_RESEARCH_SKILL.description.length).toBeGreaterThan(0);
    expect(DEEP_RESEARCH_SKILL.markdown).toContain('spawn-agent');
    expect(DEEP_RESEARCH_SKILL.markdown).toContain('wait-agent');
    expect(DEEP_RESEARCH_SKILL.markdown).toContain('web-search');
    expect(DEEP_RESEARCH_SKILL.markdown).toContain('message-agent');
    expect(PLATFORM_SKILLS).toContain(DEEP_RESEARCH_SKILL);
  });

  it('mergePlatformSkills 默认注入内置 skill 并支持工作区同名覆盖', () => {
    const demoSkill = defineSkill({
      name: 'demo',
      description: 'demo skill',
      markdown: '# demo',
    });
    const merged = mergePlatformSkills([demoSkill]);
    expect(merged.map((skill) => skill.name)).toEqual([
      'deep-research',
      'demo',
    ]);

    const override = defineSkill({
      name: 'deep-research',
      description: 'workspace override',
      markdown: '# custom research',
    });
    const overridden = mergePlatformSkills([override, demoSkill]);
    expect(overridden.map((skill) => skill.name)).toEqual([
      'deep-research',
      'demo',
    ]);
    expect(
      overridden.find((skill) => skill.name === 'deep-research')?.description,
    ).toBe('workspace override');
  });

  it('mergePlatformSkillSummaries 同样支持补充并按名称字典序排序', () => {
    const summaries = mergePlatformSkillSummaries([
      { name: 'alpha', description: 'alpha skill' },
      { name: 'zeta', description: 'zeta skill' },
    ]);
    expect(summaries.map((item) => item.name)).toEqual([
      'alpha',
      'deep-research',
      'zeta',
    ]);
  });

  it('DEFAULT_SUBAGENTS 的 research 角色保持只读并说明 web-search 检索职责', () => {
    const research = DEFAULT_SUBAGENTS.find((item) => item.name === 'research');
    expect(research).toBeDefined();
    expect(research?.workspaceMode).toBe('inherit');
    expect(research?.hitl).toBe('auto-deny');
    expect(research?.builtinTools).toEqual([...READ_ONLY_TOOLS]);
    expect(research?.description).toContain('web-search');
    expect(research?.instructions).toContain('web-search');
    expect(research?.disallowedTools ?? []).not.toContain('web-search');
  });
});
