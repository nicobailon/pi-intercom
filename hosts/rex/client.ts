import { execFile } from "node:child_process";

const REX_MISSING = "Rex's 'rex' command is not on PATH. Install Rex or set REX_BIN.";
// A missing server must fail: an autostarted one is empty and lacks the caller's block.
const NO_AUTOSTART = "--autostart=false";

export type Reason = "rex_unavailable" | "pane_missing" | "command_failed" | "invalid_response";

/** What one `rex` call came to: its parsed JSON when asked for, or why it failed. */
export type RexResult = { ok: true; data: unknown } | { ok: false; reason: Reason; message: string };

export type RunRex = (args: string[], options: { timeoutMs: number; signal?: AbortSignal; json: boolean }) => Promise<RexResult>;

/** Run `rex` (or REX_BIN) without starting a server, and read its answer. */
export const runRex: RunRex = (args, options) => new Promise((resolve) => {
  const command = `Rex command '${args.join(" ")}'`;
  const fail = (reason: Reason, message: string) => resolve({ ok: false, reason, message });
  try {
    // No output limit: a session with many windows prints a large inspect.
    execFile(process.env.REX_BIN?.trim() || "rex", [NO_AUTOSTART, ...args], { timeout: options.timeoutMs, signal: options.signal, maxBuffer: Infinity, windowsHide: true }, (cause, stdout, stderr) => {
      if (cause) {
        const error = cause as NodeJS.ErrnoException & { killed?: boolean };
        if (error.name === "AbortError") return fail("command_failed", `${command} was aborted.`);
        if (error.code === "ENOENT") return fail("rex_unavailable", REX_MISSING);
        if (error.killed && error.code === null) return fail("command_failed", `${command} timed out after ${options.timeoutMs}ms.`);
        if (typeof error.code !== "number") return fail("command_failed", `Failed to run Rex: ${error.message}`);
        const message = stderr.split(/\r?\n/).find((line) => line.trim())?.trim() ?? `Rex exited with code ${error.code}.`;
        // Rex documents no exit codes; these match its messages for a missing server and an unknown block.
        return fail(/no Rex server/i.test(message) ? "rex_unavailable" : /not found/i.test(message) ? "pane_missing" : "command_failed", message);
      }
      if (!options.json) return resolve({ ok: true, data: undefined });
      try {
        resolve({ ok: true, data: JSON.parse(stdout) });
      } catch {
        fail("invalid_response", `${command} printed no JSON.`);
      }
    });
  } catch (cause) {
    // Node refuses some arguments (a NUL byte) before any process starts.
    fail("command_failed", `Failed to start Rex: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
});

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function records(value: unknown): Record<string, unknown>[] | undefined {
  return Array.isArray(value) && value.every((item) => record(item)) ? value as Record<string, unknown>[] : undefined;
}
