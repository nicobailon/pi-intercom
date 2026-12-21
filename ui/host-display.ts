import { notHostedNote } from "../broker/host-fields.ts";
import { HOST_ERROR, hostName, shortHostId } from "../hosts/index.ts";
import type { SessionInfo } from "../types.ts";

/**
 * Where a session runs, as text. "full" keeps every ID whole, for `list`,
 * whose filters take them; "compact" uses each host's short IDs, for the
 * 88-column views.
 */
export function locationText(session: SessionInfo, mode: "full" | "compact"): string | undefined {
  const location = session.hostLocation;
  if (!location) return notHostedNote(session);
  const name = hostName(location.kind);
  const id = (value: string) => mode === "full" ? value : shortHostId(location.kind, value);
  if (location.status === "unavailable") {
    // A host_error is a bug in that host's adapter; the broker's console is discarded, so its message shows here.
    const error = location.reason === HOST_ERROR && location.detail ? `: ${location.detail}` : "";
    return mode === "full"
      ? `${name} location unavailable: ${location.reason} (pane ${location.paneId})${error}`
      : `${name} unavailable (${location.reason}, pane ${id(location.paneId)})${error}`;
  }
  const place = `${location.workspace.label} [${id(location.workspace.id)}] / ${location.tab.label} [${id(location.tab.id)}]`;
  return mode === "full" ? `${name} ${place} / pane ${location.paneId}` : `${place} / ${id(location.paneId)}`;
}
