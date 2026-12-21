import type { PaneHost } from "../host.ts";
import { locateRex } from "./location.ts";
import { openRexPane } from "./panes.ts";

export const rexHost: PaneHost = {
  name: "Rex",
  kinds: { rex: { label: "Rex", placements: ["pane", "tab", "space"] } },
  // Rex's own short form, as `rex ls` prints it.
  shortId: (id) => id.slice(-6),
  // Rex sets REX_BLOCK in every terminal it opens.
  detect: (env) => {
    const blockId = env.REX_BLOCK?.trim();
    return blockId ? { pane: { kind: "rex", id: blockId } } : undefined;
  },
  open: (from, launch) => openRexPane({ ...launch, blockId: from.id }),
  locate: (sessions) => locateRex(sessions),
};
