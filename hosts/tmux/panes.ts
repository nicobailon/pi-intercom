import { basename } from "node:path";
import type { ProjectPlacement } from "../../config.ts";
import { runTmux, type RunTmux } from "./client.ts";

/**
 * Text tmux takes literally in -c, -n and -s. It expands formats there, and
 * `#(…)` runs a shell command, so a folder name must never reach it as it is.
 * `##` is a literal `#`, except before `[`, where tmux keeps every `#` as
 * written. A trailing `;` would end the command.
 */
function literal(text: string): string {
  return text.replace(/#+(?![#[])/g, "$&$&").replace(/;$/, "\\;");
}

/**
 * Type the command into a new shell, so a shell stays when Pi exits; a pane
 * started as `split-window pi` closes with Pi. Focus moves only once Pi is
 * typed: closing a new session that a client already shows would detach it.
 */
export async function openTmuxPane(input: {
  paneId: string;
  socket: string;
  projectRoot: string;
  command: string;
  focus?: boolean;
  placement?: ProjectPlacement;
  run?: RunTmux;
  signal?: AbortSignal;
}): Promise<string> {
  const run = input.run ?? runTmux;
  const tmux = (...args: string[]) => run(input.socket, args, { timeoutMs: 15_000, signal: input.signal });
  const paneError = (message: string) => new Error(`tmux project pane error: ${message}`);

  // tmux 3.2 to 3.6 write "." and ":" as "_" in names themselves; some later versions refuse them, and control characters.
  const name = literal(basename(input.projectRoot).replace(/[.:\x00-\x1f\x7f]/g, "_"));
  const inProject = ["-c", literal(input.projectRoot), "-P", "-F", "#{pane_id}"];

  const newWindow = async () => {
    const session = await tmux("display-message", "-p", "-t", input.paneId, "#{session_id}");
    if (session.ok === false) return session;
    const sessionId = session.stdout.trim();
    // For a pane that is gone, tmux prints an empty line and exits 0.
    if (!/^\$\d+$/.test(sessionId)) throw paneError(`pane ${input.paneId} is in no tmux session.`);
    return tmux("new-window", "-d", "-t", `${sessionId}:`, ...(name ? ["-n", name] : []), ...inProject);
  };
  const newSession = async () => {
    // -N: new-session would otherwise start a server when none runs.
    const named = await tmux("-N", "new-session", "-d", ...(name ? ["-s", name] : []), ...inProject);
    // The name is taken: tmux numbers a session that is given none.
    return named.ok === false && named.message.startsWith("duplicate session:") ? tmux("-N", "new-session", "-d", ...inProject) : named;
  };
  const created = input.placement === "space" ? await newSession()
    : input.placement === "tab" ? await newWindow()
      : await tmux("split-window", "-d", "-h", "-t", input.paneId, ...inProject);
  if (created.ok === false) throw paneError(created.message);
  const paneId = created.stdout.trim();
  if (!/^%\d+$/.test(paneId)) throw paneError("no pane ID in tmux's answer.");

  // One shell word, so a Pi path with spaces runs as one program.
  const typed = await tmux("send-keys", "-t", paneId, "-l", `'${input.command.replaceAll("'", "'\\''")}'`);
  const started = typed.ok ? await tmux("send-keys", "-t", paneId, "Enter") : typed;
  if (started.ok === false) {
    await run(input.socket, ["kill-pane", "-t", paneId], { timeoutMs: 5_000 });
    throw paneError(started.message);
  }

  if (input.focus !== false) {
    // Creating a pane without -d only makes it active in its window; switch-client is what moves a client to it.
    // Focus is cosmetic: Pi already runs, so a client that detached meanwhile must not fail the launch.
    const clients = await tmux("list-clients", "-t", input.paneId, "-F", "#{client_name}");
    for (const client of clients.ok ? clients.stdout.split("\n").filter(Boolean) : []) {
      await tmux("switch-client", "-c", client, "-t", paneId);
    }
  }
  return paneId;
}
