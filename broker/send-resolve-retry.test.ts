import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { IntercomClient } from "./client.ts";
import { writeMessage } from "./framing.ts";

/**
 * A send addressed by name resolves the target through `list`, which gives up
 * after 5 s. One late reply then costs the whole message, and the client cannot
 * tell a slow broker from its own stalled event loop. These tests pin the
 * recovery: one more resolve attempt after a short delay, and no more.
 */

const homeDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-resolve-retry-"));
const runtimeAgentDir = process.platform === "win32" ? undefined : mkdtempSync("/tmp/piic-");
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
if (runtimeAgentDir) process.env.PI_CODING_AGENT_DIR = runtimeAgentDir;
process.env.PI_INTERCOM_RESOLVE_TIMEOUT_MS = "120";
process.env.PI_INTERCOM_RESOLVE_RETRY_MS = "10";

test.after(() => {
  process.env.HOME = previousHome;
  process.env.USERPROFILE = previousUserProfile;
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  delete process.env.PI_INTERCOM_RESOLVE_TIMEOUT_MS;
  delete process.env.PI_INTERCOM_RESOLVE_RETRY_MS;
  rmSync(homeDir, { recursive: true, force: true });
  if (runtimeAgentDir) rmSync(runtimeAgentDir, { recursive: true, force: true });
});

const TARGET = { id: "target-session", endpointEpoch: "target-epoch", name: "target", cwd: "/repo", model: "m", pid: 2, startedAt: 1, lastActivity: 1 };

interface FakeBroker {
  client: IntercomClient;
  listRequests(): number;
  sends(): number;
  close(): void;
}

/**
 * Fake broker that drops the first `droppedLists` list requests, so the client
 * sees exactly the timeout a real late reply produces. Later lists answer with
 * the target roster and a send is confirmed.
 */
async function clientAgainstBroker(droppedLists: number): Promise<FakeBroker> {
  const { getBrokerSocketPath } = await import("./paths.ts");
  // Set at call time: another test file in the same process may have moved the
  // runtime dir or shortened the liveness interval after this module loaded,
  // and a heartbeat `list` would be counted as a resolution retry.
  process.env.PI_CODING_AGENT_DIR = runtimeAgentDir ?? homeDir;
  process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS = "60000";
  const socketPath = getBrokerSocketPath();
  mkdirSync(path.dirname(socketPath), { recursive: true });
  try { unlinkSync(socketPath); } catch { /* no stale socket */ }

  let listRequests = 0;
  let sends = 0;
  const server = net.createServer((serverSide) => {
    serverSide.on("data", (data) => {
      try {
        const len = data.readUInt32BE(0);
        const message = JSON.parse(data.subarray(4, 4 + len).toString("utf-8"));
        if (message.type === "register") {
          writeMessage(serverSide, { type: "registered", sessionId: "sender-session", features: ["exact-send-v1"] });
        }
        if (message.type === "list") {
          listRequests += 1;
          if (listRequests <= droppedLists) return;
          writeMessage(serverSide, { type: "sessions", requestId: message.requestId, sessions: [TARGET] });
        }
        if (message.type === "send") {
          sends += 1;
          writeMessage(serverSide, { type: "delivered", messageId: message.message.id, delivery: "socket_delivered", retryable: false, outcomeKnown: true });
        }
      } catch {
        // ignore parse errors in the fake
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));

  const client = new IntercomClient();
  await client.connect({ name: "sender", cwd: homeDir, model: "test", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
  return { client, listRequests: () => listRequests, sends: () => sends, close: () => server.close() };
}

test("retries the send's target resolution once when the list reply arrives late", async () => {
  const broker = await clientAgainstBroker(1);
  try {
    const result = await broker.client.send("target", { text: "hello" });
    assert.equal(result.delivered, true, "the second resolve attempt must deliver the message");
    assert.equal(broker.listRequests(), 2, "exactly one retry of the resolve list");
    assert.equal(broker.sends(), 1, "one message write, not two");
  } finally {
    await broker.client.disconnect().catch(() => undefined);
    broker.close();
  }
});

test("gives up after one retry when every resolve list reply is late", async () => {
  const broker = await clientAgainstBroker(Number.POSITIVE_INFINITY);
  try {
    await assert.rejects(
      broker.client.send("target", { text: "hello" }),
      /List sessions timeout/,
    );
    assert.equal(broker.listRequests(), 2, "a broken broker must not be retried forever");
    assert.equal(broker.sends(), 0, "nothing is sent without a resolved target");
  } finally {
    await broker.client.disconnect().catch(() => undefined);
    broker.close();
  }
});
