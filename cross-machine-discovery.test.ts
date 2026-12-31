import test from "node:test";
import assert from "node:assert/strict";
import {
  DISCOVERY_TIMEOUT_MS,
  discoverRemoteAgent,
  listKnownMachines,
  listRemoteSessions,
  parseCrossMachineTarget,
  parseSavedMachines,
} from "./cross-machine-discovery.ts";
import type { CommandRunner } from "./cross-machine-transport.ts";

const fakeSessionId = "00000000-0000-4000-8000-000000000001";

function machineList(rows: Array<{ label: string; target: string; enabled: boolean }>): string {
  return JSON.stringify(rows);
}

function roster(rows: Array<{ name: string; id: string }>): string {
  return JSON.stringify({ ok: true, sessions: rows.map((row) => ({ model: "m", status: "idle", cwd: "/srv", ...row })) });
}

const machines = machineList([
  { label: "laptop", target: "laptop.example", enabled: true },
  { label: "Workstation", target: "workstation.example", enabled: true },
  { label: "disabled", target: "disabled.example", enabled: false },
]);

/** Saved machines from Herdr and one intercom roster over SSH. Asking Herdr for a machine's agents fails the test. */
function rosterDeps(rows: Parameters<typeof roster>[0]) {
  const calls: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
  const run: CommandRunner = async (command, args, _stdin, timeoutMs) => {
    calls.push({ command, args, timeoutMs });
    if (command === "ssh") return { code: 0, stdout: roster(rows), stderr: "" };
    assert.deepEqual(args, ["machine", "list", "--json"]);
    return { code: 0, stdout: machines, stderr: "" };
  };
  return { run, herdrBin: "herdr", remoteCommand: "pi-intercom", calls };
}

test("parses the supported explicit remote address forms", () => {
  assert.deepEqual(parseCrossMachineTarget("reviewer@Workstation"), {
    agentTarget: "reviewer",
    machineLabel: "Workstation",
  });
  assert.deepEqual(parseCrossMachineTarget(`${fakeSessionId}@workstation`), {
    agentTarget: fakeSessionId,
    machineLabel: "workstation",
  });
});

test("parses the current Herdr machine list schema", () => {
  assert.deepEqual(parseSavedMachines(machines), [
    { label: "laptop", target: "laptop.example", enabled: true },
    { label: "Workstation", target: "workstation.example", enabled: true },
    { label: "disabled", target: "disabled.example", enabled: false },
  ]);
});

test("explicit machine label restricts discovery to the unique known machine's roster", async () => {
  const deps = rosterDeps([{ name: "reviewer", id: fakeSessionId }]);
  const match = await discoverRemoteAgent("REVIEWER@workstation", deps);
  assert.equal(match.machine.label, "Workstation");
  assert.deepEqual(deps.calls.map((call) => [call.command, ...call.args.slice(-2)]), [
    ["herdr", "list", "--json"],
    ["ssh", "workstation.example", "pi-intercom list --json"],
  ]);
  assert.equal(deps.calls.every((call) => call.timeoutMs === DISCOVERY_TIMEOUT_MS), true);
});

test("a disabled saved machine fails before remote agent listing", async () => {
  let remoteCalls = 0;
  const run: CommandRunner = async (_command, args) => {
    if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    remoteCalls += 1;
    return { code: 0, stdout: roster([]), stderr: "" };
  };
  await assert.rejects(discoverRemoteAgent("reviewer@disabled", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }), /is disabled/);
  assert.equal(remoteCalls, 0);
});

const intercomList = JSON.stringify({ ok: true, sessions: [
  { name: "host", id: "00000000-0000-4000-8000-000000000009", model: "pi-intercom-cli", status: "idle", cwd: "/" },
  { name: "host", id: fakeSessionId, model: "claude", status: "idle", cwd: "/srv" },
] });

test("a machine Herdr does not know, or any machine without Herdr installed, is listed directly over SSH", async () => {
  const herdrOutcomes: Array<() => Promise<{ code: number; stdout: string; stderr: string }>> = [
    async () => { throw Object.assign(new Error("spawn herdr ENOENT"), { code: "ENOENT" }); },
    async () => ({ code: 0, stdout: machines, stderr: "" }),
  ];
  for (const herdr of herdrOutcomes) {
    const sshCalls: string[][] = [];
    const run: CommandRunner = async (command, args) => {
      if (command === "herdr") return herdr();
      sshCalls.push(args);
      return { code: 0, stdout: intercomList, stderr: "" };
    };
    const match = await discoverRemoteAgent("HOST@buildbox.local", { run, herdrBin: "herdr", remoteCommand: "/opt/bin/pi-intercom" });
    assert.deepEqual(match.agent, { name: "host", sessionId: fakeSessionId, cwd: "/srv", status: "idle" });
    assert.equal(match.machine.target, "buildbox.local");
    assert.deepEqual(sshCalls, [
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "buildbox.local", "/opt/bin/pi-intercom list --json"],
    ]);
  }
});

test("a failing Herdr machine list is reported instead of falling back to SSH", async () => {
  const commands: string[] = [];
  const run: CommandRunner = async (command) => {
    commands.push(command);
    return { code: 1, stdout: "", stderr: "herdr server not running" };
  };
  await assert.rejects(
    discoverRemoteAgent("host@buildbox", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }),
    /Could not list Herdr saved machines: herdr server not running/,
  );
  assert.deepEqual(commands, ["herdr"]);
});

test("a direct SSH host that could start an ssh option or carry shell syntax is rejected before SSH runs", async () => {
  for (const target of ["reviewer@-v", "reviewer@-oProxyCommand=x", "reviewer@a;b", "reviewer@a$(id)", "reviewer@host:22"]) {
    let sshCalls = 0;
    const run: CommandRunner = async (command) => {
      if (command === "herdr") return { code: 0, stdout: machines, stderr: "" };
      sshCalls += 1;
      return { code: 0, stdout: intercomList, stderr: "" };
    };
    await assert.rejects(discoverRemoteAgent(target, { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }), /not a saved Herdr machine or a plain SSH host name/);
    assert.equal(sshCalls, 0);
  }
});

test("a direct SSH listing failure says how to make the host reachable", async () => {
  const run: CommandRunner = async (command) => command === "herdr"
    ? { code: 0, stdout: "[]", stderr: "" }
    : { code: 255, stdout: "", stderr: "Permission denied (publickey)." };
  await assert.rejects(
    discoverRemoteAgent("host@buildbox", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }),
    /Could not list intercom sessions on "buildbox" over SSH: Permission denied \(publickey\)\..*without a password or host-key prompt/,
  );
});

test("malformed or non-explicit addresses fail closed without invoking Herdr", async () => {
  for (const target of [
    "reviewer",
    "@workstation",
    "reviewer@",
    "reviewer@@workstation",
    " reviewer@workstation",
    "reviewer@workstation ",
    "review er@workstation",
    "reviewer@work\tstation",
  ]) {
    let calls = 0;
    const run: CommandRunner = async () => {
      calls += 1;
      return { code: 0, stdout: machines, stderr: "" };
    };
    await assert.rejects(discoverRemoteAgent(target, { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }), /expected name@machine or full-session-uuid@machine/);
    assert.equal(calls, 0);
  }
});

test("duplicate exact names on the selected machine are ambiguous", async () => {
  const deps = rosterDeps([{ name: "reviewer", id: fakeSessionId }, { name: "Reviewer", id: "00000000-0000-4000-8000-000000000002" }]);
  await assert.rejects(
    discoverRemoteAgent("reviewer@workstation", deps),
    /Multiple live Pi sessions.*target is ambiguous\. Address it as `<session-id>@workstation`/,
  );
});

test("a full session ID, UUID or custom, selects the exact session before another session's name", async () => {
  for (const id of [fakeSessionId, "stable-planner"]) {
    const deps = rosterDeps([{ name: id, id: "00000000-0000-4000-8000-000000000002" }, { name: "reviewer", id }]);
    assert.equal((await discoverRemoteAgent(`${id}@workstation`, deps)).agent.name, "reviewer");
  }
});

test("timeout and command failures name the unreachable host", async () => {
  for (const failure of [
    { code: 124, stdout: "", stderr: "", timedOut: true },
    { code: 255, stdout: "", stderr: "connection refused" },
  ]) {
    const run: CommandRunner = async (_command, args) => {
      if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
      return failure;
    };
    await assert.rejects(
      discoverRemoteAgent("reviewer@workstation", { run, herdrBin: "herdr", remoteCommand: "pi-intercom", discoveryTimeoutMs: 123 }),
      /on "workstation\.example" over SSH: (timed out|connection refused)/,
    );
  }
});

test("a reachable machine reports a target its roster does not have", async () => {
  await assert.rejects(
    discoverRemoteAgent("missing@workstation", rosterDeps([{ name: "reviewer", id: fakeSessionId }])),
    /No live Pi session on "Workstation" exactly matches "missing" in `pi-intercom list`\. Run list-remote/,
  );
});

test("listing known machines reads Herdr only and is empty without Herdr", async () => {
  const calls: string[] = [];
  const withHerdr: CommandRunner = async (command, args) => {
    calls.push([command, ...args].join(" "));
    return { code: 0, stdout: machines, stderr: "" };
  };
  assert.deepEqual((await listKnownMachines({ run: withHerdr, herdrBin: "herdr" })).map((machine) => machine.label), ["laptop", "Workstation", "disabled"]);
  assert.deepEqual(calls, ["herdr machine list --json"]);
  const noHerdr: CommandRunner = async () => { throw Object.assign(new Error("spawn herdr ENOENT"), { code: "ENOENT" }); };
  assert.deepEqual(await listKnownMachines({ run: noHerdr, herdrBin: "herdr" }), []);
});

test("listing a machine's sessions uses the same machine and roster a send would", async () => {
  const sshCalls: string[][] = [];
  const run: CommandRunner = async (command, args) => {
    if (command === "herdr") return { code: 0, stdout: machines, stderr: "" };
    sshCalls.push(args);
    return { code: 0, stdout: intercomList, stderr: "" };
  };
  const saved = await listRemoteSessions("workstation", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" });
  assert.equal(saved.machine.label, "Workstation");
  // The listing CLI's own roster entry is not a session anyone can message.
  assert.deepEqual(saved.sessions, [{ name: "host", sessionId: fakeSessionId, cwd: "/srv", status: "idle", address: `${fakeSessionId}@Workstation` }]);
  const direct = await listRemoteSessions("buildbox.local", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" });
  assert.equal(direct.machine.target, "buildbox.local");
  assert.deepEqual(sshCalls.map((args) => args.at(-2)), ["workstation.example", "buildbox.local"]);
  await assert.rejects(listRemoteSessions("disabled", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }), /is disabled/);
  await assert.rejects(listRemoteSessions("-oProxyCommand=x", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }), /not a saved Herdr machine or a plain SSH host name/);
  assert.equal(sshCalls.length, 2);
});

test("a send reaches the session list-remote shows, by address and by name", async () => {
  const deps = rosterDeps([
    { name: "worker", id: fakeSessionId },
    { name: "fix login bug", id: "00000000-0000-4000-8000-000000000003" },
    { name: "planner", id: "planner-stable" },
    { name: "odd", id: "me@home" },
  ]);
  const { sessions } = await listRemoteSessions("workstation", deps);
  assert.deepEqual(sessions.map((session) => session.address), [
    `${fakeSessionId}@Workstation`,
    "00000000-0000-4000-8000-000000000003@Workstation",
    "planner-stable@Workstation",
    // A target cannot carry this ID.
    undefined,
  ]);
  for (const session of sessions.filter((row) => row.address)) {
    assert.equal((await discoverRemoteAgent(session.address!, deps)).agent.sessionId, session.sessionId);
  }
  assert.equal((await discoverRemoteAgent("worker@workstation", deps)).agent.sessionId, fakeSessionId);
});
