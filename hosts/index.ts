import type { HostLocation } from "../types.ts";
import type { DetectedPane, HostLookup, PaneHost, ProjectLaunch } from "./host.ts";
import { herdrHost, openOutsideAnyHost } from "./herdr/index.ts";
import { rexHost } from "./rex/index.ts";

/** Reason for a location an adapter failed to give because it threw: a bug in that adapter. */
export const HOST_ERROR = "host_error";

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
    async openPane(env: NodeJS.ProcessEnv, launch: ProjectLaunch): Promise<string> {
      for (const host of hosts) {
        const detected = host.detect(env, {});
        if (!detected) continue;
        // herdr.projectPlacement reaches panes that can't honor it; they open beside the caller, as they always did.
        const placement = host.kinds[detected.pane.kind]!.placements.includes(launch.placement) ? launch.placement : "pane";
        return host.open(detected.pane, { ...launch, placement });
      }
      return outsideAnyHost({ ...launch, placement: "pane" });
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
