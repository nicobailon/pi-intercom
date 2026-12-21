import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HostLookup } from "../host.ts";
import { currentHost } from "../index.ts";
import { runRex, type RexResult, type RunRex } from "./client.ts";
import { locateRex } from "./location.ts";
import { openRexPane } from "./panes.ts";

const CALLER = "block:01a285b2-77b1-715e-b9b6-c628219609cf";
const NEW_BLOCK = "block:01a285b7-d89b-70b7-9e6b-c6089d9ca891";
const NEIGHBOR = "block:01a284c5-0d4d-7d3a-8442-2421e873b8c0";

/** A stand-in for runRex that records each call's arguments (without --autostart=false, which runRex adds). */
function recordingRex(reply: (args: string[]) => RexResult): RunRex & { calls: string[][] } {
  const calls: string[][] = [];
  return Object.assign(async (args: string[]) => { calls.push(args); return reply(args); }, { calls });
}

function lookup(sessionId: string, blockId: string): HostLookup {
  return { sessionId, pane: { kind: "rex", id: blockId } };
}

// Trimmed from `rex session inspect <block> --json`.
const inspected = {
  session_id: "session:01a28059-1157-7071-b97e-fb8a05158c70",
  label: "inbox",
  windows: [
    { window_id: "window:01a28059-1163-71f6-bcce-8a8417895694", label: "pi-now", layers: [{ kind: "tiled", blocks: [{ block_id: NEIGHBOR }] }] },
    { window_id: "window:01a285b2-77bb-7a54-8d70-cf63a231b0bc", label: "Window a231b0bc", layers: [{ kind: "tiled", blocks: [{ block_id: CALLER }] }] },
  ],
};

async function withRexBin<T>(dir: string, script: string, fn: () => Promise<T>): Promise<T> {
  const bin = join(dir, `rex-${Math.random().toString(36).slice(2)}`);
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  const previous = process.env.REX_BIN;
  process.env.REX_BIN = bin;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.REX_BIN;
    else process.env.REX_BIN = previous;
  }
}

test("a Rex block is detected from REX_BLOCK, after a Herdr pane", () => {
  assert.deepEqual(currentHost({ REX_BLOCK: CALLER }, {}), { pane: { kind: "rex", id: CALLER } });
  assert.equal(currentHost({ REX_BLOCK: CALLER, HERDR_PANE_ID: "p1" }, {})?.pane.kind, "herdr-tui");
});

test("openRexPane splits the caller's block in its session and types Pi into the new shell as one word", async () => {
  const rex = recordingRex((args) => args[0] === "split" ? { ok: true, data: { block_ids: [NEW_BLOCK] } } : { ok: true, data: {} });
  assert.equal(await openRexPane({ blockId: CALLER, projectRoot: "/repo", command: "/opt/my tools/it's pi", focus: false, run: rex }), NEW_BLOCK);
  assert.deepEqual(rex.calls, [
    ["split", "-s", CALLER, "-b", CALLER, "--split", "right", "-c", "/repo", "--focus=false", "--json"],
    ["send", "-s", NEW_BLOCK, "-b", NEW_BLOCK, "--", "'/opt/my tools/it'\\''s pi'"],
    ["send-key", "-s", NEW_BLOCK, "-b", NEW_BLOCK, "enter"],
  ]);
});

test("openRexPane opens a window in the caller's session, or a new session named after the folder, by placement", async () => {
  const rex = recordingRex((args) => {
    if (args[0] === "window") return { ok: true, data: { window_id: "window:1", block_ids: [NEW_BLOCK] } };
    if (args[0] === "new") return { ok: true, data: { session_id: "session:1", initial_windows: [{ window_id: "window:1", block_ids: [NEW_BLOCK] }] } };
    return { ok: true, data: {} };
  });
  assert.equal(await openRexPane({ blockId: CALLER, projectRoot: "/dev/repo", command: "pi", placement: "tab", focus: false, run: rex }), NEW_BLOCK);
  assert.deepEqual(rex.calls[0], ["window", "new", "repo", "-s", CALLER, "-c", "/dev/repo", "--focus=false", "--json"]);
  rex.calls.length = 0;
  assert.equal(await openRexPane({ blockId: CALLER, projectRoot: "/dev/--repo", command: "pi", placement: "space", run: rex }), NEW_BLOCK);
  // Rex reads a label starting with "-" as an option.
  assert.deepEqual(rex.calls[0], ["new", "repo", "-c", "/dev/--repo", "--json"]);
  assert.deepEqual(rex.calls[1], ["send", "-s", NEW_BLOCK, "-b", NEW_BLOCK, "--", "'pi'"]);
});

test("openRexPane closes the new block when Pi can't be started in it", async () => {
  const rex = recordingRex((args) => {
    if (args[0] === "split") return { ok: true, data: { block_ids: [NEW_BLOCK] } };
    if (args[0] === "send") return { ok: false, reason: "pane_missing", message: `block target "${NEW_BLOCK}" not found` };
    return { ok: true, data: {} };
  });
  await assert.rejects(openRexPane({ blockId: CALLER, projectRoot: "/repo", command: "pi", run: rex }), /^Error: Rex project pane error: block target ".*" not found$/);
  assert.deepEqual(rex.calls.at(-1), ["block", "close", "-s", NEW_BLOCK, NEW_BLOCK]);
});

test("locateRex reads session and window live, with one inspect per Rex session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-intercom-rex-locate-"));
  const log = join(dir, "calls");
  try {
    const located = await withRexBin(dir, `echo "$@" >> ${JSON.stringify(log)}\necho '${JSON.stringify(inspected)}'`,
      () => locateRex([lookup("hosted", CALLER), lookup("neighbor", NEIGHBOR)], { now: () => 7 }));
    assert.equal(readFileSync(log, "utf-8"), `--autostart=false session inspect ${CALLER} --json\n`);
    assert.deepEqual(located.get("hosted"), {
      status: "current",
      kind: "rex",
      workspace: { id: inspected.session_id, label: "inbox" },
      tab: { id: "window:01a285b2-77bb-7a54-8d70-cf63a231b0bc", label: "Window a231b0bc" },
      paneId: CALLER,
      refreshedAt: 7,
    });
    assert.equal(located.get("neighbor")?.status === "current" && located.get("neighbor")?.tab.label, "pi-now");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("locateRex reports a closed block, a stopped server, a missing rex and an unreadable answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-intercom-rex-"));
  const previous = process.env.REX_BIN;
  const reason = async (script: string) => {
    const located = (await withRexBin(dir, script, () => locateRex([lookup("hosted", CALLER)]))).get("hosted");
    return located?.status === "unavailable" ? located.reason : located?.status;
  };
  try {
    // Messages and exit codes as Rex prints them.
    assert.equal(await reason(`echo 'Error: session target "${CALLER}" not found' >&2; exit 3`), "pane_missing");
    assert.equal(await reason("echo 'Error: no Rex server is running at /tmp/rex.sock, and autostart is disabled' >&2; exit 4"), "rex_unavailable");
    assert.equal(await reason("echo not json"), "invalid_response");
    assert.equal(await reason(`echo '${JSON.stringify({ ...inspected, windows: inspected.windows.slice(0, 1) })}'`), "pane_missing");
    assert.equal(await reason(`echo '${JSON.stringify({ ...inspected, windows: [{ window_id: "window:x", label: "x" }] })}'`), "invalid_response");
    assert.equal(await reason(`echo '${JSON.stringify({ ...inspected, windows: [{ window_id: "window:e", label: "e", layers: [{ kind: "tiled", blocks: null }] }, ...inspected.windows] })}'`), "current");
    process.env.REX_BIN = join(dir, "absent");
    assert.deepEqual(await runRex(["ls"], { timeoutMs: 5_000, json: false }), { ok: false, reason: "rex_unavailable", message: `Rex's command '${join(dir, "absent")}' was not found. Install Rex, or point REX_BIN at it.` });
  } finally {
    if (previous === undefined) delete process.env.REX_BIN;
    else process.env.REX_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a block ID Rex can't even be asked about fails only that block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-intercom-rex-nul-"));
  try {
    const located = await withRexBin(dir, `echo '${JSON.stringify(inspected)}'`, () => locateRex([lookup("bad", "block:\u0000x"), lookup("good", CALLER)]));
    assert.deepEqual([located.get("bad")?.status === "unavailable" && located.get("bad")?.reason, located.get("good")?.status], ["pane_missing", "current"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Rex server that never answers fails every listed block after one inspect, not one timeout per block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-intercom-rex-hung-"));
  const log = join(dir, "calls");
  try {
    // exec: the timeout kill must reach the sleeping process, or its open stdout keeps the call waiting.
    const located = await withRexBin(dir, `echo "$@" >> ${JSON.stringify(log)}\nexec sleep 10`, () => locateRex([lookup("a", CALLER), lookup("b", NEIGHBOR)]));
    assert.equal(readFileSync(log, "utf-8").trim().split("\n").length, 1);
    assert.deepEqual([...located.values()].map((location) => location.status === "unavailable" && location.reason), ["command_failed", "command_failed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lists in flight together share one inspect per block, and nothing is kept after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-intercom-rex-share-"));
  const log = join(dir, "calls");
  const calls = () => readFileSync(log, "utf-8").trim().split("\n").length;
  try {
    await withRexBin(dir, `echo "$@" >> ${JSON.stringify(log)}\nsleep 0.2\necho '${JSON.stringify(inspected)}'`, async () => {
      const together = await Promise.all([locateRex([lookup("a", CALLER)]), locateRex([lookup("b", CALLER)])]);
      assert.deepEqual(together.map((located) => [...located.values()][0]?.status), ["current", "current"]);
      assert.equal(calls(), 1);
      assert.match(readFileSync(log, "utf-8"), /^--autostart=false session inspect /);
      await locateRex([lookup("c", CALLER)]);
      assert.equal(calls(), 2);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
