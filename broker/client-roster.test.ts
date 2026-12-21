import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createMessageReader, writeMessage } from "./framing.ts";

const homeDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-roster-"));
// A short path: Unix socket paths have a length limit.
const agentDir = process.platform === "win32" ? undefined : mkdtempSync("/tmp/piir-");
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir;
const { IntercomClient } = await import("./client.ts");
const { getBrokerSocketPath } = await import("./paths.ts");

test.after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(homeDir, { recursive: true, force: true });
  if (agentDir) rmSync(agentDir, { recursive: true, force: true });
});

test("a newer client reads an older broker's Herdr-only roster as hostPane and hostLocation", { skip: process.platform === "win32" }, async () => {
  // What a v0.19.0 broker sends: the Herdr fields, no hostPane or hostLocation.
  const herdrLocation = { status: "current", workspace: { id: "w1", label: "Research" }, tab: { id: "t1", label: "Review" }, paneId: "p-now", refreshedAt: 3 };
  const olderRoster = [{ id: "herdr-peer", cwd: "/repo", model: "m", pid: 1, startedAt: 1, lastActivity: 1, herdrPaneId: "p1", herdrLocation }];
  const socketPath = getBrokerSocketPath();
  mkdirSync(path.dirname(socketPath), { recursive: true });
  const server = net.createServer((socket) => {
    socket.on("data", createMessageReader((message) => {
      const request = message as { type?: string; sessionId?: string; requestId?: string };
      if (request.type === "register") writeMessage(socket, { type: "registered", sessionId: request.sessionId ?? "client", features: [] });
      if (request.type === "list") writeMessage(socket, { type: "sessions", requestId: request.requestId, sessions: olderRoster });
    }, () => undefined));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const client = new IntercomClient();
  try {
    await client.connect({ name: "newer", cwd: "/repo", model: "m", pid: process.pid, startedAt: 1, lastActivity: 1 }, "newer-client");
    const [peer] = await client.listSessions();
    assert.deepEqual(peer?.hostPane, { kind: "herdr-tui", id: "p1" });
    // The list filters read hostLocation, so they keep working against an older broker.
    assert.deepEqual(peer?.hostLocation, { ...herdrLocation, kind: "herdr-tui" });
  } finally {
    await client.disconnect().catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
  }
});
