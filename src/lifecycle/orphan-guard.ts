// Exits ghdash once nobody can be looking at it. Without this, a ghdash whose
// terminal, parent or worktree went away kept polling GitHub for weeks and
// drained the owner's whole GraphQL budget every hour: OpenTUI catches SIGHUP
// (to restore the terminal) and so suppresses the default exit.

import { existsSync } from "node:fs";

export const OrphanReason = {
  Hangup: "hangup",
  StdinClosed: "stdin-closed",
  ParentGone: "parent-gone",
  CwdGone: "cwd-gone",
} as const;
export type OrphanReason = (typeof OrphanReason)[keyof typeof OrphanReason];

export const ORPHAN_CHECK_MS = 10_000;

export interface OrphanProbe {
  parentAlive(): boolean;
  cwdExists(): boolean;
}

interface Listenable {
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface OrphanGuardOptions {
  onOrphaned: (reason: OrphanReason) => void;
  signals?: Listenable;
  stdin?: Listenable;
  probe?: OrphanProbe;
  checkEveryMs?: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

// Bun's process.ppid is read once at startup and never changes after the
// parent dies, so watch the original parent instead of waiting for ppid 1.
// process.cwd() also keeps returning a deleted directory's path, so test the
// path itself.
export function processProbe(
  parentPid: number = process.ppid,
  cwd: string = process.cwd(),
): OrphanProbe {
  return {
    // Started by init (ppid 1) means there was never a parent to lose.
    parentAlive: () => parentPid <= 1 || pidAlive(parentPid),
    cwdExists: () => existsSync(cwd),
  };
}

// Calls onOrphaned at most once; returns a function that stops watching. In
// the app nothing calls it, because onOrphaned exits.
export function watchForOrphaning(options: OrphanGuardOptions): () => void {
  const signals = options.signals ?? process;
  const stdin = options.stdin ?? process.stdin;
  const probe = options.probe ?? processProbe();

  let fired = false;
  let stopped = false;
  // The listeners stay on after firing: a terminal closing sends SIGHUP and
  // ends stdin together, and a second SIGHUP that met no listener (OpenTUI
  // drops its own on destroy) would kill the process mid-shutdown, before
  // its exit handlers run.
  const fire = (reason: OrphanReason) => {
    if (fired || stopped) return;
    fired = true;
    clearInterval(timer);
    options.onOrphaned(reason);
  };

  const onHangup = () => fire(OrphanReason.Hangup);
  const onStdinClosed = () => fire(OrphanReason.StdinClosed);
  const check = () => {
    if (!probe.parentAlive()) fire(OrphanReason.ParentGone);
    else if (!probe.cwdExists()) fire(OrphanReason.CwdGone);
  };

  const timer = setInterval(check, options.checkEveryMs ?? ORPHAN_CHECK_MS);
  signals.on("SIGHUP", onHangup);
  stdin.on("end", onStdinClosed);
  stdin.on("close", onStdinClosed);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    signals.off("SIGHUP", onHangup);
    stdin.off("end", onStdinClosed);
    stdin.off("close", onStdinClosed);
  }

  return stop;
}
