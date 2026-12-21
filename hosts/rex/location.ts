import type { HostLocation } from "../../types.ts";
import type { HostLookup } from "../host.ts";
import { record, records, runRex, type Reason, type RexResult, type RunRex } from "./client.ts";

function unavailable(blockId: string, reason: Reason, detail: string): HostLocation {
  return { status: "unavailable", kind: "rex", paneId: blockId, reason, detail };
}

/** Where a session view places a block, or undefined when none of its windows holds it. */
function placeIn(view: Record<string, unknown>, blockId: string, refreshedAt: number): HostLocation | undefined {
  const holds = (window: Record<string, unknown>) => (records(window.layers) ?? [])
    .some((layer) => (records(layer.blocks) ?? []).some((block) => block.block_id === blockId));
  const window = records(view.windows)!.find(holds);
  if (!window) return undefined;
  if (typeof window.window_id !== "string" || typeof window.label !== "string") {
    return unavailable(blockId, "invalid_response", "rex session inspect omitted the window id or label.");
  }
  return {
    status: "current",
    kind: "rex",
    workspace: { id: view.session_id as string, label: view.label as string },
    tab: { id: window.window_id, label: window.label },
    paneId: blockId,
    refreshedAt,
  };
}

// Every client's heartbeat is a list: lists in flight together share one inspect per block. Nothing is kept after it ends.
const inFlight = new Map<string, Promise<RexResult>>();

function inspect(blockId: string): Promise<RexResult> {
  const pending = inFlight.get(blockId);
  if (pending) return pending;
  // A block ID finds its session, and it survives moves between windows and sessions, so it is the join key.
  const started = runRex(["session", "inspect", blockId, "--json"], { timeoutMs: 3_000, json: true });
  inFlight.set(blockId, started);
  void started.finally(() => inFlight.delete(blockId));
  return started;
}

/**
 * Locate Rex-hosted sessions against live Rex state. One `rex session inspect`
 * shows a block's whole session, so blocks in a session already read cost no
 * call of their own. Never cached: the next list sees a move.
 */
export async function locateRex(
  sessions: readonly HostLookup[],
  options: { run?: RunRex; now?: () => number } = {},
): Promise<Map<string, HostLocation>> {
  const refreshedAt = (options.now ?? Date.now)();
  // An injected runner stays isolated, for tests; only the real one shares in-flight inspects.
  const read = options.run
    ? (blockId: string) => options.run!(["session", "inspect", blockId, "--json"], { timeoutMs: 3_000, json: true })
    : inspect;
  const blockIds = [...new Set(sessions.map((session) => session.pane.id))];
  const located = new Map<string, HostLocation>();
  for (const blockId of blockIds) {
    if (located.has(blockId)) continue;
    const inspected = await read(blockId);
    if (inspected.ok === false) {
      if (inspected.reason === "pane_missing" || inspected.reason === "invalid_response") {
        located.set(blockId, unavailable(blockId, inspected.reason, inspected.message));
        continue;
      }
      // Not about this block (no server, a hung one, a failed run): the rest would fail the same way, each after its own timeout.
      for (const other of blockIds) {
        if (!located.has(other)) located.set(other, unavailable(other, inspected.reason, inspected.message));
      }
      break;
    }
    const view = record(inspected.data);
    if (typeof view?.session_id !== "string" || typeof view.label !== "string" || !records(view.windows)) {
      located.set(blockId, unavailable(blockId, "invalid_response", "rex session inspect omitted the session id, label or windows."));
      continue;
    }
    for (const other of blockIds) {
      const place = located.has(other) ? undefined : placeIn(view, other, refreshedAt);
      if (place) located.set(other, place);
    }
    if (!located.has(blockId)) located.set(blockId, unavailable(blockId, "pane_missing", "The block is not placed in any window of its session."));
  }
  return new Map(sessions.map((session) => [session.sessionId, located.get(session.pane.id)!]));
}
