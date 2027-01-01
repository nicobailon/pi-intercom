import test from "node:test";
import assert from "node:assert/strict";
import { brokerHostHints, normalizeRoster, publishedHostFields, registrationHostFields, withLocations } from "./host-fields.ts";
import { isSessionInfo, isSessionRegistration } from "./protocol.ts";
import type { HostLocation, SessionInfo, SessionRegistration } from "../types.ts";

function session(id: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name: id, cwd: "/repo", model: "test", pid: 1, startedAt: 1, lastActivity: 1, ...extra };
}

function registration(extra: Partial<SessionRegistration> = {}): SessionRegistration {
  return { cwd: "/repo", model: "test", pid: 1, startedAt: 1, lastActivity: 1, ...extra };
}

const herdrCurrent: HostLocation = {
  status: "current", kind: "herdr-tui", workspace: { id: "w1", label: "API" }, tab: { id: "t1", label: "Review" }, paneId: "p9", refreshedAt: 5,
};
const rexCurrent: HostLocation = {
  status: "current", kind: "rex", workspace: { id: "session:a", label: "inbox" }, tab: { id: "window:a", label: "E2E" }, paneId: "block:a", refreshedAt: 5,
};

// isSessionInfo as v0.19.0 shipped it (918f9735:broker/protocol.ts), the validator older clients run on every roster.
function olderIsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function olderIsHerdrLocation(value: unknown): boolean {
  if (!olderIsRecord(value)) return false;
  if (value.status === "not_hosted") return true;
  if (value.status === "unavailable") {
    return typeof value.paneId === "string"
      && (value.reason === "herdr_unavailable"
        || value.reason === "unsupported"
        || value.reason === "command_failed"
        || value.reason === "pane_missing"
        || value.reason === "invalid_response")
      && (value.detail === undefined || typeof value.detail === "string");
  }
  if (value.status !== "current" || !olderIsRecord(value.workspace) || !olderIsRecord(value.tab)) return false;
  return typeof value.workspace.id === "string"
    && typeof value.workspace.label === "string"
    && typeof value.tab.id === "string"
    && typeof value.tab.label === "string"
    && typeof value.paneId === "string"
    && typeof value.refreshedAt === "number";
}
function olderIsSessionInfo(value: unknown): boolean {
  if (!olderIsRecord(value)) return false;
  if (
    typeof value.id !== "string"
    || typeof value.cwd !== "string"
    || typeof value.model !== "string"
    || typeof value.pid !== "number"
    || typeof value.startedAt !== "number"
    || typeof value.lastActivity !== "number"
  ) return false;
  if (value.endpointEpoch !== undefined && typeof value.endpointEpoch !== "string") return false;
  if (value.name !== undefined && typeof value.name !== "string") return false;
  if (value.runtimeFallbackAlias !== undefined && typeof value.runtimeFallbackAlias !== "boolean") return false;
  if (value.status !== undefined && typeof value.status !== "string") return false;
  if (value.peerUid !== undefined && typeof value.peerUid !== "number") return false;
  for (const key of ["contextPct", "contextTokens", "contextWindow"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "number") return false;
  }
  if (value.tmuxPane !== undefined && typeof value.tmuxPane !== "string") return false;
  if (value.herdrPaneId !== undefined && typeof value.herdrPaneId !== "string") return false;
  if (value.herdrTerminalId !== undefined && typeof value.herdrTerminalId !== "string") return false;
  if (value.herdrLocation !== undefined && !olderIsHerdrLocation(value.herdrLocation)) return false;
  return value.trustedLocal === undefined || typeof value.trustedLocal === "boolean";
}

test("a client registers both field sets, and its session file and Herdr socket only for the broker", () => {
  assert.deepEqual(registrationHostFields({ pane: { kind: "herdr-tui", id: "p1" }, sessionFile: "/s.jsonl", apiSocket: "/beta.sock" }), {
    hostPane: { kind: "herdr-tui", id: "p1" }, herdrPaneId: "p1", herdrSessionPath: "/s.jsonl", herdrSocketPath: "/beta.sock",
  });
  assert.deepEqual(registrationHostFields({ pane: { kind: "herdr-app", id: "t3" } }), { hostPane: { kind: "herdr-app", id: "t3" }, herdrTerminalId: "t3" });
  assert.deepEqual(registrationHostFields({ pane: { kind: "rex", id: "block:a" } }), { hostPane: { kind: "rex", id: "block:a" } });
  assert.deepEqual(registrationHostFields(undefined), {});
  assert.deepEqual(registrationHostFields({ pane: { kind: "tmux", id: "%1" }, apiSocket: "/tmux.sock" }), { hostPane: { kind: "tmux", id: "%1" }, tmuxSocketPath: "/tmux.sock" });
});

test("the broker reads back the session file and the socket of the host that runs the pane", () => {
  const herdr = { pane: { kind: "herdr-tui", id: "p1" }, sessionFile: "/s.jsonl", apiSocket: "/beta.sock" };
  assert.deepEqual(brokerHostHints(registration(registrationHostFields(herdr))), { sessionFile: "/s.jsonl", apiSocket: "/beta.sock" });
  assert.deepEqual(brokerHostHints(registration({ herdrPaneId: "p1", herdrSocketPath: "/beta.sock" })), { apiSocket: "/beta.sock" });
  assert.deepEqual(brokerHostHints(registration({ hostPane: { kind: "tmux", id: "%1" }, tmuxSocketPath: "/tmux.sock", herdrSocketPath: "/beta.sock" })), { apiSocket: "/tmux.sock" });
  assert.deepEqual(brokerHostHints(registration({ hostPane: { kind: "tmux", id: "%1" }, herdrSocketPath: "/beta.sock" })), {});
});

test("the broker publishes the same pane whichever field set a client sent, and only its kind and ID", () => {
  // An older client sends only the Herdr fields; the TUI wins when it sent both.
  assert.deepEqual(publishedHostFields(registration({ herdrPaneId: "p1", herdrSessionPath: "/s.jsonl", herdrSocketPath: "/b.sock" })), { hostPane: { kind: "herdr-tui", id: "p1" }, herdrPaneId: "p1" });
  assert.deepEqual(publishedHostFields(registration({ herdrTerminalId: "t3" })), { hostPane: { kind: "herdr-app", id: "t3" }, herdrTerminalId: "t3" });
  assert.deepEqual(publishedHostFields(registration({ herdrPaneId: "p1", herdrTerminalId: "t3" })), { hostPane: { kind: "herdr-tui", id: "p1" }, herdrPaneId: "p1" });
  // A newer client's hostPane decides the aliases, and nothing else in it reaches the public roster.
  assert.deepEqual(publishedHostFields(registration({ hostPane: { kind: "herdr-app", id: "t3" }, herdrPaneId: "stale" })), { hostPane: { kind: "herdr-app", id: "t3" }, herdrTerminalId: "t3" });
  const sneaky = { kind: "rex", id: "block:a", sessionFile: "/private.jsonl" } as SessionRegistration["hostPane"];
  assert.deepEqual(publishedHostFields(registration({ hostPane: sneaky })), { hostPane: { kind: "rex", id: "block:a" } });
  assert.deepEqual(publishedHostFields(registration()), {});
});

test("withLocations keeps herdrLocation for older clients exactly as before", () => {
  const herdr = session("herdr", { hostPane: { kind: "herdr-tui", id: "p1" }, herdrPaneId: "p1" });
  const rex = session("rex", { hostPane: { kind: "rex", id: "block:a" } });
  const plain = session("plain");

  const mixed = withLocations([herdr, rex, plain], new Map([["herdr", herdrCurrent], ["rex", rexCurrent]]));
  const { kind: _kind, ...herdrLocation } = herdrCurrent;
  assert.deepEqual(mixed.map((item) => [item.hostLocation, item.herdrLocation]), [
    [herdrCurrent, herdrLocation],
    [rexCurrent, { status: "not_hosted" }],
    [undefined, { status: "not_hosted" }],
  ]);

  // Without a Herdr pane in the roster, no session gets herdrLocation.
  assert.deepEqual(withLocations([rex, plain], new Map([["rex", rexCurrent]])), [{ ...rex, hostLocation: rexCurrent }, plain]);
});

test("a newer client reads an older broker's Herdr fields as hostPane and hostLocation", () => {
  const { kind: _kind, ...herdrLocation } = herdrCurrent;
  const [old, gone, plain, current] = normalizeRoster([
    session("old", { herdrPaneId: "p1", herdrLocation }),
    session("gone", { herdrTerminalId: "t3", herdrLocation: { status: "not_hosted" } }),
    session("plain", { herdrLocation: { status: "not_hosted" } }),
    session("new", { hostPane: { kind: "rex", id: "block:a" }, hostLocation: rexCurrent }),
  ]);
  assert.deepEqual([old!.hostPane, old!.hostLocation], [{ kind: "herdr-tui", id: "p1" }, herdrCurrent]);
  assert.deepEqual([gone!.hostPane, gone!.hostLocation], [{ kind: "herdr-app", id: "t3" }, undefined]);
  assert.deepEqual(plain, session("plain", { herdrLocation: { status: "not_hosted" } }));
  assert.deepEqual(current!.hostLocation, rexCurrent);
});

test("the protocol accepts any host kind and reason, and refuses a malformed hostPane or hostLocation", () => {
  const base = session("s");
  const plain = registration();
  // A newer peer's host or reason must not get a registration or roster refused.
  assert.equal(isSessionRegistration({ ...plain, hostPane: { kind: "tmux", id: "%1" } }), true);
  assert.equal(isSessionInfo({ ...base, hostLocation: { status: "unavailable", kind: "tmux", paneId: "%1", reason: "server_gone" } }), true);
  assert.equal(isSessionInfo({ ...base, hostPane: { kind: "rex", id: "block:a" }, hostLocation: rexCurrent }), true);

  assert.equal(isSessionRegistration({ ...plain, hostPane: { kind: "rex" } }), false);
  assert.equal(isSessionRegistration({ ...plain, tmuxSocketPath: 1 }), false);
  assert.equal(isSessionRegistration({ ...plain, hostPane: { kind: "", id: "x" } }), false);
  assert.equal(isSessionInfo({ ...base, hostPane: { id: "block:a" } }), false);
  assert.equal(isSessionInfo({ ...base, hostLocation: { ...rexCurrent, tab: undefined } }), false);
  assert.equal(isSessionInfo({ ...base, hostLocation: { status: "unavailable", kind: "rex", paneId: "block:a" } }), false);
  assert.equal(isSessionInfo({ ...base, hostLocation: { status: "not_hosted", kind: "rex", paneId: "block:a" } }), false);
});

test("an older client's validator accepts a newer broker's roster with every kind of host", () => {
  const registered = [
    ["tui", registration({ hostPane: { kind: "herdr-tui", id: "p1" }, herdrPaneId: "p1" })],
    ["app", registration({ hostPane: { kind: "herdr-app", id: "t3" }, herdrTerminalId: "t3" })],
    ["plain", registration()],
    ["rex", registration({ hostPane: { kind: "rex", id: "block:a" } })],
    ["tmux", registration({ hostPane: { kind: "tmux", id: "%1" }, tmuxPane: "%1", tmuxSocketPath: "/tmux.sock" })],
    ["broken", registration({ herdrPaneId: "p2" })],
  ] as const;
  const roster = registered.map(([id, sent]) => session(id, { ...publishedHostFields(sent), ...(sent.tmuxPane ? { tmuxPane: sent.tmuxPane } : {}) }));
  const appCurrent: HostLocation = { ...herdrCurrent, kind: "herdr-app", paneId: "app-pane" };
  const tmuxCurrent: HostLocation = { ...rexCurrent, kind: "tmux", paneId: "%1" };
  const broken: HostLocation = { status: "unavailable", kind: "herdr-tui", paneId: "p2", reason: "host_error", detail: "TypeError: boom" };
  const listed = withLocations(roster, new Map([["tui", herdrCurrent], ["app", appCurrent], ["rex", rexCurrent], ["tmux", tmuxCurrent], ["broken", broken]]));

  assert.deepEqual(listed.map((item) => [item.id, olderIsSessionInfo(item), isSessionInfo(item)]), registered.map(([id]) => [id, true, true]));
  // Newer clients see the host_error; older ones a reason their validator knows, with the same detail.
  const listedBroken = listed.find((item) => item.id === "broken")!;
  assert.deepEqual(listedBroken.hostLocation, broken);
  assert.deepEqual(listedBroken.herdrLocation, { status: "unavailable", paneId: "p2", reason: "command_failed", detail: "TypeError: boom" });
  assert.equal(listed.find((item) => item.id === "rex")!.herdrPaneId, undefined);
});
