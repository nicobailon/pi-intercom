import type { HostLocation } from "../types.ts";
import type { ProjectPlacement } from "../config.ts";
import type { DetectedPane, HostLookup, PaneHost, ProjectLaunch } from "./host.ts";
import { herdrHost, openOutsideAnyHost } from "./herdr/index.ts";
import { rexHost } from "./rex/index.ts";

/** Reason for a location an adapter failed to give because it threw: a bug in that adapter. */
export const HOST_ERROR = "host_error";

/**
 * Where a project pane should open: `explicit` is the top-level projectPlacement, which a pane must honor or
 * fail; `inherited` maps a pane kind to an older host-specific setting, which applies only where it can.
 */
export interface PlacementChoice {
  explicit?: ProjectPlacement;
  inherited?: Readonly<Record<string, ProjectPlacement>>;
}

function placementFor(where: string, placements: readonly ProjectPlacement[], kind: string, choice: PlacementChoice): ProjectPlacement {
  if (!choice.explicit) {
    const inherited = choice.inherited?.[kind];
    return inherited && placements.includes(inherited) ? inherited : "pane";
  }
  if (placements.includes(choice.explicit)) return choice.explicit;
  const quoted = placements.map((placement) => `"${placement}"`).join(", ");
  throw new Error(`${where}, a project pane can't open as "${choice.explicit}", only as ${quoted}. Set projectPlacement in the intercom config to one of those.`);
}

/** The hosts pi-intercom knows, in detection order, and what the rest of pi-intercom asks of them. */
export function createHostRegistry(hosts: readonly PaneHost[], outsideAnyHost: (launch: ProjectLaunch) => Promise<string>) {
  const hostFor = (kind: string): PaneHost | undefined => hosts.find((host) => Object.hasOwn(host.kinds, kind));
  return {
    currentHost(env: NodeJS.ProcessEnv, pi: { sessionFile?: string }): DetectedPane | undefined {
      for (const host of hosts) {
        const detected = host.detect(env, pi);
        if (detected) return detected;
      }
      return undefined;
    },

    /** Open a project pane from the host this process runs in, or outside any host. Returns the new pane's ID. */
    async openPane(env: NodeJS.ProcessEnv, launch: Omit<ProjectLaunch, "placement">, choice: PlacementChoice): Promise<string> {
      for (const host of hosts) {
        const detected = host.detect(env, {});
        if (!detected) continue;
        const kind = host.kinds[detected.pane.kind]!;
        return host.open(detected.pane, { ...launch, placement: placementFor(`From ${kind.label}`, kind.placements, detected.pane.kind, choice) });
      }
      return outsideAnyHost({ ...launch, placement: placementFor("Outside any multiplexer", ["pane"], "", choice) });
    },

    /** A kind from a newer or unknown peer is shown as it is. */
    hostName: (kind: string): string => hostFor(kind)?.name ?? kind,

    /** The hosts' names as one phrase for text people and agents read, such as "Herdr or Rex". */
    hostNames: (): string => hosts.map((host) => host.name).join(" or "),

    shortHostId: (kind: string, id: string): string => hostFor(kind)?.shortId?.(id) ?? id,

    /**
     * Locate every session a host here knows, each host in parallel; a kind no
     * host here registers gets no location. Never cached. An adapter that
     * throws has a bug, which becomes a host_error location for its sessions
     * so the roster still answers and the bug shows where locations are read.
     */
    async locateSessions(sessions: readonly HostLookup[]): Promise<Map<string, HostLocation>> {
      const located = await Promise.all(hosts.map(async (host) => {
        const mine = sessions.filter((session) => Object.hasOwn(host.kinds, session.pane.kind));
        if (mine.length === 0) return [];
        try {
          return [...await host.locate(mine)];
        } catch (cause) {
          console.error(`pi-intercom: ${host.name} failed to locate sessions:`, cause);
          const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
          return mine.map((session): [string, HostLocation] => [session.sessionId, {
            status: "unavailable", kind: session.pane.kind, paneId: session.pane.id, reason: HOST_ERROR, detail,
          }]);
        }
      }));
      return new Map(located.flat());
    },
  };
}

// Herdr is tried before Rex: either's variables can leak into a terminal of the other, so this order, not nesting, decides.
export const { currentHost, openPane, hostName, hostNames, shortHostId, locateSessions } = createHostRegistry([herdrHost, rexHost], openOutsideAnyHost);
