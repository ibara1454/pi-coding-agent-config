import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWorkspaceEdit, fileToUri } from "./edits.ts";

describe("applyWorkspaceEdit", () => {
  const range = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 1 },
  };

  it.each([
    ["previewing", true],
    ["applying", false],
  ] as const)(
    "should reject conflicting hard links without writes when %s edits",
    async (_, preview) => {
      const cwd = await fs.mkdtemp(join(tmpdir(), "omp-lsp-edits-"));
      try {
        const first = join(cwd, "a.ts");
        const second = join(cwd, "b.ts");
        await fs.writeFile(first, "abc");
        await fs.link(first, second);
        const result = await applyWorkspaceEdit(
          {
            changes: {
              [fileToUri(first)]: [{ range, newText: "X" }],
              [fileToUri(second)]: [{ range, newText: "Y" }],
            },
          },
          { cwd, preview },
        );
        expect(result.applied).toBe(false);
        expect(result.failureReason).toContain("conflicting aliases");
        expect(result.failureReason).toContain(first);
        expect(result.failureReason).toContain(second);
        expect(result.changes).toEqual([]);
        expect(result.summary).toEqual([]);
        expect(await fs.readFile(first, "utf8")).toBe("abc");
        expect(await fs.readFile(second, "utf8")).toBe("abc");
      } finally {
        await fs.rm(cwd, { recursive: true });
      }
    },
  );

  it("should edit distinct files independently when only one name of a hard link is targeted", async () => {
    const cwd = await fs.mkdtemp(join(tmpdir(), "omp-lsp-edits-"));
    try {
      const first = join(cwd, "a.ts");
      const second = join(cwd, "b.ts");
      const alias = join(cwd, "alias.ts");
      await fs.writeFile(first, "abc");
      await fs.link(first, alias);
      await fs.writeFile(second, "abc");
      const result = await applyWorkspaceEdit(
        {
          changes: {
            [fileToUri(first)]: [{ range, newText: "X" }],
            [fileToUri(second)]: [{ range, newText: "Y" }],
          },
        },
        { cwd },
      );
      expect(result.applied).toBe(true);
      expect(await fs.readFile(alias, "utf8")).toBe("Xbc");
      expect(await fs.readFile(second, "utf8")).toBe("Ybc");
    } finally {
      await fs.rm(cwd, { recursive: true });
    }
  });
});
