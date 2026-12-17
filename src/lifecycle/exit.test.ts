import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const EXIT = join(import.meta.dir, "exit.ts");

// Runs a script that imports exit.ts in its own process, since it exits.
async function exitCodeOf(body: string): Promise<number> {
  const script = `import { shutdown } from ${JSON.stringify(EXIT)};\n${body}`;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    stdout: "ignore",
    stderr: "inherit",
  });
  return proc.exited;
}

describe("shutdown", () => {
  test("ends a process that something else keeps alive, with its code", async () => {
    // The interval stands in for the poll loop that outlived the terminal.
    expect(
      await exitCodeOf("setInterval(() => {}, 1000); shutdown(129);"),
    ).toBe(129);
  });
});
