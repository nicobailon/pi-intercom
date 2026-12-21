import type { PaneHost, ProjectLaunch } from "../host.ts";
import { locateHerdr } from "./location.ts";
import { currentHerdrHost, openHerdrAppPane, openHerdrTuiPane } from "./panes.ts";

/** Herdr, TUI and desktop app. The TUI joins its panes on the Pi session file; the app's terminal address is stable. */
export const herdrHost: PaneHost = {
  name: "Herdr",
  // The TUI only splits beside the caller; the app's window can also open a space.
  kinds: {
    "herdr-tui": { label: "the Herdr TUI", placements: ["pane"] },
    "herdr-app": { label: "the Herdr app", placements: ["pane", "space"] },
  },
  detect: (env, pi) => {
    const host = currentHerdrHost(env);
    if (!host) return undefined;
    // A broker started from another Herdr session must read this pane from its own Herdr server.
    return host.kind === "tui"
      ? { pane: { kind: "herdr-tui", id: host.paneId }, sessionFile: pi.sessionFile, apiSocket: env.HERDR_SOCKET_PATH?.trim() }
      : { pane: { kind: "herdr-app", id: host.terminalId } };
  },
  open: (from, launch) => from.kind === "herdr-app"
    ? openHerdrAppPane({ ...launch, terminalId: from.id })
    : openHerdrTuiPane(launch),
  locate: (sessions) => locateHerdr(sessions),
};

/** Outside any multiplexer, a project pane opens as the Herdr TUI would, as it always did. */
export function openOutsideAnyHost(launch: ProjectLaunch): Promise<string> {
  return openHerdrTuiPane(launch);
}
