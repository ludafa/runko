/**
 * `loadAgent`（真实临时目录）与 `loadAgentFromFS`（`MemoryFS`）加载 `.agents/agents/*.md`
 * 与 `agents/*.md` 子代理定义的单元测试。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fromMemory } from "@runko/virtual-fs";
import { loadAgent } from "../src/load/load-agent.js";
import { loadAgentFromFS } from "../src/load/load-agent-fs.js";
import { READ_ONLY_TOOLS } from "../src/agent.js";
import type { AgentDefinition } from "../src/agent.js";

const FULL_FIELDS_MARKDOWN = `---
name: researcher
description: "Inspect repository and summarize findings"
model: anthropic/claude-sonnet-4
workspaceMode: overlay
hitl: escalate
tools:
  - READ_ONLY_TOOLS
  - read-file
disallowedTools:
  - bash
  - write-file
  - bash
canSpawnAgents: true
maxTurnsPerRun: 12
forkContext: true
---

# Researcher

Read carefully and return exact file paths.
`;

const INHERIT_MODEL_MARKDOWN = `---
description: Inherit model and parse inline tools
model: inherit
workspaceMode: inherit
hitl: auto-deny
tools: [read-file, edit-file]
disallowedTools: [delete-file, move-file]
canSpawnAgents: false
maxTurnsPerRun: 5
forkContext: false
---
Inline body instructions.
`;

const COMMA_TOOLS_MARKDOWN = `---
name: comma-agent
description: Comma separated tools
tools: read-file, list-dir, unknown-custom-tool
disallowedTools: rm-all, write-file
---
Comma instructions.
`;

const FALSE_TOOLS_MARKDOWN = `---
name: no-tools
description: Disable all built-in tools
tools: "false"
---
No built-in tools allowed.
`;

const UNKNOWN_KEYS_MARKDOWN = `---
name: tester
description: Role with unknown keys and nested blocks
subagent: true
mainAgent: false
model: inherit
hooks:
  - ../agent-hooks/tester.json
metadata:
  owner: platform
  nested:
    tier: core
    flag: true
tools:
  - read-file
  - grep
---

Follow strict testing boundaries.
`;

const MISSING_DESCRIPTION_MARKDOWN = `---
name: broken
model: inherit
---
Missing required description field.
`;

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "runko-load-subagents-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeRealFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<void> {
  const fullPath = join(root, relativePath);
  const parentDir = join(fullPath, "..");
  await mkdir(parentDir, { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

interface LoaderCase {
  label: string;
  load(files: Record<string, string>): Promise<AgentDefinition>;
}

const LOADER_CASES: readonly LoaderCase[] = [
  {
    label: "loadAgent (real temp dir)",
    load: async (files) => {
      let result: AgentDefinition | undefined;
      await withTempDir(async (dir) => {
        await writeRealFile(dir, "instructions.md", "Root instructions");
        for (const [relativePath, content] of Object.entries(files)) {
          await writeRealFile(dir, relativePath, content);
        }
        result = await loadAgent(dir, { model: "test/root-model" });
      });
      if (result === undefined) {
        throw new Error("Expected loadAgent to return an AgentDefinition.");
      }
      return result;
    },
  },
  {
    label: "loadAgentFromFS (MemoryFS)",
    load: async (files) => {
      const fs = fromMemory({
        "instructions.md": "Root instructions",
        ...files,
      });
      return loadAgentFromFS(fs, "/", { model: "test/root-model" });
    },
  },
];

describe.each(LOADER_CASES)("$label — subagent markdown discovery", ({ load }) => {
  it("parses all supported frontmatter fields and READ_ONLY_TOOLS block list expansion", async () => {
    const agent = await load({
      ".agents/agents/researcher.md": FULL_FIELDS_MARKDOWN,
    });

    expect(agent.subagents).toEqual([
      {
        name: "researcher",
        description: "Inspect repository and summarize findings",
        model: "anthropic/claude-sonnet-4",
        workspaceMode: "overlay",
        hitl: "escalate",
        builtinTools: [...READ_ONLY_TOOLS],
        disallowedTools: ["bash", "write-file"],
        canSpawnAgents: true,
        maxTurnsPerRun: 12,
        forkContext: true,
        instructions: "# Researcher\n\nRead carefully and return exact file paths.",
      },
    ]);
  });

  it("omits model when set to \"inherit\" and supports [a, b], comma-separated, and \"false\" tools", async () => {
    const agent = await load({
      "agents/alpha.md": INHERIT_MODEL_MARKDOWN,
      ".agents/agents/beta.md": COMMA_TOOLS_MARKDOWN,
      "agents/gamma.md": FALSE_TOOLS_MARKDOWN,
    });

    const alpha = agent.subagents?.find((item) => item.name === "alpha");
    expect(alpha).toBeDefined();
    expect(alpha).toEqual({
      name: "alpha",
      description: "Inherit model and parse inline tools",
      workspaceMode: "inherit",
      hitl: "auto-deny",
      builtinTools: ["read-file", "edit-file"],
      disallowedTools: ["delete-file", "move-file"],
      canSpawnAgents: false,
      maxTurnsPerRun: 5,
      forkContext: false,
      instructions: "Inline body instructions.",
    });
    expect(alpha !== undefined && "model" in alpha).toBe(false);

    const beta = agent.subagents?.find((item) => item.name === "comma-agent");
    expect(beta).toEqual({
      name: "comma-agent",
      description: "Comma separated tools",
      builtinTools: ["read-file", "list-dir"],
      disallowedTools: ["rm-all", "write-file"],
      instructions: "Comma instructions.",
    });

    const gamma = agent.subagents?.find((item) => item.name === "no-tools");
    expect(gamma).toEqual({
      name: "no-tools",
      description: "Disable all built-in tools",
      builtinTools: false,
      instructions: "No built-in tools allowed.",
    });
  });

  it("lets .agents/agents/<file>.md override agents/<file>.md while keeping non-overlapping entries", async () => {
    const agent = await load({
      "agents/shared.md": `---
name: shared
description: Base definition from agents/
workspaceMode: inherit
hitl: auto-deny
tools: read-file
---
Base body.
`,
      ".agents/agents/shared.md": `---
name: shared
description: Overriding definition from .agents/agents/
workspaceMode: isolated
hitl: bubble
tools: [read-file, write-file]
---
Override body.
`,
      "agents/only-base.md": `---
description: Kept from agents/
---
Only base.
`,
      ".agents/agents/only-dot.md": `---
description: Added in .agents/agents/
---
Only dot.
`,
    });

    expect(agent.subagents).toEqual([
      {
        name: "only-base",
        description: "Kept from agents/",
        instructions: "Only base.",
      },
      {
        name: "only-dot",
        description: "Added in .agents/agents/",
        instructions: "Only dot.",
      },
      {
        name: "shared",
        description: "Overriding definition from .agents/agents/",
        workspaceMode: "isolated",
        hitl: "bubble",
        builtinTools: ["read-file", "write-file"],
        instructions: "Override body.",
      },
    ]);
  });

  it("throws a guidance error when required description is missing", async () => {
    await expect(
      load({
        ".agents/agents/broken.md": MISSING_DESCRIPTION_MARKDOWN,
      }),
    ).rejects.toThrow(/missing the required "description" frontmatter field/);
  });

  it("ignores unknown YAML frontmatter keys and nested blocks", async () => {
    const agent = await load({
      ".agents/agents/tester.md": UNKNOWN_KEYS_MARKDOWN,
    });

    expect(agent.subagents).toEqual([
      {
        name: "tester",
        description: "Role with unknown keys and nested blocks",
        builtinTools: ["read-file", "grep"],
        instructions: "Follow strict testing boundaries.",
      },
    ]);
  });
});
