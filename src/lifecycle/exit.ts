import { getGlobalRenderer } from "@andycmaj/opentui-app";

// runApp exits as soon as the renderer is destroyed, with process.exitCode
// unless a signal destroyed it, so set the code before destroying.
export function shutdown(code: number): void {
  process.exitCode = code;
  try {
    getGlobalRenderer()?.destroy();
  } catch {
    // The terminal is often gone already; restoring it is best effort.
  }
  process.exit(code);
}
