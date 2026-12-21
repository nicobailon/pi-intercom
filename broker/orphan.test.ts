import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getTsxLoaderPath } from "./spawn.ts";

// A broker that loses its socket path to a second broker keeps serving the sessions already
// connected to it, while every new connection reaches the second one. These tests run real
// broker processes in a private agent directory.

const brokerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "broker.ts");
const tsxImport = ["--import", pathToFileURL(getTsxLoaderPath()).href];
// Unix socket paths must stay under 104 bytes on macOS, so keep the directory short.
const home = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "pio-"));
const previousHome = process.env.HOME;
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
const intercomDir = path.join(home, ".pi/agent/intercom");
const socketPath = path.join(intercomDir, "broker.sock");
const pidPath = path.join(intercomDir, "broker.pid");
const { IntercomClient } = await import("./client.ts");
const children: ChildProcess[] = [];

// These cases replace or write to a Unix socket path; Windows brokers listen on a named pipe.
const unixOnly = process.platform === "win32" ? "Unix socket paths only" : false;

process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function alive(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

async function startBroker(env: Record<string, string> = {}): Promise<{ child: ChildProcess; ready: Promise<boolean> }> {
  const child = spawn(process.execPath, [...tsxImport, brokerPath], {
    env: { ...process.env, HOME: home, ...env },
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  const ready = new Promise<boolean>((resolve) => {
    child.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("Intercom broker started")) resolve(true);
    });
    child.once("exit", () => resolve(false));
  });
  return { child, ready };
}

async function connectSession(name: string) {
  const client = new IntercomClient();
  client.on("error", () => {});
  await client.connect({ name, cwd: home, model: "test", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
  return client;
}

async function listAtPath(): Promise<string[]> {
  const observer = await connectSession("observer");
  try {
    return (await observer.listSessions()).map((session) => session.name ?? "").filter((name) => name !== "observer");
  } finally {
    await observer.disconnect().catch(() => undefined);
  }
}

async function stopAll() {
  for (const child of children.splice(0)) {
    if (alive(child)) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => undefined);
    }
  }
  for (const file of [socketPath, pidPath]) rmSync(file, { force: true });
}

test("a broker whose socket path was taken over closes its sessions and exits", { timeout: 30_000, skip: unixOnly }, async () => {
  try {
    const first = await startBroker({ PI_INTERCOM_ENDPOINT_CHECK_MS: "200" });
    assert.equal(await first.ready, true);
    const session = await connectSession("long-lived");
    let disconnected = false;
    session.on("disconnected", () => { disconnected = true; });

    // A second broker takes the path, as one started while the first was too slow to answer does.
    unlinkSync(socketPath);
    const second = await startBroker({ PI_INTERCOM_ENDPOINT_CHECK_MS: "200" });
    assert.equal(await second.ready, true);

    const deadline = Date.now() + 5_000;
    while ((alive(first.child) || !disconnected) && Date.now() < deadline) await sleep(100);
    assert.equal(alive(first.child), false, "the replaced broker must exit instead of keeping its sessions out of reach");
    assert.equal(disconnected, true, "its sessions must see a disconnect so they reconnect through the path");
    assert.equal(alive(second.child), true);
    assert.ok(existsSync(socketPath), "the replaced broker must not remove the new broker's socket");
    assert.equal(readFileSync(pidPath, "utf8").trim(), String(second.child.pid));
  } finally {
    await stopAll();
  }
});

test("shutdown leaves another broker's socket and pid file in place", { timeout: 30_000, skip: unixOnly }, async () => {
  try {
    const first = await startBroker({ PI_INTERCOM_ENDPOINT_CHECK_MS: "600000" });
    assert.equal(await first.ready, true);
    unlinkSync(socketPath);
    const second = await startBroker({ PI_INTERCOM_ENDPOINT_CHECK_MS: "600000" });
    assert.equal(await second.ready, true);

    first.child.kill("SIGTERM");
    await once(first.child, "exit");
    assert.ok(existsSync(socketPath), "the old broker's shutdown must not remove the live socket");
    assert.equal(readFileSync(pidPath, "utf8").trim(), String(second.child.pid));
    const session = await connectSession("after-shutdown");
    await session.disconnect();
  } finally {
    await stopAll();
  }
});

test("a broker that still owns its socket removes its socket and pid file on shutdown", { timeout: 30_000, skip: unixOnly }, async () => {
  try {
    const broker = await startBroker({ PI_INTERCOM_ENDPOINT_CHECK_MS: "200" });
    assert.equal(await broker.ready, true);
    // Several ownership checks pass without the broker treating its own socket as replaced.
    await sleep(800);
    assert.equal(alive(broker.child), true, "a broker that owns its socket must keep running");
    broker.child.kill("SIGTERM");
    await once(broker.child, "exit");
    assert.equal(existsSync(socketPath), false);
    assert.equal(existsSync(pidPath), false);
  } finally {
    await stopAll();
  }
});

test("a new broker does not replace a live one whose pid file is missing", { timeout: 30_000 }, async () => {
  try {
    const first = await startBroker();
    assert.equal(await first.ready, true);
    const session = await connectSession("long-lived");
    rmSync(pidPath);

    const second = await startBroker();
    assert.equal(await second.ready, false, "the second broker must refuse the live endpoint");
    assert.deepEqual(await listAtPath(), ["long-lived"]);
    await session.disconnect();
  } finally {
    await stopAll();
  }
});

test("a broker survives stderr errors after the session that started it exits", { timeout: 30_000, skip: unixOnly }, async () => {
  // Its own agent directory, apart from the brokers above.
  const ownHome = mkdtempSync("/tmp/pio-");
  const ownPidPath = path.join(ownHome, ".pi/agent/intercom/broker.pid");
  const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let brokerPid = 0;
  // Start the broker the way the extension does: detached, stderr piped to the starting process.
  const starter = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ${JSON.stringify([...tsxImport, brokerPath])}, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.resume();
    console.log(child.pid);
    setTimeout(() => {}, 60000);
  `], { env: { ...process.env, HOME: ownHome }, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [chunk] = await once(starter.stdout!, "data") as [Buffer];
    brokerPid = Number.parseInt(chunk.toString(), 10);
    const deadline = Date.now() + 10_000;
    while (!existsSync(ownPidPath) && Date.now() < deadline) await sleep(100);
    assert.equal(readFileSync(ownPidPath, "utf8").trim(), String(brokerPid));

    starter.kill("SIGKILL");
    await once(starter, "exit");
    // Each malformed frame makes the broker log a socket error to stderr.
    for (let i = 0; i < 3; i++) {
      const socket = net.connect(path.join(ownHome, ".pi/agent/intercom/broker.sock"));
      socket.on("error", () => {});
      await once(socket, "connect");
      const body = Buffer.from("{not json");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length);
      socket.write(Buffer.concat([header, body]));
      await once(socket, "close");
      await sleep(300);
    }
    await sleep(500);
    assert.equal(isAlive(brokerPid), true, "the broker must not die on a stderr write after its starter exits");
  } finally {
    if (alive(starter)) starter.kill("SIGKILL");
    if (brokerPid && isAlive(brokerPid)) process.kill(brokerPid, "SIGKILL");
    rmSync(ownHome, { recursive: true, force: true });
  }
});
