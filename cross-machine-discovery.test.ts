import test from "node:test";
import assert from "node:assert/strict";
import {
  DISCOVERY_TIMEOUT_MS,
  discoverRemoteAgent,
  listKnownMachines,
  listMachineAgents,
  listRemoteSessions,
  parseCrossMachineTarget,
  parseRemoteAgents,
  parseSavedMachines,
} from "./cross-machine-discovery.ts";
import type { CommandRunner } from "./cross-machine-transport.ts";

const fakeSessionId = "00000000-0000-4000-8000-000000000001";

function machineList(rows: Array<{ label: string; target: string; enabled: boolean }>): string {
  return JSON.stringify(rows);
}

function agentList(rows: Array<{ name: string; sessionId?: string }>): string {
  return JSON.stringify({ id: "cli:agent:list", result: { agents: rows.map((row) => ({
    agent: "pi",
    name: row.name,
    ...(row.sessionId ? {
      agent_session: {
        agent: "pi",
        kind: "path",
        source: "herdr:pi",
        value: `/home/user/.pi/agent/sessions/session_${row.sessionId}.jsonl`,
      },
    } : {}),
  })) } });
}

const machines = machineList([
  { label: "laptop", target: "laptop.example", enabled: true },
  { label: "Workstation", target: "workstation.example", enabled: true },
  { label: "disabled", target: "disabled.example", enabled: false },
]);
const agents = agentList([{ name: "reviewer", sessionId: fakeSessionId }]);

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

test("parses current Herdr machine and agent list schemas", () => {
  assert.deepEqual(parseSavedMachines(machines), [
    { label: "laptop", target: "laptop.example", enabled: true },
    { label: "Workstation", target: "workstation.example", enabled: true },
    { label: "disabled", target: "disabled.example", enabled: false },
  ]);
  assert.deepEqual(parseRemoteAgents(agents), [{ name: "reviewer", sessionId: fakeSessionId }]);
});

test("listMachineAgents turns Herdr's debug error into a readable reason with an update hint", async () => {
  const stderr = `Error: Custom { kind: Unsupported, error: "machine 'workmac': remote Herdr does not support machine API forwarding; update Herdr on this machine" }\n`;
  const run: CommandRunner = async () => ({ code: 1, stdout: "", stderr });
  const machine = { label: "workmac", target: "10.0.0.1", enabled: true };
  await assert.rejects(listMachineAgents(machine, { run, herdrBin: "herdr" }), (error: Error) => {
    assert.equal(
      error.message,
      'Saved Herdr machine "workmac" is unreachable: remote Herdr does not support machine API forwarding; update Herdr on this machine.'
        + " Its running Herdr server is too old; update Herdr there, then run `herdr --remote 10.0.0.1` in a terminal to replace the server.",
    );
    return true;
  });
});

test("listMachineAgents reports each Pi session's cwd and status", async () => {
  const run: CommandRunner = async () => ({
    code: 0,
    stdout: JSON.stringify({ result: { agents: [
      { agent: "pi", name: "adapter", cwd: "/work/pi-mcp-adapter", agent_status: "idle" },
      { agent: "claude", name: "other", cwd: "/work/x", agent_status: "idle" },
    ] } }),
    stderr: "",
  });
  const machine = { label: "workstation", target: "workstation.example", enabled: true };
  assert.deepEqual(await listMachineAgents(machine, { run, herdrBin: "herdr" }), [
    { name: "adapter", cwd: "/work/pi-mcp-adapter", status: "idle" },
  ]);
});

test("unnamed remote Pi sessions are listed and targetable by session id", async () => {
  // Herdr omits `name` for panes that were never renamed.
  const unnamed = JSON.stringify({ result: { agents: [
    { agent: "pi", agent_session: { kind: "path", value: `/home/user/.pi/agent/sessions/x/2026_${fakeSessionId}.jsonl` } },
    { agent: "pi" },
  ] } });
  assert.deepEqual(parseRemoteAgents(unnamed), [{ name: fakeSessionId, sessionId: fakeSessionId }]);

  const run: CommandRunner = async (_command, args) => (
    args[0] === "machine" ? { code: 0, stdout: machines, stderr: "" } : { code: 0, stdout: unnamed, stderr: "" }
  );
  const match = await discoverRemoteAgent(`${fakeSessionId}@workstation`, { run, herdrBin: "herdr", remoteCommand: "pi-intercom" });
  assert.equal(match.agent.sessionId, fakeSessionId);
});

test("explicit machine label restricts discovery to the unique known machine", async () => {
  const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
  const run: CommandRunner = async (_command, args, _stdin, timeoutMs) => {
    calls.push({ args, timeoutMs });
    if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    return { code: 0, stdout: agents, stderr: "" };
  };

  const match = await discoverRemoteAgent("REVIEWER@workstation", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" });

  assert.equal(match.machine.label, "Workstation");
  assert.deepEqual(calls.map((call) => call.args), [
    ["machine", "list", "--json"],
    ["--machine", "Workstation", "agent", "list"],
  ]);
  assert.equal(calls.every((call) => call.timeoutMs === DISCOVERY_TIMEOUT_MS), true);
});

test("a disabled saved machine fails before remote agent listing", async () => {
  let remoteCalls = 0;
  const run: CommandRunner = async (_command, args) => {
    if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    remoteCalls += 1;
    return { code: 0, stdout: agents, stderr: "" };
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

test("duplicate exact agent names on the selected machine are ambiguous", async () => {
  const run: CommandRunner = async (_command, args) => {
    if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    return { code: 0, stdout: agentList([{ name: "reviewer" }, { name: "Reviewer" }]), stderr: "" };
  };
  await assert.rejects(
    discoverRemoteAgent("reviewer@workstation", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }),
    /Multiple live Pi agents.*target is ambiguous\. Address it as `<session-id>@workstation`/,
  );
});

test("full session UUID selects the exact remote agent", async () => {
  const otherSessionId = "00000000-0000-4000-8000-000000000002";
  const run: CommandRunner = async (_command, args) => {
    if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    return {
      code: 0,
      stdout: agentList([
        { name: fakeSessionId, sessionId: otherSessionId },
        { name: "reviewer", sessionId: fakeSessionId },
      ]),
      stderr: "",
    };
  };
  const match = await discoverRemoteAgent(`${fakeSessionId}@workstation`, { run, herdrBin: "herdr", remoteCommand: "pi-intercom" });
  assert.equal(match.agent.name, "reviewer");
  assert.equal(match.agent.sessionId, fakeSessionId);
});

test("timeout and command failures clearly identify the selected machine as unreachable", async () => {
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
      /machine "Workstation" is unreachable: (timed out|connection refused)/,
    );
  }
});

test("a reachable selected machine reports an exact-match miss in Herdr and its intercom roster", async () => {
  const run: CommandRunner = async (command, args) => {
    if (args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    if (command === "ssh") return { code: 0, stdout: JSON.stringify({ ok: true, sessions: [] }), stderr: "" };
    return { code: 0, stdout: agentList([]), stderr: "" };
  };
  await assert.rejects(
    discoverRemoteAgent("missing@workstation", { run, herdrBin: "herdr", remoteCommand: "pi-intercom" }),
    /No live Pi agent.*exactly matches "missing" in `herdr agent list` or `pi-intercom list`/,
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

test("a listed address reaches the listed session, even when a Herdr agent has its name or the name has spaces", async () => {
  const listed = "00000000-0000-4000-8000-000000000002";
  const run: CommandRunner = async (command, args) => {
    if (command === "herdr" && args[0] === "machine") return { code: 0, stdout: machines, stderr: "" };
    // Herdr lists a different session under the name the roster uses.
    if (command === "herdr") return { code: 0, stdout: agentList([{ name: "worker", sessionId: fakeSessionId }]), stderr: "" };
    return { code: 0, stdout: JSON.stringify({ ok: true, sessions: [
      { name: "worker", id: listed, model: "m", status: "idle", cwd: "/srv" },
      { name: "fix login bug", id: "00000000-0000-4000-8000-000000000003", model: "m", status: "idle", cwd: "/srv" },
      { name: "planner", id: "planner-stable", model: "m", status: "idle", cwd: "/srv" },
    ] }), stderr: "" };
  };
  const deps = { run, herdrBin: "herdr", remoteCommand: "pi-intercom" };
  const { sessions } = await listRemoteSessions("workstation", deps);
  assert.deepEqual(sessions.map((session) => session.address), [
    `${listed}@Workstation`,
    "00000000-0000-4000-8000-000000000003@Workstation",
    // A non-UUID ID would be matched as a name, so no address is offered.
    undefined,
  ]);
  // The name alone reaches the Herdr agent, not the session list-remote showed.
  assert.equal((await discoverRemoteAgent("worker@workstation", deps)).agent.sessionId, fakeSessionId);
  for (const session of sessions.filter((row) => row.address)) {
    assert.equal((await discoverRemoteAgent(session.address!, deps)).agent.sessionId, session.sessionId);
  }
});
