import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getAskTimeoutMs, getConfigPath, loadConfig } from "./config.ts";

async function withAgentDir<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await fn();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
}

test("getAskTimeoutMs rejects delays that overflow Node's timer range", () => {
  const previous = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  try {
    process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "2147483647";
    assert.equal(getAskTimeoutMs(), 2_147_483_647);
    process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "2147483648";
    assert.throws(() => getAskTimeoutMs(), /at most 2147483647/);
  } finally {
    if (previous === undefined) delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
    else process.env.PI_INTERCOM_ASK_TIMEOUT_MS = previous;
  }
});

test("getConfigPath uses the centralized intercom runtime directory", () => {
  assert.equal(getConfigPath("/tmp/pi-agent/intercom"), join("/tmp/pi-agent", "intercom", "config.json"));
});

test("loadConfig reads config below PI_CODING_AGENT_DIR", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));

  try {
    const intercomDir = join(root, "intercom");
    mkdirSync(intercomDir, { recursive: true });
    writeFileSync(join(intercomDir, "config.json"), JSON.stringify({ status: "platform-test" }));

    await withAgentDir(root, () => {
      assert.equal(loadConfig().status, "platform-test");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig defaults inboundTrigger to current auto-trigger behavior", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    await withAgentDir(root, () => {
      assert.equal(loadConfig().inboundTrigger, "always");
      assert.equal(loadConfig().busyDelivery, "steer");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig defaults cross-machine routing", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    await withAgentDir(root, () => {
      const config = loadConfig().crossMachine;
      assert.equal(config.remoteCommand, "pi-intercom");
      assert.equal(config.machineName.length > 0, true);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig accepts cross-machine overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ crossMachine: {
      machineName: "laptop",
      remoteCommand: "/opt/tools/pi-intercom",
    } }));
    await withAgentDir(root, () => {
      assert.deepEqual(loadConfig().crossMachine, {
        machineName: "laptop",
        remoteCommand: "/opt/tools/pi-intercom",
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig accepts inboundTrigger replies policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ inboundTrigger: "replies", busyDelivery: "human-first" }));
    await withAgentDir(root, () => {
      assert.equal(loadConfig().inboundTrigger, "replies");
      assert.equal(loadConfig().busyDelivery, "human-first");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig ignores obsolete toolVisibility values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolVisibility: "lazy", replyHint: false }));
    await withAgentDir(root, () => {
      assert.equal(loadConfig().replyHint, false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig accepts a restart-stable intercom id", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ stableId: " pinned-worker " }));
    await withAgentDir(root, () => {
      assert.equal(loadConfig().stableId, "pinned-worker");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects invalid inboundTrigger values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ inboundTrigger: "prompt" }));

    await withAgentDir(root, () => {
      assert.throws(
        () => loadConfig(),
        /Failed to load intercom config.*"inboundTrigger" must be "always", "replies", or "never"/,
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects empty cross-machine strings", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ crossMachine: { remoteCommand: "  " } }));
    await withAgentDir(root, () => {
      assert.throws(() => loadConfig(), /"crossMachine.remoteCommand" must be a non-empty string/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects invalid busyDelivery values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ busyDelivery: "prompt" }));
    await withAgentDir(root, () => {
      assert.throws(() => loadConfig(), /"busyDelivery" must be "steer" or "human-first"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads noWakeDelayMs, unset by default", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().noWakeDelayMs, undefined);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: 15000 }));
      assert.equal(loadConfig().noWakeDelayMs, 15000);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: 0 }));
      assert.equal(loadConfig().noWakeDelayMs, 0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects a noWakeDelayMs that is not a non-negative integer", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      for (const value of [-1, 1.5, "15s", null, 2_147_483_648]) {
        writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: value }));
        assert.throws(() => loadConfig(), /"noWakeDelayMs" must be a non-negative integer/, String(value));
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads herdr.projectPlacement, defaulting to pane", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().herdr.projectPlacement, "pane");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ herdr: { projectPlacement: "space" } }));
      assert.equal(loadConfig().herdr.projectPlacement, "space");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ herdr: { projectPlacement: "tab" } }));
      assert.throws(() => loadConfig(), /"herdr.projectPlacement" must be "pane" or "space"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads a top-level projectPlacement next to herdr.projectPlacement, unset by default", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().projectPlacement, undefined);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ projectPlacement: "tab", herdr: { projectPlacement: "space" } }));
      assert.deepEqual([loadConfig().projectPlacement, loadConfig().herdr.projectPlacement], ["tab", "space"]);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ projectPlacement: "window" }));
      assert.throws(() => loadConfig(), /"projectPlacement" must be "pane", "tab", or "space"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig defaults toolExposure to direct and accepts codemode and deferred", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().toolExposure, "direct");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolExposure: "deferred" }));
      assert.equal(loadConfig().toolExposure, "deferred");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolExposure: "codemode" }));
      assert.equal(loadConfig().toolExposure, "codemode");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolExposure: "lazy" }));
      assert.throws(() => loadConfig(), /"toolExposure" must be "direct", "codemode" or "deferred"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
