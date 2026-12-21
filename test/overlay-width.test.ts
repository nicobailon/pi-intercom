import test from "node:test";
import assert from "node:assert/strict";

import { visibleWidth } from "@earendil-works/pi-tui";
import { ComposeOverlay } from "../ui/compose.ts";
import { SessionListOverlay } from "../ui/session-list.ts";
import type { SessionInfo } from "../types.ts";

const theme = {
  fg(_name: string, text: string): string {
    return text;
  },
  bold(text: string): string {
    return text;
  },
};

const keybindings = {
  matches(): boolean {
    return false;
  },
  getKeys(id: string): string[] {
    return id.includes("confirm") ? ["enter"] : ["escape", "ctrl+c"];
  },
};

const session: SessionInfo = {
  id: "session-12345678",
  name: "subagent-chat-019ecaf6",
  cwd: "/Users/envvar/.config/ghostty",
  model: "bsy-deepseek-v4-pro",
  pid: 1,
  startedAt: 0,
  lastActivity: 0,
};

function assertLineWidths(label: string, lines: string[], expectedWidth: number): void {
  assert.ok(lines.length > 0, `${label} should render lines`);
  for (const [index, line] of lines.entries()) {
    assert.equal(visibleWidth(line), expectedWidth, `${label} line ${index} should match overlay width`);
  }
}

test("compose overlay renders lines at the declared overlay width", () => {
  const overlay = new ComposeOverlay(
    { requestRender() {} } as any,
    theme as any,
    keybindings as any,
    session,
    "subagent-chat-019ecaf6",
    { send: async () => ({ delivered: true, id: "message-1" }) } as any,
    () => {},
  );

  for (const width of [1, 2, 20, 40, 72]) {
    assertLineWidths("compose overlay", overlay.render(width), width);
  }
});

test("session list overlay renders lines at the declared overlay width", () => {
  const overlay = new SessionListOverlay(theme as any, keybindings as any, session, [session], () => {});

  for (const width of [1, 2, 20, 50, 88]) {
    assertLineWidths("session list overlay", overlay.render(width), width);
  }
});

test("compose overlay moves the cursor with arrow keys and scrolls long messages", () => {
  const sent: string[] = [];
  const overlay = new ComposeOverlay(
    { requestRender() {} } as any,
    theme as any,
    { ...keybindings, matches: (data: string, id: string) => data === "\r" && id === "tui.select.confirm" } as any,
    session,
    "subagent-chat-019ecaf6",
    {
      send: async (_to: string, message: { text: string }) => {
        sent.push(message.text);
        return { delivered: true, id: "message-1" };
      },
    } as any,
    () => {},
  );
  const long = `${"a".repeat(100)}END`;
  overlay.handleInput(long);
  assert.match(overlay.render(40).join("\n"), /END/, "the end of a long message stays visible");

  for (let i = 0; i < 3; i++) overlay.handleInput("\x1b[D");
  overlay.handleInput("X");
  assertLineWidths("compose overlay with a long message", overlay.render(40), 40);
  overlay.handleInput("\r");
  assert.deepEqual(sent, [`${"a".repeat(100)}XEND`]);
});

test("session list overlay shows a Rex session's location in Rex's short IDs", () => {
  // Real-length IDs, as Rex 0.1.0-preview.25 prints them.
  const block = "block:01a285b2-77b1-715e-b9b6-c628219609cf";
  const rex: SessionInfo = {
    ...session,
    id: "session-rex-1",
    hostPane: { kind: "rex", id: block },
    hostLocation: {
      status: "current",
      kind: "rex",
      workspace: { id: "session:01a28059-1157-7071-b97e-fb8a05158c70", label: "inbox" },
      tab: { id: "window:01a285b2-77bb-7a54-8d70-cf63a231b0bc", label: "Window a231b0bc" },
      paneId: block,
      refreshedAt: 1,
    },
  };
  const gone: SessionInfo = { ...rex, id: "session-rex-2", hostLocation: { status: "unavailable", kind: "rex", paneId: block, reason: "pane_missing" } };
  const text = new SessionListOverlay(theme as any, keybindings as any, rex, [rex, gone], () => {}).render(88).join("\n");
  assert.match(text, /inbox \[158c70\] \/ Window a231b0bc \[31b0bc\] \/ 9609cf/);
  assert.match(text, /Rex unavailable \(pane_missing, pane 9609cf\)/);
});
