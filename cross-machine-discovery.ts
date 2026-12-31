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
  /** The intercom roster status, e.g. "idle" or "thinking". */
  status?: string;
}

export interface RemoteSession extends RemoteAgent {
  /**
   * `<session-id>@<machine>`, which a send resolves to exactly this session. A name can be shared or
   * contain spaces a target can't carry. Unset when a custom session ID has "@" or spaces.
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

/** A full session ID wins over a name. */
function findAgent(agents: RemoteAgent[], explicit: ReturnType<typeof parseCrossMachineTarget>, machineLabel: string, remoteCommand: string): RemoteAgent {
  const byId = agents.filter((agent) => agent.sessionId === explicit.agentTarget);
  const matches = byId.length > 0 ? byId : agents.filter((agent) => agent.name.toLowerCase() === explicit.agentTarget.toLowerCase());
  if (matches.length > 1) {
    throw new Error(`Multiple live Pi sessions on "${machineLabel}" exactly match "${explicit.agentTarget}"; target is ambiguous. Address it as \`<session-id>@${explicit.machineLabel}\`.`);
  }
  if (!matches[0]) {
    throw new Error(`No live Pi session on "${machineLabel}" exactly matches "${explicit.agentTarget}" in \`${remoteCommand} list\`. Run list-remote for that machine to see its sessions.`);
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
async function resolveRemoteMachine(label: string, deps: DiscoveryDeps): Promise<SavedMachine> {
  const saved = (await listKnownMachines(deps)).filter((machine) => machine.label.toLowerCase() === label.toLowerCase());
  const selected = saved.filter((machine) => machine.enabled);
  if (selected.length > 1) {
    throw new Error(`Saved Herdr machine label "${label}" is ambiguous; expected exactly one enabled machine.`);
  }
  if (selected.length === 1) return selected[0]!;
  if (saved.length > 0) {
    throw new Error(`Saved Herdr machine "${label}" is disabled; enable it in Herdr to send there.`);
  }
  if (!SSH_HOST.test(label)) {
    throw new Error(`"${label}" is not a saved Herdr machine or a plain SSH host name (letters, digits, ".", "_", "-").`);
  }
  return { label, target: label, enabled: true };
}

/** The intercom sessions a `name@<label>` send can reach, from that machine's roster over SSH. */
export async function listRemoteSessions(
  label: string,
  deps: DiscoveryDeps & { remoteCommand: string },
): Promise<RemoteSessionList> {
  const machine = await resolveRemoteMachine(label, deps);
  const sessions = (await listSshAgents(machine.target, deps)).map((session): RemoteSession => (
    session.sessionId && !/[@\s]/.test(session.sessionId) ? { ...session, address: `${session.sessionId}@${machine.label}` } : session
  ));
  return { machine, sessions };
}

/** Only the intercom roster decides: the relay delivers through it, and a Herdr agent can have the name of another session. */
export async function discoverRemoteAgent(
  target: string,
  deps: DiscoveryDeps & { remoteCommand: string },
): Promise<DiscoveredRemoteAgent> {
  const explicit = parseCrossMachineTarget(target);
  const machine = await resolveRemoteMachine(explicit.machineLabel, deps);
  return { machine, agent: findAgent(await listSshAgents(machine.target, deps), explicit, machine.label, deps.remoteCommand) };
}
