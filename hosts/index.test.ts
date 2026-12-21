import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
      { sessionId: "s-z", pane: { kind: "tmux", id: "%1" } },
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

test("hostName names a kind's host, and shows an unknown kind as it is", () => {
  const registry = createHostRegistry([fakeHost("A", "a")], outside);
  assert.equal(registry.hostName("a"), "A");
  assert.equal(registry.hostName("tmux"), "tmux");
});

test("an inherited herdr.projectPlacement \"space\" opens beside the caller in the Herdr TUI and outside any host", { skip: process.platform === "win32" }, async () => {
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
  const previousBin = process.env.HERDR_BIN;
  process.env.HERDR_BIN = fakeHerdr;
  try {
    for (const env of [{ HERDR_PANE_ID: "p1" }, {}]) {
      assert.equal(await openPane(env, { projectRoot: dir, command: "pi", placement: "space", focus: false }), "pane-new");
    }
  } finally {
    if (previousBin === undefined) delete process.env.HERDR_BIN;
    else process.env.HERDR_BIN = previousBin;
    rmSync(dir, { recursive: true, force: true });
  }
});
