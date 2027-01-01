import { execFile } from "node:child_process";

export type TmuxReason = "tmux_unavailable" | "pane_missing" | "command_failed" | "invalid_response";

export type TmuxResult = { ok: true; stdout: string } | { ok: false; reason: TmuxReason; message: string };

export type RunTmux = (socket: string, args: string[], options: { timeoutMs: number; signal?: AbortSignal }) => Promise<TmuxResult>;

/** Run one tmux command on the server behind `socket`: pane IDs repeat between servers, so no call may fall back to the default one. */
export const runTmux: RunTmux = (socket, args, options) => new Promise((resolve) => {
  const command = `tmux command '${args.join(" ")}'`;
  const fail = (reason: TmuxReason, message: string) => resolve({ ok: false, reason, message });
  try {
    // -u: in a broker without a UTF-8 locale, tmux prints tabs and non-ASCII names as "_".
    const child = execFile("tmux", ["-u", "-S", socket, ...args], { timeout: options.timeoutMs, signal: options.signal, maxBuffer: Infinity, windowsHide: true }, (error, stdout, stderr) => {
      if (options.signal?.aborted) return fail("command_failed", `${command} was aborted.`);
      // tmux exits 0 when the timeout's SIGTERM ends it, so the exit status can't tell a hung server from success.
      if (child.killed) return fail("command_failed", `${command} timed out after ${options.timeoutMs}ms.`);
      if (error) {
        if (error.code === "ENOENT") return fail("tmux_unavailable", "'tmux' is not on PATH.");
        if (typeof error.code !== "number") return fail("command_failed", `Failed to run tmux: ${error.message}`);
        const message = stderr.split("\n").find((line) => line.trim())?.trim() ?? `tmux exited with code ${error.code}.`;
        // tmux exits 1 for every failure; these are its messages for a missing socket and for a socket no server answers on.
        return fail(/^(error connecting to|no server running on) /.test(message) ? "tmux_unavailable" : "command_failed", message);
      }
      resolve({ ok: true, stdout });
    });
  } catch (cause) {
    // Node refuses an argument (a NUL byte in a peer's socket path) before any process starts.
    fail("command_failed", `Failed to start tmux: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
});
