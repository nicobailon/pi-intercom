import type { HostLocation } from "../../types.ts";
import type { HostLookup } from "../host.ts";
import { runTmux, type TmuxReason, type TmuxResult } from "./client.ts";

type Place = { workspace: { id: string; label: string }; tab: { id: string; label: string } };
type Listing = { ok: true; places: Map<string, Place> } | { ok: false; reason: TmuxReason };

const FIELDS = ["pane_id", "session_id", "window_id", "session_name", "window_name"];

function readListing(result: TmuxResult): Listing {
  if (result.ok === false) return result;
  const places = new Map<string, Place>();
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const fields = line.split("\t");
    if (fields.length !== FIELDS.length) return { ok: false, reason: "invalid_response" };
    const [paneId, sessionId, windowId, sessionName, windowName] = fields as [string, string, string, string, string];
    // A window linked into several sessions is listed once in each; the first one stands.
    if (!places.has(paneId)) places.set(paneId, { workspace: { id: sessionId, label: sessionName }, tab: { id: windowId, label: windowName } });
  }
  return { ok: true, places };
}

// Every client's heartbeat is a list: lists in flight together share one list-panes per server. Nothing is kept after it ends.
const inFlight = new Map<string, Promise<Listing>>();

function listPanes(socket: string): Promise<Listing> {
  const pending = inFlight.get(socket);
  if (pending) return pending;
  const started = runTmux(socket, ["list-panes", "-a", "-F", FIELDS.map((field) => `#{${field}}`).join("\t")], { timeoutMs: 3_000 }).then(readListing);
  inFlight.set(socket, started);
  void started.finally(() => inFlight.delete(socket));
  return started;
}

/** Locate tmux-hosted sessions with one live `list-panes` per tmux server, so a server that is down or hung fails only its own sessions. */
export async function locateTmux(sessions: readonly HostLookup[]): Promise<Map<string, HostLocation>> {
  const refreshedAt = Date.now();
  return new Map(await Promise.all(sessions.map(async ({ sessionId, pane, apiSocket }): Promise<[string, HostLocation]> => {
    const unavailable = (reason: TmuxReason, detail?: string): [string, HostLocation] =>
      [sessionId, { status: "unavailable", kind: pane.kind, paneId: pane.id, reason, ...(detail ? { detail } : {}) }];
    // Every server has a %0: without its socket, a pane would be found on the wrong one.
    if (!apiSocket) return unavailable("tmux_unavailable", "The session registered no tmux socket.");
    const listing = await listPanes(apiSocket);
    // No detail: every peer would see it, and tmux's messages name the socket, which is the broker's alone.
    if (listing.ok === false) return unavailable(listing.reason);
    const place = listing.places.get(pane.id);
    if (!place) return unavailable("pane_missing", "The pane is not on its tmux server.");
    return [sessionId, { status: "current", kind: pane.kind, ...place, paneId: pane.id, refreshedAt }];
  })));
}
