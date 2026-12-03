import type { HerdrClient } from "./project-agent.ts";
import { createHerdrClient } from "./project-agent.ts";
import type { HerdrLocation, SessionInfo } from "./types.ts";

type RecordValue = Record<string, unknown>;

type SnapshotResult = Awaited<ReturnType<HerdrClient["run"]>>;

// In-flight snapshots by Herdr API socket; `undefined` is the Herdr session in this process's environment.
const activeSnapshots = new Map<string | undefined, Promise<SnapshotResult>>();

function readSnapshot(client: HerdrClient, socketPath: string | undefined): Promise<SnapshotResult> {
  return client.run(["api", "snapshot"], { timeoutMs: 3_000, ...(socketPath ? { env: { HERDR_SOCKET_PATH: socketPath } } : {}) });
}

function readCurrentSnapshot(client: HerdrClient, socketPath: string | undefined): Promise<SnapshotResult> {
  const active = activeSnapshots.get(socketPath);
  if (active) return active;
  const snapshot = readSnapshot(client, socketPath);
  activeSnapshots.set(socketPath, snapshot);
  void snapshot.finally(() => { activeSnapshots.delete(socketPath); });
  return snapshot;
}

let activeAppListing: Promise<Awaited<ReturnType<HerdrClient["run"]>>> | undefined;

/** One `herdr-app ls` per concurrent list burst; a settled listing is never reused. */
function readCurrentAppListing(client: HerdrClient): Promise<Awaited<ReturnType<HerdrClient["run"]>>> {
  if (activeAppListing) return activeAppListing;
  activeAppListing = client.run(["ls"], { timeoutMs: 3_000 });
  void activeAppListing.finally(() => { activeAppListing = undefined; });
  return activeAppListing;
}

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const item = record(value)?.[key];
  return typeof item === "string" && item.length > 0 ? item : undefined;
}

function recordsField(value: unknown, key: string): RecordValue[] | undefined {
  const items = record(value)?.[key];
  return Array.isArray(items) && items.every((item) => record(item) !== undefined)
    ? items as RecordValue[]
    : undefined;
}

function unavailable(paneId: string, reason: Extract<HerdrLocation, { status: "unavailable" }>['reason'], detail?: string): HerdrLocation {
  return { status: "unavailable", paneId, reason, ...(detail ? { detail } : {}) };
}

type LocationOptions = {
  client?: HerdrClient;
  appClient?: HerdrClient;
  now?: () => number;
  sessionPaths?: ReadonlyMap<string, string>;
  /** Herdr API socket of each session's own Herdr session; sessions without one use this process's. */
  socketPaths?: ReadonlyMap<string, string>;
};

/**
 * Resolve every Herdr-hosted session against live Herdr state: one TUI
 * snapshot per Herdr session for TUI panes, one `herdr-app ls` for Herdr app terminals.
 * Workspace and tab are always read live and never cached.
 */
export async function resolveHerdrLocations(sessions: SessionInfo[], options: LocationOptions = {}): Promise<SessionInfo[]> {
  const appHosted = sessions.filter((session) => session.herdrTerminalId && !session.herdrPaneId);
  if (appHosted.length === 0) return resolveTuiLocations(sessions, options);
  const [tuiResolved, appLocations] = await Promise.all([
    resolveTuiLocations(sessions, options),
    resolveAppLocations(appHosted, options),
  ]);
  return tuiResolved.map((session) => {
    const herdrLocation = appLocations.get(session.id) ?? session.herdrLocation ?? { status: "not_hosted" };
    return { ...session, herdrLocation };
  });
}

async function resolveAppLocations(sessions: SessionInfo[], options: LocationOptions): Promise<Map<string, HerdrLocation>> {
  const client = options.appClient ?? createHerdrClient({ bin: "herdr-app", missingMessage: "'herdr-app' is not on PATH." });
  const result = await readCurrentAppListing(client);
  const locate = (fn: (terminalId: string) => HerdrLocation) => new Map(sessions.map((session) => [session.id, fn(session.herdrTerminalId!)]));
  if (result.ok === false) {
    const reason = result.error.code === "HERDR_UNAVAILABLE" ? "herdr_unavailable" : "command_failed";
    return locate((terminalId) => unavailable(terminalId, reason, result.error.message));
  }
  const spaces = recordsField(result.data, "spaces");
  if (!spaces) return locate((terminalId) => unavailable(terminalId, "invalid_response", "herdr-app ls omitted spaces."));

  const refreshedAt = (options.now ?? Date.now)();
  const byTerminal = new Map<string, HerdrLocation>();
  for (const space of spaces) {
    const spaceId = stringField(space, "id");
    for (const tab of recordsField(space, "tabs") ?? []) {
      const tabId = stringField(tab, "id");
      for (const terminal of recordsField(tab, "terminals") ?? []) {
        const terminalId = stringField(terminal, "terminal");
        const paneId = stringField(terminal, "pane");
        if (!spaceId || !tabId || !terminalId || !paneId) continue;
        byTerminal.set(terminalId, {
          status: "current",
          // Unnamed spaces and tabs have no name in ls; their id is the only label there is.
          workspace: { id: spaceId, label: stringField(space, "name") ?? spaceId },
          tab: { id: tabId, label: stringField(tab, "name") ?? tabId },
          paneId,
          refreshedAt,
        });
      }
    }
  }
  return locate((terminalId) => byTerminal.get(terminalId)
    ?? unavailable(terminalId, "pane_missing", "The hosted Pi terminal is not shown in the Herdr window."));
}

async function resolveTuiLocations(sessions: SessionInfo[], options: LocationOptions): Promise<SessionInfo[]> {
  const hosted = sessions.filter((session) => session.herdrPaneId);
  if (hosted.length === 0) {
    // Preserve the upstream roster byte-for-byte in installations where Herdr
    // is not in use: no subprocess and no additive rendering/state.
    return sessions;
  }

  const client = options.client ?? createHerdrClient();
  // Each named Herdr session is its own server with its own socket and its own
  // workspace-qualified pane ids, so a session is only looked up in the
  // snapshot of the Herdr session it registered.
  const socketOf = (session: SessionInfo) => options.socketPaths?.get(session.id);
  const locators = new Map(await Promise.all([...new Set(hosted.map(socketOf))].map(async (socketPath) => {
    // Injected clients remain isolated for deterministic tests. Production calls
    // share only an already-in-flight snapshot, collapsing concurrent list bursts
    // without caching a result for a later request.
    const snapshotResult = await (options.client ? readSnapshot(client, socketPath) : readCurrentSnapshot(client, socketPath));
    return [socketPath, snapshotLocator(snapshotResult, options)] as const;
  })));
  return sessions.map((session): SessionInfo => session.herdrPaneId
    ? { ...session, herdrLocation: locators.get(socketOf(session))!(session.id, session.herdrPaneId) }
    : { ...session, herdrLocation: { status: "not_hosted" } });
}

function snapshotLocator(snapshotResult: SnapshotResult, options: LocationOptions): (sessionId: string, paneId: string) => HerdrLocation {
  if (snapshotResult.ok === false) {
    const reason = snapshotResult.error.code === "HERDR_UNAVAILABLE"
      ? "herdr_unavailable"
      : snapshotResult.error.code === "HERDR_UNSUPPORTED_VERSION"
        ? "unsupported"
        : "command_failed";
    return (_sessionId, paneId) => unavailable(paneId, reason, snapshotResult.error.message);
  }

  const envelope = record(snapshotResult.data);
  const snapshot = record(envelope?.snapshot) ?? envelope;
  const panes = recordsField(snapshot, "panes");
  const tabs = recordsField(snapshot, "tabs");
  const workspaces = recordsField(snapshot, "workspaces");
  if (!panes || !tabs || !workspaces) {
    return (_sessionId, paneId) => unavailable(paneId, "invalid_response", "Herdr snapshot omitted panes, tabs, or workspaces.");
  }

  const refreshedAt = (options.now ?? Date.now)();
  const keyed = (items: RecordValue[], key: string): Array<[string, RecordValue]> => items.flatMap((item) => {
    const id = stringField(item, key);
    return id ? [[id, item]] : [];
  });
  const panesById = new Map(keyed(panes, "pane_id"));
  const panesBySessionPath = new Map<string, RecordValue | null>();
  for (const pane of panes) {
    const agentSession = record(pane.agent_session);
    const sessionPath = agentSession
      && stringField(agentSession, "kind") === "path"
      && stringField(agentSession, "source") === "herdr:pi"
      ? stringField(agentSession, "value")
      : undefined;
    if (!sessionPath) continue;
    panesBySessionPath.set(sessionPath, panesBySessionPath.has(sessionPath) ? null : pane);
  }
  const tabsById = new Map(keyed(tabs, "tab_id"));
  const workspacesById = new Map(keyed(workspaces, "workspace_id"));

  return (sessionId, paneId) => {
    // Pane ids are workspace-qualified launch aliases and change when a pane is
    // moved. New clients register the Pi session file, which Herdr carries with
    // the terminal across moves. Older clients fall back to a direct pane-id
    // lookup and explicitly become unavailable after a move.
    const sessionPath = options.sessionPaths?.get(sessionId);
    const pane = sessionPath
      ? panesBySessionPath.get(sessionPath)
      : panesById.get(paneId);
    if (pane === null) return unavailable(paneId, "invalid_response", "Multiple Herdr panes advertise the same Pi session identity.");
    if (!pane) return unavailable(paneId, "pane_missing", "The hosted Pi session is absent from the current Herdr snapshot.");
    const currentPaneId = stringField(pane, "pane_id");
    const tabId = stringField(pane, "tab_id");
    const workspaceId = stringField(pane, "workspace_id");
    const tab = tabId ? tabsById.get(tabId) : undefined;
    const workspace = workspaceId ? workspacesById.get(workspaceId) : undefined;
    const tabLabel = stringField(tab, "label");
    const workspaceLabel = stringField(workspace, "label");
    if (!currentPaneId || !tabId || !workspaceId || !tabLabel || !workspaceLabel) {
      return unavailable(paneId, "invalid_response", "Herdr snapshot could not resolve the pane's current labeled tab and workspace.");
    }
    return {
      status: "current",
      workspace: { id: workspaceId, label: workspaceLabel },
      tab: { id: tabId, label: tabLabel },
      paneId: currentPaneId,
      refreshedAt,
    };
  };
}
