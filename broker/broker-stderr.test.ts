import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getTsxLoaderPath } from "./spawn.ts";

const brokerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "broker.ts");
const tsxImport = ["--import", pathToFileURL(getTsxLoaderPath()).href];

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a broker survives stderr errors after the session that started it exits", { timeout: 30_000, skip: process.platform === "win32" ? "Unix socket paths only" : false }, async () => {
  // Unix socket paths must stay under 104 bytes on macOS, so keep the directory short.
  const home = mkdtempSync("/tmp/pio-");
  const intercomDir = path.join(home, ".pi/agent/intercom");
  const socketPath = path.join(intercomDir, "broker.sock");
  const pidPath = path.join(intercomDir, "broker.pid");
  const env = { ...process.env, HOME: home };
  delete env.PI_CODING_AGENT_DIR;
  let brokerPid = 0;
  // Start the broker the way the extension does: detached, stderr piped to the starting process.
  const starter = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ${JSON.stringify([...tsxImport, brokerPath])}, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.resume();
    console.log(child.pid);
    setTimeout(() => {}, 60000);
  `], { env, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [chunk] = await once(starter.stdout!, "data") as [Buffer];
    brokerPid = Number.parseInt(chunk.toString(), 10);
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidPath) && Date.now() < deadline) await sleep(100);
    assert.equal(readFileSync(pidPath, "utf8").trim(), String(brokerPid));

    starter.kill("SIGKILL");
    await once(starter, "exit");
    // Each malformed frame makes the broker log a socket error to stderr.
    for (let i = 0; i < 3; i++) {
      const socket = net.connect(socketPath);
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
    if (starter.exitCode === null && starter.signalCode === null) starter.kill("SIGKILL");
    if (brokerPid && isAlive(brokerPid)) process.kill(brokerPid, "SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
});
