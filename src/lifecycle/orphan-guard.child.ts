// Test helper for orphan-guard.test.ts: a process that runs the real guard and
// records why it exited. Not part of the app.

import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { OrphanReason, watchForOrphaning } from "./orphan-guard";

const out = process.argv[2];
if (!out) throw new Error("usage: orphan-guard.child.ts <out-file>");

// The parent-gone case runs under a shell whose stdin is closed, which would
// end stdin first; it opts out of stdin watching to isolate the parent check.
const watchStdin = process.env.GUARD_STDIN !== "0";
// The real app reads stdin through OpenTUI; "end" only fires on a read stream.
if (watchStdin) process.stdin.resume();

watchForOrphaning({
  checkEveryMs: 50,
  stdin: watchStdin ? process.stdin : new EventEmitter(),
  onOrphaned: (reason) => {
    appendFileSync(out, `${reason}\n`);
    process.exit(reason === OrphanReason.Hangup ? 129 : 0);
  },
});

appendFileSync(out, "ready\n");
// Stands in for the poll loop that kept orphans alive.
setInterval(() => {}, 1000);
