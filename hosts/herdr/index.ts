import type { PaneHost } from "../host.ts";
import { locateHerdr } from "./location.ts";
import { openHerdrAppPane, openHerdrTuiPane } from "./panes.ts";

/** Herdr, TUI and desktop app. The TUI joins its panes on the Pi session file; the app's terminal address is stable. */
export const herdrHost: PaneHost = {
  name: "Herdr",
  kinds: {
    "herdr-tui": { label: "the Herdr TUI", placements: ["pane"] },
    "herdr-app": { label: "the Herdr app", placements: ["pane", "tab", "space"] },
  },
  detect: (env, pi) => {
    // The TUI wins when nested inside an app terminal.
    const paneId = env.HERDR_PANE_ID?.trim();
    // A broker started from another Herdr session must read this pane from its own Herdr server.
    if (paneId) return { pane: { kind: "herdr-tui", id: paneId }, sessionFile: pi.sessionFile, apiSocket: env.HERDR_SOCKET_PATH?.trim() };
    const terminalId = env.HC_TERMINAL_ID?.trim();
    return terminalId ? { pane: { kind: "herdr-app", id: terminalId } } : undefined;
  },
  open: ({ pane }, launch) => pane.kind === "herdr-app"
    ? openHerdrAppPane({ ...launch, terminalId: pane.id })
    : openHerdrTuiPane(launch),
  locate: locateHerdr,
};

/** Outside any multiplexer, a project pane opens as the Herdr TUI would. */
export { openHerdrTuiPane as openOutsideAnyHost };
