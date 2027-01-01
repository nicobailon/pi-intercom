<p>
  <img src="banner.png" alt="pi-intercom" width="1100">
</p>

# Pi Intercom

Direct 1:1 messaging between pi sessions on the same machine. Send context, findings, or requests from one session to another — whether you're driving the conversation or letting agents coordinate.

```text
User flow: press Alt+M or run /intercom to pick a session and send a message
```

## Why

Sometimes you're running multiple pi sessions — one researching, one executing, one reviewing. Pi-intercom lets you:

- **User-driven orchestration** — Send context or findings from your research session to your execution session
- **Agent collaboration** — An agent can reach out to another session when it needs help or wants to share results
- **Session awareness** — See what other pi sessions are running and their current status

Unlike pi-messenger (a shared chat room for multi-agent swarms), pi-intercom is for targeted 1:1 communication where you pick the recipient.

Pi-intercom also integrates well with [pi-subagents](https://github.com/nicobailon/pi-subagents): delegated child agents get a child-only `contact_supervisor` tool when `pi-subagents` supplies bridge metadata. Use `reason: "need_decision"` for blocking clarification, `reason: "interview_request"` for multiple structured supervisor answers, and `reason: "progress_update"` for meaningful plan-changing updates. Normal sessions only see the regular `intercom` tool.

## In One Minute

Each pi session that has `pi-intercom` loaded and enabled connects to a tiny local broker over a local IPC transport. The broker keeps track of connected sessions and routes direct messages to the one you target by name or session ID. The extension gives you both a tool (`intercom`) and a small overlay UI (`/intercom` or `Alt+M`). Incoming messages are rendered inline inside the recipient session, can trigger a turn immediately by default, and are also stored in Pi session history as extension entries. If you want a stricter local trust posture, `inboundTrigger` can reduce or disable auto-triggering.

## Install

```bash
pi install npm:pi-intercom
```

Then restart Pi. The extension auto-connects to the broker on startup and registers the bundled `pi-intercom` skill for common coordination patterns.

**Recommended:** Add this snippet to your project's `AGENTS.md` to help agents understand when to coordinate across sessions:

```xml
<pi-intercom>
Coordinate with other local pi sessions on related codebases. Use `/skill:pi-intercom` for patterns.

**When:** Same codebase (parallel work), reference codebase (consulting patterns), related repos (shared libraries).

**Not when:** Unrelated codebases, trivial questions, or when you can proceed independently.

**Principle:** Prefer `send` for notifications; `ask` only when blocked waiting for input.
</pi-intercom>
```

A session becomes intercom-connected when all of these are true:
- the `pi-intercom` extension is installed and loaded in that session
- `enabled` is not set to `false` in the intercom config file, which defaults to `~/.pi/agent/intercom/config.json`
- the session has started or reloaded after the extension was installed
- the local broker is running or can be auto-started

The session list only shows intercom-connected sessions, not every open Pi process on the machine.

If a session is unnamed, pi-intercom exposes a collision-resistant runtime-only fallback alias like `subagent-chat-1a2b3c4d-5e6f-7a8b` so other connected sessions can target it. That alias is not persisted as the Pi session title or treated as a reconnect identity, so `pi --resume` can keep showing the transcript snippet without allowing a different unnamed process to inherit queued mail.

### Name your current session

Use `/alias <name>` as a pi-intercom-friendly way to name the current session:

```text
/alias api-worker
```

The alias is Pi's session name, so it is persisted in the session and immediately
published to pi-intercom peers. Session lists, send/reply results, overlays, and
incoming message headers use it when available. In an interactive UI, `/alias`
or `/alias menu` opens an input for the current session's alias; it does not
rename other sessions. Use `/alias <name>` in non-UI modes.

## Quick Start

### From the Keyboard

Press **Alt+M** or type `/intercom` to open the session list overlay:

1. **Select a session** — Use arrow keys to pick a target session
2. **Compose message** — Write your message in the compose overlay
3. **Send** — Press Enter to send, Escape to cancel

Press **h** on a highlighted session to hand this session over to it instead (see [Workflow: Handing Over a Session](#workflow-handing-over-a-session)).

### From the Agent

The agent can list sessions and send messages using the `intercom` tool. Tool calls and results render as compact transcript rows so send/ask/reply flows are easy to scan. A recipient addressed by ID shows by its session name. Use `/intercom-id` to insert a handoff snippet for the current session's stable intercom target into the editor. For common patterns like planner-worker delegation, the bundled `pi-intercom` skill provides copy-paste ready examples:

```typescript
// List active sessions
intercom({ action: "list" })
// → **Current session:**
// → • executor (20d43841) — ~/projects/api (claude-sonnet-4 · 42% ctx) · Herdr Platform [w5] / API [w5:t2] / pane w5:p4 [self, idle]
// → **Other sessions:**
// → • research (6332faab) — ~/projects/api (claude-sonnet-4) · not under Herdr [same cwd, thinking]

// List only peers in the same working directory
intercom({ action: "list-cwd" })

// Send a message
intercom({ action: "send", to: "research", message: "Check if UserService.validate() handles null" })
// → Message sent to research

// Send to a visible peer session in another codebase, opening a tmux, Herdr or Rex project pane if needed
intercom({
  action: "send",
  cwd: "/Users/me/projects/billing",
  openProjectPaneIfMissing: true,
  message: "Let's discuss the billing retry design in this repo."
})
// → Opened project pane pane-... for /Users/me/projects/billing and sent message to subagent-chat-...

// Check connection status
intercom({ action: "status" })
// → Connected: Yes, Session ID: abc123, Active sessions: 3

// Send with attachments (code snippets, files, or context)
intercom({
  action: "send",
  to: "worker",
  message: "Here's the fix:",
  attachments: [{
    type: "snippet",
    name: "auth.ts",
    language: "typescript",
    content: "function validate(user: User) { ... }"
  }]
})
```

### Receiving Messages

When a message arrives, it appears inline in your chat with the sender's info and a reply hint:

```
**From research** (~/projects/api)

To reply, use the intercom tool: intercom({ action: "reply", message: "..." })

Found the issue — UserService.validate() doesn't check for null input.
See auth.ts:142-156.
```

The reply hint (enabled by default) points to `intercom({ action: "reply", ... })`, so recipients do not need raw sender or `replyTo` IDs. Idle recipients get a new turn immediately; by default busy interactive recipients get the message at the next safe model boundary without aborting the run. On Pi 0.87 and later the message waits outside Pi's steering queue, so Escape, Alt+Up or moving in the session tree, which clear that queue, do not drop it, and a run that would end first takes one more turn to read it. With `busyDelivery: "human-first"`, busy interactive peers wait outside Pi's queues: one FIFO peer is steered per turn when no human message is pending. If the run ends first, the idle flush releases one via the normal `inboundTrigger` policy; remaining peers wait for later turns. Sustained human input can delay peers. A busy non-UI session (such as `pi --print`) answers an `ask` with a canned "cannot respond" reply and refuses any other message, which the sender sees as not delivered. Attachment content is included in the agent-visible body, and messages are rendered inline and stored in Pi session history. A `file` attachment whose `name` is an absolute path is fingerprinted when sent; if a receiver on the same machine finds that file changed or gone, the attachment header says so.

A sender can mark a `send` as information only with `noWake: true` (`--no-wake` in the CLI). An idle recipient then gets the message in its transcript without starting a turn, and the model reads it with the recipient's next turn. A recipient's `noWakeDelayMs` setting (see Configuration) gives such a message a late wake. Busy recipients get it the same way as any other message. Asks and replies, including a `send` that answers a pending ask, always wake the recipient, and `inboundTrigger: "replies"` or `"never"` still applies as configured.

In fullscreen mode, a plain left-click anywhere on an intercom message expands or collapses just that message; click again to undo. Only the display changes, not the message content, what the model sees, or session history. Dragging to select text, clicking links, wheel scrolling, and double- or triple-click word and line selection keep working and do not toggle the message, though the first click of a rapid double-click can. Regular mode leaves mouse input to the terminal.

Ctrl+O still expands or collapses every message and clears per-message choices. Those choices are not saved: reloading, resuming, or forking a session, or anything that rebuilds the whole transcript, returns each message to the Ctrl+O state.

## Workflow: Planner-Worker Coordination

The most natural use of pi-intercom is splitting a task between two sessions — one holds the big picture, the other does the hands-on work. When the worker hits an ambiguity ("should I optimize for readability or performance here?"), they ask without losing context.

### Setup

Open two terminals and start pi in each. Name them so they can find each other:

```
# Terminal 1                    # Terminal 2
/alias planner                 /alias worker
```

Verify they see each other from either session:

```typescript
intercom({ action: "list" })
// → • worker — ~/projects/api (claude-sonnet-4) [idle]
```

### The Conversation

Here's how a typical exchange looks. The planner delegates with `send` (fire-and-forget). The worker uses `ask` for anything that needs a response — questions, discoveries, completion reports. `ask` sends the message and blocks until the planner replies, so the worker gets the answer as a tool result and continues in the same turn.

**Planner sends a task:**
```typescript
intercom({
  action: "send",
  to: "worker",
  message: "Task-3: Add retry logic to API client. Key files: src/api/client.ts, src/api/types.ts. Ask if anything's unclear."
})
```

**Worker hits an ambiguity — asks and waits:**
```typescript
intercom({
  action: "ask",
  to: "planner",
  message: "Should retry apply to all endpoints or just idempotent ones? Also, max retry count and backoff strategy?"
})
// → Reply from planner: Only GET/PUT/DELETE — never POST. Max 3 retries, exponential backoff starting at 100ms.
// Worker continues implementing with the answer, same turn, full context.
```

**Worker finds something unexpected — escalates and waits:**
```typescript
intercom({
  action: "ask",
  to: "planner",
  message: "Found: fetchWithTimeout swallows network errors. Fixing this changes the error shape. OK to proceed?"
})
// → Reply from planner: Yes, surface the error types. The current behavior is a bug.
```

**Worker reports completion:**
```typescript
intercom({
  action: "ask",
  to: "planner",
  message: "Task-3 done. Added RetryPolicy type, applied to GET/PUT/DELETE, surfaced NetworkError, 4 tests passing."
})
// → Reply from planner: Looks good. Move on to task-4.
```

### Communication Patterns

| Pattern | Action | Why |
|---------|--------|-----|
| **Task Delegation** | Planner uses `send` | Fire-and-forget. Planner doesn't need to wait for an ack. |
| **Clarification Request** | Worker uses `ask` | Worker needs the answer to proceed. Blocks until reply. |
| **Discovery Escalation** | Worker uses `ask` | Worker needs approval before changing course. |
| **Completion Report** | Worker uses `ask` | Planner might have follow-up instructions or the next task. |

### Reply Hints

When `replyHint` is enabled (the default), incoming messages include the exact `intercom()` call to respond:

```
**From planner** (~/projects/api)

To reply, use the intercom tool: intercom({ action: "reply", message: "..." })

Only GET/PUT/DELETE — never POST. Max 3 retries with exponential backoff starting at 100ms.
```

This matters because the agent receiving the message doesn't need to reconstruct raw `to` and `replyTo` IDs — the hint is right there. Combined with immediate idle triggering and safe busy-turn steering, it enables real back-and-forth conversation without aborting work in progress or delaying messages until they become stale. If the reply happens later instead of in the triggered turn, `intercom({ action: "reply" })` falls back to the single unresolved inbound ask, and `intercom({ action: "pending" })` shows who is still waiting.

### `send` vs `ask`

`send` is fire-and-forget — the tool returns immediately after delivery. If the target is disconnected and the broker holds the message in its mailbox, the result says the session is not connected and the message is waiting for it to reconnect, instead of saying it was sent. When the destination has exactly one pending inbound ask, `send` infers that it is the answer, attaches the ask's `replyTo`, and reports `Reply sent to <target> (inferred from pending ask)`. During a turn triggered by an inbound ask, `send` refuses a different non-reply target instead of treating CWD, roster position, or project hierarchy as reply authority. With zero or multiple matching asks, it remains an ordinary unthreaded send. An inferred answer still uses the `confirmSend` dialog when configured; only a caller-supplied `replyTo` skips confirmation.

`ask` requires a currently connected recipient, then blocks until it responds (10-minute timeout by default; see [Ask timeouts and liveness](#ask-timeouts-and-liveness)). If the target is disconnected, `ask` fails immediately; use `send` when queued, non-blocking mailbox delivery is appropriate. The reply comes back as the tool result, so the agent continues in the same turn with full context. No confirmation dialog — if you're asking and waiting, the intent is clear.

`reply` is receiver-side sugar for replying to an inbound ask. In the turn triggered by an incoming intercom ask, `intercom({ action: "reply", message: "..." })` targets that exact sender and message automatically. If you reply later, it falls back to the single unresolved inbound ask. If multiple asks are pending, use `intercom({ action: "pending" })` to inspect them and then call `reply` with `to` to disambiguate.

The broker keeps a bounded in-memory mailbox for recently disconnected sessions. If a lightweight CLI sender asks a long-running session something and exits before the answer, a `reply` sent while the ask is still pending is accepted into that mailbox instead of failing with `Session not found`. Runtime-only unnamed-session aliases never transfer mailbox ownership, and routing never remaps mail back to its sender. The full contract:

| Question | Behavior |
|---|---|
| Who can receive queued mail | A session in the sender's routing scope that disconnected (clean exit, closed socket, or dropped for missed heartbeats) within the last 24 hours. Address it by session ID, ID prefix, or exact name (case-insensitive). A target with no live session and no such disconnected session fails with `Session not found` (`E_TARGET_NOT_FOUND`) and nothing is queued. Two disconnected sessions matching the name or ID prefix fail with `E_AMBIGUOUS_TARGET`. |
| What is queued | `send`, and `reply` while the ask it answers is still pending at the broker: up to the broker's `PI_INTERCOM_ASK_TIMEOUT_MS` (default 10 minutes) after the ask was sent. A later reply to a disconnected asker fails with `E_REPLY_TARGET`; use `send` instead. A blocking `ask` fails with `E_TARGET_DISCONNECTED`, and a `supersedes` send fails with `E_SUPERSEDE_TARGET`. A `send` or `reply` to a disconnected session goes straight to the one live session other than the sender with the same explicit name and directory, if there is exactly one. |
| Sender result | The broker answers `delivery: "queued"`, and the Pi tool says the message is waiting in the broker mailbox. `pi-intercom send` reports it the same as a live delivery (`delivered to …`, or `delivered: true` with `--json`). The sender is not notified later if the message expires or is evicted. |
| Expiry | 24 hours after the message was queued. |
| Capacity | 256 messages for the whole broker, shared by all targets and scopes. When it is full, the oldest queued message is dropped. |
| Delivery | When a session registers with the target's session ID, or as the only live session with its explicit name and directory, the broker sends that session's queued messages in the order they were queued and removes them from the mailbox. Each message is sent once; the broker does not retry. Order relative to messages sent after the reconnect is not guaranteed. |
| Cancel | While connected under the same session ID, the sending Pi session can call `intercom({ action: "cancel", messageId })` before delivery. The CLI has no cancel command. |
| Broker restart | The broker keeps running while any message is queued, even with no sessions connected. The mailbox and the list of disconnected sessions live in memory only and are lost when the broker exits or restarts. |

Incoming messages carry diagnostic metadata end to end: stable message ID, sender sequence, sender timestamp, broker receive/delivery timestamps, receiver receive timestamp, and injection timestamp. Connected receivers emit `receiver_received`, `acknowledged`, and `injected` as they hand messages to Pi; held messages (during compaction or with human-first delivery) also emit `queued`, followed by `injected` or a terminal `cancelled`, `superseded`, `acknowledged` (answered before injection), or `expired` (session replaced or shut down). A message that arrives after its receiver was replaced or shut down also emits `expired` instead of being dropped silently. Duplicate IDs are acknowledged but injected at most once per receiving session. Broker mailbox delivery for temporarily disconnected targets can still report queued delivery. If an `ask` times out, the timeout names the message ID and last known delivery state. Timeout is not cancellation: an injected or broker-queued message may remain actionable unless an explicit cancellation path says otherwise.

Pi sessions promise these receipts when they register (`acknowledgesReceipts: true`), so a send to one reports `socket_delivered` only after that session confirms it received the message. If the confirmation does not arrive within 5 seconds (set `PI_INTERCOM_RECEIPT_TIMEOUT_MS` before the broker starts to change it, below 10000), or the session disconnects first, the send reports an unconfirmed outcome (`delivery: "unknown"`, `retryable: true`) instead of success, and an `ask` fails right away instead of waiting out its timeout. The message may still have arrived; if the session was only slow, its later reply to that ask still arrives as an ordinary message. CLI and other plain clients do not promise receipts and keep the immediate `socket_delivered` result.

Cancellation is explicit: call `intercom({ action: "cancel", messageId })` to request cancellation of a message you originally sent. A held message is dropped with `cancelled`; an already-injected message reports `cancellation_requested` rather than pretending it removed work from Pi's queues. Supersede is also explicit: pass `supersedes: "old-message-id"` on a new `send` or `ask`. The broker only allows same sender → same receiver supersedes, marks the old message `superseded`, and sends the replacement with a new ID; a held old message is dropped, while an already-steered one may still be processed. Retries are never automatic; a retry should be a new authored message, optionally linked with `retryOf`.

The planner typically uses `send`. If you prefer manual approval for outgoing non-reply messages, turn on `confirmSend: true`. The worker uses `ask` for everything (no confirmation needed, gets answers inline), so it can operate autonomously either way.

### Ask timeouts and liveness

| Timer | Runs in | Default | How to change it |
| --- | --- | --- | --- |
| How long `ask` and `contact_supervisor` wait | The asking Pi process | 10 minutes | `PI_INTERCOM_ASK_TIMEOUT_MS` (positive milliseconds) in that process's environment, read when the extension loads |
| How long `pi-intercom ask` waits | The CLI process | 120 seconds | `--timeout-ms`; the CLI ignores `PI_INTERCOM_ASK_TIMEOUT_MS` |
| How long the broker accepts a reply to the ask | The broker | 10 minutes | `PI_INTERCOM_ASK_TIMEOUT_MS` in the environment of the Pi session that started the broker, read once at broker start |
| How long the recipient's `reply`, `pending`, and `send` reply inference see the ask | The receiving Pi process | 10 minutes | `PI_INTERCOM_ASK_TIMEOUT_MS` in the recipient's environment |

Once the broker's window has passed, a reply to that ask no longer completes it, even if the asker is still waiting: the broker delivers it as an ordinary message marked as a late reply, and the waiting `ask` runs until its own timeout. So a longer wait only helps when the broker was started with at least the same value. After the recipient's own window, it can still answer with `send` and an explicit `replyTo` until the broker's window closes, and as a late reply after that. A new value reaches the broker only when it is replaced: the broker exits 5 seconds after the last session disconnects (later if mail is still queued), and the next Pi session to connect starts a new one with its own environment. When the asker's wait times out, the ask stays open at the broker until the broker's window ends, and a reply in that time arrives as an ordinary message. Cancelling the tool call closes the ask at the broker right away. A reply after that usually still arrives as a late reply; see [`reply`](#intercom-actions) for the limits.

An asker can tell a delivered ask from one that never arrived: an `ask` still waiting after the 5-second receipt check above reached the recipient's Pi process.

Disconnects are detected by the heartbeats described in [How It Works](#how-it-works). A recipient that exits mid-ask leaves the roster, but the waiting ask does not fail early; it runs until its timeout. A Pi asker that loses its own broker connection fails its ask immediately. `pi-intercom ask` waits until `--timeout-ms` and reports a timeout.

## Workflow: Handing Over a Session

When you move work from one session to another, for example from a session in `pi-intercom` to one already running in `pi-mcp-adapter`, a handover carries what the first session learned so the second one does not have to rediscover it.

```
/handover
/handover mcp-worker port the schema fix to the adapter
/handover ~/dev/pi-mcp-adapter port the schema fix to the adapter
```

`/handover` on its own opens a picker. It lists the other sessions on this machine, most recently active first, with their directory, model, status, and context use; context at 80% or more is highlighted. Your own session and subagent child sessions are hidden. "+ New session in a project path…" asks for a directory and opens a tmux, Herdr or Rex project pane there. "Fetch sessions from other machines" lists the Pi sessions on your enabled saved Herdr machines; it only runs when you choose it, because each machine is reached over SSH and can take a few seconds. Each machine shows its sessions or the reason it could not be reached. Type the optional next task in the field at the bottom (Tab moves between the list and the field), and press Enter to generate the handover. Pressing **h** on a session in the Alt+M list opens the same picker with that session selected.

The first argument is the target: a session name, ID, ID prefix, or `name@machine`. A target starting with `/`, `./`, `../`, or `~/` is a project path; if no session is running there, pi-intercom opens a tmux, Herdr or Rex project pane and starts Pi in it. The rest of the line is the next task and is optional. The command generates the handover, opens it in an editor for you to review and change, and sends it when you save.

Agents can do the same without the review step:

```typescript
intercom({ action: "handover", to: "mcp-worker", message: "Port the schema fix to the adapter" })
intercom({ action: "handover", cwd: "/Users/me/dev/pi-mcp-adapter", openProjectPaneIfMissing: true })
```

What is sent: the current model reads this session's conversation, as Pi would send it to the model after compaction and context edits, and writes a summary with the next task, key decisions and rejected approaches, relevant files and repositories, current state, and open questions. A short header names the sender, its working directory, and its git branch and commit. For a target on the same machine, the header also gives the path of the sender's session file so the receiver can read the full transcript when it needs more detail. For a `name@machine` target the handover is sent as plain text without that path.

The receiver gets the handover as an ordinary intercom message asking it to act on the next task, so its `inboundTrigger` and `busyDelivery` settings decide when it starts: right away when idle, or at the next safe point when busy. The handover tells the receiver to treat it as a peer's report and to check its claims against the repository.

Privacy: the summary is generated from your session transcript by your current model and provider, like compaction. The model is told to leave out secrets, tokens, credentials, and private keys, but review the text with `/handover` when the session handled sensitive material. `confirmSend: true` also applies to agent handovers.

## Workflow: Subagent-to-Supervisor Escalation

This workflow requires [`pi-subagents`](https://github.com/nicobailon/pi-subagents) to be installed and to supply child bridge metadata. When `pi-subagents` spawns a delegated child with that metadata, the child session gets a subagent-only `contact_supervisor` tool in addition to the regular `intercom` tool. Normal sessions never see `contact_supervisor`.

### When the Tool Appears

`contact_supervisor` only registers when `pi-subagents` sets all of these environment variables:

- `PI_SUBAGENT_ORCHESTRATOR_TARGET` — the supervisor session name or ID
- `PI_SUBAGENT_RUN_ID` — the run identifier
- `PI_SUBAGENT_CHILD_AGENT` — the agent type
- `PI_SUBAGENT_CHILD_INDEX` — the child index within the run

If any are missing, the session falls back to the regular `intercom` tool.

When `pi-subagents` also sets `PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR`, it supplies its own `contact_supervisor` over its own channel, and pi-intercom doesn't register one. Those questions are answered with pi-subagents' tools, not Intercom's (see [Answering the question](#answering-the-question)).

### Three Reasons

| Reason | Behavior | Use When |
|--------|----------|----------|
| `need_decision` | Sends an ask and blocks until the supervisor replies (10-minute timeout by default; configurable with `PI_INTERCOM_ASK_TIMEOUT_MS`) | The subagent is blocked, uncertain, needs approval, or faces a product/API/scope decision |
| `interview_request` | Sends structured questions and blocks until the supervisor replies | The subagent needs multiple machine-readable answers from the supervisor in one exchange |
| `progress_update` | Fire-and-forget update to the supervisor | Meaningful progress or unexpected discoveries that change the plan |

Do not use `contact_supervisor` for routine completion handoffs. Return the final subagent result normally through `pi-subagents`.

A child subagent can still use the regular `intercom` tool to coordinate with an explicit peer session. Use `to` alone for any live peer on the machine, `cwd` alone for the sole live peer in another codebase, or `to` plus `cwd` when the directory is a safety guard. Use `contact_supervisor` instead when the answer changes the task contract, needs owner approval, or would require opening a new visible project pane.

For bounded work in another codebase, prefer `pi-subagents` with an explicit `cwd`. Intercom project panes are for durable visible peer conversations, not ordinary delegated work.

### Example: Blocked Subagent Asks for Guidance

```typescript
contact_supervisor({
  reason: "need_decision",
  message: "The auth service returns 403 instead of 401 for expired tokens. Should I treat 403 as a re-auth trigger or a hard failure?"
})
// → Reply from supervisor: Treat 403 as re-auth trigger. Update the token refresh logic.
```

### Example: Structured Supervisor Interview

```typescript
contact_supervisor({
  reason: "interview_request",
  message: "Please answer these before I continue the migration.",
  interview: {
    title: "API migration choices",
    questions: [
      { id: "api", type: "single", question: "Which API should I target?", options: ["Stable API", "Experimental API"] },
      { id: "constraints", type: "text", question: "What constraints should I preserve?" }
    ]
  }
})
// → Reply from supervisor: { "responses": [{ "id": "api", "value": "Stable API" }, ...] }
```

### Example: Progress Update

```typescript
contact_supervisor({
  reason: "progress_update",
  message: "Discovered the bug is in the retry wrapper, not the API client. Fixing the wrapper will also close issue #42."
})
// → Progress update sent to supervisor planner
```

### What the Supervisor Sees

The supervisor receives a formatted message with run metadata:

```
**From subagent-worker-78f659a3-1**

Subagent needs a supervisor decision.
Run: 78f659a3
Agent: worker
Child index: 0

Which API should I use?
```

Reply hints work the same as regular `intercom` ask/reply flows. The supervisor can reply with `intercom({ action: "reply", message: "..." })` and the subagent receives the answer as the tool result.

For `interview_request`, the supervisor message includes the structured questions plus a fenced JSON answer example using this stable shape:

```json
{
  "responses": [
    { "id": "api", "value": "Stable API" },
    { "id": "constraints", "value": "Keep the public error shape unchanged." }
  ]
}
```

The supervisor can reply with plain JSON or a fenced `json` block. If the reply matches the `{ "responses": [...] }` shape and references valid question ids/options, the child tool result includes it in `details.structuredReply` while still showing the raw reply text.

### Answering the question

pi-subagents' own channel starts its questions with the same lines ("Subagent needs a supervisor decision." and so on), so check which tool the message names:

- **pi-subagents' own channel:** the message has a `Live guidance: subagent_steer(...)` line, and a question also has a `Reply with: subagent_reply(...)` line. Make that call, or find the question's ID with `subagent_status` and call `subagent_reply({ replyTo, message })`. To redirect the child, use `subagent_steer`, not Intercom `send`. Intercom `pending` and `reply` don't see these messages.
- **Intercom:** the message comes from the child's session, as shown above, with an `intercom` reply hint. Use `reply`, or `pending` and then `reply` with `to` when several children wait.

## Tool Reference

### intercom

| Parameter | Type | Description |
|-----------|------|-------------|
| `action` | string | `"list"`, `"list-cwd"`, `"list-remote"`, `"send"`, `"ask"`, `"handover"`, `"reply"`, `"pending"`, `"status"`, or `"cancel"` |
| `to` | string | Target session name or ID. Without `cwd`, send/ask resolve it globally. With `cwd`, send/ask require the target to be in that directory. Also disambiguates reply. |
| `message` | string | Message text (for send/ask/reply), or the optional next task for `handover` |
| `attachments` | array | Optional `file`, `snippet`, or `context` attachments |
| `replyTo` | string | Optional message ID for threading or replying to an `ask` |
| `messageId` | string | Optional explicit message ID for send/ask, or required message ID for `cancel` |
| `supersedes` | string | Optional previous message ID that this send/ask explicitly replaces |
| `retryOf` | string | Optional previous message ID that this send/ask explicitly retries |
| `cwd` | string | Working directory filter for `list-cwd`. For send/ask, scopes target lookup to that directory; without `to`, selects the sole live peer there. |
| `openProjectPaneIfMissing` | boolean | For `send`/`ask` with `cwd`, open a visible tmux, Herdr or Rex project pane and launch Pi when no matching live session exists |
| `focus` | boolean | For `openProjectPaneIfMissing`, focus the new pane. Defaults to true |
| `machine` | string | For `list-remote`, the saved Herdr machine or SSH host whose sessions to list. Omit it to list the saved Herdr machines |
| `workspaceId`, `tabId` | string | For `list`, show only peers whose current workspace or tab (a Herdr workspace or tab, a Rex or tmux session or window) has this exact ID (the bracketed IDs `list` shows). tmux IDs such as `$0` and `@0` repeat on every tmux server, so they can match peers on several. Sessions with no current location are left out. |

**Herdr TUI and Herdr app.** Project panes work under both. Under the Herdr TUI (`HERDR_PANE_ID` set; needs `herdr` 0.7.5+ on `PATH` or `HERDR_BIN`), pi-intercom splits the current pane to the right and runs Pi in it. Under the Herdr desktop app (`HC_TERMINAL_ID` set by herdr-core; needs `hc` and `herdr-app` on `PATH`), it starts Pi with `hc run --bg --keep --no-parent`, labeled with the caller's `herdr.space` and `herdr.tab` so the window shows it beside the caller, then focuses it with `herdr-app do pane.focus` unless `focus` is false. In the app, `projectPlacement` (see Configuration) can open it in a new tab or space instead. When a TUI runs inside an app terminal, the TUI wins. `PI_INTERCOM_PI_BIN` (or `PI_BIN`) overrides the `pi` command in both.

**Rex.** Project panes and locations also work in [Rex](https://www.superlogical.com/rex/) (`REX_BLOCK` set in every Rex terminal; needs `rex` on `PATH` or `REX_BIN`). pi-intercom splits the caller's block to the right in the caller's Rex session, then types Pi into the new shell, so a shell stays when Pi exits; `projectPlacement` (see Configuration) can open it in a new window or Rex session instead. `list` reads a Rex peer's session, window and block live, with one `rex session inspect` per Rex session. pi-intercom never starts a Rex server. When a Rex block runs inside a Herdr pane, or the reverse, Herdr wins.

**tmux.** Project panes and locations also work in tmux 3.2 or newer (`TMUX` and `TMUX_PANE` set in every tmux pane; needs `tmux` on `PATH`). pi-intercom splits the caller's own pane to the right, even when another pane has focus, then types Pi into the new shell, so a shell stays when Pi exits; `projectPlacement` (see Configuration) can open it in a new window or tmux session instead. Unless `focus` is false, every tmux client on the caller's session moves to the new pane. With `focus: false` they stay where they are, but splitting a zoomed window unzooms it. `list` reads a tmux peer's session, window and pane live, with one `tmux list-panes` per tmux server, so peers on different servers all resolve and a server that is down or hung marks only its own peers `unavailable`. pi-intercom never starts a tmux server. When tmux runs inside Herdr or Rex, tmux wins; so it does in a terminal started from a tmux pane that kept its variables. A tmux server started with a relative `-S` path can only be reached from the directory it was started in.

### contact_supervisor

Only registered in sessions where `pi-subagents` supplied the required child bridge metadata. Contacts the supervisor session that delegated the current task.

| Parameter | Type | Description |
|-----------|------|-------------|
| `reason` | string | `"need_decision"` (blocking), `"interview_request"` (blocking structured questions), or `"progress_update"` (fire-and-forget) |
| `message` | string | The decision request, optional interview note, or progress update |
| `interview` | object | Required for `interview_request`: `{ title?, description?, questions: [...] }` |

**`need_decision`** — Sends a formatted ask to the supervisor and blocks until it replies (10-minute timeout by default; configurable with `PI_INTERCOM_ASK_TIMEOUT_MS`). The reply comes back as the tool result. Includes run metadata in the message so the supervisor knows which subagent is asking.

**`interview_request`** — Sends a formatted, agent-readable interview to the supervisor and blocks until it replies. Questions use a local pi-interview-like shape: `{ id, type, question, options?, context? }` where `type` is `single`, `multi`, `text`, `image`, or `info`. `info` questions are context-only and do not need responses. The supervisor reply should be JSON with `{ "responses": [{ "id": "...", "value": ... }] }`. Parsed JSON replies are returned in `details.structuredReply`.

**`progress_update`** — Sends a non-blocking update to the supervisor. Returns immediately after delivery. Use only for meaningful progress or unexpected discoveries that change the plan.

### intercom actions

**`list-remote`** — Without `machine`, lists the saved Herdr machines and contacts none of them. With `machine`, lists the intercom sessions there that a send can reach, each with an address, its name, status, and working directory. The address is `<session-id>@<machine>`: a send resolves it to exactly that session, while a name can also match a differently named Herdr agent on that machine or contain spaces that a target can't carry. A session whose ID is not a full UUID (a custom `stableId`) gets no address, because a send would treat that ID as a name. It picks the machine the way a send does (an enabled saved Herdr machine, otherwise the name as an SSH host) and reads that machine's intercom roster with `<crossMachine.remoteCommand> list --json` over the same batch-mode SSH. A disabled, ambiguous, or malformed machine fails before SSH runs.

**`list`** — Returns the current session plus other active intercom-connected sessions with name, short ID, working directory, model, live status, and its tmux, Herdr or Rex location. For Herdr-hosted sessions, the broker joins the process's stable Pi session identity against one fresh `herdr api snapshot` per list request and Herdr session (each session registers its `HERDR_SOCKET_PATH`, so peers in different named Herdr sessions all resolve) and returns readable workspace/tab labels together with their opaque IDs and the diagnostic pane ID. Sessions in a Herdr app terminal register their herdr-core terminal address instead; the broker resolves them against one `herdr-app ls` per list request, reporting the space as the workspace and the window's pane ID, or `unavailable` when the window is closed or does not show the terminal. Workspace and tab are not registration-time values and are not cached, so moving a pane is reflected by the next list. A hosted session's `hostLocation` has its pane `kind` and `status` `current` or `unavailable`; unavailable results include a reason such as `pane_missing`, `herdr_unavailable`, `rex_unavailable`, or `tmux_unavailable` rather than inviting inference from cwd or session name. A host command failure does not prevent the rest of the roster from being returned. When no connected session is hosted, `list` runs no host command and preserves the ordinary roster shape and rendering without location lines. `herdrPaneId`, `herdrTerminalId`, and `herdrLocation` are the older Herdr-only fields, still sent for older clients; `herdrPaneId` is the launch alias and may be stale after a move, so read the current pane ID from `hostLocation.paneId`. Pane IDs are diagnostic metadata, not intercom addressing handles. Status is derived automatically from Pi lifecycle events: `idle`, `thinking`, or `tool:<name>`.

**`send`** — Sends a message to the specified session and returns immediately after delivery. If the destination has exactly one pending inbound ask, `send` infers the message is its answer and returns `Reply sent to <target> (inferred from pending ask)`. During a turn triggered by an inbound ask, a non-reply `send` to a different target is rejected so a guessed parent/root CWD cannot receive an accidental reply. Zero or multiple pending-ask matches remain unthreaded sends outside the active ask turn. Set `confirmSend: true` to confirm ordinary and inferred sends. A caller-supplied `replyTo` skips confirmation. `to` alone resolves globally across all live sessions. `cwd` alone targets the sole live peer in that directory. `to` plus `cwd` requires that peer to be in the directory. With `openProjectPaneIfMissing: true`, pi-intercom opens a visible tmux, Herdr or Rex project pane, starts Pi there, waits for that session to register, then delivers the message through normal intercom routing.

**`ask`** — Requires a currently connected recipient, sends a message, and waits for the recipient to reply (10-minute timeout by default; configurable with `PI_INTERCOM_ASK_TIMEOUT_MS`). A disconnected target fails immediately rather than queueing a blocking request. The reply is returned as the tool result. No confirmation dialog. Only one pending `ask` is allowed per session at a time. Use this when the agent needs the answer to continue working. The same `to`, `cwd`, and `openProjectPaneIfMissing` targeting rules apply.

**`handover`** — Summarizes the current session with the current model and sends the summary to the target, which acts on it. `message` is the optional next task. Targeting, confirmation, and delivery work exactly like `send`, including `name@machine` targets. `replyTo`, `supersedes`, `retryOf`, and `attachments` are rejected. See [Workflow: Handing Over a Session](#workflow-handing-over-a-session).

**`reply`** — Replies to the current intercom-triggered message if there is one. Otherwise it falls back to the single unresolved inbound ask. If multiple asks are pending, pass `to` or inspect them with `pending` first. Under the hood this is still a normal `send` with the exact `replyTo` value. If the ask is no longer open at the broker (it expired, was cancelled, or was already answered), the reply is still delivered as an ordinary message marked as a late reply, as long as neither session has reconnected since the ask, the broker has not restarted, and the ask was sent within the last hour. It does not complete the asker's waiting `ask`. Otherwise `reply` fails with `E_REPLY_TARGET` and says to deliver the content with `send`.

**`pending`** — Lists unresolved inbound asks with sender, message ID, elapsed time, and a short preview. Useful when replying after the original triggered turn.

**`cancel`** — Requests cancellation of a message previously sent by the current session. Queued messages are removed before injection; already-injected messages receive a visible cancellation request.

**`status`** — Shows connection status, session ID, and total count of active sessions (including the current session).

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| Alt+M | Open session list overlay |
| ↑/↓ | Navigate session list |
| Enter | Select session / Send message |
| h | Hand over to the highlighted session (session list) |
| Escape | Cancel / Close overlay |

## Config

Create `~/.pi/agent/intercom/config.json`:

```json
{
  "brokerCommand": "npx",
  "brokerArgs": ["--no-install", "tsx"],
  "confirmSend": false,
  "inboundTrigger": "always",
  "busyDelivery": "steer",
  "enabled": true,
  "replyHint": true,
  "toolExposure": "direct",
  "status": "researching",
  "crossMachine": {
    "machineName": "laptop",
    "remoteCommand": "/usr/local/bin/pi-intercom"
  }
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `brokerCommand` | `"npx"` | Advanced trusted override for the broker executable. The default value is hardened internally to run the broker in the current Node executable with the resolved bundled `tsx` loader instead of resolving `npx` through `PATH`. A custom command is spawned directly without a shell, so on Windows it must name an executable such as `bun`, not a `.cmd` shim such as `npx`. |
| `brokerArgs` | `["--no-install", "tsx"]` | Advanced trusted arguments passed to custom `brokerCommand` before the broker script path |
| `confirmSend` | false | Show a confirmation dialog before ordinary or inferred sends from an interactive session with UI; caller-supplied `replyTo` skips it |
| `inboundTrigger` | `"always"` | Auto-trigger policy for inbound broker messages: `"always"`, `"replies"`, or `"never"`. Local in-process subagent relay events still trigger the addressed session. |
| `noWakeDelayMs` | unset | Milliseconds an idle session waits before a `noWake` message starts a turn anyway, unless a turn has read it by then. Unset: a `noWake` message never starts a turn. Messages that arrive while it waits share one wake. `inboundTrigger` still applies: a message that would not start a turn without `noWake` gets no late wake |
| `busyDelivery` | `"steer"` | `"steer"` promptly steers peers into active interactive runs. Opt into `"human-first"` to hold peers until a turn boundary with no pending human input; one held peer is released per turn. Busy non-UI sessions ignore it. |
| `enabled` | true | Enable/disable intercom entirely |
| `replyHint` | true | Include reply instruction in incoming messages |
| `toolExposure` | `"direct"` | `"direct"` declares the `intercom` tool to the model, as it always has. `"codemode"` and `"deferred"` register it without declaring it, which saves the tool description (about 4.2 KB) and its skill line on every request; reach it from codemode scripts as `tools.intercom({...})` instead. `"codemode"` also lists an `intercom` namespace in Pi's codemode prompt section in one short line, and `api("intercom")` shows how to call it (on Pi 0.99–1.8, or with a large enough `codemode.inlineBudget`, Pi also inlines the whole tool declaration there, so use `"deferred"` for the smallest prompt); `"deferred"` lists nothing, so scripts find it with `searchTools("intercom")`. Both need Pi 0.99 or later; older Pi declares the tool as with `"direct"`. Incoming messages and commands are unaffected |
| `stableId` | unset | Pins the intercom session ID across full process relaunches, like `PI_INTERCOM_STABLE_ID`; one live process holds an ID at a time |
| `status` | — | Optional custom status suffix shown after the automatic lifecycle status, for example `thinking · researching` |
| `crossMachine.machineName` | lowercased short hostname | Name peers use for this host in their Herdr saved-machine lists |
| `crossMachine.remoteCommand` | `"pi-intercom"` | Command invoked through non-interactive SSH on remote machines |
| `projectPlacement` | unset | Where a project pane opens. `"pane"` beside the caller. `"tab"` in a new tab of the caller's space (Herdr app) or a new window of the caller's session (Rex, tmux). `"space"` in the Herdr app opens a new tab in a local space already in the target folder (beside the caller if that is the caller's space) or creates a space named after the folder, which always takes focus; in Rex it creates a session named after the folder, which Rex shows only when you switch to that session; in tmux it creates a session named after the folder (with `.` and `:` as `_`), or numbered by tmux when that name is taken. The Herdr TUI and Pi outside any multiplexer only open `"pane"`, so another value fails there with a message saying so. Unset: `"pane"`, or `herdr.projectPlacement` in the Herdr app |
| `herdr.projectPlacement` | `"pane"` | The older Herdr-app-only setting (`"pane"` or `"space"`), used there when `projectPlacement` is unset |

If `config.json` cannot be parsed or contains an invalid value, pi-intercom logs the error and fails closed for inbound broker auto-triggering by using `inboundTrigger: "never"` until the config is fixed.
Obsolete `toolVisibility` values are ignored; the generic `intercom` tool remains stable in the active tool set for prompt-cache friendliness by default. `toolExposure: "codemode"` or `"deferred"` opts into the opposite trade: the tool is registered but never declared, so it costs no prompt space and is called from codemode scripts instead. That choice is made once at registration, so the tool set still never changes during a session.

Custom broker commands are trusted local configuration: anyone who can edit this config can choose the executable used for future broker auto-spawns. For example, if you have Bun installed and want it to start the broker directly, use:

```json
{
  "brokerCommand": "bun",
  "brokerArgs": []
}
```

Pi-intercom publishes live session status automatically. Sessions register as `idle`, switch to `thinking` while the agent is running, show `tool:<name>` during tool execution, and return to `idle` on agent completion. If `status` is set in config, it is appended as context instead of replacing the lifecycle status.

Set `PI_INTERCOM_SCOPE_ID` before starting Pi to opt a session into an opaque broker routing scope. The value is trimmed. Empty values are treated as unscoped. A scoped session can list, address by full ID, name, ID prefix, or cwd, receive presence and session lifecycle events, recover queued mailbox messages, and use extension-channel owner, publish, and state traffic only with sessions that registered the exact same scope. Scoped sessions and unscoped sessions do not cross this boundary. Existing unscoped behavior is unchanged when the variable is not set.

`/intercom-pool <name>` moves a running session into a named pool, the same routing scope `PI_INTERCOM_SCOPE_ID` sets. The session reconnects in that pool, so it only sees and messages sessions in the same pool. `/intercom-pool default` moves it back to the default pool, and `/intercom-pool` alone shows the current pool, which also appears in the `status` action and the `/intercom` overlay. Subagents launched afterwards join the same pool, and `/reload` keeps it. A new `pi` launch starts in the default pool unless you set the variable. The switch is refused while the session waits for a reply to its own ask. Messages already queued for the session in the old pool stay there.

By default, runtime state and config live under `~/.pi/agent/intercom`. If Pi is launched with `PI_CODING_AGENT_DIR`, pi-intercom uses `$PI_CODING_AGENT_DIR/intercom` instead, including `config.json`, broker PID/lock files, sockets, and launcher state.

The broker also runs from this runtime directory so its working directory does not lock the installed package against updates on Windows. Custom broker commands can use executables on `PATH` or absolute paths; relative file paths in commands and arguments resolve from the runtime directory.

## Extension channels

Other Pi extensions can use intercom's broker for bounded, non-conversational coordination. Extension-channel traffic never calls `pi.sendMessage()`, never enters a session transcript, and never starts an agent turn.

Register during `session_start` so intercom includes the capability in its deferred broker registration:

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  INTERCOM_EXTENSION_REGISTER_EVENT,
  type IntercomExtensionChannel,
} from "pi-intercom/extension-api.ts";

export default function (pi: ExtensionAPI) {
  let channel: IntercomExtensionChannel | undefined;

  pi.on("session_start", () => {
    pi.events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, {
      namespace: "example/v1",
      ownerEligible: true,
      onReady: (value: IntercomExtensionChannel) => { channel = value; },
      onEvent: (event: unknown) => { /* owner, state, peer, or payload event */ },
    });
  });
}
```

The broker:

- advertises `extension-bus-v1` through feature negotiation
- routes payloads only to sessions advertising the same namespace
- elects one owner per namespace and changes its epoch after socket replacement
- rejects stale owner-only writes
- stores at most 64 KiB of opaque, revisioned state per namespace

`channel.publish()` accepts payloads up to 16 KiB. A `capable` broadcast includes the sender, so consumers must not blindly republish messages they receive. `channel.commitState()` uses compare-and-swap against the last observed revision. Capabilities registered after the broker connection is established are synchronized without reconnecting. Clients connected to an older broker see the channel as unsupported and do not send extension operations.

A session can register at most 32 namespaces. To leave a namespace, call `channel.unregister()`. The broker stops routing the namespace to that session. If it owned the namespace, the next owner-eligible member becomes owner and every remaining member of the namespace receives the new owner; when no owner-eligible member is left, they receive an `extension_owner` without an owner. The namespace stops counting toward that limit and can be registered again. After `unregister()`, `publish()` and `commitState()` on that channel throw, `onEvent` is no longer called, and a second call does nothing. Persisted state for the namespace is kept. A namespace registered again right away can still receive events that were in flight for the old registration, such as the result of a `commitState()` sent just before `unregister()`. Callers that must also run on older pi-intercom versions can check `typeof channel.unregister === "function"`.

### Extension outbox

Same-process extensions can request a user-visible intercom send through the consent-aware outbox. Emit `intercom:outbox-request` with a unique `requestId`; listen for `intercom:outbox-result` and treat `sent`, `rejected`, `blocked`, and `failed` as terminal states. There is no fire-and-forget mode.

```typescript
import {
  INTERCOM_OUTBOX_REQUEST_EVENT,
  INTERCOM_OUTBOX_RESULT_EVENT,
  type IntercomOutboxResult,
} from "pi-intercom/extension-api.ts";

pi.events.on(INTERCOM_OUTBOX_RESULT_EVENT, (result: IntercomOutboxResult) => {
  if (result.requestId === "example-request-1") {
    // Handle the terminal result.
  }
});

pi.events.emit(INTERCOM_OUTBOX_REQUEST_EVENT, {
  version: 1,
  requestId: "example-request-1",
  extensionId: "example-extension",
  extensionName: "Example Extension",
  to: "planner",
  message: "Build finished.",
});
```

`confirmSend` applies to outbox requests. If confirmation is required and no UI is available, the request fails closed with `confirmation_unavailable`. The outbox resolves the target through the current session's scoped intercom client, so extensions cannot choose the sender, scope, or resolved target ID. Duplicate `requestId` values are rejected and do not deliver again. Receiver messages include structured `extension_outbox` provenance in message details; provenance is not prepended to the message body.

To reach one session registration and nothing else, also pass `targetEpoch`: the `endpointEpoch` of that session from the extension channel's `listSessions()`, with `to` set to its full session ID. The message then goes only to that registration. It is never matched by name or ID prefix, never held for a session that disconnected, and never handed to another session. A session that has gone ends the request as `blocked` with `target_not_found`, and one that registered again (for example after a restart) as `blocked` with `target_rebound`. A broker older than this pi-intercom version fails the request with `delivery_failed`.

### Session identity claim

At session start, pi-intercom emits `intercom:session-identity` on that session's event bus before it picks the session's intercom ID. An extension that owns the session's routing address can call `claim(id)` synchronously. The first non-empty claim becomes that session's intercom ID, and it wins over `PI_INTERCOM_STABLE_ID` and `stableId`. Because the claim is per session, it works for several sessions running in one process, such as in-process subagent children. The session name stays free for a human-readable label.

```typescript
import { INTERCOM_SESSION_IDENTITY_EVENT, type IntercomSessionIdentityRequestV1 } from "pi-intercom/extension-api.ts";

pi.events.on(INTERCOM_SESSION_IDENTITY_EVENT, (request: IntercomSessionIdentityRequestV1) => {
  request.claim("subagent-worker-run1-1");
});
```
## Scripting and Remote Machines

The `pi-intercom` executable is a minimal command-line client for scripted access to the local broker. It registers as a regular session (so it appears in the roster and can receive replies while connected), reuses the same `IntercomClient` as the extension, and does not start a broker.

```bash
# roster
pi-intercom list

# fire-and-forget message (cron hooks, CI, notifications)
pi-intercom send --to worker --text "build failed — please look at src/api"

# information only: an idle session reads it on its next turn instead of starting one
pi-intercom send --to worker --text "paused the nightly job, no reply needed" --no-wake

# blocking ask: prints the other session's reply and exits
pi-intercom ask --to planner --text "which API version?" --timeout-ms 180000

# JSON output for scripts
pi-intercom list --json

# saved Herdr machines, then the sessions a name@machine send can reach on one
pi-intercom list-remote
pi-intercom list-remote --machine workstation --json
```

Flags: `--to <name|session-id>`, `--text`, `--machine` (list-remote only), `--name <session-name>` (roster name, default `pi-intercom-cli`), `--timeout-ms` (ask only, default 120000), `--no-wake` (send to a local session only), `--json`. Exit codes: `0` success, `1` usage/connection/delivery failure, `2` ask timeout. With `--json`, every command prints one object with an `ok` field: `list` returns `{ ok: true, sessions: [...] }`, and failures return `ok: false` with `error` (plus `reason: "timeout"` on timeout).

### Cross-machine coordination over ssh

Because the CLI runs *on the machine that owns the broker*, you can bridge sessions across machines through ssh without opening any network listener — the remote broker stays exactly as local-only as before:

```bash
ssh remote-host 'pi-intercom ask --to worker --text "done with the migration?"'
```

For native cross-machine `send`, address the session as `reviewer@workstation` (or a full session UUID followed by `@workstation`). `list-remote` with `machine: "workstation"` (or `pi-intercom list-remote --machine workstation`) shows the `<session-id>@workstation` address of each session there. pi-intercom finds the session on that machine and relays the message through SSH while every broker remains local-only. Herdr is optional. If `workstation` is an enabled saved Herdr machine, its Herdr agent list is checked first and its saved SSH target is used. Otherwise, or if the Herdr TUI is not installed, `workstation` is used as an SSH host name (`~/.ssh/config` aliases work). Herdr app machines (`hc machine ls`) are not consulted. Sessions that Herdr does not list are found by running `<crossMachine.remoteCommand> list --json` (default `pi-intercom list --json`) on the machine. Those SSH connections run in batch mode, so they need key or agent authentication and a known host key; a password or host-key prompt fails instead of waiting. Ordinary local targets never fall back to remote discovery, and disabled Herdr machines and malformed addresses fail closed.

The relay carries structured SSH-asserted origin metadata. Incoming headers render `From worker@laptop · unverified cross-machine` and provide a new-message `send` hint to that address. This identity is not cryptographically verified: anyone with SSH access that can invoke the relay can claim it. Cross-machine `ask`, `replyTo`, attachments, supersede, retry, `noWake`, cwd/project-pane routing, and lifecycle actions are not supported in v1.

Discovery and delivery are bounded by five-second and fifteen-second timeouts respectively. Remote hosts must provide a compatible `pi-intercom relay` command. Non-interactive SSH often has a minimal `PATH`; set the trusted global `crossMachine.remoteCommand` to an absolute command when needed. Unknown relay versions produce an upgrade error; ssh, PATH and timeout failures say what went wrong and whether the message may have arrived.

## How It Works

```mermaid
graph TB
    subgraph A["Pi Session A"]
        A1[Intercom Client]
        A2[intercom tool]
        A3[UI overlays]
    end

    subgraph Broker["Intercom Broker"]
        B1[Session Registry]
        B2[Message Router]
    end

    subgraph B["Pi Session B"]
        B3[Intercom Client]
        B4[intercom tool]
        B5[UI overlays]
    end

    A1 <-->|Local Socket/Pipe| B1
    B1 --- B2
    B2 <-->|Local Socket/Pipe| B3
```

The broker is a standalone TypeScript process that manages session registration and message routing. It auto-spawns when the first intercom-enabled session needs it and exits 5 seconds after the last connected session disconnects, unless its mailbox still holds messages. Clients now reconnect automatically if the broker disappears and later comes back.

**Liveness heartbeat.** A client whose broker is killed without a clean shutdown (SIGKILL, crash, or host loss) is left on a half-open socket: the OS never delivers a `close` event, so the client cannot tell it is alone and silently drops out of the roster forever. To close that gap, each registered client runs a liveness heartbeat that round-trips a lightweight `list` request and tears down the socket if the broker does not respond within the timeout, letting the existing `disconnected` → reconnect path fire. The interval defaults to 30s and the probe timeout to 5s; override them with `PI_INTERCOM_LIVENESS_INTERVAL_MS` and `PI_INTERCOM_LIVENESS_TIMEOUT_MS` (the timeout is clamped to the interval).

On the TCP transport, each client tells the broker its heartbeat interval when it registers, and the broker drops a session that sends nothing for three intervals (90s by default), with TCP keepalive also enabled. Clients that do not report an interval are never dropped this way. Local Unix sockets and named pipes are not evicted for heartbeat silence: synchronous tools can block the client's event loop while its socket remains healthy. The OS closes these local connections when their owning process exits; the broker removes the session on socket close/error, and later mail queues for redelivery.

Messages use length-prefixed JSON over a local socket/pipe transport (4-byte length + JSON payload) to handle fragmentation properly. The protocol includes request correlation for session listing, explicit delivery failures, validation for malformed or out-of-order messages, a frame-size cap, per-connection local rate limiting, and no-op presence coalescing.

Session IDs are the trusted addressing key within one broker routing scope. Duplicate names remain allowed for same-user workflows, but sends to ambiguous names fail and users should target the stable session ID shown by `list`/`status` in trust-sensitive flows. Mail queued for a disconnected session is redelivered to a session that reconnects under the same session ID, or to a session that matches both its explicit name and its directory, so a same-named session in a different project never inherits another project's queued messages. Runtime-only `subagent-chat-...` aliases are excluded from name-based mailbox reconnection, and a disconnected mailbox is never remapped to the sender. Set `PI_INTERCOM_STABLE_ID` or `stableId` in `config.json` to pin a session's intercom ID across full process relaunches.

One live process holds a session ID at a time, within one `PI_INTERCOM_SCOPE_ID` boundary. When a different live process registers an ID that is already held, the broker refuses it with `E_SESSION_HELD` and the first holder keeps the ID and its mail. The refused session stays off the roster, shows one warning naming the holder's process and directory, and records an `intercom_session_held` session entry so headless runs keep the reason too. It keeps retrying on the normal reconnect backoff (up to every 30 seconds) and rejoins on its own once the other session closes or the broker restarts. If the holder's process has exited, or the same process reconnects, the ID is handed over at once. `config.json` is machine-global, so a fixed `stableId` there lets only one session on the machine use intercom at a time; pin several sessions with a separate `PI_INTERCOM_STABLE_ID` each.

The broker owns local trust metadata such as `trustedLocal`; `peerUid` is reserved for runtimes that can expose real peer credentials and is left unset otherwise. Client-supplied cwd/model/pid/status are display metadata, not authentication; the broker only uses pid to tell whether a session ID's holder is still running.

Async extension work (startup, inbound flushes, reconnects, overlays, and relays) no-ops if the session shuts down or reloads before it settles.

Runtime files live at `~/.pi/agent/intercom/` by default, or `$PI_CODING_AGENT_DIR/intercom/` when `PI_CODING_AGENT_DIR` is set:
- `broker.sock` — Unix domain socket for communication (macOS/Linux only; Windows uses a named pipe instead)
- `broker.pid` — Broker process ID
- `broker.spawn.lock` — Auto-spawn lock file
- `broker.port.json` — Dynamic localhost TCP endpoint, only when Windows TCP transport is explicitly enabled
- `config.json` — User configuration

## Design Decisions

**Local IPC instead of TCP.** Same-machine only by design. `pi-intercom` uses Unix sockets on macOS/Linux and a named pipe on Windows, which keeps setup simple and avoids port management. Windows TCP is available only as an explicit escape hatch with `PI_INTERCOM_TRANSPORT=tcp` (or `PI_INTERCOM_TCP=1`) for environments where named pipes are blocked. In that mode the broker binds a dynamic `127.0.0.1` port, records the endpoint plus a local secret under the intercom state dir, and requires that secret before health or registration succeeds. Health replies do not echo the secret, so a random localhost process cannot discover it through the broker protocol.

**Auto-spawn with file lock.** The broker starts on first connection and exits 5 seconds after the last session disconnects. If its mailbox still holds messages, it stays running until they are delivered or expire. There is no daemon to manage. A spawn lock file, keyed by PID and timestamp, prevents duplicate brokers when multiple sessions start at once.

**`ask` stays client-side.** The broker still routes plain messages; it does not have a special request/response mode for `ask`. The client waits for a matching reply before it triggers a new turn, then returns that reply as the tool result. Reply hints make that flow practical by showing the recipient the exact `send` call to use. Separately, `list` / `sessions` now carry a `requestId` so a delayed session-list reply cannot be mistaken for a newer one.

## pi-intercom vs pi-messenger

| Aspect | pi-intercom | pi-messenger |
|--------|-------------|--------------|
| **Model** | Direct 1:1 messaging | Shared chat room |
| **Primary use** | User orchestrating sessions | Autonomous agent coordination |
| **Discovery** | Broker-based (real-time) | File-based registry |
| **Messages** | Private, session-to-session | Broadcast to all agents |
| **Persistence** | In Pi session history | Shared coordination files |

Use pi-messenger for multi-agent swarms working on a shared task. Use pi-intercom when you want to manually coordinate your own sessions or have one agent reach out to another specific session.

## File Structure

```
~/.pi/agent/extensions/pi-intercom/
├── package.json
├── index.ts              # Extension entry point
├── types.ts              # SessionInfo, Message, protocol types
├── config.ts             # Config loading
├── handover.ts           # Session handover summary and header
├── project-agent.ts      # cwd target resolution and waiting for a project session
├── hosts/
│   ├── herdr/            # Herdr client, project-pane launch and location lookup
│   ├── rex/              # Rex runner, project-pane launch and location lookup
│   └── tmux/             # tmux runner, project-pane launch and location lookup
├── broker/
│   ├── broker.ts         # Broker process
│   ├── client.ts         # IntercomClient class
│   ├── framing.ts        # Length-prefixed JSON protocol
│   ├── paths.ts          # Platform-specific socket/pipe paths
│   └── spawn.ts          # Auto-spawn logic with lock file
├── ui/
│   ├── session-list.ts   # Session selection overlay
│   ├── handover-picker.ts # /handover session picker
│   ├── compose.ts        # Message composition overlay
│   └── inline-message.ts # Received message display
└── skills/
    └── pi-intercom/
        └── SKILL.md      # Bundled skill for common patterns
```

## Limitations

- **Local broker** — Sessions share a broker over local sockets/pipes; other machines are reachable only through the `name@machine` ssh relay
- **No dedicated intercom log** — Messages are kept in Pi session history, but there is no separate intercom transcript or inbox
- **No attachments UI** — `file`, `snippet`, and `context` attachments are supported in the protocol, but not in the compose overlay
- **Only connected sessions appear** — The list shows Pi sessions that have loaded `pi-intercom` and successfully registered with the broker, not every open Pi process on the machine
- **Broker lifecycle** — The broker auto-spawns on first use and exits once no sessions are connected and its mailbox is empty; sessions reconnect automatically if the broker restarts
