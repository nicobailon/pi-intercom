const FULL_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_IN_PATH = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
export const DISCOVERY_TIMEOUT_MS = 5_000;

export interface SavedMachine {
  label: string;
  target: string;
  enabled: boolean;
}

export interface RemoteAgent {
  name: string;
  sessionId?: string;
  cwd?: string;
  /** Herdr agent_status or the intercom roster status, e.g. "idle" or "working". */
  status?: string;
}

export interface RemoteSession extends RemoteAgent {
  /**
   * `<session-id>@<machine>`, which a send resolves to exactly this session. A name can also match
   * a differently named Herdr agent, or contain spaces a target can't carry. Unset when the
   * session ID is not a full UUID: a send would treat it as a name.
   */
  address?: string;
}

export interface RemoteSessionList {
  machine: SavedMachine;
  sessions: RemoteSession[];
}

export interface DiscoveredRemoteAgent {
  machine: SavedMachine;
  agent: RemoteAgent;
}

export interface DiscoveryDeps {
  run: (command: string, args: string[], stdin?: string, timeoutMs?: number) => Promise<{
    stdout: string;
    stderr: string;
    code: number;
    timedOut?: boolean;
  }>;
  herdrBin: string;
  discoveryTimeoutMs?: number;
}

// ssh prompts on the controlling terminal even when stdin is a pipe; batch mode makes a password or host-key prompt fail instead of taking over Pi's terminal.
export const DIRECT_SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];
// The agent supplies this host, so it must not start with "-" (ssh would read it as an option).
const SSH_HOST = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonOutput(raw: string, operation: string): unknown {
  try {
    const parsed = JSON.parse(raw);
    if (isRecord(parsed) && "result" in parsed) return parsed.result;
    return parsed;
  } catch {
    throw new Error(`${operation} returned invalid JSON.`);
  }
}

export function parseSavedMachines(raw: string): SavedMachine[] {
  const value = parseJsonOutput(raw, "herdr machine list");
  const rows = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.machines) ? value.machines : [];
  return rows.flatMap((row): SavedMachine[] => {
    if (!isRecord(row) || typeof row.label !== "string" || typeof row.target !== "string") return [];
    return [{ label: row.label, target: row.target, enabled: row.enabled !== false }];
  });
}

export function parseRemoteAgents(raw: string): RemoteAgent[] {
  const value = parseJsonOutput(raw, "herdr agent list");
  const rows = isRecord(value) && Array.isArray(value.agents) ? value.agents : [];
  return rows.flatMap((row): RemoteAgent[] => {
    if (!isRecord(row) || row.agent !== "pi") return [];
    const agentSession = isRecord(row.agent_session) ? row.agent_session : undefined;
    const sessionPath = agentSession?.kind === "path" && typeof agentSession.value === "string" ? agentSession.value : undefined;
    const sessionId = sessionPath?.match(SESSION_ID_IN_PATH)?.[1];
    // Herdr only reports a name for renamed panes; an unnamed Pi session is addressed by its session id.
    const name = typeof row.name === "string" && row.name ? row.name : sessionId;
    if (!name) return [];
    return [{
      name,
      ...(sessionId ? { sessionId } : {}),
      ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
      ...(typeof row.agent_status === "string" ? { status: row.agent_status } : {}),
    }];
  });
}

export function parseCrossMachineTarget(target: string): { agentTarget: string; machineLabel: string } {
  const parts = target.split("@");
  if (parts.length !== 2 || parts.some((part) => !part || /\s/.test(part))) {
    throw new Error(`Invalid remote target "${target}"; expected name@machine or full-session-uuid@machine.`);
  }
  return { agentTarget: parts[0], machineLabel: parts[1] };
}

export async function listSavedMachines(deps: DiscoveryDeps): Promise<SavedMachine[]> {
  const listed = await deps.run(deps.herdrBin, ["machine", "list", "--json"], undefined, deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
  if (listed.code !== 0) throw new Error(`Could not list Herdr saved machines: ${listed.timedOut ? "timed out" : listed.stderr.trim() || `exit ${listed.code}`}`);
  return parseSavedMachines(listed.stdout);
}

export async function listMachineAgents(machine: SavedMachine, deps: DiscoveryDeps): Promise<RemoteAgent[]> {
  const result = await deps.run(deps.herdrBin, ["--machine", machine.label, "agent", "list"], undefined, deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
  if (result.code !== 0) {
    // Herdr prints Rust debug errors: Error: Custom { kind: …, error: "machine 'x': reason" }.
    const herdrError = result.stderr.match(/error: "((?:[^"\\]|\\.)*)"/)?.[1]?.replace(/\\(.)/g, "$1").replace(/^machine '[^']*': /, "");
    const detail = result.timedOut ? "timed out" : herdrError ?? (result.stderr.trim() || `exit ${result.code}`);
    const hint = /does not support machine API forwarding/.test(detail)
      ? ` Its running Herdr server is too old; update Herdr there, then run \`herdr --remote ${machine.target}\` in a terminal to replace the server.`
      : "";
    throw new Error(`Saved Herdr machine "${machine.label}" is unreachable: ${detail.replace(/\.$/, "")}.${hint}`);
  }
  try {
    return parseRemoteAgents(result.stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid response";
    throw new Error(`Saved Herdr machine "${machine.label}" is unreachable: ${detail}`);
  }
}

async function listSshAgents(host: string, deps: DiscoveryDeps & { remoteCommand: string }): Promise<RemoteAgent[]> {
  const result = await deps.run("ssh", [...DIRECT_SSH_OPTIONS, host, `${deps.remoteCommand} list --json`], undefined, deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
  let listed: unknown;
  try {
    listed = JSON.parse(result.stdout);
  } catch {
    listed = undefined;
  }
  if (result.code === 0 && isRecord(listed) && listed.ok === true && Array.isArray(listed.sessions)) {
    return listed.sessions.flatMap((row: unknown): RemoteAgent[] => {
      // The listing CLI registers itself; CLI bridges are not Pi sessions.
      if (!isRecord(row) || typeof row.id !== "string" || row.model === "pi-intercom-cli") return [];
      return [{
        name: typeof row.name === "string" && row.name && row.name !== "(unnamed)" ? row.name : row.id,
        sessionId: row.id,
        ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
        ...(typeof row.status === "string" && row.status !== "?" ? { status: row.status } : {}),
      }];
    });
  }
  if (isRecord(listed) && listed.ok === false && typeof listed.error === "string") {
    throw new Error(`\`${deps.remoteCommand} list\` on "${host}" failed: ${listed.error.replace(/\s+/g, " ").trim()}`);
  }
  const detail = result.timedOut ? "timed out" : result.stderr.trim() || `exit ${result.code}`;
  throw new Error(
    `Could not list intercom sessions on "${host}" over SSH: ${detail.replace(/\.$/, "")}. Check that \`ssh ${host}\` connects without a password or host-key prompt`
      + ` and that \`${deps.remoteCommand} list\` runs there (set crossMachine.remoteCommand to an absolute path if SSH's PATH lacks it).`,
  );
}

function findAgent(agents: RemoteAgent[], explicit: ReturnType<typeof parseCrossMachineTarget>, where: string): RemoteAgent | undefined {
  const bySessionId = FULL_SESSION_UUID.test(explicit.agentTarget);
  const matches = agents.filter((agent) => bySessionId
    ? agent.sessionId === explicit.agentTarget
    : agent.name.toLowerCase() === explicit.agentTarget.toLowerCase());
  if (matches.length > 1) {
    throw new Error(`Multiple live Pi agents on ${where} exactly match "${explicit.agentTarget}"; target is ambiguous. Address it as \`<session-id>@${explicit.machineLabel}\`.`);
  }
  return matches[0];
}

/** Saved Herdr machines, or none when Herdr is not installed. */
export async function listKnownMachines(deps: DiscoveryDeps): Promise<SavedMachine[]> {
  return listSavedMachines(deps).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

/** Picks the machine a `name@<label>` send goes to: an enabled saved Herdr machine, else the label as an SSH host. */
async function resolveRemoteMachine(label: string, deps: DiscoveryDeps): Promise<{ machine: SavedMachine; saved: boolean }> {
  const saved = (await listKnownMachines(deps)).filter((machine) => machine.label.toLowerCase() === label.toLowerCase());
  const selected = saved.filter((machine) => machine.enabled);
  if (selected.length > 1) {
    throw new Error(`Saved Herdr machine label "${label}" is ambiguous; expected exactly one enabled machine.`);
  }
  if (selected.length === 1) return { machine: selected[0]!, saved: true };
  if (saved.length > 0) {
    throw new Error(`Saved Herdr machine "${label}" is disabled; enable it in Herdr to send there.`);
  }
  if (!SSH_HOST.test(label)) {
    throw new Error(`"${label}" is not a saved Herdr machine or a plain SSH host name (letters, digits, ".", "_", "-").`);
  }
  return { machine: { label, target: label, enabled: true }, saved: false };
}

/** The intercom sessions a `name@<label>` send can reach, from that machine's roster over SSH. */
export async function listRemoteSessions(
  label: string,
  deps: DiscoveryDeps & { remoteCommand: string },
): Promise<RemoteSessionList> {
  const { machine } = await resolveRemoteMachine(label, deps);
  const sessions = (await listSshAgents(machine.target, deps)).map((session): RemoteSession => (
    session.sessionId && FULL_SESSION_UUID.test(session.sessionId) ? { ...session, address: `${session.sessionId}@${machine.label}` } : session
  ));
  return { machine, sessions };
}

export async function discoverRemoteAgent(
  target: string,
  deps: DiscoveryDeps & { remoteCommand: string },
): Promise<DiscoveredRemoteAgent> {
  const explicit = parseCrossMachineTarget(target);
  const { machine, saved } = await resolveRemoteMachine(explicit.machineLabel, deps);
  if (saved) {
    const where = `saved Herdr machine "${machine.label}"`;
    const herdrAgent = findAgent(await listMachineAgents(machine, deps), explicit, where);
    if (herdrAgent) return { machine, agent: herdrAgent };
    // A Pi session outside a Herdr pane is only in the machine's intercom roster.
    const sshAgents = await listSshAgents(machine.target, deps).catch((error: Error) => {
      throw new Error(`No live Pi agent on ${where} exactly matches "${explicit.agentTarget}" in \`herdr agent list\`. ${error.message}`);
    });
    const agent = findAgent(sshAgents, explicit, where);
    if (!agent) {
      throw new Error(`No live Pi agent on ${where} exactly matches "${explicit.agentTarget}" in \`herdr agent list\` or \`${deps.remoteCommand} list\`.`);
    }
    return { machine, agent };
  }

  const host = machine.target;
  const agent = findAgent(await listSshAgents(host, deps), explicit, `"${host}"`);
  if (!agent) {
    throw new Error(`No live Pi agent on "${host}" exactly matches "${explicit.agentTarget}". Run \`${deps.remoteCommand} list\` there to see session names.`);
  }
  return { machine, agent };
}
