import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const EXIT = join(import.meta.dir, "exit.ts");

// Runs a script that imports exit.ts in its own process, since it exits.
async function exitCodeOf(body: string): Promise<number> {
  const script = `import { exitWhenRendererDestroyed } from ${JSON.stringify(EXIT)};\n${body}`;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    stdout: "ignore",
    stderr: "inherit",
  });
  return proc.exited;
}

describe("exitWhenRendererDestroyed", () => {
  test("ends a process that something else keeps alive", async () => {
    // The interval stands in for the poll loop that outlived the renderer.
    expect(
      await exitCodeOf(
        "setInterval(() => {}, 1000); exitWhenRendererDestroyed();",
      ),
    ).toBe(0);
  });

  test("keeps the code of a caller that exits right after destroying", async () => {
    // As the crash handler does: destroy (which calls onDestroy), then exit 1.
    expect(
      await exitCodeOf("exitWhenRendererDestroyed(); process.exit(1);"),
    ).toBe(1);
  });
});
