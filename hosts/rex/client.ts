import { execFile } from "node:child_process";

// A missing server must fail: an autostarted one is empty and lacks the caller's block.
const NO_AUTOSTART = "--autostart=false";

export type Reason = "rex_unavailable" | "pane_missing" | "command_failed" | "invalid_response";

/** What one `rex` call came to: its parsed JSON when asked for, or why it failed. */
export type RexResult = { ok: true; data: unknown } | { ok: false; reason: Reason; message: string };

export type RunRex = (args: string[], options: { timeoutMs: number; signal?: AbortSignal; json: boolean }) => Promise<RexResult>;

/** Run `rex` (or REX_BIN) without starting a server, and read its answer. */
export const runRex: RunRex = (args, options) => new Promise((resolve) => {
  const bin = process.env.REX_BIN?.trim() || "rex";
  const command = `Rex command '${args.join(" ")}'`;
  const fail = (reason: Reason, message: string) => resolve({ ok: false, reason, message });
  try {
    // No output limit: a session with many windows prints a large inspect.
    execFile(bin, [NO_AUTOSTART, ...args], { timeout: options.timeoutMs, signal: options.signal, maxBuffer: Infinity, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        if (error.name === "AbortError") return fail("command_failed", `${command} was aborted.`);
        if (error.code === "ENOENT") return fail("rex_unavailable", `Rex's command '${bin}' was not found. Install Rex, or point REX_BIN at it.`);
        if (error.killed && error.code === null) return fail("command_failed", `${command} timed out after ${options.timeoutMs}ms.`);
        if (typeof error.code !== "number") return fail("command_failed", `Failed to run Rex: ${error.message}`);
        const message = stderr.split(/\r?\n/).find((line) => line.trim())?.trim().replace(/^Error:\s*/, "") ?? `Rex exited with code ${error.code}.`;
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
    // Node refuses an argument (a NUL byte) before any process starts. In a locate that argument is a peer's
    // block ID, so the failure is that block's (pane_missing), not the whole Rex server's.
    fail("pane_missing", `Failed to start Rex: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
});

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function records(value: unknown): Record<string, unknown>[] | undefined {
  return Array.isArray(value) && value.every((item) => record(item)) ? value as Record<string, unknown>[] : undefined;
}
