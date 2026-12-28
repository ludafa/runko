/**
 * `mergeOverlay` / `captureBaseSnapshot` 三方合并与冲突检测单测
 * （docs/logic/orchestration/tech/subagent.md §5.2）。
 */
import { describe, expect, it } from "vitest";
import { NotFoundError, fromMemory } from "../src/memory.js";
import { captureBaseSnapshot, mergeOverlay } from "../src/merge.js";
import { OverlayFS } from "../src/overlay.js";

const decoder = new TextDecoder();

async function readText(fs: ReturnType<typeof fromMemory>, path: string): Promise<string> {
  return decoder.decode(await fs.readFile(path));
}

describe("mergeOverlay without baseSnapshot", () => {
  it("merges created, modified, and tombstone-deleted files into base by default", async () => {
    const base = fromMemory({ "modify.txt": "old", "delete.txt": "bye", "dir/nested.txt": "gone" });
    const overlay = new OverlayFS(base);

    await overlay.writeFile("/create.txt", "new");
    await overlay.writeFile("/modify.txt", "updated");
    await overlay.rm("/delete.txt");
    await overlay.rm("/dir", { recursive: true });

    const result = await mergeOverlay(base, overlay);
    expect(result.conflicts).toEqual([]);
    expect(result.applied.map((item) => [item.path, item.kind])).toEqual([
      ["/create.txt", "created"],
      ["/delete.txt", "deleted"],
      ["/dir/nested.txt", "deleted"],
      ["/modify.txt", "modified"],
    ]);

    expect(await readText(base, "/create.txt")).toBe("new");
    expect(await readText(base, "/modify.txt")).toBe("updated");
    await expect(base.stat("/delete.txt")).rejects.toThrow(NotFoundError);
    await expect(base.stat("/dir/nested.txt")).rejects.toThrow(NotFoundError);
  });

  it("writes merged changes to an explicit target without mutating base, and ignores missing deletes", async () => {
    const base = fromMemory({ "a.txt": "base-a", "gone.txt": "to-delete" });
    const target = fromMemory({ "a.txt": "target-a" });
    const overlay = new OverlayFS(base);

    await overlay.writeFile("/a.txt", "overlay-a");
    await overlay.writeFile("/new.txt", "overlay-new");
    await overlay.rm("/gone.txt");

    const result = await mergeOverlay(base, overlay, { target });
    expect(result.conflicts).toEqual([]);
    expect(await readText(base, "/a.txt")).toBe("base-a");
    expect(await readText(base, "/gone.txt")).toBe("to-delete");
    expect(await readText(target, "/a.txt")).toBe("overlay-a");
    expect(await readText(target, "/new.txt")).toBe("overlay-new");
    await expect(target.stat("/gone.txt")).rejects.toThrow(NotFoundError);
  });
});

describe("mergeOverlay with baseSnapshot conflict detection", () => {
  it("detects modified_both, deleted_base_modified_overlay, and modified_base_deleted_overlay without touching conflicting target paths", async () => {
    const base = fromMemory({
      "both.txt": "v0",
      "del-base.txt": "v0",
      "del-overlay.txt": "v0",
      "clean.txt": "v0",
    });
    const overlay = new OverlayFS(base);
    const baseSnapshot = await captureBaseSnapshot(base);

    await base.writeFile("/both.txt", "base-v1");
    await base.rm("/del-base.txt");
    await base.writeFile("/del-overlay.txt", "base-v1");

    await overlay.writeFile("/both.txt", "overlay-v1");
    await overlay.writeFile("/del-base.txt", "overlay-v1");
    await overlay.rm("/del-overlay.txt");
    await overlay.writeFile("/clean.txt", "overlay-clean");
    await overlay.writeFile("/added.txt", "overlay-added");

    const result = await mergeOverlay(base, overlay, { baseSnapshot });

    expect(result.conflicts).toEqual([
      { path: "/both.txt", reason: "modified_both" },
      { path: "/del-base.txt", reason: "deleted_base_modified_overlay" },
      { path: "/del-overlay.txt", reason: "modified_base_deleted_overlay" },
    ]);
    expect(result.applied.map((item) => [item.path, item.kind])).toEqual([
      ["/added.txt", "created"],
      ["/clean.txt", "modified"],
    ]);

    expect(await readText(base, "/both.txt")).toBe("base-v1");
    await expect(base.stat("/del-base.txt")).rejects.toThrow(NotFoundError);
    expect(await readText(base, "/del-overlay.txt")).toBe("base-v1");
    expect(await readText(base, "/clean.txt")).toBe("overlay-clean");
    expect(await readText(base, "/added.txt")).toBe("overlay-added");
  });

  it("handles both sides creating the same new file: identical content merges cleanly, differing content reports modified_both", async () => {
    const base = fromMemory({});
    const overlay = new OverlayFS(base);
    const baseSnapshot = await captureBaseSnapshot(base, ["/same.txt", "/diff.txt"]);
    expect(baseSnapshot).toEqual({ "/same.txt": undefined, "/diff.txt": undefined });

    await base.writeFile("/same.txt", "identical");
    await overlay.writeFile("/same.txt", "identical");

    await base.writeFile("/diff.txt", "from-base");
    await overlay.writeFile("/diff.txt", "from-overlay");

    const result = await mergeOverlay(base, overlay, { baseSnapshot });
    expect(result.applied).toEqual([]);
    expect(result.conflicts).toEqual([{ path: "/diff.txt", reason: "modified_both" }]);
    expect(await readText(base, "/same.txt")).toBe("identical");
    expect(await readText(base, "/diff.txt")).toBe("from-base");
  });

  it("dryRun computes applied and conflicts without mutating target", async () => {
    const base = fromMemory({ "conflict.txt": "v0", "safe.txt": "v0" });
    const target = fromMemory({ "conflict.txt": "v0", "safe.txt": "v0" });
    const overlay = new OverlayFS(base);
    const baseSnapshot = await captureBaseSnapshot(base);

    await base.writeFile("/conflict.txt", "base-changed");
    await overlay.writeFile("/conflict.txt", "overlay-changed");
    await overlay.writeFile("/safe.txt", "overlay-safe");
    await overlay.writeFile("/new.txt", "overlay-new");

    const result = await mergeOverlay(base, overlay, { baseSnapshot, target, dryRun: true });
    expect(result.conflicts).toEqual([{ path: "/conflict.txt", reason: "modified_both" }]);
    expect(result.applied.map((item) => [item.path, item.kind])).toEqual([
      ["/new.txt", "created"],
      ["/safe.txt", "modified"],
    ]);

    expect(await readText(target, "/conflict.txt")).toBe("v0");
    expect(await readText(target, "/safe.txt")).toBe("v0");
    await expect(target.stat("/new.txt")).rejects.toThrow(NotFoundError);
  });
});

describe("captureBaseSnapshot", () => {
  it("normalizes and deduplicates explicit paths and records undefined for missing paths and directories", async () => {
    const base = fromMemory({ "dir/file.txt": "hello" });
    const snapshot = await captureBaseSnapshot(base, ["dir/file.txt", "/dir/file.txt", "dir", "missing.txt"]);
    expect(snapshot).toEqual({
      "/dir/file.txt": "hello",
      "/dir": undefined,
      "/missing.txt": undefined,
    });
  });
});
