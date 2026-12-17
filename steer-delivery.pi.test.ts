// Delivery to a busy or idle receiver under busyDelivery "steer" (the default), measured on a real AgentSession.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { Message, MessageReceipt, SessionInfo } from "./types.ts";

const repoDir = process.cwd();
const sharedHomeDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-steer-home-"));
const runtimeAgentDir = process.platform === "win32" ? sharedHomeDir : mkdtempSync("/tmp/piic-");
mkdirSync(path.join(runtimeAgentDir, "intercom"), { recursive: true });
writeFileSync(path.join(runtimeAgentDir, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: 150 }));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.HOME = sharedHomeDir;
process.env.USERPROFILE = sharedHomeDir;
// The broker location derives from the agent dir; a host Pi session must never be touched.
process.env.PI_CODING_AGENT_DIR = runtimeAgentDir;
delete process.env.PI_INTERCOM_SCOPE_ID;
delete process.env.PI_INTERCOM_SESSION_ID;
delete process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET;
delete process.env.PI_SUBAGENT_ORCHESTRATOR_SESSION_ID;
process.on("exit", () => {
  process.env.HOME = previousHome;
  process.env.USERPROFILE = previousUserProfile;
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(sharedHomeDir, { recursive: true, force: true });
  rmSync(runtimeAgentDir, { recursive: true, force: true });
});

const { IntercomClient } = await import("./broker/client.ts");
const { getTsxLoaderPath } = await import("./broker/spawn.ts");
const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
const {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION: PI_VERSION,
} = await import("@earendil-works/pi-coding-agent");
// Pi 1.1.0 added agent_settled.aborted; older Pi cannot tell a cancelled retry from a failed one.
const settledTellsAbort = (() => {
  const match = /^(\d+)\.(\d+)\./.exec(PI_VERSION);
  return match !== null && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 1));
})();
const { default: piIntercomExtension } = await import("./index.ts");

type AgentSessionInstance = Awaited<ReturnType<typeof createAgentSession>>["session"];

interface ModelInput {
  role: string;
  text: string;
}

function contextText(message: { role: string; content: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block) => (block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : ""))
    .join("");
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startBroker(): Promise<ChildProcess> {
  const broker: ChildProcess = spawn(process.execPath, ["--import", pathToFileURL(getTsxLoaderPath()).href, path.join(repoDir, "broker", "broker.ts")], {
    cwd: repoDir,
    env: { ...process.env, HOME: sharedHomeDir, USERPROFILE: sharedHomeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Broker startup timed out")), 10000);
      broker.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Intercom broker started")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      broker.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timeout);
        reject(new Error(`Broker exited before startup (code=${code}, signal=${signal})`));
      });
    });
  } catch (error) {
    if (broker.exitCode === null && broker.signalCode === null) {
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    }
    throw error;
  }
  return broker;
}

interface PiWorker {
  session: AgentSessionInstance;
  modelInputs: ModelInput[];
  releaseModel: () => void;
  modelCalls: () => number;
  waitForModelCall: (count: number) => Promise<void>;
  settledCount: () => number;
  failNextModelCall: (count?: number, errorMessage?: string) => void;
  waitForSettled: (count: number) => Promise<void>;
  shutdown: () => Promise<void>;
}

interface WorkerOptions {
  piVersion?: string;
  retry?: { enabled: boolean; maxRetries?: number; baseDelayMs?: number };
  /** An extension that loads before pi-intercom, so its handlers run first. */
  before?: (pi: Parameters<typeof piIntercomExtension>[0]) => void;
}

async function createPiWorker(name: string, options: WorkerOptions = {}): Promise<PiWorker> {
  const { piVersion } = options;
  const agentDir = mkdtempSync(path.join(sharedHomeDir, `agent-${name}-`));
  const faux = fauxProvider({ provider: `faux-${name}` });
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const model = faux.getModel();

  const modelInputs: ModelInput[] = [];
  const releases: Array<() => void> = [];
  let modelCallCount = 0;
  let settledCount = 0;
  let failures: string[] = [];
  faux.setResponses(Array.from({ length: 16 }, (_, index) => async (context) => {
    for (const message of context.messages) {
      if (message.role !== "user" && message.role !== "custom") continue;
      const text = contextText(message);
      if (!modelInputs.some((input) => input.role === message.role && input.text === text)) {
        modelInputs.push({ role: message.role, text });
      }
    }
    modelCallCount += 1;
    await new Promise<void>((resolve) => releases.push(resolve));
    const failure = failures.shift();
    if (failure !== undefined) return fauxAssistantMessage("", { stopReason: "error", errorMessage: failure });
    return fauxAssistantMessage(`response ${index + 1}`);
  }));

  const loader = new DefaultResourceLoader({
    cwd: repoDir,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      ...(options.before ? [{ name: "before-probe", factory: options.before }] : []),
      { name: "pi-intercom", factory: (pi) => piVersion === undefined ? piIntercomExtension(pi) : piIntercomExtension(pi, piVersion) },
      {
        name: "priority-probe",
        factory: (pi) => {
          pi.on("agent_settled", () => { settledCount += 1; });
        },
      },
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: repoDir,
    agentDir,
    model,
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader: loader,
    noTools: "builtin",
    sessionManager: SessionManager.inMemory(repoDir),
    // keepRecentTokens: 1 lets a manual compaction run on a short test session.
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: options.retry ?? { enabled: false } }),
  });
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      ...(session.extensionRunner.getUIContext()),
      notify: () => undefined,
    },
  });
  session.setSessionName(name);

  return {
    session,
    modelInputs,
    releaseModel: () => {
      const release = releases.shift();
      if (!release) throw new Error("No blocked model call to release");
      release();
    },
    modelCalls: () => modelCallCount,
    waitForModelCall: (count) => waitFor(() => modelCallCount >= count && releases.length > 0, `model call ${count}`),
    settledCount: () => settledCount,
    failNextModelCall: (count = 1, errorMessage = "provider failed") => { failures = Array.from({ length: count }, () => errorMessage); },
    waitForSettled: (count) => waitFor(() => settledCount >= count, `agent_settled #${count}`),
    shutdown: async () => {
      // Unblock any scripted model call so abort() can reach idle.
      while (releases.length > 0) releases.shift()!();
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    },
  };
}

interface Fixture {
  planner: InstanceType<typeof IntercomClient>;
  createWorker: (name: string, options?: WorkerOptions) => Promise<PiWorker>;
  receipts: Map<string, string[]>;
  waitForReceipt: (messageId: string, status: string) => Promise<void>;
  waitForSession: (name: string) => Promise<SessionInfo>;
  cleanup: () => Promise<void>;
}

async function setupFixture(): Promise<Fixture> {
  const broker = await startBroker();
  const planner = new IntercomClient();
  try {
    await planner.connect({ name: "planner", cwd: repoDir, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
  } catch (error) {
    broker.kill("SIGTERM");
    await once(broker, "exit").catch(() => undefined);
    throw error;
  }
  const receipts = new Map<string, string[]>();
  planner.onMessageReceipt((_from: SessionInfo, receipt: MessageReceipt) => {
    const statuses = receipts.get(receipt.messageId) ?? [];
    statuses.push(receipt.detail ? `${receipt.status}:${receipt.detail}` : receipt.status);
    receipts.set(receipt.messageId, statuses);
  });
  return {
    planner,
    createWorker: async (name, options) => {
      try {
        return await createPiWorker(name, options);
      } catch (error) {
        await planner.disconnect().catch(() => undefined);
        broker.kill("SIGTERM");
        await once(broker, "exit").catch(() => undefined);
        throw error;
      }
    },
    receipts,
    waitForReceipt: (messageId, status) => waitFor(
      () => (receipts.get(messageId) ?? []).some((entry) => entry === status || entry.startsWith(`${status}:`)),
      `${status} receipt for ${messageId}`,
    ),
    waitForSession: async (name) => {
      let found: SessionInfo | undefined;
      await waitFor(() => {
        void planner.listSessions().then((sessions: SessionInfo[]) => { found = sessions.find((session) => session.name === name); });
        return found !== undefined;
      }, `session ${name}`);
      return found!;
    },
    cleanup: async () => {
      await planner.disconnect().catch(() => undefined);
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    },
  };
}

function statuses(fixture: Fixture, messageId: string): string[] {
  return (fixture.receipts.get(messageId) ?? []).map((entry) => entry.split(":")[0]!);
}

/** The intercom messages in the session's transcript, by their text. */
function transcriptPeers(worker: PiWorker): string[] {
  return worker.session.sessionManager.getBranch()
    .filter((entry: { type?: string; customType?: string }) => entry.type === "custom_message" && entry.customType === "intercom_message")
    .map((entry: { content?: unknown }) => String(entry.content));
}

test("a peer message that reaches a busy receiver survives Esc and reaches the model", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("esc-worker");
  try {
    const target = await fixture.waitForSession("esc-worker");
    const humanRun = worker.session.prompt("human task 1");
    await worker.waitForModelCall(1);
    assert.equal((await fixture.planner.send(target.id, { messageId: "esc-peer", text: "peer before Esc" })).delivered, true);
    await fixture.waitForReceipt("esc-peer", "injected");

    // Esc in Pi's interactive mode: restoreQueuedMessagesToEditor clears the session's queues, then aborts.
    worker.session.clearQueue();
    const abort = worker.session.abort();
    worker.releaseModel();
    await abort;
    await humanRun;
    await worker.waitForSettled(1);
    assert.ok(transcriptPeers(worker).some((text) => /peer before Esc/.test(text)), "the message is in the transcript after Esc");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(worker.modelCalls(), 1, "Esc gives control to the user: no turn starts");

    const next = worker.session.prompt("human task 2");
    await worker.waitForModelCall(2);
    assert.ok(worker.modelInputs.some((input) => /peer before Esc/.test(input.text)), "the next turn reads it");
    worker.releaseModel();
    await next;
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("a peer message that lands as a busy run ends gets one more turn in that run", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("end-worker");
  try {
    const target = await fixture.waitForSession("end-worker");
    const humanRun = worker.session.prompt("human task 1");
    await worker.waitForModelCall(1);
    assert.equal((await fixture.planner.send(target.id, { messageId: "end-peer", text: "peer during the last turn" })).delivered, true);
    await fixture.waitForReceipt("end-peer", "injected");
    worker.releaseModel();
    await worker.waitForModelCall(2);
    assert.equal(worker.settledCount(), 0, "the same run takes one more turn for it");
    assert.match(worker.modelInputs.at(-1)?.text ?? "", /peer during the last turn/);
    worker.releaseModel();
    await humanRun;
    await worker.waitForSettled(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(worker.modelCalls(), 2, "one turn for it, not a loop");
    assert.equal(transcriptPeers(worker).length, 1);
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("a peer message that lands as a run ends in a provider error wakes the idle session once", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("error-worker");
  try {
    const target = await fixture.waitForSession("error-worker");
    const humanRun = worker.session.prompt("human task 1");
    await worker.waitForModelCall(1);
    assert.equal((await fixture.planner.send(target.id, { messageId: "error-peer", text: "peer before the error" })).delivered, true);
    await fixture.waitForReceipt("error-peer", "injected");
    worker.failNextModelCall();
    worker.releaseModel();
    await humanRun;
    await worker.waitForSettled(1);
    assert.equal(worker.modelCalls(), 1, "no retry inside the failed run");
    assert.ok(transcriptPeers(worker).some((text) => /peer before the error/.test(text)), "the message is in the transcript");

    // The provider fails again: the message has had its one wake, so no loop follows.
    worker.failNextModelCall();
    await worker.waitForModelCall(2);
    assert.ok(worker.modelInputs.some((input) => /peer before the error/.test(input.text)), "the wake reads it");
    worker.releaseModel();
    await worker.waitForSettled(2);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(worker.modelCalls(), 2, "one wake for the message, not one for each failure");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("noWakeDelayMs: a noWake message wakes an idle receiver after the delay", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("quiet-worker");
  try {
    const target = await fixture.waitForSession("quiet-worker");
    assert.equal((await fixture.planner.send(target.id, { messageId: "quiet-a", text: "information only", noWake: true })).delivered, true);
    await fixture.waitForReceipt("quiet-a", "injected");
    assert.equal(worker.modelCalls(), 0, "no turn at once");
    assert.ok(transcriptPeers(worker).some((text) => /information only/.test(text)), "it is in the transcript at once");
    await worker.waitForModelCall(1);
    assert.ok(worker.modelInputs.some((input) => /information only/.test(input.text)));
    worker.releaseModel();
    await worker.waitForSettled(1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(worker.modelCalls(), 1, "one wake");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("noWakeDelayMs: a turn that starts first reads the noWake message, and no extra wake follows", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("quiet-first-worker");
  try {
    const target = await fixture.waitForSession("quiet-first-worker");
    assert.equal((await fixture.planner.send(target.id, { messageId: "quiet-b", text: "fyi only", noWake: true })).delivered, true);
    await fixture.waitForReceipt("quiet-b", "injected");
    const humanRun = worker.session.prompt("human task");
    await worker.waitForModelCall(1);
    assert.ok(worker.modelInputs.some((input) => /fyi only/.test(input.text)));
    worker.releaseModel();
    await humanRun;
    await worker.waitForSettled(1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(worker.modelCalls(), 1, "the human turn read it; no wake after the delay");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("noWakeDelayMs: a delay that ends during compaction wakes the session after it", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("quiet-compact-worker");
  try {
    const target = await fixture.waitForSession("quiet-compact-worker");
    const humanRun = worker.session.prompt("human task");
    await worker.waitForModelCall(1);
    worker.releaseModel();
    await humanRun;
    await worker.waitForSettled(1);

    assert.equal((await fixture.planner.send(target.id, { messageId: "quiet-c", text: "fyi during compaction", noWake: true })).delivered, true);
    await fixture.waitForReceipt("quiet-c", "injected");
    const compaction = worker.session.compact().catch((error: unknown) => error);
    await worker.waitForModelCall(2);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(worker.modelCalls(), 2, "no wake while compaction runs");
    worker.releaseModel();
    const compactionResult = await compaction;
    assert.ok(!(compactionResult instanceof Error), String(compactionResult));
    await worker.waitForModelCall(3);
    assert.ok(worker.modelInputs.some((input) => /New intercom message above/.test(input.text)), "the delayed wake started the turn");
    worker.releaseModel();
    await worker.waitForSettled(2);
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("noWakeDelayMs: inboundTrigger never still keeps a noWake message from starting a turn", { concurrency: false }, async () => {
  const configFile = path.join(runtimeAgentDir, "intercom", "config.json");
  writeFileSync(configFile, JSON.stringify({ noWakeDelayMs: 150, inboundTrigger: "never" }));
  const fixture = await setupFixture();
  try {
    const worker = await fixture.createWorker("quiet-never-worker");
    try {
      const target = await fixture.waitForSession("quiet-never-worker");
      assert.equal((await fixture.planner.send(target.id, { messageId: "quiet-n", text: "fyi, never wake", noWake: true })).delivered, true);
      await fixture.waitForReceipt("quiet-n", "injected");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(worker.modelCalls(), 0, "the receiver's inboundTrigger wins over the delay");
    } finally {
      await worker.shutdown();
    }
  } finally {
    writeFileSync(configFile, JSON.stringify({ noWakeDelayMs: 150 }));
    await fixture.cleanup();
  }
});

test("noWakeDelayMs on Pi 1.2 and later: one hidden intercom_wake message starts the turn", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("quiet-new-pi-worker", { piVersion: "1.10.0" });
  try {
    const target = await fixture.waitForSession("quiet-new-pi-worker");
    assert.equal((await fixture.planner.send(target.id, { messageId: "quiet-v", text: "fyi on new Pi", noWake: true })).delivered, true);
    await fixture.waitForReceipt("quiet-v", "injected");
    await worker.waitForModelCall(1);
    assert.ok(worker.modelInputs.some((input) => /New intercom message above/.test(input.text)), `the hidden wake message starts the turn: ${JSON.stringify(worker.modelInputs)}`);
    assert.ok(worker.modelInputs.some((input) => /fyi on new Pi/.test(input.text)));
    const wakes = worker.session.sessionManager.getBranch().filter((entry: { type?: string; customType?: string }) => entry.type === "custom_message" && entry.customType === "intercom_wake");
    assert.equal(wakes.length, 1);
    assert.equal((wakes[0] as { display?: boolean }).display, false, "the wake does not show in the transcript");
    worker.releaseModel();
    await worker.waitForSettled(1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(worker.modelCalls(), 1, "one wake");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("noWakeDelayMs: an unread noWake message still wakes the session after a reload", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("quiet-reload-worker");
  try {
    const target = await fixture.waitForSession("quiet-reload-worker");
    assert.equal((await fixture.planner.send(target.id, { messageId: "quiet-r", text: "fyi before reload", noWake: true })).delivered, true);
    await fixture.waitForReceipt("quiet-r", "injected");
    // /reload replaces the extension runtime before the delay ends; the timer of the old runtime is gone.
    await worker.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
    await worker.waitForModelCall(1);
    assert.ok(worker.modelInputs.some((input) => /fyi before reload/.test(input.text)));
    worker.releaseModel();
    await worker.waitForSettled(1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(worker.modelCalls(), 1, "one wake, not one from each runtime");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("a message that lands before Pi retries a provider error, and the retries fail, wakes the idle session once", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("retry-worker", { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } });
  try {
    const target = await fixture.waitForSession("retry-worker");
    const humanRun = worker.session.prompt("human task 1");
    await worker.waitForModelCall(1);
    assert.equal((await fixture.planner.send(target.id, { messageId: "retry-peer", text: "peer before the retries" })).delivered, true);
    await fixture.waitForReceipt("retry-peer", "injected");
    worker.failNextModelCall(3, "503 service unavailable");
    worker.releaseModel();
    await worker.waitForModelCall(2);
    worker.releaseModel();
    await worker.waitForModelCall(3);
    worker.releaseModel();
    await humanRun;
    await worker.waitForSettled(1);
    await worker.waitForModelCall(4);
    assert.ok(worker.modelInputs.some((input) => /peer before the retries/.test(input.text)), "the wake reads it");
    worker.releaseModel();
    await worker.waitForSettled(2);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(worker.modelCalls(), 4, "one wake");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("Esc while Pi waits to retry a provider error starts no turn for a message that landed", { concurrency: false, skip: !settledTellsAbort && "Pi before 1.1 has no agent_settled.aborted" }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("retry-esc-worker", { retry: { enabled: true, maxRetries: 2, baseDelayMs: 4000 } });
  try {
    const target = await fixture.waitForSession("retry-esc-worker");
    const humanRun = worker.session.prompt("human task 1");
    await worker.waitForModelCall(1);
    assert.equal((await fixture.planner.send(target.id, { messageId: "retry-esc-peer", text: "peer before the retry wait" })).delivered, true);
    await fixture.waitForReceipt("retry-esc-peer", "injected");
    worker.failNextModelCall(1, "503 service unavailable");
    worker.releaseModel();
    await new Promise((resolve) => setTimeout(resolve, 400));
    worker.session.clearQueue();
    await worker.session.abort();
    await humanRun;
    await worker.waitForSettled(1);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(worker.modelCalls(), 1, "Esc gives control to the user: no wake");
    assert.ok(transcriptPeers(worker).some((text) => /peer before the retry wait/.test(text)), "the message is in the transcript");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});

test("a sooner wake replaces a later one on the shared timer", { concurrency: false }, async () => {
  const configFile = path.join(runtimeAgentDir, "intercom", "config.json");
  writeFileSync(configFile, JSON.stringify({ noWakeDelayMs: 4000 }));
  let holdSettled: (() => void) | undefined;
  let settledHeld: (() => void) | undefined;
  const held = new Promise<void>((resolve) => { settledHeld = resolve; });
  const fixture = await setupFixture();
  try {
    // An extension before pi-intercom keeps agent_settled busy, so a noWake message lands in the idle window before
    // pi-intercom asks for the provider error wake.
    let first = true;
    const worker = await fixture.createWorker("sooner-worker", {
      before: (pi) => {
        pi.on("agent_settled", async () => {
          if (!first) return;
          first = false;
          await new Promise<void>((resolve) => {
            holdSettled = resolve;
            settledHeld?.();
          });
        });
      },
    });
    try {
      const target = await fixture.waitForSession("sooner-worker");
      const humanRun = worker.session.prompt("human task 1");
      await worker.waitForModelCall(1);
      assert.equal((await fixture.planner.send(target.id, { messageId: "sooner-busy", text: "peer before the error" })).delivered, true);
      await fixture.waitForReceipt("sooner-busy", "injected");
      worker.failNextModelCall();
      worker.releaseModel();
      await held;
      assert.equal((await fixture.planner.send(target.id, { messageId: "sooner-quiet", text: "fyi in the settle window", noWake: true })).delivered, true);
      await fixture.waitForReceipt("sooner-quiet", "injected");
      const released = Date.now();
      holdSettled!();
      await humanRun;
      await worker.waitForModelCall(2);
      assert.ok(Date.now() - released < 3000, "the 1 s error wake did not wait for the 4 s noWake timer");
      worker.releaseModel();
      await worker.waitForSettled(2);
    } finally {
      holdSettled?.();
      await worker.shutdown();
    }
  } finally {
    writeFileSync(configFile, JSON.stringify({ noWakeDelayMs: 150 }));
    await fixture.cleanup();
  }
});

test("noWakeDelayMs: after a reload, an old unread noWake message starts no turn", { concurrency: false }, async () => {
  const fixture = await setupFixture();
  const worker = await fixture.createWorker("quiet-old-worker");
  try {
    await fixture.waitForSession("quiet-old-worker");
    // A noWake message from two hours ago that Esc or a busy run left unread.
    const old = Date.now() - 2 * 60 * 60_000;
    worker.session.sessionManager.appendCustomMessageEntry("intercom_message", "**From planner** fyi long ago", true, {
      from: { id: "planner-id", name: "planner", cwd: repoDir, model: "test-model", pid: 1, startedAt: old, lastActivity: old },
      message: { id: "quiet-old", timestamp: old, injectedAt: old, noWake: true, content: { text: "fyi long ago" } },
      bodyText: "fyi long ago",
    });
    await worker.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(worker.modelCalls(), 0, "an old message does not start a turn hours later");
  } finally {
    await worker.shutdown().finally(() => fixture.cleanup());
  }
});
