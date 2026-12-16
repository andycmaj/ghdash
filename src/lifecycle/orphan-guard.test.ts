import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OrphanReason,
  processProbe,
  watchForOrphaning,
  type OrphanProbe,
} from "./orphan-guard";

const CHILD = join(import.meta.dir, "orphan-guard.child.ts");

function fakeProbe(): OrphanProbe & { parent: boolean; cwd: boolean } {
  const probe = {
    parent: true,
    cwd: true,
    parentAlive: () => probe.parent,
    cwdExists: () => probe.cwd,
  };
  return probe;
}

function guard(probe: OrphanProbe = fakeProbe()) {
  const signals = new EventEmitter();
  const stdin = new EventEmitter();
  const reasons: string[] = [];
  const stop = watchForOrphaning({
    signals,
    stdin,
    probe,
    checkEveryMs: 5,
    onOrphaned: (reason) => reasons.push(reason),
  });
  return { signals, stdin, reasons, stop };
}

async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("watchForOrphaning", () => {
  test("SIGHUP orphans", () => {
    const g = guard();
    g.signals.emit("SIGHUP");
    expect(g.reasons).toEqual([OrphanReason.Hangup]);
  });

  test("stdin end orphans", () => {
    const g = guard();
    g.stdin.emit("end");
    expect(g.reasons).toEqual([OrphanReason.StdinClosed]);
  });

  test("stdin close orphans", () => {
    const g = guard();
    g.stdin.emit("close");
    expect(g.reasons).toEqual([OrphanReason.StdinClosed]);
  });

  test("a dead parent orphans", async () => {
    const probe = fakeProbe();
    const g = guard(probe);
    await Bun.sleep(20);
    expect(g.reasons).toEqual([]);
    probe.parent = false;
    await until(() => g.reasons.length > 0);
    expect(g.reasons).toEqual([OrphanReason.ParentGone]);
  });

  test("a deleted working directory orphans", async () => {
    const probe = fakeProbe();
    const g = guard(probe);
    probe.cwd = false;
    await until(() => g.reasons.length > 0);
    expect(g.reasons).toEqual([OrphanReason.CwdGone]);
  });

  test("fires once, and keeps absorbing SIGHUP while shutting down", async () => {
    const probe = fakeProbe();
    const g = guard(probe);
    g.stdin.emit("end");
    g.signals.emit("SIGHUP");
    probe.parent = false;
    await Bun.sleep(30);
    expect(g.reasons).toEqual([OrphanReason.StdinClosed]);
    // A SIGHUP with no listener left would kill the process mid-shutdown.
    expect(g.signals.listenerCount("SIGHUP")).toBe(1);
  });

  test("stop() removes every listener and the timer", async () => {
    const probe = fakeProbe();
    const g = guard(probe);
    g.stop();
    g.signals.emit("SIGHUP");
    probe.parent = false;
    await Bun.sleep(30);
    expect(g.reasons).toEqual([]);
    expect(g.signals.listenerCount("SIGHUP")).toBe(0);
    expect(g.stdin.listenerCount("end")).toBe(0);
    expect(g.stdin.listenerCount("close")).toBe(0);
  });
});

describe("processProbe", () => {
  test("a live parent and an existing cwd are fine", () => {
    const probe = processProbe(process.pid, tmpdir());
    expect(probe.parentAlive()).toBe(true);
    expect(probe.cwdExists()).toBe(true);
  });

  test("an exited parent is gone", async () => {
    const proc = Bun.spawn(["true"]);
    await proc.exited;
    expect(processProbe(proc.pid, tmpdir()).parentAlive()).toBe(false);
  });

  test("a process started by init has no parent to lose", () => {
    expect(processProbe(1, tmpdir()).parentAlive()).toBe(true);
  });

  test("a deleted cwd is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "ghdash-orphan-"));
    rmSync(dir, { recursive: true });
    expect(processProbe(process.pid, dir).cwdExists()).toBe(false);
  });
});

// The real guard in a real process, one test per exit path.
describe("an orphaned ghdash process exits", () => {
  let dir = "";
  const lines = (file: string) =>
    existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];

  afterEach(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true });
  });

  function spawnChild(cwd?: string) {
    dir = mkdtempSync(join(tmpdir(), "ghdash-orphan-"));
    const out = join(dir, "out");
    const proc = Bun.spawn([process.execPath, CHILD, out], {
      cwd: cwd ?? dir,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "inherit",
    });
    return { proc, out };
  }

  test("on SIGHUP", async () => {
    const { proc, out } = spawnChild();
    await until(() => lines(out).includes("ready"));
    proc.kill("SIGHUP");
    expect(await proc.exited).toBe(129);
    expect(lines(out)).toEqual(["ready", OrphanReason.Hangup]);
  });

  test("on stdin EOF", async () => {
    const { proc, out } = spawnChild();
    await until(() => lines(out).includes("ready"));
    await proc.stdin.end();
    expect(await proc.exited).toBe(0);
    expect(lines(out)).toEqual(["ready", OrphanReason.StdinClosed]);
  });

  test("when its working directory is deleted", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ghdash-worktree-"));
    const { proc, out } = spawnChild(cwd);
    await until(() => lines(out).includes("ready"));
    rmSync(cwd, { recursive: true });
    expect(await proc.exited).toBe(0);
    expect(lines(out)).toEqual(["ready", OrphanReason.CwdGone]);
  });

  test("when its parent exits", async () => {
    dir = mkdtempSync(join(tmpdir(), "ghdash-orphan-"));
    const out = join(dir, "out");
    // The shell starts ghdash in the background and exits once it is up,
    // leaving it with ppid 1, as a closed `bun dev` wrapper did. Exiting any
    // sooner would start ghdash already orphaned, with no parent to watch.
    const shell = Bun.spawn(
      [
        "sh",
        "-c",
        `GUARD_STDIN=0 "$0" "$1" "$2" </dev/null >/dev/null 2>&1 & echo $!
        while ! grep -q ready "$2" 2>/dev/null; do sleep 0.05; done`,
        process.execPath,
        CHILD,
        out,
      ],
      { stdout: "pipe" },
    );
    const childPid = Number((await new Response(shell.stdout).text()).trim());
    await shell.exited;
    await until(() => lines(out).length >= 2);
    expect(lines(out)).toEqual(["ready", OrphanReason.ParentGone]);
    await until(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });
});
