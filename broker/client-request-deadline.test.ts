import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { IntercomClient } from "./client.ts";
import { writeMessage } from "./framing.ts";

const homeDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-request-deadline-"));
const runtimeAgentDir = process.platform === "win32" ? undefined : mkdtempSync("/tmp/piic-");
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousLivenessInterval = process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS;
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.PI_CODING_AGENT_DIR = runtimeAgentDir ?? homeDir;
// Keep the heartbeat list out of the way of the lists under test.
process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS = "60000";

test.after(() => {
  process.env.HOME = previousHome;
  process.env.USERPROFILE = previousUserProfile;
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousLivenessInterval === undefined) delete process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS;
  else process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS = previousLivenessInterval;
  rmSync(homeDir, { recursive: true, force: true });
  if (runtimeAgentDir) rmSync(runtimeAgentDir, { recursive: true, force: true });
});

const PEER = { id: "peer-session", name: "peer", cwd: "/repo", model: "m", pid: 2, startedAt: 1, lastActivity: 1 };

function blockEventLoop(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Busy-wait: a synchronous stall of the whole process, like a long synchronous tool.
  }
}

/** Fake broker in this process. `onList` decides how a list request is handled. */
async function clientAgainstFakeBroker(onList: (serverSide: net.Socket, requestId: string) => void) {
  const { getBrokerSocketPath } = await import("./paths.ts");
  const socketPath = getBrokerSocketPath();
  mkdirSync(path.dirname(socketPath), { recursive: true });
  try { unlinkSync(socketPath); } catch { /* no stale socket */ }

  const server = net.createServer((serverSide) => {
    serverSide.on("data", (data) => {
      const len = data.readUInt32BE(0);
      const message = JSON.parse(data.subarray(4, 4 + len).toString("utf-8"));
      if (message.type === "register") {
        writeMessage(serverSide, { type: "registered", sessionId: "sender-session", features: [] });
      }
      if (message.type === "list") onList(serverSide, message.requestId);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  const client = new IntercomClient();
  await client.connect({ name: "sender", cwd: homeDir, model: "test", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
  return {
    client,
    async close() {
      await client.disconnect().catch(() => undefined);
      server.close();
    },
  };
}

test("a list reply that arrived while the event loop was stalled past the deadline still resolves", async () => {
  const broker = await clientAgainstFakeBroker((serverSide, requestId) => {
    // The reply reaches the client's socket buffer, then the process stalls past the
    // client's deadline before the client gets a chance to read it.
    writeMessage(serverSide, { type: "sessions", requestId, sessions: [PEER] });
    blockEventLoop(300);
  });
  try {
    const sessions = await broker.client.listSessions({ timeoutMs: 100 });
    assert.deepEqual(sessions.map((session) => session.id), ["peer-session"]);
  } finally {
    await broker.close();
  }
});

test("a list the broker never answers still rejects at its deadline", async () => {
  const broker = await clientAgainstFakeBroker(() => {});
  try {
    const startedAt = Date.now();
    await assert.rejects(broker.client.listSessions({ timeoutMs: 100 }), /List sessions timeout/);
    assert.ok(Date.now() - startedAt < 1000, "the deadline is not stretched beyond one event-loop turn");
  } finally {
    await broker.close();
  }
});
