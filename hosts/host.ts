import type { ProjectPlacement } from "../config.ts";
import type { HostLocation, HostPane } from "../types.ts";

export type { HostLocation, HostPane, ProjectPlacement };

/** The pane this process runs in, and what only the broker may see about it. */
export interface DetectedPane {
  pane: HostPane;
  /** The Pi session file, which the Herdr TUI joins its panes on. */
  sessionFile?: string;
  /** The Herdr API socket of the Herdr session that runs this pane. */
  apiSocket?: string;
}

/** What `project-agent.ts` settled before any host opens a pane. */
export interface ProjectLaunch {
  projectRoot: string;
  command: string;
  placement: ProjectPlacement;
  focus: boolean;
  signal?: AbortSignal;
}

/** One session whose live place a host is asked for. */
export interface HostLookup {
  sessionId: string;
  pane: HostPane;
  sessionFile?: string;
  apiSocket?: string;
}

/**
 * A multiplexer pi-intercom can open project panes in and locate sessions in.
 * An adapter depends on this interface and on host-neutral modules, never on
 * another adapter or on what uses it; only `hosts/index.ts` wires adapters in.
 */
export interface PaneHost {
  /** The `hostPane.kind` values this host registers, each with its name for people and the placements its panes can open. */
  kinds: Readonly<Record<string, { label: string; placements: readonly ProjectPlacement[] }>>;
  /** Its name, as people know it. */
  name: string;
  /** A shorter form of one of its IDs, for views too narrow for the full one. */
  shortId?(id: string): string;
  /** The pane this process runs in, if this host runs it. */
  detect(env: NodeJS.ProcessEnv, pi: { sessionFile?: string }): DetectedPane | undefined;
  /** Open a pane for the project beside `from`, start the command in it, and return the new pane's ID. */
  open(from: HostPane, launch: ProjectLaunch): Promise<string>;
  /** One live location per session given, keyed by session ID; a failure is an unavailable location, for that session only. */
  locate(sessions: readonly HostLookup[]): Promise<ReadonlyMap<string, HostLocation>>;
}
