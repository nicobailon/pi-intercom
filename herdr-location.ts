import type { HerdrClient } from "./project-agent.ts";
import { createHerdrClient } from "./project-agent.ts";
import type { HerdrLocation, SessionInfo } from "./types.ts";

type RecordValue = Record<string, unknown>;

let activeSnapshot: Promise<Awaited<ReturnType<HerdrClient["run"]>>> | undefined;

function readCurrentSnapshot(client: HerdrClient): Promise<Awaited<ReturnType<HerdrClient["run"]>>> {
  if (activeSnapshot) return activeSnapshot;
  activeSnapshot = client.run(["api", "snapshot"], { timeoutMs: 3_000 });
  void activeSnapshot.finally(() => { activeSnapshot = undefined; });
  return activeSnapshot;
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

type LocationOptions = { client?: HerdrClient; appClient?: HerdrClient; now?: () => number; sessionPaths?: ReadonlyMap<string, string> };

/**
 * Resolve every Herdr-hosted session against live Herdr state: one TUI
 * snapshot for TUI panes, one `herdr-app ls` for Herdr app terminals.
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
  // Injected clients remain isolated for deterministic tests. Production calls
  // share only an already-in-flight snapshot, collapsing concurrent list bursts
  // without caching a result for a later request.
  const snapshotResult = await (options.client
    ? client.run(["api", "snapshot"], { timeoutMs: 3_000 })
    : readCurrentSnapshot(client));
  if (snapshotResult.ok === false) {
    const reason = snapshotResult.error.code === "HERDR_UNAVAILABLE"
      ? "herdr_unavailable"
      : snapshotResult.error.code === "HERDR_UNSUPPORTED_VERSION"
        ? "unsupported"
        : "command_failed";
    return sessions.map((session) => session.herdrPaneId
      ? { ...session, herdrLocation: unavailable(session.herdrPaneId, reason, snapshotResult.error.message) }
      : { ...session, herdrLocation: { status: "not_hosted" } });
  }

  const envelope = record(snapshotResult.data);
  const snapshot = record(envelope?.snapshot) ?? envelope;
  const panes = recordsField(snapshot, "panes");
  const tabs = recordsField(snapshot, "tabs");
  const workspaces = recordsField(snapshot, "workspaces");
  if (!panes || !tabs || !workspaces) {
    return sessions.map((session) => session.herdrPaneId
      ? { ...session, herdrLocation: unavailable(session.herdrPaneId, "invalid_response", "Herdr snapshot omitted panes, tabs, or workspaces.") }
      : { ...session, herdrLocation: { status: "not_hosted" } });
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

  return sessions.map((session): SessionInfo => {
    const paneId = session.herdrPaneId;
    if (!paneId) return { ...session, herdrLocation: { status: "not_hosted" } };
    // Pane ids are workspace-qualified launch aliases and change when a pane is
    // moved. New clients register the Pi session file, which Herdr carries with
    // the terminal across moves. Older clients fall back to a direct pane-id
    // lookup and explicitly become unavailable after a move.
    const sessionPath = options.sessionPaths?.get(session.id);
    const pane = sessionPath
      ? panesBySessionPath.get(sessionPath)
      : panesById.get(paneId);
    if (pane === null) {
      return { ...session, herdrLocation: unavailable(paneId, "invalid_response", "Multiple Herdr panes advertise the same Pi session identity.") };
    }
    if (!pane) return { ...session, herdrLocation: unavailable(paneId, "pane_missing", "The hosted Pi session is absent from the current Herdr snapshot.") };
    const currentPaneId = stringField(pane, "pane_id");
    const tabId = stringField(pane, "tab_id");
    const workspaceId = stringField(pane, "workspace_id");
    const tab = tabId ? tabsById.get(tabId) : undefined;
    const workspace = workspaceId ? workspacesById.get(workspaceId) : undefined;
    const tabLabel = stringField(tab, "label");
    const workspaceLabel = stringField(workspace, "label");
    if (!currentPaneId || !tabId || !workspaceId || !tabLabel || !workspaceLabel) {
      return { ...session, herdrLocation: unavailable(paneId, "invalid_response", "Herdr snapshot could not resolve the pane's current labeled tab and workspace.") };
    }
    return {
      ...session,
      herdrLocation: {
        status: "current",
        workspace: { id: workspaceId, label: workspaceLabel },
        tab: { id: tabId, label: tabLabel },
        paneId: currentPaneId,
        refreshedAt,
      },
    };
  });
}
