#!/usr/bin/env -S npx tsx
/**
 * Minimal CLI for scripted access to the local pi-intercom broker.
 *
 * Commands:
 *   npx --yes tsx ~/.pi/agent/npm/node_modules/pi-intercom/cli.ts list [--json]
 *   npx --yes tsx ~/.pi/agent/npm/node_modules/pi-intercom/cli.ts send --to worker --text "build failed" [--no-wake] [--name <bridge-name>] [--json]
 *   npx --yes tsx ~/.pi/agent/npm/node_modules/pi-intercom/cli.ts ask --to worker --text "status?" [--timeout-ms N] [--name <bridge-name>] [--json]
 *   npx --yes tsx ~/.pi/agent/npm/node_modules/pi-intercom/cli.ts list-remote [--machine <label-or-ssh-host>] [--json]
 *
 * The CLI registers as a regular session, so it shows up in the roster and
 * replies can be routed back to it while it stays connected (`ask`).
 *
 * Exit codes: 0 ok | 1 usage, connection, or delivery failure | 2 ask timeout.
 *
 * Because it talks to the same-machine broker only, it can also be run over
 * ssh on a remote machine to bridge coordination without opening any network
 * listener:
 *
 *   ssh myserver 'npx --yes tsx ~/.pi/agent/npm/node_modules/pi-intercom/cli.ts list'
 */

import { pathToFileURL } from "node:url";
import { IntercomClient } from "./broker/client.ts";
import { loadConfig, MAX_TIMER_DELAY_MS } from "./config.ts";
import {
  parseRelayEnvelope,
  relayMessage,
  relaySenderName,
  resolveOrigin,
  type CrossMachineEnvelope,
} from "./cross-machine-envelope.ts";
import { listRemote, sendCrossMachine, type CrossMachineDelivery, type RemoteListing } from "./cross-machine-transport.ts";
import { parseCrossMachineTarget } from "./cross-machine-discovery.ts";
import type { CrossMachineProvenance, Message, SessionInfo, SessionRegistration } from "./types.ts";

export const CLI_USAGE = `usage: pi-intercom <list|list-remote|send|ask> [--to <name|session-id>] [--text <message>]
                        [--machine <machine>] [--timeout-ms <n>] [--no-wake] [--name <session-name>] [--json]`;

export const DEFAULT_ASK_TIMEOUT_MS = 120_000;

export interface CliOptions {
  command: "list" | "list-remote" | "send" | "ask" | "relay";
  machine: string | null;
  to: string | null;
  text: string | null;
  envelopeStdin: boolean;
  timeoutMs: number;
  name: string;
  json: boolean;
  noWake: boolean;
}

export class CliUsageError extends Error {}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    command: null as unknown as CliOptions["command"],
    machine: null,
    to: null,
    text: null,
    envelopeStdin: false,
    timeoutMs: DEFAULT_ASK_TIMEOUT_MS,
    name: "pi-intercom-cli",
    json: false,
    noWake: false,
  };

  const [command, ...rest] = argv;
  if (command !== "list" && command !== "list-remote" && command !== "send" && command !== "ask" && command !== "relay") {
    throw new CliUsageError(`unknown command: ${String(command)}\n${CLI_USAGE}`);
  }
  opts.command = command;

  if (command === "relay"
    && (rest.filter((arg) => arg === "--envelope-stdin").length !== 1
      || rest.filter((arg) => arg === "--json").length > 1
      || rest.some((arg) => arg !== "--envelope-stdin" && arg !== "--json"))) {
    throw new CliUsageError(`relay requires only --envelope-stdin (and optional --json)\n${CLI_USAGE}`);
  }

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--envelope-stdin") {
      opts.envelopeStdin = true;
      continue;
    }
    if (arg === "--no-wake") {
      opts.noWake = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined) {
      throw new CliUsageError(`missing value for ${arg}\n${CLI_USAGE}`);
    }
    if (arg === "--machine") {
      opts.machine = value;
    } else if (arg === "--to") {
      opts.to = value;
    } else if (arg === "--text") {
      opts.text = value;
    } else if (arg === "--name") {
      opts.name = value;
    } else if (arg === "--timeout-ms") {
      const parsed = Number(value);
      if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_TIMER_DELAY_MS) {
        throw new CliUsageError(`invalid --timeout-ms value: ${value} (expected 1-${MAX_TIMER_DELAY_MS} milliseconds)`);
      }
      opts.timeoutMs = parsed;
    } else {
      throw new CliUsageError(`unknown option: ${arg}\n${CLI_USAGE}`);
    }
    i++;
  }

  if (opts.command === "relay") {
    if (!opts.envelopeStdin || opts.to || opts.text || opts.name !== "pi-intercom-cli") {
      throw new CliUsageError(`relay requires only --envelope-stdin (and optional --json)\n${CLI_USAGE}`);
    }
  } else {
    if (opts.envelopeStdin) throw new CliUsageError(`--envelope-stdin is only valid for relay\n${CLI_USAGE}`);
    if (opts.noWake && opts.command !== "send") throw new CliUsageError(`--no-wake is only valid for send\n${CLI_USAGE}`);
    if (opts.machine !== null && opts.command !== "list-remote") throw new CliUsageError(`--machine is only valid for list-remote\n${CLI_USAGE}`);
    if (opts.command !== "list" && opts.command !== "list-remote") {
      if (!opts.to) throw new CliUsageError(`--to is required for ${opts.command}\n${CLI_USAGE}`);
      if (!opts.text) throw new CliUsageError(`--text is required for ${opts.command}\n${CLI_USAGE}`);
    }
  }

  return opts;
}

/** The part of IntercomClient the CLI uses; injectable for tests. */
export interface CliClient {
  sessionId?: string | null;
  connect(session: SessionRegistration, sessionId?: string): Promise<void>;
  listSessions(options?: { timeoutMs?: number }): Promise<SessionInfo[]>;
  send(to: string, options: { text: string; expectsReply?: boolean; noWake?: boolean; crossMachine?: CrossMachineProvenance }): Promise<{ id: string; delivered: boolean; reason?: string }>;
  on(event: "message", listener: (from: SessionInfo, message: Message) => void): unknown;
  disconnect(): Promise<void>;
}

export interface CliDeps {
  client: CliClient;
  out?: { write(chunk: string): unknown };
  err?: { write(chunk: string): unknown };
  readStdin?: () => Promise<string>;
  crossMachineSend?: (target: string, text: string, origin: ReturnType<typeof resolveOrigin>) => Promise<CrossMachineDelivery>;
  machineName?: string;
  listRemote?: (machine: string | undefined) => Promise<RemoteListing>;
}

export function buildCliRegistration(name: string, now = Date.now(), runtimeFallbackAlias = false): SessionRegistration {
  return {
    cwd: process.cwd(),
    model: "pi-intercom-cli",
    pid: process.pid,
    startedAt: now,
    lastActivity: now,
    name,
    ...(runtimeFallbackAlias ? { runtimeFallbackAlias: true } : {}),
    status: "idle",
  };
}

function sessionRow(session: SessionInfo): { name: string; id: string; model: string; status: string; cwd: string } {
  return {
    name: session.name ?? "(unnamed)",
    id: session.id,
    model: session.model,
    status: session.status ?? "?",
    cwd: session.cwd,
  };
}

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const out = deps.out ?? process.stdout;
  const err = deps.err ?? process.stderr;
  const reportFailure = (message: string, code = 1, reason?: string): number => {
    if (argv.includes("--json")) {
      out.write(`${JSON.stringify({ ok: false, error: message, ...(reason ? { reason } : {}) })}\n`);
    } else {
      err.write(`${message}\n`);
    }
    return code;
  };
  let opts: CliOptions;
  let relayEnvelope: CrossMachineEnvelope | undefined;
  try {
    opts = parseCliArgs(argv);
    if (opts.command === "relay") {
      relayEnvelope = parseRelayEnvelope(await (deps.readStdin ?? readProcessStdin)());
      if (relayEnvelope.target.includes("@")) throw new CliUsageError("relay target must be a local name or session id");
    }
    if (opts.command === "ask" && opts.to!.includes("@")) throw new CliUsageError("ask only supports local names or session ids");
    if (opts.command === "send" && opts.to!.includes("@")) {
      parseCrossMachineTarget(opts.to!);
      if (opts.noWake) throw new CliUsageError("--no-wake is not supported for cross-machine send");
    }
  } catch (error) {
    return reportFailure(error instanceof Error ? error.message : String(error));
  }

  // Reads Herdr and SSH only, so it works without a local broker.
  if (opts.command === "list-remote") {
    if (!deps.listRemote) return reportFailure("remote listing is unavailable");
    try {
      const listing = await deps.listRemote(opts.machine ?? undefined);
      if (opts.json) {
        out.write(`${JSON.stringify({ ok: true, ...listing }, null, 2)}\n`);
      } else if ("machines" in listing) {
        for (const machine of listing.machines) out.write(`${machine.label}\t${machine.enabled ? "enabled" : "disabled"}\t${machine.target}\n`);
      } else {
        for (const session of listing.sessions) {
          out.write(`${session.address ?? "-"}\t${session.name}\t${session.status ?? "?"}\t${session.cwd ?? "?"}\n`);
        }
      }
      return 0;
    } catch (error) {
      return reportFailure(`remote listing failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const registrationName = relayEnvelope ? relaySenderName(relayEnvelope.origin) : opts.name;
  try {
    await deps.client.connect(buildCliRegistration(registrationName, Date.now(), Boolean(relayEnvelope)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return reportFailure(`cannot reach the local intercom broker: ${message}\nis a pi session with pi-intercom loaded currently running on this machine?`);
  }

  try {
    if (opts.command === "list") {
      const sessions = await deps.client.listSessions();
      if (opts.json) {
        out.write(`${JSON.stringify({ ok: true, sessions: sessions.map(sessionRow) }, null, 2)}\n`);
      } else {
        for (const session of sessions) {
          const row = sessionRow(session);
          out.write(`${row.name}\t${row.id.slice(0, 8)}\t${row.model}\t${row.status}\t${row.cwd}\n`);
        }
      }
      return 0;
    }

    if (opts.command === "relay") {
      const envelope = relayEnvelope!;
      const result = await deps.client.send(envelope.target, {
        text: relayMessage(envelope),
        crossMachine: {
          type: "ssh-relay",
          version: 1,
          origin: envelope.origin,
          trust: envelope.trust,
        },
      });
      if (!result.delivered) return reportFailure(`relay delivery failed: ${result.reason ?? "unknown reason"}`);
      if (opts.json) out.write(`${JSON.stringify({ ok: true, delivered: true, id: result.id, origin: relaySenderName(envelope.origin), trust: envelope.trust })}\n`);
      else out.write(`relayed from ${relaySenderName(envelope.origin)} to ${envelope.target} (${result.id})\n`);
      return 0;
    }

    if (opts.command === "send") {
      if (opts.to!.includes("@")) {
        if (!deps.crossMachineSend) return reportFailure("cross-machine delivery is unavailable");
        try {
          const sessions = await deps.client.listSessions();
          const remote = await deps.crossMachineSend(opts.to as string, opts.text as string, resolveOrigin(sessions, opts.name, deps.machineName ?? "localhost", deps.client.sessionId));
          if (opts.json) out.write(`${JSON.stringify({ ok: true, delivered: true, crossMachine: true, machine: remote.machine.label, target: remote.agent.name })}\n`);
          else out.write(`delivered to ${relaySenderName({ name: remote.agent.name, machine: remote.machine.label })} over SSH\n`);
          return 0;
        } catch (error) {
          return reportFailure(`explicit cross-machine delivery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const result = await deps.client.send(opts.to as string, { text: opts.text as string, ...(opts.noWake ? { noWake: true } : {}) });
      if (!result.delivered) {
        return reportFailure(`delivery failed: ${result.reason ?? "unknown reason"}`);
      }
      if (opts.json) {
        out.write(`${JSON.stringify({ ok: true, delivered: true, id: result.id }, null, 2)}\n`);
      } else {
        out.write(`delivered to ${opts.to} (${result.id})\n`);
      }
      return 0;
    }

    // A reply can arrive before send() returns its message id.
    type AskOutcome =
      | { kind: "timeout" }
      | { kind: "delivery-failure"; reason: string }
      | { kind: "reply"; from: SessionInfo; text: string };
    let settled = false;
    const reply = await new Promise<AskOutcome>((resolve) => {
      let sentId: string | undefined;
      const earlyReplies = new Map<string, { from: SessionInfo; text: string }>();
      const settle = (outcome: AskOutcome) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => settle({ kind: "timeout" }), opts.timeoutMs);

      deps.client.on("message", (from, message) => {
        if (message.replyTo === undefined || settled) return;
        if (sentId === message.replyTo) {
          settle({ kind: "reply", from, text: message.content.text });
        } else if (sentId === undefined) {
          earlyReplies.set(message.replyTo, { from, text: message.content.text });
        }
      });

      deps.client.send(opts.to as string, { text: opts.text as string, expectsReply: true }).then(
        (result) => {
          if (!result.delivered) {
            settle({ kind: "delivery-failure", reason: result.reason ?? "unknown reason" });
          } else {
            sentId = result.id;
            const early = earlyReplies.get(sentId);
            if (early) settle({ kind: "reply", ...early });
          }
        },
        (error: unknown) => {
          settle({ kind: "delivery-failure", reason: error instanceof Error ? error.message : String(error) });
        },
      );
    });

    if (reply.kind === "timeout") {
      return reportFailure(`ask timed out after ${opts.timeoutMs} ms waiting for a reply from ${opts.to}`, 2, "timeout");
    }
    if (reply.kind === "delivery-failure") {
      return reportFailure(`delivery failed: ${reply.reason}`);
    }
    if (opts.json) {
      out.write(`${JSON.stringify({ ok: true, from: reply.from.name ?? reply.from.id, text: reply.text }, null, 2)}\n`);
    } else {
      out.write(`${reply.text}\n`);
    }
    return 0;
  } catch (error) {
    return reportFailure(`intercom request failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await deps.client.disconnect().catch(() => {});
  }
}

async function readProcessStdin(): Promise<string> {
  let value = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) value += chunk;
  return value;
}

export async function runMain(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const config = loadConfig();
  return runCli(argv, {
    client: new IntercomClient(),
    machineName: config.crossMachine.machineName,
    crossMachineSend: (target, text, origin) => sendCrossMachine(target, text, origin, {
      remoteCommand: config.crossMachine.remoteCommand,
    }),
    listRemote: (machine) => listRemote(machine, { remoteCommand: config.crossMachine.remoteCommand }),
  });
}

const invokedAsScript = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  process.exit(await runMain());
}
