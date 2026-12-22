import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IntercomClient } from "./client.ts";
import { createMessageReader, writeMessage } from "./framing.ts";
import { getBrokerSocketPath } from "./paths.ts";
import { messageDeliveryFingerprint } from "./protocol.ts";
import { getTsxLoaderPath } from "./spawn.ts";
import { EXACT_SEND_FEATURE, EXTENSION_BUS_FEATURE, STRICT_SEND_FEATURE, type Message } from "../types.ts";

// A broker of its own in a throwaway agent directory: nothing here reaches a broker that real sessions use.
const newAgentDir = () => mkdtempSync(process.platform === "win32" ? path.join(tmpdir(), "piic-") : "/tmp/piic-");
const homeDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-strict-home-"));
const agentDir = newAgentDir();
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_INTERCOM_SCOPE_ID: process.env.PI_INTERCOM_SCOPE_ID };
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_INTERCOM_SCOPE_ID;
const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const projectDir = path.join(homeDir, "project");
const registration = (name: string, extra: Record<string, unknown> = {}) => ({ name, cwd: projectDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), ...extra });

let broker: ChildProcess;
const clients: IntercomClient[] = [];
const sockets: net.Socket[] = [];

test.before(async () => {
  broker = spawn(process.execPath, ["--import", pathToFileURL(getTsxLoaderPath()).href, path.join(repoDir, "broker", "broker.ts")], {
    cwd: repoDir,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Broker startup timed out")), 10000);
    broker.once("exit", (code) => reject(new Error(`Broker exited before startup (code=${code})`)));
    broker.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("Intercom broker started")) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
});

test.after(async () => {
  for (const client of clients) await client.disconnect().catch(() => undefined);
  for (const socket of sockets) socket.destroy();
  broker.removeAllListeners("exit");
  broker.kill("SIGTERM");
  await once(broker, "exit").catch(() => undefined);
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
});

async function join(name: string, sessionId?: string, scopeId?: string): Promise<{ client: IntercomClient; id: string; received: Message[] }> {
  const client = new IntercomClient();
  clients.push(client);
  const received: Message[] = [];
  client.on("message", (_from, message: Message) => received.push(message));
  // The client reads its scope from the environment as it connects.
  if (scopeId) process.env.PI_INTERCOM_SCOPE_ID = scopeId;
  try {
    await client.connect(registration(name), sessionId);
  } finally {
    delete process.env.PI_INTERCOM_SCOPE_ID;
  }
  return { client, id: client.sessionId!, received };
}

/** A session that speaks the wire protocol itself, for frames and registrations the client never sends. */
async function joinRaw(name: string, extra: Record<string, unknown> = {}) {
  const socket = net.connect(getBrokerSocketPath());
  sockets.push(socket);
  const answers: Array<Record<string, unknown>> = [];
  socket.on("data", createMessageReader((message) => answers.push(message as Record<string, unknown>), () => socket.destroy()));
  await once(socket, "connect");
  const write = (frame: Record<string, unknown>) => writeMessage(socket, frame);
  /** The first answer of this type from `from` on, waiting for it if it has not arrived. */
  const next = async (type: string, from = 0): Promise<Record<string, unknown>> => {
    for (;;) {
      const found = answers.slice(from).find((answer) => answer.type === type);
      if (found) return found;
      await once(socket, "data");
    }
  };
  write({ type: "register", session: registration(name, extra) });
  const id = (await next("registered")).sessionId as string;
  let lists = 0;
  /** Everything the broker sent this socket before now has arrived: it answers in order, and a list follows. */
  const settle = async () => {
    const requestId = `settle-${lists += 1}`;
    write({ type: "list", requestId });
    while (!answers.some((answer) => answer.type === "sessions" && answer.requestId === requestId)) await once(socket, "data");
  };
  return { socket, id, answers, write, next, settle };
}

async function registrationOf(sender: IntercomClient, id: string): Promise<{ id: string; epoch: string }> {
  const session = (await sender.listSessions()).find((candidate) => candidate.id === id);
  assert.ok(session?.endpointEpoch, `session ${id} is connected`);
  return { id, epoch: session.endpointEpoch };
}

async function waitUntilGone(sender: IntercomClient, id: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!(await sender.listSessions()).some((session) => session.id === id)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`session ${id} is still connected`);
}

/** Everything the broker sent before this returns has reached the clients: a list round trip follows it on each socket. */
async function settle(...settled: IntercomClient[]): Promise<void> {
  for (const client of settled) await client.listSessions();
}

/**
 * A stand-in broker in an agent directory of its own that registers a client with `features`, records every frame
 * and answers a send as delivered. `run` gets a client connected to it.
 */
async function withStandInBroker(features: string[], run: (client: IntercomClient, frames: Array<Record<string, unknown>>) => Promise<void>): Promise<void> {
  const standInAgentDir = newAgentDir();
  const frames: Array<Record<string, unknown>> = [];
  const server = net.createServer((socket) => {
    socket.on("data", createMessageReader((message) => {
      const frame = message as Record<string, unknown>;
      frames.push(frame);
      if (frame.type === "register") writeMessage(socket, { type: "registered", sessionId: "stand-in-client", features });
      if (frame.type === "list") writeMessage(socket, { type: "sessions", requestId: frame.requestId, sessions: [] });
      if (frame.type === "send") writeMessage(socket, { type: "delivered", messageId: (frame.message as Message).id, delivery: "socket_delivered", retryable: false, outcomeKnown: true });
    }, () => socket.destroy()));
  });
  process.env.PI_CODING_AGENT_DIR = standInAgentDir;
  const client = new IntercomClient();
  try {
    mkdirSync(path.dirname(getBrokerSocketPath()), { recursive: true });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(getBrokerSocketPath(), resolve));
    await client.connect(registration("stand-in-sender"));
    await run(client, frames);
  } finally {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await client.disconnect().catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
    rmSync(standInAgentDir, { recursive: true, force: true });
  }
}

const frameTypes = (frames: Array<Record<string, unknown>>) => frames.map((frame) => frame.type);

test("a strict send reaches the registration it names and keeps noWake", { concurrency: false }, async () => {
  const sender = await join("strict-sender-1");
  const target = await join("strict-target-1");
  assert.ok(sender.client.supportsFeature(STRICT_SEND_FEATURE));

  const result = await sender.client.sendExact(await registrationOf(sender.client, target.id), { text: "status", noWake: true });

  assert.equal(result.delivered, true);
  assert.equal(result.delivery, "socket_delivered");
  await settle(target.client);
  assert.deepEqual(target.received.map((message) => [message.id, message.content.text, message.noWake]), [[result.id, "status", true]]);
});

test("a strict send to a session that disconnected fails: not queued, and not handed to a session with its name and folder", { concurrency: false }, async () => {
  const sender = await join("strict-sender-2");
  const target = await join("chief");
  const pinned = await registrationOf(sender.client, target.id);
  await target.client.disconnect();
  await waitUntilGone(sender.client, target.id);
  const replacement = await join("chief");

  const strict = await sender.client.sendExact(pinned, { text: "for the first chief only" });

  assert.deepEqual([strict.delivered, strict.delivery, strict.code, strict.retryable, strict.outcomeKnown], [false, "failed", "E_TARGET_NOT_FOUND", false, true]);
  await settle(replacement.client);
  assert.deepEqual(replacement.received, []);

  // The same send without strict is handed to the session that took the name: the case a strict send rules out.
  const loose = await sender.client.send(target.id, { text: "for whoever is chief" });
  assert.equal(loose.delivered, true);
  await settle(replacement.client);
  assert.deepEqual(replacement.received.map((message) => message.content.text), ["for whoever is chief"]);

  // Nothing was held for the session either: it registers again and its mailbox is empty.
  const back = await join("chief-back", target.id);
  await settle(back.client);
  assert.deepEqual(back.received, []);
});

test("a strict send to a session that disconnected is not held for it when no other session has its name", { concurrency: false }, async () => {
  const sender = await join("strict-sender-2b");
  const target = await join("strict-target-2b");
  const pinned = await registrationOf(sender.client, target.id);
  await target.client.disconnect();
  await waitUntilGone(sender.client, target.id);

  const strict = await sender.client.sendExact(pinned, { text: "must not wait in a mailbox" });

  assert.deepEqual([strict.delivered, strict.delivery, strict.code], [false, "failed", "E_TARGET_NOT_FOUND"]);
  // The same send without strict is queued, and the session gets it when it registers again.
  const loose = await sender.client.send(target.id, { text: "may wait in a mailbox" });
  assert.deepEqual([loose.delivered, loose.delivery], [true, "queued"]);
  const back = await join("strict-target-2b", target.id);
  await settle(back.client);
  assert.deepEqual(back.received.map((message) => message.content.text), ["may wait in a mailbox"]);
});

test("a strict send is not handed to a live session that took the disconnected target's ID as its name", { concurrency: false }, async () => {
  const sender = await join("strict-sender-2c");
  const target = await join("strict-target-2c");
  const pinned = await registrationOf(sender.client, target.id);
  await target.client.disconnect();
  await waitUntilGone(sender.client, target.id);
  const squatter = await join(target.id);

  const strict = await sender.client.sendExact(pinned, { text: "not for a session named like the ID" });

  assert.deepEqual([strict.delivered, strict.code], [false, "E_TARGET_NOT_FOUND"]);
  await settle(squatter.client);
  assert.deepEqual(squatter.received, []);
});

test("a strict send does not cross scopes", { concurrency: false }, async () => {
  const observer = await join("strict-observer-2d");
  const target = await join("strict-target-2d");
  const pinned = await registrationOf(observer.client, target.id);
  const scoped = await join("strict-sender-2d", undefined, "strict-send-other-scope");

  const strict = await scoped.client.sendExact(pinned, { text: "from another scope" });

  assert.deepEqual([strict.delivered, strict.delivery, strict.code], [false, "failed", "E_TARGET_NOT_FOUND"]);
  await settle(target.client);
  assert.deepEqual(target.received, []);
});

test("a strict send fails for good when the session registered again, and is not retried against the new registration", { concurrency: false }, async () => {
  const sender = await join("strict-sender-3");
  const target = await join("strict-target-3");
  const pinned = await registrationOf(sender.client, target.id);
  // Same process, so the broker lets it take the ID over: a new registration with a new epoch.
  const rebound = await join("strict-target-3", target.id);
  assert.notEqual((await registrationOf(sender.client, target.id)).epoch, pinned.epoch);

  const result = await sender.client.sendExact(pinned, { text: "for the first registration only" });

  assert.deepEqual([result.delivered, result.delivery, result.code, result.retryable, result.outcomeKnown], [false, "failed", "E_TARGET_REBOUND", false, true]);
  await settle(rebound.client);
  assert.deepEqual(rebound.received, []);

  // An ordinary exact send may still be retried by its sender: only the strict failure is final.
  const raw = await joinRaw("strict-raw-sender-3");
  const before = raw.answers.length;
  raw.write({ type: "send", to: pinned.id, targetId: pinned.id, targetEpoch: pinned.epoch, message: { id: "loose-rebound", timestamp: Date.now(), content: { text: "may be retried" } } });
  const loose = await raw.next("delivery_failed", before);
  assert.deepEqual([loose.code, loose.retryable], ["E_TARGET_REBOUND", true]);
  await settle(rebound.client);
  assert.deepEqual(rebound.received, []);
});

test("the broker refuses a strict frame addressed by name or ID prefix, or without its target", { concurrency: false }, async () => {
  const target = await join("strict-target-4");
  const pinned = await registrationOf(target.client, target.id);
  const raw = await joinRaw("strict-raw-sender-4");
  const message = (id: string) => ({ id, timestamp: Date.now(), content: { text: "must not arrive" } });

  raw.write({ type: "send", to: "strict-target-4", targetId: pinned.id, targetEpoch: pinned.epoch, strict: true, message: message("strict-by-name") });
  raw.write({ type: "send", to: pinned.id.slice(0, 8), targetId: pinned.id, targetEpoch: pinned.epoch, strict: true, message: message("strict-by-prefix") });
  raw.write({ type: "send", to: pinned.id, strict: true, message: message("strict-without-target") });
  raw.write({ type: "send", to: pinned.id, targetId: pinned.id, targetEpoch: "", strict: true, message: message("strict-empty-epoch") });
  raw.write({ type: "send", to: pinned.id, targetId: pinned.id, targetEpoch: pinned.epoch, strict: "yes", message: message("strict-not-boolean") });
  await raw.settle();

  assert.deepEqual(
    raw.answers.filter((answer) => answer.type === "delivery_failed" || answer.type === "delivered").map((answer) => [answer.messageId, answer.code]),
    [["strict-by-name", "E_INVALID_TARGET"], ["strict-by-prefix", "E_INVALID_TARGET"], ["strict-without-target", "E_INVALID_TARGET"], ["strict-empty-epoch", "E_INVALID_TARGET"], ["strict-not-boolean", "E_INVALID_TARGET"]],
  );
  await settle(target.client);
  assert.deepEqual(target.received, []);
});

test("sendExact refuses a target whose id or epoch is not a non-empty string, and writes nothing", { concurrency: false }, async () => {
  const malformed: unknown[] = [undefined, null, "", 7, true, {}, ["epoch"]];
  // The broker has strict sends, so only the client's own check stands between these calls and a frame.
  await withStandInBroker([EXTENSION_BUS_FEATURE, EXACT_SEND_FEATURE, STRICT_SEND_FEATURE], async (client, frames) => {
    const targets: unknown[] = [undefined, null, {}, ...malformed.map((epoch) => ({ id: "some-session", epoch })), ...malformed.map((id) => ({ id, epoch: "some-epoch" }))];
    for (const target of targets) {
      const result = await client.sendExact(target as never, { text: "must not leave" });
      assert.deepEqual([result.delivered, result.delivery, result.code, result.retryable, result.outcomeKnown], [false, "failed", "E_INVALID_TARGET", false, true], JSON.stringify(target));
    }
    await client.listSessions();
    assert.deepEqual(frameTypes(frames), ["register", "list"]);
  });
  // The roster of a broker without endpoint epochs gives `undefined`: still refused, never an ordinary send.
  await withStandInBroker([EXTENSION_BUS_FEATURE, EXACT_SEND_FEATURE], async (client, frames) => {
    for (const epoch of malformed) {
      const result = await client.sendExact({ id: "some-session", epoch } as never, { text: "must not leave" });
      assert.deepEqual([result.delivered, result.code], [false, "E_INVALID_TARGET"], JSON.stringify(epoch));
    }
    await client.listSessions();
    assert.deepEqual(frameTypes(frames), ["register", "list"]);
  });
});

test("sendExact writes nothing to a broker without strict sends", { concurrency: false }, async () => {
  // An older broker: it registers the client with the features it had and would ignore `strict` on a send.
  await withStandInBroker([EXTENSION_BUS_FEATURE, EXACT_SEND_FEATURE], async (client, frames) => {
    const result = await client.sendExact({ id: "some-session", epoch: "some-epoch" }, { text: "must not leave" });

    assert.deepEqual([result.delivered, result.delivery, result.code, result.retryable, result.outcomeKnown], [false, "failed", "E_STRICT_UNSUPPORTED", false, true]);
    await client.listSessions();
    assert.deepEqual(frameTypes(frames), ["register", "list"]);
  });
});

test("sendExact writes one strict frame before it returns", { concurrency: false }, async () => {
  await withStandInBroker([EXTENSION_BUS_FEATURE, EXACT_SEND_FEATURE, STRICT_SEND_FEATURE], async (client, frames) => {
    // Not awaited: the list written right after it would come first if the send waited for anything.
    const sent = client.sendExact({ id: "some-session", epoch: "some-epoch" }, { text: "status", noWake: true });
    const listed = client.listSessions();
    const result = await sent;
    await listed;

    assert.deepEqual([result.delivered, result.delivery], [true, "socket_delivered"]);
    assert.deepEqual(frameTypes(frames), ["register", "send", "list"]);
    const { message, ...address } = frames[1]!;
    assert.deepEqual(address, { type: "send", to: "some-session", targetId: "some-session", targetEpoch: "some-epoch", strict: true });
    assert.deepEqual([(message as Message).content.text, (message as Message).noWake], ["status", true]);
  });
});

test("a strict send's message id is not answered from a loose send or from another registration", { concurrency: false }, async () => {
  const sender = await join("strict-sender-5");
  const target = await join("strict-target-5");
  const first = await registrationOf(sender.client, target.id);
  const text = "same words every time";
  assert.notEqual(messageDeliveryFingerprint({ id: "m", timestamp: 0, content: { text } }, target.id, first.epoch), messageDeliveryFingerprint({ id: "m", timestamp: 0, content: { text } }, target.id));

  // The same strict frame again is answered from its own record, and the session gets the message once.
  const delivered = await sender.client.sendExact(first, { text, messageId: "strict-then-again" });
  const again = await sender.client.sendExact(first, { text, messageId: "strict-then-again" });
  assert.deepEqual([delivered.delivery, again.delivery], ["socket_delivered", "socket_delivered"]);
  // An ordinary send under a strict send's id is refused too.
  const looseAfterStrict = await sender.client.send(target.id, { text, messageId: "strict-then-again" });
  assert.deepEqual([looseAfterStrict.delivered, looseAfterStrict.code], [false, "E_MESSAGE_ID_REUSE"]);
  await settle(target.client);
  assert.deepEqual(target.received.map((message) => message.id), ["strict-then-again"]);

  // A loose send is queued for the session while it is away, and handed over when it registers again.
  await target.client.disconnect();
  await waitUntilGone(sender.client, target.id);
  const queued = await sender.client.send(target.id, { text, messageId: "loose-then-strict" });
  assert.deepEqual([queued.delivered, queued.delivery], [true, "queued"]);
  const second = await join("strict-target-5", target.id);
  const rebound = await registrationOf(sender.client, target.id);
  assert.notEqual(rebound.epoch, first.epoch);

  // A strict send under the queued message's id is not answered "delivered, queued".
  const strictAfterLoose = await sender.client.sendExact(rebound, { text, messageId: "loose-then-strict" });
  assert.deepEqual([strictAfterLoose.delivered, strictAfterLoose.delivery, strictAfterLoose.code], [false, "failed", "E_MESSAGE_ID_REUSE"]);
  // Nor is one for the new registration answered from the delivery to the first.
  const strictAcrossEpochs = await sender.client.sendExact(rebound, { text, messageId: "strict-then-again" });
  assert.deepEqual([strictAcrossEpochs.delivered, strictAcrossEpochs.delivery, strictAcrossEpochs.code], [false, "failed", "E_MESSAGE_ID_REUSE"]);
  await settle(second.client);
  assert.deepEqual(second.received.map((message) => message.id), ["loose-then-strict"]);
});

test("a strict send to a session that acknowledges receipts is delivered once it confirms, and unknown if it drops first", { concurrency: false }, async () => {
  const sender = await join("strict-sender-6");
  const target = await joinRaw("strict-target-6", { acknowledgesReceipts: true });
  const pinned = await registrationOf(sender.client, target.id);

  const confirmed = sender.client.sendExact(pinned, { text: "confirm me" });
  const handed = (await target.next("message")).message as Message;
  target.write({ type: "message_receipt", receipt: { messageId: handed.id, status: "receiver_received", timestamp: Date.now() } });
  const result = await confirmed;
  assert.deepEqual([result.delivered, result.delivery, result.outcomeKnown], [true, "socket_delivered", true]);

  const seen = target.answers.length;
  const dropped = sender.client.sendExact(pinned, { text: "never confirmed" });
  await target.next("message", seen);
  target.socket.destroy();
  const unknown = await dropped;
  assert.deepEqual([unknown.delivered, unknown.delivery, unknown.outcomeKnown, unknown.code], [false, "unknown", false, "E_RECEIVER_DISCONNECTED"]);
});
