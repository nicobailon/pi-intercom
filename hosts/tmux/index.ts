import type { PaneHost } from "../host.ts";
import { locateTmux } from "./location.ts";
import { openTmuxPane } from "./panes.ts";

export const tmuxHost: PaneHost = {
  name: "tmux",
  kinds: { tmux: { label: "tmux", placements: ["pane", "tab", "space"] } },
  // tmux sets both in every pane; TMUX is "<socket path>,<server pid>,<session>", and the path may hold commas.
  detect: (env) => {
    const paneId = env.TMUX_PANE?.trim();
    const socket = env.TMUX?.replace(/,\d+,\d+$/, "");
    return paneId && socket ? { pane: { kind: "tmux", id: paneId }, apiSocket: socket } : undefined;
  },
  open: ({ pane, apiSocket }, launch) => openTmuxPane({ ...launch, paneId: pane.id, socket: apiSocket! }),
  locate: locateTmux,
};
