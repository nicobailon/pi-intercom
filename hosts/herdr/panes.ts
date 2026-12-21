import { realpathSync, statSync } from "fs";
import { basename, resolve } from "path";
import type { ProjectPlacement } from "../../config.ts";
import { sameCwd } from "../../cwd.ts";
import type { ProjectPaneLaunch } from "../../project-agent.ts";
import { APP_MISSING, createHerdrClient, error, HC_MISSING, type HerdrClient, type HerdrErrorCode, type HerdrResult } from "./client.ts";

/** Which Herdr hosts this process. The TUI wins when nested inside an app terminal. */
export type HerdrHost = { kind: "tui"; paneId: string } | { kind: "app"; terminalId: string };

export function currentHerdrHost(env: NodeJS.ProcessEnv = process.env): HerdrHost | undefined {
  const paneId = env.HERDR_PANE_ID?.trim();
  if (paneId) return { kind: "tui", paneId };
  const terminalId = env.HC_TERMINAL_ID?.trim();
  if (terminalId) return { kind: "app", terminalId };
  return undefined;
}

function formatHerdrError(input: { code: HerdrErrorCode; message: string }): string {
  return `Herdr project pane error (${input.code}): ${input.message}`;
}

function parseHerdrVersion(value: string): { major: number; minor: number; patch: number } | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : undefined;
}

function supportsRawPanes(version: { major: number; minor: number; patch: number }): boolean {
  return version.major > 0 || version.minor > 7 || (version.minor === 7 && version.patch >= 5);
}

async function detectHerdr(client: HerdrClient, signal?: AbortSignal): Promise<HerdrResult<{ versionText: string }>> {
  const result = await client.run<string>(["--version"], { timeoutMs: 3_000, signal, textOk: true });
  if (result.ok === false) return result;
  const versionText = typeof result.data === "string" ? result.data : JSON.stringify(result.data);
  const version = parseHerdrVersion(versionText);
  if (!version) return error("VALIDATION_ERROR", `Could not parse the Herdr version from '${versionText}'.`);
  if (!supportsRawPanes(version)) return error("HERDR_UNSUPPORTED_VERSION", `Herdr ${versionText} does not support raw panes. Upgrade to Herdr 0.7.5 or newer.`);
  return { ok: true, data: { versionText } };
}

function extractPaneId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const pane = record.pane && typeof record.pane === "object" && !Array.isArray(record.pane) ? record.pane as Record<string, unknown> : record;
  for (const key of ["pane_id", "paneId", "id"]) {
    if (typeof pane[key] === "string") return pane[key];
  }
  return undefined;
}

function resolveProjectRoot(cwd: string): string {
  const resolved = resolve(cwd);
  const stat = statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Project target '${resolved}' is not a directory.`);
  }
  return realpathSync(resolved);
}

function projectCommand(): string {
  return process.env.PI_INTERCOM_PI_BIN?.trim() || process.env.PI_BIN?.trim() || "pi";
}

/** Open a Pi pane for a project in whichever Herdr hosts this session. `placement` applies to the Herdr app only. */
export function openProjectPane(input: { cwd: string; focus?: boolean; placement?: ProjectPlacement; signal?: AbortSignal }): Promise<ProjectPaneLaunch> {
  const host = currentHerdrHost();
  return host?.kind === "app"
    ? openHerdrAppPane({ ...input, terminalId: host.terminalId })
    : openHerdrTuiPane(input);
}

export async function openHerdrTuiPane(input: {
  cwd: string;
  focus?: boolean;
  client?: HerdrClient;
  signal?: AbortSignal;
}): Promise<ProjectPaneLaunch> {
  const projectRoot = resolveProjectRoot(input.cwd);
  const client = input.client ?? createHerdrClient();
  const detected = await detectHerdr(client, input.signal);
  if (detected.ok === false) throw new Error(formatHerdrError(detected.error));

  const splitArgs = ["pane", "split", "--current", "--direction", "right", "--cwd", projectRoot];
  if (input.focus !== false) splitArgs.push("--focus");
  const split = await client.run(splitArgs, { timeoutMs: 15_000, signal: input.signal });
  if (split.ok === false) throw new Error(formatHerdrError(split.error));
  const paneId = extractPaneId(split.data);
  if (!paneId) throw new Error("Herdr project pane error (PANE_GONE): pane split returned no pane id.");

  const command = projectCommand();
  const started = await client.run(["pane", "run", paneId, command], { timeoutMs: 15_000, signal: input.signal });
  if (started.ok === false) {
    await client.run(["pane", "close", paneId], { timeoutMs: 5_000 });
    throw new Error(formatHerdrError(started.error));
  }

  return { paneId, projectRoot, command };
}

/**
 * Herdr app: start Pi in a herdr-core terminal labeled with the caller's space
 * and tab, which the window shows as a split beside the caller (the TUI's
 * `pane split --current --direction right`).
 */
export async function openHerdrAppPane(input: {
  cwd: string;
  focus?: boolean;
  placement?: ProjectPlacement;
  terminalId: string;
  hc?: HerdrClient;
  app?: HerdrClient;
  signal?: AbortSignal;
}): Promise<ProjectPaneLaunch> {
  const projectRoot = resolveProjectRoot(input.cwd);
  const hc = input.hc ?? createHerdrClient({ bin: "hc", missingMessage: HC_MISSING });
  const caller = await hc.run<{ labels?: Record<string, unknown> }>(["get", input.terminalId, "--json"], { timeoutMs: 5_000, signal: input.signal });
  if (caller.ok === false) throw new Error(formatHerdrError(caller.error));
  const space = caller.data.labels?.["herdr.space"];
  const tab = caller.data.labels?.["herdr.tab"];
  if (typeof space !== "string" || typeof tab !== "string") {
    throw new Error(`Herdr project pane error (NOT_FOUND): terminal ${input.terminalId} is not shown in the Herdr window (no herdr.space/herdr.tab labels).`);
  }

  const app = input.app ?? createHerdrClient({ bin: "herdr-app", missingMessage: APP_MISSING });
  const command = projectCommand();
  // herdr-core's daemon resolves the command on its own PATH, which may lack pi (mise, nvm): run it with the caller's PATH.
  const argv = process.env.PATH ? ["/usr/bin/env", `PATH=${process.env.PATH}`, command] : [command];
  let labels = ["--label", `herdr.space=${space}`, "--label", `herdr.tab=${tab}`];
  if (input.placement === "space") {
    const target = await spaceForFolder(app, hc, space, projectRoot, input.signal);
    if (target === "new") {
      // space.new shows and focuses the new space itself, whatever `focus` says.
      // Unlike hc run, space.new has no known --keep, so a shell may not stay open when Pi exits.
      const args = { name: basename(projectRoot) || undefined, folder: projectRoot, argv };
      const created = await app.run<{ terminal?: unknown }>(["do", "space.new", JSON.stringify(args)], { timeoutMs: 15_000, signal: input.signal });
      if (created.ok === false) throw new Error(formatHerdrError(created.error));
      if (typeof created.data.terminal !== "string") throw new Error("Herdr project pane error (PANE_GONE): space.new returned no terminal.");
      return { paneId: created.data.terminal, projectRoot, command };
    }
    // Without a tab label, the window opens the terminal in a new tab of that space.
    if (target) labels = ["--label", `herdr.space=${target}`];
  }

  // --no-parent: the peer must outlive the caller. --keep: a shell stays in the pane when Pi exits, as in the TUI.
  const started = await hc.run<{ address?: unknown }>([
    "run", "--bg", "--json", "--no-parent", "--keep", "--cwd", projectRoot, ...labels, "--", ...argv,
  ], { timeoutMs: 15_000, signal: input.signal });
  if (started.ok === false) throw new Error(formatHerdrError(started.error));
  const terminal = started.data.address;
  if (typeof terminal !== "string") throw new Error("Herdr project pane error (PANE_GONE): hc run returned no terminal address.");

  if (input.focus !== false) {
    // Focus is cosmetic: the terminal already runs, so a missing or closed window must not fail the launch.
    // The window picks up a new labeled terminal shortly after hc run returns: retry for up to ~2s.
    for (let attempt = 0; attempt < 20; attempt++) {
      const focused = await app.run(["do", "pane.focus", "--terminal", terminal], { timeoutMs: 5_000, signal: input.signal });
      if (focused.ok || focused.error.code === "HERDR_UNAVAILABLE" || input.signal?.aborted) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }

  return { paneId: terminal, projectRoot, command };
}

type ListedSpace = { id?: unknown; machine?: unknown; tabs?: Array<{ terminals?: Array<{ terminal?: unknown }> }> };

/**
 * For placement "space": undefined keeps the pane beside the caller (the
 * caller's space is in this folder), a space id reuses the first local space
 * in it, and "new" asks for a new space. A space is where its first terminal's
 * program runs now, as Herdr names it; `ls`'s `folder` is only where the space
 * was made and goes stale.
 */
async function spaceForFolder(app: HerdrClient, hc: HerdrClient, callerSpace: string, folder: string, signal?: AbortSignal): Promise<string | undefined> {
  const listed = await app.run<{ spaces?: ListedSpace[] }>(["ls"], { timeoutMs: 5_000, signal });
  if (listed.ok === false) throw new Error(formatHerdrError(listed.error));
  const spaces = (Array.isArray(listed.data.spaces) ? listed.data.spaces : [])
    .filter((space): space is ListedSpace & { id: string } => space.machine == null && typeof space.id === "string");
  const inFolder = await Promise.all(spaces.map(async (space) => {
    const first = space.tabs?.[0]?.terminals?.[0]?.terminal;
    if (typeof first !== "string") return false;
    const got = await hc.run<{ cwd?: unknown; foreground?: { cwd?: unknown } }>(["get", first, "--json"], { timeoutMs: 5_000, signal });
    // hc's own cwd lags behind a program that changed directory; the foreground process's is current.
    const cwd = got.ok ? got.data.foreground?.cwd ?? got.data.cwd : undefined;
    return typeof cwd === "string" && sameCwd(cwd, folder);
  }));
  if (spaces.some((space, index) => space.id === callerSpace && inFolder[index])) return undefined;
  const existing = spaces.find((_, index) => inFolder[index]);
  return existing ? existing.id : "new";
}
