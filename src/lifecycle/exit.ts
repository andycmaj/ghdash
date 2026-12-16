import { getGlobalRenderer } from "@andycmaj/opentui-app";

// OpenTUI destroys the renderer on SIGTERM, SIGINT, SIGQUIT, SIGPIPE and
// more, then leaves the process (and its GitHub poll loop) running behind a
// blank screen. A ghdash without a renderer has nothing left to do.
export function exitWhenRendererDestroyed(): void {
  // Deferred, so callers that destroy the renderer and then exit with their
  // own code (quit, shutdown, the crash handler's exit 1) keep that code.
  setImmediate(() => process.exit(0));
}

export function shutdown(code: number): void {
  try {
    getGlobalRenderer()?.destroy();
  } catch {
    // The terminal is often gone already; restoring it is best effort.
  }
  process.exit(code);
}
