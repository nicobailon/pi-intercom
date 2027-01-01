import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import type { HostLocation } from "../types.ts";
import type { HostLookup, PaneHost } from "./host.ts";
import { createHostRegistry, openPane } from "./index.ts";

function fakeHost(name: string, kind: string, overrides: Partial<PaneHost> = {}): PaneHost & { located: HostLookup[][] } {
  const located: HostLookup[][] = [];
  return {
    located,
    name,
    kinds: { [kind]: { label: name, placements: ["pane"] } },
    detect: (env) => env[name] ? { pane: { kind, id: env[name]! } } : undefined,
    open: async () => `${name}-pane`,
    locate: async (sessions) => {
      located.push([...sessions]);
      return new Map(sessions.map((session): [string, HostLocation] => [session.sessionId, {
        status: "current", kind, workspace: { id: "w", label: "W" }, tab: { id: "t", label: "T" }, paneId: session.pane.id, refreshedAt: 1,
      }]));
    },
    ...overrides,
  };
}

const outside = async () => "outside-pane";

test("the first host that detects this process wins, in registry order", () => {
  const registry = createHostRegistry([fakeHost("A", "a"), fakeHost("B", "b")], outside);
  assert.deepEqual(registry.currentHost({ A: "a1", B: "b1" }, {}), { pane: { kind: "a", id: "a1" } });
  assert.deepEqual(registry.currentHost({ B: "b1" }, {}), { pane: { kind: "b", id: "b1" } });
  assert.equal(registry.currentHost({}, {}), undefined);
});

test("a throwing host gives its sessions a host_error location, and an unknown kind gets none", async () => {
  const broken = fakeHost("A", "a", { locate: async () => { throw new TypeError("boom"); } });
  const working = fakeHost("B", "b");
  const idle = fakeHost("C", "c");
  const registry = createHostRegistry([broken, working, idle], outside);
  const errors: unknown[][] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const located = await registry.locateSessions([
      { sessionId: "s-a", pane: { kind: "a", id: "a1" } },
      { sessionId: "s-b", pane: { kind: "b", id: "b1" } },
      { sessionId: "s-z", pane: { kind: "z", id: "z1" } },
    ]);
    assert.deepEqual(located.get("s-a"), { status: "unavailable", kind: "a", paneId: "a1", reason: "host_error", detail: "TypeError: boom" });
    assert.equal(located.get("s-b")?.status, "current");
    assert.equal(located.has("s-z"), false);
    assert.deepEqual(idle.located, [], "a host with no sessions is not asked");
    assert.equal(errors.length, 1);
  } finally {
    console.error = consoleError;
  }
});

test("hostNames reads as one phrase", () => {
  const names = (...hosts: string[]) => createHostRegistry(hosts.map((name) => fakeHost(name, name)), outside).hostNames();
  assert.deepEqual([names("A"), names("A", "B"), names("A", "B", "C")], ["A", "A or B", "A, B or C"]);
});

test("hostName names a kind's host, and shows an unknown kind as it is", () => {
  const registry = createHostRegistry([fakeHost("A", "a")], outside);
  assert.equal(registry.hostName("a"), "A");
  assert.equal(registry.hostName("z"), "z");
});

test("an inherited placement applies to its own pane kind, and an explicit one wins over it", async () => {
  const app = fakeHost("App", "herdr-app", { kinds: { "herdr-app": { label: "App", placements: ["pane", "tab", "space"] } }, open: async (_from, launch) => launch.placement });
  const registry = createHostRegistry([app], outside);
  const launch = { projectRoot: "/p", command: "pi", focus: false };
  assert.equal(await registry.openPane({ App: "t1" }, launch, { inherited: { "herdr-app": "space" } }), "space");
  assert.equal(await registry.openPane({ App: "t1" }, launch, { explicit: "pane", inherited: { "herdr-app": "space" } }), "pane");
  assert.equal(await registry.openPane({ App: "t1" }, launch, { inherited: { rex: "space" } }), "pane");
});

test("an inherited herdr.projectPlacement opens beside the caller where it doesn't apply; an explicit projectPlacement a pane can't honor fails", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-intercom-hosts-"));
  const fakeHerdr = path.join(dir, "herdr");
  writeFileSync(fakeHerdr, `#!/bin/sh
case "$1 $2" in
  "--version ") echo "herdr 0.9.5" ;;
  "pane split") echo '{"result":{"pane":{"id":"pane-new"}}}' ;;
  "pane run") echo '{}' ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`);
  chmodSync(fakeHerdr, 0o755);
  const fakeRex = path.join(dir, "rex");
  const rexLog = path.join(dir, "rex-calls");
  writeFileSync(fakeRex, `#!/bin/sh\necho "$2 $3" >> ${JSON.stringify(rexLog)}\necho '{"block_ids":["block:new"],"window_id":"window:new"}'\n`);
  chmodSync(fakeRex, 0o755);
  const previous = { HERDR_BIN: process.env.HERDR_BIN, REX_BIN: process.env.REX_BIN };
  process.env.HERDR_BIN = fakeHerdr;
  process.env.REX_BIN = fakeRex;
  const launch = { projectRoot: dir, command: "pi", focus: false };
  const inherited = { inherited: { "herdr-app": "space" as const } };
  const rexCalls = () => readFileSync(rexLog, "utf-8").trim().split("\n");
  try {
    for (const env of [{ HERDR_PANE_ID: "p1" }, {}]) assert.equal(await openPane(env, launch, inherited), "pane-new");

    await assert.rejects(openPane({ HERDR_PANE_ID: "p1" }, launch, { explicit: "space" }),
      /^Error: From the Herdr TUI, a project pane can't open as "space", only as "pane"\. Set projectPlacement/);
    await assert.rejects(openPane({}, launch, { explicit: "tab" }), /^Error: Outside any multiplexer, a project pane can't open as "tab"/);
    assert.equal(await openPane({ REX_BLOCK: "block:caller" }, launch, { ...inherited, explicit: "tab" }), "block:new");
    assert.equal(rexCalls()[0], "window new");
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
