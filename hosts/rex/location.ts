import type { HostLocation } from "../../types.ts";
import type { HostLookup } from "../host.ts";
import { record, records, runRex, type RexReason, type RexResult } from "./client.ts";

function unavailable(blockId: string, reason: RexReason, detail: string): HostLocation {
  return { status: "unavailable", kind: "rex", paneId: blockId, reason, detail };
}

type SessionView = { workspace: { id: string; label: string }; tabs: Map<unknown, { id: string; label: string }> };

/** A `rex session inspect` answer, with each block's window, or undefined when it lacks any field read here. */
function readView(data: unknown): SessionView | undefined {
  const view = record(data);
  const windows = records(view?.windows);
  if (typeof view?.session_id !== "string" || typeof view.label !== "string" || !windows) return undefined;
  const tabs: SessionView["tabs"] = new Map();
  for (const window of windows) {
    const layers = records(window.layers);
    if (typeof window.window_id !== "string" || typeof window.label !== "string" || !layers) return undefined;
    const tab = { id: window.window_id, label: window.label };
    for (const layer of layers) {
      const blocks = records(layer.blocks);
      if (!blocks) return undefined;
      for (const block of blocks) if (!tabs.has(block.block_id)) tabs.set(block.block_id, tab);
    }
  }
  return { workspace: { id: view.session_id, label: view.label }, tabs };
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
  options: { now?: () => number } = {},
): Promise<Map<string, HostLocation>> {
  const refreshedAt = (options.now ?? Date.now)();
  const blockIds = [...new Set(sessions.map((session) => session.pane.id))];
  const located = new Map<string, HostLocation>();
  for (const blockId of blockIds) {
    if (located.has(blockId)) continue;
    const inspected = await inspect(blockId);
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
    const view = readView(inspected.data);
    if (!view) {
      located.set(blockId, unavailable(blockId, "invalid_response", "rex session inspect omitted a session or window id or label, or a window's layers or blocks."));
      continue;
    }
    for (const other of blockIds) {
      const tab = located.has(other) ? undefined : view.tabs.get(other);
      if (tab) located.set(other, { status: "current", kind: "rex", workspace: view.workspace, tab, paneId: other, refreshedAt });
    }
    if (!located.has(blockId)) located.set(blockId, unavailable(blockId, "pane_missing", "The block is not placed in any window of its session."));
  }
  return new Map(sessions.map((session) => [session.sessionId, located.get(session.pane.id)!]));
}
