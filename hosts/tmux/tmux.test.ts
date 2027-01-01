import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import type { HostLookup } from "../host.ts";
import { currentHost, openPane } from "../index.ts";
import { runTmux, type RunTmux, type TmuxResult } from "./client.ts";
import { locateTmux } from "./location.ts";
import { openTmuxPane } from "./panes.ts";

const SOCKET = "/tmp/tmux-1000/default";
const unix = { skip: process.platform === "win32" };

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const set = (env: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  set(values);
  try {
    return await fn();
  } finally {
    set(previous);
  }
}

/** Run `fn` with a shell script as `tmux` on PATH. The script sees the socket as $S and the tmux command and its arguments as $@. */
async function withFakeTmux<T>(script: string, fn: (calls: () => string[]) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pi-intercom-tmux-"));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(dir, "tmux"), `#!/bin/sh\necho "$@" >> '${log}'\nS="$3"\nshift 3\n${script}\n`);
  chmodSync(join(dir, "tmux"), 0o755);
  try {
    return await withEnv({ PATH: `${dir}${delimiter}${process.env.PATH}` }, () => fn(() => readFileSync(log, "utf-8").split("\n").filter(Boolean)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A stand-in for runTmux that records each call's arguments, and checks each names the caller's socket. */
function recordingTmux(reply: (args: string[]) => string | TmuxResult): RunTmux & { calls: string[][] } {
  const calls: string[][] = [];
  return Object.assign(async (socket: string, args: string[]) => {
    assert.equal(socket, SOCKET);
    calls.push(args);
    const answer = reply(args);
    return typeof answer === "string" ? { ok: true as const, stdout: answer } : answer;
  }, { calls });
}

/** The calls that start `pi` in a pane's shell. */
const typedInto = (pane: string) => [["send-keys", "-t", pane, "-l", "'pi'"], ["send-keys", "-t", pane, "Enter"]];

const failed = (message: string): TmuxResult => ({ ok: false, reason: "command_failed", message });

function lookup(sessionId: string, paneId: string, apiSocket: string | undefined = SOCKET): HostLookup {
  return { sessionId, pane: { kind: "tmux", id: paneId }, apiSocket };
}

const outcomes = (located: Awaited<ReturnType<typeof locateTmux>>) => Object.fromEntries([...located].map(([id, location]) => [id, location.status === "current" ? location.workspace.label : location.reason]));

test("a tmux pane is detected from TMUX_PANE and TMUX's socket, before the Herdr pane or Rex block around it", () => {
  const inTmux = { TMUX: `${SOCKET},4242,0`, TMUX_PANE: "%3" };
  const detected = { pane: { kind: "tmux", id: "%3" }, apiSocket: SOCKET };
  assert.deepEqual(currentHost(inTmux, {}), detected);
  for (const outer of [{ REX_BLOCK: "block:a" }, { HERDR_PANE_ID: "p1" }, { HC_TERMINAL_ID: "t3" }]) {
    assert.deepEqual(currentHost({ ...inTmux, ...outer }, {}), detected);
  }
  // A socket path may hold commas; tmux appends the server's pid and the session to it.
  assert.equal(currentHost({ ...inTmux, TMUX: "/tmp/a,b,4242,0" }, {})?.apiSocket, "/tmp/a,b");
  // Without a socket the pane could be on any server.
  assert.equal(currentHost({ TMUX_PANE: "%3" }, {}), undefined);
  assert.equal(currentHost({ TMUX_PANE: "%3", TMUX: "" }, {}), undefined);
});

test("a project pane opens on the server TMUX names, beside the caller's own pane", unix, async () => {
  await withFakeTmux(`[ "$1" = split-window ] && echo %9; exit 0`, async (calls) => {
    const opened = await openPane({ TMUX: "/tmp/other.sock,1,0", TMUX_PANE: "%3", REX_BLOCK: "block:outer" }, { projectRoot: "/repo", command: "pi", focus: false }, {});
    assert.equal(opened, "%9");
    assert.deepEqual(calls(), [
      "-u -S /tmp/other.sock split-window -d -h -t %3 -c /repo -P -F #{pane_id}",
      "-u -S /tmp/other.sock send-keys -t %9 -l 'pi'",
      "-u -S /tmp/other.sock send-keys -t %9 Enter",
    ]);
  });
});

test("openTmuxPane types Pi as one word, then moves every client on the caller's session to the pane", async () => {
  const tmux = recordingTmux((args) => args[0] === "split-window" ? "%9\n" : args[0] === "list-clients" ? "/dev/pts/1\n/dev/pts/2\n" : "");
  assert.equal(await openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/repo", command: "/opt/my tools/it's pi", run: tmux }), "%9");
  assert.deepEqual(tmux.calls.slice(1), [
    ["send-keys", "-t", "%9", "-l", "'/opt/my tools/it'\\''s pi'"],
    ["send-keys", "-t", "%9", "Enter"],
    ["list-clients", "-t", "%3", "-F", "#{client_name}"],
    ["switch-client", "-c", "/dev/pts/1", "-t", "%9"],
    ["switch-client", "-c", "/dev/pts/2", "-t", "%9"],
  ]);
});

test("a client that can't be moved doesn't fail a pane where Pi already runs", async () => {
  for (const failing of ["list-clients", "switch-client"]) {
    const tmux = recordingTmux((args) => args[0] === failing ? failed("can't find client") : args[0] === "split-window" ? "%9" : args[0] === "list-clients" ? "/dev/pts/1" : "");
    assert.equal(await openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/repo", command: "pi", run: tmux }), "%9");
  }
});

test("\"tab\" opens a window in the caller's session, named after the folder", async () => {
  const tmux = recordingTmux((args) => args[0] === "display-message" ? "$2\n" : args[0] === "new-window" ? "%9" : "");
  assert.equal(await openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/dev/my.repo", command: "pi", placement: "tab", focus: false, run: tmux }), "%9");
  assert.deepEqual(tmux.calls, [
    ["display-message", "-p", "-t", "%3", "#{session_id}"],
    ["new-window", "-d", "-t", "$2:", "-n", "my_repo", "-c", "/dev/my.repo", "-P", "-F", "#{pane_id}"],
    ...typedInto("%9"),
  ]);

  // tmux exits 0 with an empty line for a pane that is gone.
  const gone = recordingTmux(() => "\n");
  await assert.rejects(openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/repo", command: "pi", placement: "tab", run: gone }), /^Error: tmux project pane error: pane %3 is in no tmux session\.$/);
});

test("\"space\" opens a session named after the folder, or numbered by tmux when that name is taken, and never starts a server", async () => {
  const free = recordingTmux((args) => args.includes("new-session") ? "%9" : "");
  assert.equal(await openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/dev/repo", command: "pi", placement: "space", focus: false, run: free }), "%9");
  assert.deepEqual(free.calls, [["-N", "new-session", "-d", "-s", "repo", "-c", "/dev/repo", "-P", "-F", "#{pane_id}"], ...typedInto("%9")]);

  const taken = recordingTmux((args) => args.includes("-s") ? failed("duplicate session: repo") : args.includes("new-session") ? "%9" : "");
  assert.equal(await openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/dev/repo", command: "pi", placement: "space", focus: false, run: taken }), "%9");
  assert.deepEqual(taken.calls.slice(1), [["-N", "new-session", "-d", "-c", "/dev/repo", "-P", "-F", "#{pane_id}"], ...typedInto("%9")]);

  const refused = recordingTmux(() => failed("create session failed"));
  await assert.rejects(openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/dev/repo", command: "pi", placement: "space", run: refused }), /create session failed/);
  assert.equal(refused.calls.length, 1);
});

test("openTmuxPane closes the new pane when Pi can't be typed into it, and moves no client", async () => {
  for (const failing of ["-l", "Enter"]) {
    const tmux = recordingTmux((args) => args[0] === "split-window" ? "%9" : args.includes(failing) ? failed("can't find pane: %9") : "");
    await assert.rejects(openTmuxPane({ paneId: "%3", socket: SOCKET, projectRoot: "/repo", command: "pi", run: tmux }), /^Error: tmux project pane error: can't find pane: %9$/);
    assert.deepEqual(tmux.calls.at(-1), ["kill-pane", "-t", "%9"]);
    assert.equal(tmux.calls.some((args) => args[0] === "list-clients"), false);
  }
});

test("locateTmux makes one list-panes per tmux server, and finds each pane on its own", unix, async () => {
  // Both servers have a %0. A pane whose window is linked into two sessions is listed twice.
  await withFakeTmux(`case "$S" in
  /a) printf '%%0\\t$0\\t@0\\tAlpha\\tEditor\\n%%1\\t$0\\t@1\\tAlpha\\tTests\\n%%1\\t$1\\t@1\\tLinked\\tTests\\n' ;;
  /b) printf '%%0\\t$4\\t@7\\tBeta\\tñandú | logs\\n' ;;
esac`, async (calls) => {
    const located = await locateTmux([lookup("a0", "%0", "/a"), lookup("a1", "%1", "/a"), lookup("b0", "%0", "/b"), lookup("gone", "%8", "/b"), { ...lookup("unknown", "%0"), apiSocket: undefined }]);
    const a0 = located.get("a0");
    assert.equal(a0?.status === "current" && typeof a0.refreshedAt, "number");
    assert.deepEqual({ ...a0, refreshedAt: 0 }, { status: "current", kind: "tmux", workspace: { id: "$0", label: "Alpha" }, tab: { id: "@0", label: "Editor" }, paneId: "%0", refreshedAt: 0 });
    const b0 = located.get("b0");
    assert.deepEqual(b0?.status === "current" && [b0.workspace, b0.tab], [{ id: "$4", label: "Beta" }, { id: "@7", label: "ñandú | logs" }]);
    // A pane with no socket is never looked up on the broker's own server, which also has a %0.
    assert.deepEqual(outcomes(located), { a0: "Alpha", a1: "Alpha", b0: "Beta", gone: "pane_missing", unknown: "tmux_unavailable" });
    assert.deepEqual(calls().map((call) => call.split(" ").slice(0, 5).join(" ")).sort(), ["-u -S /a list-panes -a", "-u -S /b list-panes -a"]);
  });
});

test("a down, hung or unreadable tmux server fails only its own sessions, a hung one after one bounded call", unix, async () => {
  // Messages as tmux prints them. The hung server ends as tmux does on SIGTERM: with exit code 0 and no output.
  await withFakeTmux(`case "$S" in
  /up) printf '%%0\\t$0\\t@0\\tAlpha\\tEditor\\n' ;;
  /absent) echo 'error connecting to /absent (No such file or directory)' >&2; exit 1 ;;
  /stopped) echo 'no server running on /stopped' >&2; exit 1 ;;
  /broken) echo 'something else' >&2; exit 1 ;;
  /odd) printf '%%0_$0_@0_Alpha_Editor\\n' ;;
  /hung) trap 'kill $!; exit 0' TERM; sleep 20 >/dev/null 2>&1 & wait ;;
esac`, async (calls) => {
    const started = Date.now();
    const located = await locateTmux([
      ...["/up", "/absent", "/stopped", "/broken", "/odd"].map((socket) => lookup(socket, "%0", socket)),
      lookup("hung-1", "%0", "/hung"), lookup("hung-2", "%1", "/hung"), lookup("nul", "%0", "/a\0b"),
    ]);
    assert.ok(Date.now() - started < 6_000);
    assert.deepEqual(outcomes(located), {
      "/up": "Alpha", "/absent": "tmux_unavailable", "/stopped": "tmux_unavailable", "/broken": "command_failed", "/odd": "invalid_response",
      "hung-1": "command_failed", "hung-2": "command_failed", nul: "command_failed",
    });
    // tmux's messages name the socket, which every peer would see in the roster.
    for (const [id, location] of located) assert.equal("detail" in location, false, id);
    assert.equal(calls().filter((call) => call.includes("/hung")).length, 1);
  });
});

test("a tmux command that times out or is aborted, and a missing tmux, are failures", unix, async () => {
  await withFakeTmux(`trap 'kill $!; exit 0' TERM; sleep 20 >/dev/null 2>&1 & wait`, async () => {
    assert.deepEqual(await runTmux(SOCKET, ["split-window"], { timeoutMs: 100 }), { ok: false, reason: "command_failed", message: "tmux command 'split-window' timed out after 100ms." });
    const result = await runTmux(SOCKET, ["split-window"], { timeoutMs: 15_000, signal: AbortSignal.timeout(100) });
    assert.deepEqual(result, { ok: false, reason: "command_failed", message: "tmux command 'split-window' was aborted." });
  });
  await withEnv({ PATH: "/nonexistent" }, async () => {
    assert.deepEqual(await runTmux(SOCKET, ["list-panes"], { timeoutMs: 5_000 }), { ok: false, reason: "tmux_unavailable", message: "'tmux' is not on PATH." });
  });
});

test("lists in flight together share one list-panes, and nothing is kept after", unix, async () => {
  await withFakeTmux(`sleep 0.2; printf '%%0\\t$0\\t@0\\tAlpha\\tEditor\\n'`, async (calls) => {
    const together = await Promise.all([locateTmux([lookup("a", "%0")]), locateTmux([lookup("b", "%0")])]);
    assert.deepEqual(together.map(outcomes), [{ a: "Alpha" }, { b: "Alpha" }]);
    assert.equal(calls().length, 1);
    await locateTmux([lookup("c", "%0")]);
    assert.equal(calls().length, 2);
  });
});

const noTmux = process.platform === "win32" || spawnSync("tmux", ["-V"]).status !== 0;

test("against a real tmux server: folder names are literal, names survive a C locale, and focus moves clients only when asked", { skip: noTmux ? "tmux is not on PATH" : false, timeout: 60_000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tmux-")));
  const name = `pi-intercom-test-${process.pid}`;
  // What a #(…) in a folder name would run. No "$" in the names: tmux before 3.5 prints it as "\\$".
  const mark = join(dir, "mark");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "leave-mark"), `#!/bin/sh\n: > '${mark}'\n`);
  chmodSync(join(bin, "leave-mark"), 0o755);
  // Its own socket directory. No TMUX and a C locale, as a broker may have: tmux then isn't in UTF-8 mode by itself.
  await withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}`, TMUX_TMPDIR: dir, TMUX: undefined, TMUX_PANE: undefined, LC_ALL: "C", LC_CTYPE: undefined, LANG: undefined, SHELL: "/bin/sh" }, async () => {
    const tmux = (...args: string[]) => execFileSync("tmux", ["-u", "-L", name, ...args], { encoding: "utf-8" }).trimEnd();
    const until = async (condition: () => boolean, what: string) => {
      for (const deadline = Date.now() + 5_000; !condition(); await new Promise((resolve) => setTimeout(resolve, 20))) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      }
    };
    const clients: ChildProcess[] = [];
    try {
      const caller = tmux("-f", "/dev/null", "new-session", "-d", "-s", "caller", "-P", "-F", "#{pane_id}");
      const socket = tmux("display-message", "-p", "-t", caller, "#{socket_path}");
      const elsewhere = tmux("new-window", "-t", "caller:", "-P", "-F", "#{pane_id}");
      const attach = async (session: string) => {
        const client = spawn("tmux", ["-u", "-L", name, "-C", "attach-session", "-t", session], { stdio: ["pipe", "ignore", "ignore"] });
        clients.push(client);
        await until(() => tmux("list-clients", "-F", "#{client_pid}").split("\n").includes(String(client.pid)), "a client to attach");
        return () => tmux("list-clients", "-F", "#{client_pid} #{pane_id}").split("\n").find((line) => line.startsWith(`${client.pid} `))?.split(" ")[1];
      };
      const bystanderPane = tmux("new-session", "-d", "-s", "bystander", "-P", "-F", "#{pane_id}");
      const bystander = await attach("bystander");
      const shown = [await attach("caller"), await attach("caller")];
      assert.deepEqual(shown.map((pane) => pane()), [elsewhere, elsewhere]);

      const open = (projectRoot: string, placement: "pane" | "tab" | "space", focus: boolean) =>
        openTmuxPane({ paneId: caller, socket, projectRoot, command: "pi-is-not-started-here", placement, focus });
      const read = (pane: string, format: string) => tmux("display-message", "-p", "-t", pane, format);

      const project = join(dir, "ñandú");
      mkdirSync(project);
      for (const placement of ["pane", "tab", "space"] as const) {
        const quiet = await open(project, placement, false);
        assert.deepEqual([...shown.map((pane) => pane()), bystander()], [elsewhere, elsewhere, bystanderPane], `${placement}, focus: false`);
        assert.equal(read(quiet, "#{session_name}"), placement === "space" ? "ñandú" : "caller");
        assert.equal(read(quiet, "#{window_id}") === read(caller, "#{window_id}"), placement === "pane");
        // A zoomed window would hide the pane beside the caller, or the caller.
        assert.equal(read(quiet, "#{window_zoomed_flag}"), "0");
        const located = (await locateTmux([lookup("quiet", quiet, socket)])).get("quiet");
        assert.ok(located?.status === "current");
        assert.equal(placement === "space" ? located.workspace.label : placement === "tab" ? located.tab.label : "ñandú", "ñandú");
        // The next round starts with the session name free and one pane beside the caller.
        tmux("kill-pane", "-t", quiet);

        const focused = await open(project, placement, true);
        assert.deepEqual([...shown.map((pane) => pane()), bystander()], [focused, focused, bystanderPane], `${placement}, focus: true`);
        for (const line of tmux("list-clients", "-t", read(focused, "#{session_id}"), "-F", "#{client_name}").split("\n")) tmux("switch-client", "-c", line, "-t", elsewhere);
        tmux("kill-pane", "-t", focused);
      }

      const names = ["x#(leave-mark)", "##(leave-mark)", "a#[b", "#[fg=red]#(leave-mark)", "a#{pid}b", "c#S;x", "end;", "%H"];
      for (const folder of names) {
        const path = join(dir, folder);
        mkdirSync(path);
        for (const placement of ["pane", "tab", "space"] as const) {
          const pane = await open(path, placement, false);
          await until(() => read(pane, "#{pane_current_path}") === path, `${placement} to open in ${folder}, not ${read(pane, "#{pane_current_path}")}`);
          if (placement !== "pane") assert.equal(read(pane, placement === "tab" ? "#{window_name}" : "#{session_name}"), basename(path));
          tmux("kill-pane", "-t", pane);
        }
      }
      assert.equal(existsSync(mark), false, "a folder name ran as a command");
      // Unescaped, the same name does run. An attached client sends it, since tmux kills the job of a client that leaves.
      clients[0]!.stdin!.write(`new-window -d -n "${names[0]}"\n`);
      await until(() => existsSync(mark), "the unescaped name to run");
    } finally {
      for (const client of clients) client.kill();
      spawnSync("tmux", ["-L", name, "kill-server"]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
