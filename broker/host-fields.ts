import type { DetectedPane } from "../hosts/host.ts";
import { HERDR_LOCATION_REASONS, type HerdrLocation, type HostLocation, type HostPane, type SessionInfo, type SessionRegistration } from "../types.ts";

/*
 * The hosted pane on the wire: the generic hostPane and hostLocation, and the
 * older Herdr fields, still sent and read so older and newer pi-intercom
 * versions share one broker. This is the one place that translates between them.
 */

function isHerdr(kind: string): boolean {
  return kind === "herdr-tui" || kind === "herdr-app";
}

/** A Herdr hostLocation in the older field's shape and reasons. */
function toHerdrLocation(location: HostLocation): HerdrLocation {
  const { kind: _kind, ...rest } = location;
  if (rest.status !== "unavailable") return rest;
  return { ...rest, reason: HERDR_LOCATION_REASONS.find((reason) => reason === rest.reason) ?? "command_failed" };
}

function herdrAliases(pane: HostPane): Pick<SessionInfo, "herdrPaneId" | "herdrTerminalId"> {
  if (pane.kind === "herdr-tui") return { herdrPaneId: pane.id };
  if (pane.kind === "herdr-app") return { herdrTerminalId: pane.id };
  return {};
}

/** A pane from either field set; an older client sends only the Herdr ones. The TUI wins, as it does in detection. */
function paneOf(session: Pick<SessionInfo, "hostPane" | "herdrPaneId" | "herdrTerminalId">): HostPane | undefined {
  // Only the kind and ID, so nothing else a client put in hostPane reaches the public roster.
  if (session.hostPane) return { kind: session.hostPane.kind, id: session.hostPane.id };
  if (session.herdrPaneId) return { kind: "herdr-tui", id: session.herdrPaneId };
  if (session.herdrTerminalId) return { kind: "herdr-app", id: session.herdrTerminalId };
  return undefined;
}

/** What a client registers for its pane: both field sets, and the hints only the broker reads. */
export function registrationHostFields(detected: DetectedPane | undefined): Pick<SessionRegistration, "hostPane" | "herdrPaneId" | "herdrTerminalId" | "herdrSessionPath" | "herdrSocketPath" | "tmuxSocketPath"> {
  if (!detected) return {};
  return {
    hostPane: detected.pane,
    ...herdrAliases(detected.pane),
    ...(detected.sessionFile ? { herdrSessionPath: detected.sessionFile } : {}),
    ...(detected.apiSocket ? { [detected.pane.kind === "tmux" ? "tmuxSocketPath" : "herdrSocketPath"]: detected.apiSocket } : {}),
  };
}

/** "not under Herdr", for a session the roster marks not_hosted for older clients and no host locates. */
export function notHostedNote(session: SessionInfo): string | undefined {
  return !session.hostLocation && session.herdrLocation?.status === "not_hosted" ? "not under Herdr" : undefined;
}

/** The registered hints as the broker hands them to a host's lookup. */
export function brokerHostHints(registration: SessionRegistration): Pick<DetectedPane, "sessionFile" | "apiSocket"> {
  const apiSocket = paneOf(registration)?.kind === "tmux" ? registration.tmuxSocketPath : registration.herdrSocketPath;
  return {
    ...(registration.herdrSessionPath ? { sessionFile: registration.herdrSessionPath } : {}),
    ...(apiSocket ? { apiSocket } : {}),
  };
}

/** The pane fields the broker publishes for a registration: both field sets, never the hints. */
export function publishedHostFields(registration: SessionRegistration): Pick<SessionInfo, "hostPane" | "herdrPaneId" | "herdrTerminalId"> {
  const pane = paneOf(registration);
  return pane ? { hostPane: pane, ...herdrAliases(pane) } : {};
}

/**
 * Add each session's hostLocation, and herdrLocation for older clients: a
 * Herdr pane's location, or not_hosted for every other session once any
 * session in the list is in a Herdr pane, as the roster always did.
 */
export function withLocations(sessions: SessionInfo[], locations: ReadonlyMap<string, HostLocation>): SessionInfo[] {
  const anyHerdr = sessions.some((session) => session.hostPane && isHerdr(session.hostPane.kind));
  return sessions.map((session) => {
    const hostLocation = locations.get(session.id);
    const located = hostLocation ? { ...session, hostLocation } : session;
    if (!anyHerdr) return located;
    if (!hostLocation || !isHerdr(hostLocation.kind)) return { ...located, herdrLocation: { status: "not_hosted" } };
    return { ...located, herdrLocation: toHerdrLocation(hostLocation) };
  });
}

/** A roster as a newer client reads it: hostPane and hostLocation filled in from an older broker's Herdr fields. */
export function normalizeRoster(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.map((session) => {
    const hostPane = paneOf(session);
    if (!hostPane) return session;
    const fromHerdr = session.herdrLocation && session.herdrLocation.status !== "not_hosted"
      ? { ...session.herdrLocation, kind: hostPane.kind }
      : undefined;
    const hostLocation = session.hostLocation ?? fromHerdr;
    return { ...session, hostPane, ...(hostLocation ? { hostLocation } : {}) };
  });
}
