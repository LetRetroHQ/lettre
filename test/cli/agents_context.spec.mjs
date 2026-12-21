import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTEXT_FILES } from "../../cli/context.mjs";
import { initCommand } from "../../cli/init.mjs";

const dirs = [];

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("lettre init provider-neutral AGENTS.md scaffolding", () => {
  it("writes a stamped AGENTS.md alongside .claude/CLAUDE.md for new instances", () => {
    expect(CONTEXT_FILES).toContain("AGENTS.md");
    const target = mkdtempSync(join(tmpdir(), "lettre-init-agents-"));
    dirs.push(target);
    const appDir = join(target, "my-newsletter");

    initCommand([appDir]);

    const agentsPath = join(appDir, "AGENTS.md");
    expect(existsSync(agentsPath)).toBe(true);
    const content = readFileSync(agentsPath, "utf8");
    expect(content).toContain("@letretro/lettre");
    expect(content).toContain("Provider-Neutral Agent Instructions");
    expect(existsSync(join(appDir, ".claude", "CLAUDE.md"))).toBe(true);
  });
});
