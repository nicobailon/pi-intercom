import { spawn } from "node:child_process";
import { DIRECT_SSH_OPTIONS, discoverRemoteAgent, listKnownMachines, listRemoteSessions, type RemoteAgent, type RemoteSessionList, type SavedMachine } from "./cross-machine-discovery.ts";
import type { CrossMachineEnvelope, CrossMachineOrigin } from "./cross-machine-envelope.ts";

export const DELIVERY_TIMEOUT_MS = 15_000;

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut?: boolean;
}

export type CommandRunner = (command: string, args: string[], stdin?: string, timeoutMs?: number) => Promise<CommandResult>;

export interface CrossMachineDeps {
  run?: CommandRunner;
  herdrBin?: string;
  remoteCommand?: string;
  discoveryTimeoutMs?: number;
  deliveryTimeoutMs?: number;
}

export interface CrossMachineDelivery {
  machine: SavedMachine;
  agent: RemoteAgent;
  stdout: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const runCommand: CommandRunner = (command, args, input, timeoutMs) => new Promise((resolve, reject) => {
  // Discovery has no payload; an unused pipe can fail during teardown even
  // after the command succeeds. Keep strict pipe checks for explicit input.
  const child = spawn(command, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  let stdinError: Error | undefined;
  let stdinClosed = child.stdin === null;
  let exitCode: number | null | undefined;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    child.off("error", onError);
    child.off("close", onClose);
  };
  const onError = (error: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(error);
  };
  const finish = () => {
    if (settled || exitCode === undefined || !stdinClosed) return;
    settled = true;
    if (stdinError && exitCode === 0 && !timedOut) {
      reject(stdinError);
      return;
    }
    resolve({ stdout, stderr, code: timedOut ? 124 : (exitCode ?? 1), ...(timedOut ? { timedOut: true } : {}) });
  };
  const onClose = (code: number | null) => {
    exitCode = code;
    cleanup();
    finish();
  };
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.on("error", onError);
  child.on("close", onClose);
  // stdin errors belong to the pipe, not the ChildProcess. Wait for both to
  // close so a late write error cannot turn incomplete input into success.
  if (child.stdin) {
    child.stdin.on("error", (error) => { stdinError = error; });
    child.stdin.on("close", () => {
      stdinClosed = true;
      finish();
    });
    // Only this callback sees ECANCELED when stdin is destroyed without an 'error' event
    // (the child exits 0 while another process still holds the pipe).
    child.stdin.end(input, (error?: Error | null) => {
      if (error) stdinError ??= error;
    });
  }
});

function relaySupportError(machine: string, detail?: string): Error {
  return new Error(`Remote pi-intercom on "${machine}" has no compatible relay support and needs upgrading${detail ? ` (${detail})` : ""}.`);
}

const UNKNOWN_OUTCOME = "The message may or may not have arrived; check before sending it again.";

/** Why a relay that printed no JSON failed, from its exit and stderr. */
function relayOutputError(machine: SavedMachine, remoteCommand: string, result: CommandResult, timeoutMs: number): Error {
  const detail = result.stderr.replace(/\s+/g, " ").trim().slice(0, 500).replace(/\.$/, "");
  if (result.timedOut) {
    return new Error(`SSH relay to "${machine.label}" timed out after ${timeoutMs / 1000} s${detail ? ` (${detail})` : ""}. ${UNKNOWN_OUTCOME}`);
  }
  // ssh exits 255 for its own errors: connection, authentication, host key.
  if (result.code === 255) {
    return new Error(`ssh to "${machine.label}" failed: ${detail || "exit 255"}. Check that \`ssh ${machine.target}\` connects without a password or host-key prompt. If the connection dropped after the relay started, the message may still have arrived.`);
  }
  // POSIX shells exit 127 when the command, or the `node` its shebang names, is not on PATH.
  if (result.code === 127) {
    return new Error(`\`${remoteCommand}\` could not run on "${machine.label}" over non-interactive SSH${detail ? ` (${detail})` : ""}. Check that pi-intercom 0.15 or later is installed there, that crossMachine.remoteCommand is an absolute path, and that \`node\` is on SSH's PATH. No message was sent.`);
  }
  return relaySupportError(machine.label, detail ? `exit ${result.code}: ${detail}` : undefined);
}

function checkedRemoteCommand(deps: CrossMachineDeps): string {
  const remoteCommand = deps.remoteCommand ?? "pi-intercom";
  if (remoteCommand.trim().length === 0) throw new Error("Remote command must not be empty.");
  // SSH interprets its remote command string, so control characters are not safe here.
  if (/[\x00-\x1f\x7f]/.test(remoteCommand)) throw new Error("Remote command must not contain ASCII control characters.");
  return remoteCommand;
}

export type RemoteListing = { machines: SavedMachine[] } | RemoteSessionList;

/** Without a machine: the saved Herdr machines, contacting none. With one: the sessions a `name@machine` send there can reach. */
export async function listRemote(machineLabel: string | undefined, deps: CrossMachineDeps = {}): Promise<RemoteListing> {
  const discovery = {
    run: deps.run ?? runCommand,
    herdrBin: deps.herdrBin ?? process.env.HERDR_BIN_PATH ?? "herdr",
    ...(deps.discoveryTimeoutMs === undefined ? {} : { discoveryTimeoutMs: deps.discoveryTimeoutMs }),
  };
  if (!machineLabel) return { machines: await listKnownMachines(discovery) };
  return listRemoteSessions(machineLabel, { ...discovery, remoteCommand: checkedRemoteCommand(deps) });
}

export async function sendCrossMachine(
  target: string,
  text: string,
  origin: CrossMachineOrigin,
  deps: CrossMachineDeps = {},
): Promise<CrossMachineDelivery> {
  const run = deps.run ?? runCommand;
  const herdr = deps.herdrBin ?? process.env.HERDR_BIN_PATH ?? "herdr";
  const remoteCommand = checkedRemoteCommand(deps);
  const match = await discoverRemoteAgent(target, {
    run,
    herdrBin: herdr,
    remoteCommand,
    ...(deps.discoveryTimeoutMs === undefined ? {} : { discoveryTimeoutMs: deps.discoveryTimeoutMs }),
  }).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Remote discovery for "${target}" failed before relay: ${detail.replace(/\.$/, "")}. No message was sent.`, { cause: error });
  });
  const envelope: CrossMachineEnvelope = { version: 1, target: match.agent.sessionId ?? match.agent.name, text, origin, trust: "ssh-asserted" };
  const timeoutMs = deps.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS;
  let delivered: CommandResult;
  try {
    delivered = await run(
      "ssh",
      [...DIRECT_SSH_OPTIONS, match.machine.target, `${remoteCommand} relay --envelope-stdin --json`],
      `${JSON.stringify(envelope)}\n`,
      timeoutMs,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`SSH relay to "${match.machine.label}" failed: ${detail.replace(/\.$/, "")}. ${UNKNOWN_OUTCOME}`, { cause: error });
  }
  let response: unknown;
  try {
    response = JSON.parse(delivered.stdout);
  } catch {
    throw relayOutputError(match.machine, remoteCommand, delivered, timeoutMs);
  }
  if (!isRecord(response) || typeof response.ok !== "boolean" || ("version" in response && response.version !== 1)) {
    throw relaySupportError(match.machine.label);
  }
  if (delivered.code !== 0 || response.ok !== true) {
    if (typeof response.error !== "string") throw relaySupportError(match.machine.label);
    throw new Error(`Remote intercom delivery via ${match.machine.label} failed: ${response.error}`);
  }
  return { ...match, stdout: delivered.stdout };
}
