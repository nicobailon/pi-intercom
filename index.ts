import { BorderedLoader, defineTool, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { randomUUID } from "crypto";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { IntercomClient, IntercomSessionHeldError, type SendResult } from "./broker/client.ts";
import { spawnBrokerIfNeeded } from "./broker/spawn.ts";
import { SessionListOverlay, type SessionListSelection } from "./ui/session-list.ts";
import { HandoverPicker, type HandoverPickerResult, type RemoteSessionLister } from "./ui/handover-picker.ts";
import { ComposeOverlay, type ComposeResult } from "./ui/compose.ts";
import { InlineMessageComponent } from "./ui/inline-message.ts";
import { getAskTimeoutMs, getIntercomScopeId, loadConfig, setIntercomScopeId, type IntercomConfig, type ToolExposure } from "./config.ts";
import { EXTENSION_BUS_FEATURE } from "./types.ts";
import type { Attachment, BrokerMessage, Message, MessageControl, MessageReceiptStatus, SessionInfo, SessionRegistration } from "./types.ts";
import {
  INTERCOM_EXTENSION_REGISTER_EVENT,
  INTERCOM_EXTENSION_REGISTRY_READY_EVENT,
  INTERCOM_OUTBOX_REQUEST_EVENT,
  INTERCOM_OUTBOX_RESULT_EVENT,
  INTERCOM_SESSION_IDENTITY_EVENT,
  type IntercomExtensionChannel,
  type IntercomExtensionEvent,
  type IntercomExtensionOwner,
  type IntercomExtensionRegistration,
  type IntercomExtensionState,
  type IntercomOutboxRequestV1,
  type IntercomOutboxResultCode,
  type IntercomOutboxResultStatus,
  type IntercomOutboxResultV1,
  type IntercomSessionIdentityRequestV1,
} from "./extension-api.ts";
import { ReplyTracker } from "./reply-tracker.ts";
import { homedir } from "node:os";
import { join as joinPath, resolve as resolvePath } from "node:path";
import { sameCwd } from "./cwd.ts";
import { formatContextUsage } from "./format-context.ts";
import { currentHerdrHost, openProjectPane, resolveTargetInCwd, waitForProjectSession, type ProjectPaneLaunch } from "./project-agent.ts";
import { relaySenderName } from "./cross-machine-envelope.ts";
import { runCommand, sendCrossMachine } from "./cross-machine-transport.ts";
import { listMachineAgents, listSavedMachines, parseCrossMachineTarget } from "./cross-machine-discovery.ts";
import { formatHandoverMessage, generateHandoverBody, readGitState } from "./handover.ts";
import { isIdleWakePending, releaseIdleWake, reserveIdleWake } from "./idle-wake.ts";
import { attachmentFreshnessTag, pinFileAttachments } from "./attachment-freshness.ts";

const INTERCOM_TOOL_NAME = "intercom";
const SUBAGENT_CONTROL_INTERCOM_EVENT = "subagent:control-intercom";
const SUBAGENT_RESULT_INTERCOM_EVENT = "subagent:result-intercom";
const SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT = "subagent:result-intercom-delivery";
const INBOUND_MESSAGE_DEDUPE_MAX = 1000;
const INBOUND_MESSAGE_DEDUPE_RETENTION_MS = 60 * 60 * 1000;
const DEFAULT_UNNAMED_SESSION_ALIAS_PREFIX = "subagent-chat";
const SUBAGENT_ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
const SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV = "PI_SUBAGENT_ORCHESTRATOR_SESSION_ID";
const INTERCOM_SESSION_ID_ENV = "PI_INTERCOM_SESSION_ID";
const STABLE_INTERCOM_SESSION_ID_ENV = "PI_INTERCOM_STABLE_ID";
const NAME_POLL_MS_ENV = "PI_INTERCOM_NAME_POLL_MS";
const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
const SUBAGENT_INTERCOM_SESSION_NAME_ENV = "PI_SUBAGENT_INTERCOM_SESSION_NAME";
const SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV = "PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR";

interface ChildOrchestratorMetadata {
  orchestratorTarget: string;
  orchestratorSessionId?: string;
  runId: string;
  agent: string;
  index: string;
  sessionName?: string;
}

interface InboundMessageEntry {
  from: SessionInfo;
  message: Message;
  replyCommand?: string;
  bodyText: string;
}

interface DeliveryTarget {
  id: string;
  label: string;
  projectPane?: ProjectPaneLaunch;
}

interface DeliveryRequest {
  to?: string;
  cwd?: string;
  openProjectPaneIfMissing?: boolean;
  focus?: boolean;
  message: string;
  attachments?: Attachment[];
  replyTo?: string;
  supersedes?: string;
  retryOf?: string;
  /** Handovers are always new messages and are not sent once the signal aborts. */
  handover?: boolean;
  noWake?: boolean;
}

interface IntercomToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

/** `rawTo` is the string the caller addressed; pass "" to disable the name-prefix fallback. */
interface PrefixTarget {
  rawTo: string;
  firstTarget: string;
  display: string;
}

interface PrefixSend {
  result: SendResult;
  /** The resolved session name after a prefix retry, otherwise the caller's display. */
  display: string;
  /** ` ("<raw>" resolved to "<name>")` after a prefix retry, otherwise "". */
  resolution: string;
  /** Set when the broker refused the raw target and no connected name starts with it. */
  noMatchText?: string;
}

const BLOCKING_ASK_GUIDANCE = "Blocking asks are not queued; use send for a non-blocking mailbox delivery or retry after the session reconnects.";

interface OutboxTarget {
  id: string;
  label: string;
}

interface OutboxRequestTrace {
  requestId: string;
  extensionId?: string;
  extensionName?: string;
  to?: string;
  message?: string;
}

interface PendingOutboxRequest {
  generation: number;
  request: OutboxRequestTrace;
}

type ContactSupervisorReason = "need_decision" | "progress_update" | "interview_request";

interface SupervisorInterviewQuestion extends Record<string, unknown> {
  id: string;
  type: "single" | "multi" | "text" | "image" | "info";
  question: string;
  options?: unknown[];
}

interface SupervisorInterviewRequest extends Record<string, unknown> {
  title?: string;
  description?: string;
  questions: SupervisorInterviewQuestion[];
}

interface SupervisorInterviewReply {
  responses: Array<{ id: string; value: unknown }>;
}

// Name the missing field and list what arrived. An agent that believes it passed
// `to` retries the same call when the error reads "to or cwd, or message".
function missingSendFieldsText(action: "send" | "ask", params: Record<string, unknown>): string {
  const missing: string[] = [];
  if (!params.message) missing.push("message");
  if (!params.to && !params.cwd) missing.push("a target: pass to (a session name or ID) or cwd");
  const received = Object.keys(params).filter((key) => params[key] !== undefined && params[key] !== "").join(", ");
  const next = action === "send" && !params.to && !params.cwd
    ? " To answer a message, pass its sender as to."
    : "";
  return `${action} is missing ${missing.join(" and ")}. Received: ${received || "nothing"}.${next}`;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Pi 1.2.0 runs before_agent_start for sendMessage({ triggerTurn: true }) turns (pi#5581) and marks
// the session busy as soon as such a run starts. An unparseable version counts as older Pi.
function triggerTurnRunsPromptLifecycle(piVersion: string): boolean {
  const match = /^(\d+)\.(\d+)\./.exec(piVersion);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 1 || (major === 1 && Number(match[2]) >= 2);
}

// Pi's steering queue is cleared by Esc, Alt+Up and tree navigation (interactive restoreQueuedMessagesToEditor ->
// clearQueue -> agent.clearAllQueues), which dropped a peer message steered into a busy run without a trace. Pi 0.84.4
// holds a custom message sent with triggerTurn: false during a run and appends it at the next turn boundary or as the
// run ends, also after an abort (pi#8537), and 0.87.0 added agent_before_settle, where a run can take one more turn.
// An unparseable version counts as older Pi.
function busyMessagesWaitForBoundary(piVersion: string): boolean {
  const match = /^(\d+)\.(\d+)\./.exec(piVersion);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 0 || Number(match[2]) >= 87;
}

/** An intercom message in Pi's context or among the messages Pi appends next. */
function isIntercomContextMessage(message: unknown): boolean {
  const candidate = message as { role?: unknown; customType?: unknown } | null;
  return candidate?.role === "custom" && candidate.customType === "intercom_message";
}

/**
 * Whether an intercom message waits for the model to read it: it comes after the last assistant message in the
 * context, or Pi has not appended it yet.
 */
function hasUnreadIntercomMessage(context: { contextMessages?: readonly unknown[]; pendingMessages?: readonly unknown[] }): boolean {
  const messages = context.contextMessages ?? [];
  const lastReply = messages.findLastIndex((message) => (message as { role?: unknown } | null)?.role === "assistant");
  return messages.slice(lastReply + 1).some(isIntercomContextMessage) || (context.pendingMessages ?? []).some(isIntercomContextMessage);
}

/** How long an idle session waits before a wake for a message that a run ending in a provider error left unread. */
const PROVIDER_ERROR_WAKE_DELAY_MS = 1000;
/** After a reload or restart, only a noWake message this recent gets its wake back. */
const RESTART_WAKE_MAX_AGE_MS = 10 * 60_000;

/**
 * The intercom message entries on the session branch that no model reply has read: those after the last assistant
 * message entry that is not a provider error (Pi keeps each failed attempt of a retry on the branch). Also the stop
 * reason of the last assistant message entry.
 */
function unreadIntercomEntries(entries: readonly unknown[]): { lastStopReason: unknown; unread: Array<{ details?: unknown }> } {
  const reply = (entry: unknown) => {
    const candidate = entry as { type?: unknown; message?: { role?: unknown; stopReason?: unknown } } | null;
    return candidate?.type === "message" && candidate.message?.role === "assistant" ? candidate.message : undefined;
  };
  const lastStopReason = reply(entries.findLast((entry) => reply(entry) !== undefined))?.stopReason;
  const lastRead = entries.findLastIndex((entry) => {
    const message = reply(entry);
    return message !== undefined && message.stopReason !== "error";
  });
  const unread = entries.slice(lastRead + 1).filter((entry) => {
    const candidate = entry as { type?: unknown; customType?: unknown } | null;
    return candidate?.type === "custom_message" && candidate.customType === "intercom_message";
  }) as Array<{ details?: unknown }>;
  return { lastStopReason, unread };
}

/** The same check on the session branch: an intercom message entry after the last assistant message entry. */
function branchHasUnreadIntercomMessage(entries: readonly unknown[]): boolean {
  return unreadIntercomEntries(entries).unread.length > 0;
}

/** The delivered entry that an intercom message entry keeps as its details, when it has that shape. */
function deliveredEntryOf(entry: { details?: unknown }): InboundMessageEntry | undefined {
  const details = entry.details as Partial<InboundMessageEntry> | null | undefined;
  return details && typeof details.message === "object" && details.message !== null && typeof details.message.id === "string" && typeof details.from === "object" && details.from !== null
    ? details as InboundMessageEntry
    : undefined;
}

export function explicitCrossMachineSendRestriction(
  options: Pick<DeliveryRequest, "to" | "cwd" | "openProjectPaneIfMissing" | "replyTo" | "supersedes" | "retryOf" | "noWake"> & { attachments?: readonly unknown[] },
): string | undefined {
  if (!options.to?.includes("@")) return undefined;
  if (options.cwd || options.openProjectPaneIfMissing) {
    return "Cross-machine send does not support cwd or opening project panes.";
  }
  if (options.replyTo || options.supersedes || options.retryOf || options.attachments?.length) {
    return "Cross-machine send only supports a new text message; attachments, reply relationships, supersede, and retry are not supported.";
  }
  if (options.noWake) {
    return "Cross-machine send does not support noWake; the receiver always wakes. Send it without noWake.";
  }
  return undefined;
}

// An unconfirmed outcome must not read as a failure: the receiver may still have the message.
function undeliveredText(target: string, result: SendResult): string {
  const reason = result.reason ?? "Session may not exist or has disconnected.";
  return result.outcomeKnown
    ? `Message to "${target}" was not delivered: ${reason}`
    : `Delivery to "${target}" could not be confirmed: ${reason}. The message may still arrive, so sending it again could duplicate it.`;
}

// A busy non-interactive session answers a top-level ask with a canned reply and refuses anything else.
function isBusyAutoReplyAsk(message: Message): boolean {
  return message.expectsReply === true && !message.replyTo;
}
const BUSY_NON_INTERACTIVE_DETAIL = "receiver is a busy non-interactive session and cannot take messages until it finishes";

function queuedText(target: string, what = "message"): string {
  return `Session "${target}" is not connected. The ${what} is waiting in the broker mailbox until that session reconnects.`;
}

// The broker words "no open ask" ("a pending ask") differently from "an open ask between other sessions" ("the pending ask").
function isClosedAskReply(result: SendResult): boolean {
  return result.code === "E_REPLY_TARGET" && result.reason === "Reply target does not match a pending ask";
}

// A deferred tool is reachable only from a codemode script, so hints must name the script call.
function intercomCallHint(exposure: ToolExposure, call: string): string {
  return exposure === "deferred" ? `tools.${call}` : call;
}

function closedAskText(target: string, address = target, exposure: ToolExposure = "direct"): string {
  return `Reply to "${target}" was not delivered: the broker can no longer match it to an open ask, for example because the asker disconnected or the broker restarted. To deliver the content, send it as a new message without replyTo: ${intercomCallHint(exposure, `intercom({ action: "send", to: "${address}", message: "..." })`)}.`;
}

const LATE_REPLY_NOTE = "The ask was no longer open, so the reply was delivered as a regular message.";

function deliveryDetails(result: SendResult): Record<string, unknown> {
  return {
    messageId: result.id,
    delivered: result.delivered,
    delivery: result.delivery,
    retryable: result.retryable,
    outcomeKnown: result.outcomeKnown,
    ...(result.code ? { code: result.code } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.demoted ? { demoted: result.demoted } : {}),
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function formatAttachments(attachments: Attachment[]): string {
  let text = "";
  for (const att of attachments) {
    if (att.language) {
      text += `\n\n---\nAttachment: ${att.name}${attachmentFreshnessTag(att)}\n~~~${att.language}\n${att.content}\n~~~`;
    } else {
      text += `\n\n---\nAttachment: ${att.name}${attachmentFreshnessTag(att)}\n${att.content}`;
    }
  }
  return text;
}
function readChildOrchestratorMetadata(): ChildOrchestratorMetadata | null {
  const orchestratorTarget = process.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV]?.trim();
  const orchestratorSessionId = process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV]?.trim()
    || process.env[INTERCOM_SESSION_ID_ENV]?.trim();
  const runId = process.env[SUBAGENT_RUN_ID_ENV]?.trim();
  const agent = process.env[SUBAGENT_CHILD_AGENT_ENV]?.trim();
  const index = process.env[SUBAGENT_CHILD_INDEX_ENV]?.trim();
  if (!orchestratorTarget || !runId || !agent || !index) {
    return null;
  }
  const sessionName = process.env[SUBAGENT_INTERCOM_SESSION_NAME_ENV]?.trim();
  return {
    orchestratorTarget,
    ...(orchestratorSessionId ? { orchestratorSessionId } : {}),
    runId,
    agent,
    index,
    ...(sessionName ? { sessionName } : {}),
  };
}
function formatChildOrchestratorMessage(kind: "ask" | "update" | "interview", metadata: ChildOrchestratorMetadata, message: string): string {
  const heading = kind === "ask"
    ? "Subagent needs a supervisor decision."
    : kind === "interview"
      ? "Subagent requests a structured supervisor interview."
      : "Subagent progress update.";
  return [
    heading,
    `Run: ${metadata.runId}`,
    `Agent: ${metadata.agent}`,
    `Child index: ${metadata.index}`,
    metadata.sessionName ? `Child intercom target: ${metadata.sessionName}` : undefined,
    "",
    message,
  ].filter((line): line is string => line !== undefined).join("\n");
}

function validateSupervisorInterviewRequest(input: unknown): { ok: true; interview: SupervisorInterviewRequest } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "interview must be an object with a questions array" };
  }

  const raw = input as Record<string, unknown>;
  if (raw.title !== undefined && typeof raw.title !== "string") {
    return { ok: false, error: "interview.title must be a string when provided" };
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    return { ok: false, error: "interview.description must be a string when provided" };
  }
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) {
    return { ok: false, error: "interview.questions must be a non-empty array" };
  }

  const validTypes = new Set(["single", "multi", "text", "image", "info"]);
  const ids = new Set<string>();
  const questions: SupervisorInterviewQuestion[] = [];

  for (let index = 0; index < raw.questions.length; index++) {
    const questionInput = raw.questions[index];
    if (!questionInput || typeof questionInput !== "object" || Array.isArray(questionInput)) {
      return { ok: false, error: `interview.questions[${index}] must be an object` };
    }
    const question = questionInput as Record<string, unknown>;
    if (typeof question.id !== "string" || question.id.trim() === "") {
      return { ok: false, error: `interview.questions[${index}].id must be a non-empty string` };
    }
    const id = question.id.trim();
    if (ids.has(id)) {
      return { ok: false, error: `interview question id must be unique: ${id}` };
    }
    ids.add(id);

    if (typeof question.type !== "string" || !validTypes.has(question.type)) {
      return { ok: false, error: `interview.questions[${index}].type must be one of: single, multi, text, image, info` };
    }
    if (typeof question.question !== "string" || question.question.trim() === "") {
      return { ok: false, error: `interview.questions[${index}].question must be a non-empty string` };
    }
    if (question.context !== undefined && typeof question.context !== "string") {
      return { ok: false, error: `interview.questions[${index}].context must be a string when provided` };
    }
    let options: unknown[] | undefined;
    if (question.options !== undefined) {
      if (!Array.isArray(question.options)) {
        return { ok: false, error: `interview.questions[${index}].options must be an array when provided` };
      }
      options = [];
      for (let optionIndex = 0; optionIndex < question.options.length; optionIndex++) {
        const option = question.options[optionIndex];
        if (typeof option === "string") {
          const label = option.trim();
          if (!label) {
            return { ok: false, error: `interview.questions[${index}].options[${optionIndex}] must not be empty` };
          }
          options.push(label);
        } else if (!option || typeof option !== "object" || Array.isArray(option) || typeof (option as { label?: unknown }).label !== "string" || (option as { label: string }).label.trim() === "") {
          return { ok: false, error: `interview.questions[${index}].options[${optionIndex}] must be a non-empty string or an object with a non-empty label` };
        } else {
          options.push({ ...option, label: (option as { label: string }).label.trim() });
        }
      }
    }
    if ((question.type === "single" || question.type === "multi") && (!options || options.length === 0)) {
      return { ok: false, error: `interview.questions[${index}].options must be a non-empty array for ${question.type} questions` };
    }
    if (question.type !== "single" && question.type !== "multi" && options) {
      return { ok: false, error: `interview.questions[${index}].options is only valid for single and multi questions` };
    }

    questions.push({
      ...question,
      id,
      type: question.type as SupervisorInterviewQuestion["type"],
      question: question.question.trim(),
      ...(options ? { options } : {}),
    });
  }

  return {
    ok: true,
    interview: {
      ...raw,
      ...(typeof raw.title === "string" ? { title: raw.title.trim() } : {}),
      ...(typeof raw.description === "string" ? { description: raw.description.trim() } : {}),
      questions,
    },
  };
}

function interviewOptionLabel(option: unknown): string {
  return typeof option === "string" ? option : (option as { label: string }).label;
}

function interviewExampleValue(question: SupervisorInterviewQuestion): unknown {
  if (question.type === "multi") {
    return question.options?.slice(0, 2).map(interviewOptionLabel) ?? [];
  }
  if (question.type === "single") {
    return question.options?.[0] !== undefined ? interviewOptionLabel(question.options[0]) : "option label";
  }
  if (question.type === "image") {
    return "image/file reference or description";
  }
  return "answer text";
}

function formatSupervisorInterviewRequest(interview: SupervisorInterviewRequest, message?: string): string {
  const lines: string[] = [];
  const title = interview.title?.trim();
  if (title) lines.push(`Interview: ${title}`);
  const description = interview.description?.trim();
  if (description) lines.push(description);
  const note = message?.trim();
  if (note) lines.push(`Child note: ${note}`);
  if (lines.length > 0) lines.push("");

  lines.push("Questions:");
  interview.questions.forEach((question, index) => {
    lines.push(`${index + 1}. [${question.id}] (${question.type}) ${question.question}`);
    if (typeof question.context === "string" && question.context.trim()) {
      lines.push(`   Context: ${question.context.trim()}`);
    }
    if (question.options?.length) {
      lines.push("   Options:");
      for (const option of question.options) {
        lines.push(`   - ${interviewOptionLabel(option)}`);
      }
    }
  });

  const responseExample = {
    responses: interview.questions
      .filter((question) => question.type !== "info")
      .map((question) => ({
        id: question.id,
        value: interviewExampleValue(question),
      })),
  };

  lines.push(
    "",
    "Supervisor reply instructions:",
    "Reply with plain JSON or a fenced ```json block using this stable shape. Use the question ids exactly. Info questions are context-only and do not need responses. For single questions, value is one option label. For multi questions, value is an array of option labels. For text/image questions, value is a string unless the question asks otherwise.",
    "",
    "```json",
    JSON.stringify(responseExample, null, 2),
    "```",
  );

  return lines.join("\n");
}

function validateSupervisorInterviewReply(value: unknown, interview: SupervisorInterviewRequest): SupervisorInterviewReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("reply JSON must be an object with a responses array");
  }

  const responsesInput = (value as Record<string, unknown>).responses;
  if (!Array.isArray(responsesInput)) {
    throw new Error("reply JSON must include a responses array");
  }

  const questionById = new Map(interview.questions
    .filter((question) => question.type !== "info")
    .map((question) => [question.id, question]));
  const seenIds = new Set<string>();
  const responses: SupervisorInterviewReply["responses"] = [];

  for (let index = 0; index < responsesInput.length; index++) {
    const response = responsesInput[index];
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new Error(`responses[${index}] must be an object`);
    }

    const raw = response as Record<string, unknown>;
    if (typeof raw.id !== "string" || raw.id.trim() === "") {
      throw new Error(`responses[${index}].id must be a non-empty string`);
    }
    const id = raw.id.trim();
    const question = questionById.get(id);
    if (!question) {
      throw new Error(`responses[${index}].id must match a non-info interview question id`);
    }
    if (seenIds.has(id)) {
      throw new Error(`responses[${index}].id is duplicated: ${id}`);
    }
    seenIds.add(id);
    if (!Object.hasOwn(raw, "value")) {
      throw new Error(`responses[${index}].value is required`);
    }

    const value = raw.value;
    if (question.type === "single") {
      if (typeof value !== "string") throw new Error(`responses[${index}].value must be a string for single questions`);
      const optionLabels = new Set(question.options?.map(interviewOptionLabel));
      if (!optionLabels.has(value.trim())) throw new Error(`responses[${index}].value must match one of the question options`);
      responses.push({ id, value: value.trim() });
      continue;
    }

    if (question.type === "multi") {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new Error(`responses[${index}].value must be an array of strings for multi questions`);
      }
      const optionLabels = new Set(question.options?.map(interviewOptionLabel));
      const selected = value.map((item) => item.trim());
      const invalid = selected.find((item) => !optionLabels.has(item));
      if (invalid) throw new Error(`responses[${index}].value contains an option that is not in the question options: ${invalid}`);
      responses.push({ id, value: selected });
      continue;
    }

    if (typeof value !== "string") {
      throw new Error(`responses[${index}].value must be a string for ${question.type} questions`);
    }
    responses.push({ id, value });
  }

  return { responses };
}

function parseStructuredSupervisorReply(text: string, interview: SupervisorInterviewRequest): { value?: SupervisorInterviewReply; error?: string } | undefined {
  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fencedMatch?.[1] ?? text).trim();
  if (!candidate.startsWith("{") && !candidate.startsWith("[")) {
    return undefined;
  }
  try {
    return { value: validateSupervisorInterviewReply(JSON.parse(candidate), interview) };
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}
function duplicateSessionNames(sessions: SessionInfo[]): Set<string> {
  return new Set(
    sessions
      .map(s => s.name?.toLowerCase())
      .filter((name): name is string => Boolean(name))
      .filter((name, index, names) => names.indexOf(name) !== index)
  );
}
function sessionIdPrefixes(sessions: SessionInfo[]): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (const session of sessions) {
    let longestSharedPrefix = 0;
    for (const other of sessions) {
      if (other.id === session.id) {
        continue;
      }
      let length = 0;
      while (length < session.id.length && session.id[length] === other.id[length]) {
        length += 1;
      }
      longestSharedPrefix = Math.max(longestSharedPrefix, length);
    }
    const minimumLength = Math.max(8, longestSharedPrefix + 1);
    const groupBoundary = session.id.indexOf("-", minimumLength);
    const length = groupBoundary === -1 ? minimumLength : groupBoundary;
    prefixes.set(session.id, session.id.slice(0, length));
  }
  return prefixes;
}
function parseSubagentIntercomPayload(payload: unknown): { to: string; message: string; requestId?: string } | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.to !== "string" || typeof record.message !== "string") {
    return null;
  }
  const requestId = typeof record.requestId === "string" ? record.requestId : undefined;
  return { to: record.to, message: record.message, ...(requestId ? { requestId } : {}) };
}
function parseOutboxRequestPayload(payload: unknown): { ok: true; request: IntercomOutboxRequestV1 } | { ok: false; requestId?: string; extensionId?: string; extensionName?: string; detail: string } {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, detail: "request must be an object" };
  }
  const record = payload as Record<string, unknown>;
  const requestId = typeof record.requestId === "string" && record.requestId.trim() ? record.requestId : undefined;
  const extensionId = typeof record.extensionId === "string" && record.extensionId.trim() ? record.extensionId.trim() : undefined;
  const extensionName = typeof record.extensionName === "string" && record.extensionName.trim() ? record.extensionName.trim() : undefined;
  if (record.version !== 1) {
    return { ok: false, requestId, extensionId, extensionName, detail: "version must be 1" };
  }
  if (!requestId) {
    return { ok: false, extensionId, extensionName, detail: "requestId is required" };
  }
  if (!extensionId) {
    return { ok: false, requestId, extensionName, detail: "extensionId is required" };
  }
  if (!extensionName) {
    return { ok: false, requestId, extensionId, detail: "extensionName is required" };
  }
  if (typeof record.to !== "string" || !record.to.trim()) {
    return { ok: false, requestId, extensionId, extensionName, detail: "to is required" };
  }
  if (typeof record.message !== "string" || !record.message.trim()) {
    return { ok: false, requestId, extensionId, extensionName, detail: "message is required" };
  }
  return {
    ok: true,
    request: {
      version: 1,
      requestId,
      extensionId,
      extensionName,
      to: record.to.trim(),
      message: record.message,
    },
  };
}
function resolveIntercomPresenceName(sessionName: string | undefined, sessionId: string): string {
  const trimmedName = sessionName?.trim();
  if (trimmedName) {
    return trimmedName;
  }
  const normalizedSessionId = sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
  return `${DEFAULT_UNNAMED_SESSION_ALIAS_PREFIX}-${normalizedSessionId.slice(0, 18)}`;
}
function buildPresenceIdentity(pi: ExtensionAPI, sessionId: string): { name: string; runtimeFallbackAlias: boolean } {
  const sessionName = pi.getSessionName();
  return {
    name: resolveIntercomPresenceName(sessionName, sessionId),
    runtimeFallbackAlias: !sessionName?.trim(),
  };
}
function resolveConfiguredIntercomSessionId(piSessionId: string, config: IntercomConfig): string {
  return process.env[STABLE_INTERCOM_SESSION_ID_ENV]?.trim() || config.stableId || piSessionId;
}
// The tmux pane id (e.g. "%212") the session was launched in. $TMUX_PANE is
// inherited at process start and immutable for the lifetime — moving the pane
// between windows keeps its id — so it is a stable join key a peer can use to
// live-resolve the current window via tmux. Absent outside tmux.
function currentTmuxPane(): string | undefined {
  const pane = process.env.TMUX_PANE?.trim();
  return pane ? pane : undefined;
}
function formatIntercomContactSnippet(sessionId: string, exposure: ToolExposure = "direct"): string {
  return `Use pi-intercom: ${intercomCallHint(exposure, `intercom({ action: "send", to: "${sessionId}", message: "..." })`)}`;
}

function formatSessionLabel(session: SessionInfo, duplicates: Set<string>, idPrefix = session.id.slice(0, 8)): string {
  if (!session.name) {
    return session.id;
  }
  return duplicates.has(session.name.toLowerCase())
    ? `${session.name} (${idPrefix})`
    : session.name;
}
function sessionDeliveryTarget(session: SessionInfo, sessions: SessionInfo[]): DeliveryTarget {
  return {
    id: session.id,
    label: formatSessionLabel(session, duplicateSessionNames(sessions), sessionIdPrefixes(sessions).get(session.id)),
  };
}
function formatHerdrLocation(session: SessionInfo): string {
  const location = session.herdrLocation;
  if (!location) return "";
  if (location.status === "not_hosted") return "not under Herdr";
  if (location.status === "unavailable") return `Herdr location unavailable: ${location.reason} (pane ${location.paneId})`;
  return `Herdr ${location.workspace.label} [${location.workspace.id}] / ${location.tab.label} [${location.tab.id}] / pane ${location.paneId}`;
}
function formatSessionListRow(session: SessionInfo, currentCwd: string, isSelf: boolean, idPrefix: string): string {
  const name = session.name || "Unnamed session";
  const tags = [isSelf ? "self" : session.cwd === currentCwd ? "same cwd" : undefined, session.status]
    .filter((tag): tag is string => Boolean(tag));
  const suffix = tags.length ? ` [${tags.join(", ")}]` : "";
  const pane = session.tmuxPane ? ` · tmux ${session.tmuxPane}` : "";
  const herdrLocation = formatHerdrLocation(session);
  const herdr = herdrLocation ? ` · ${herdrLocation}` : "";
  return `• ${name} (${idPrefix}) — ${session.cwd} (${session.model}${formatContextUsage(session)}${pane})${herdr}${suffix}`;
}
function previewText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}
function expandHomePath(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? joinPath(homedir(), path.slice(2)) : path;
}
function firstTextContent(result: { content?: Array<{ type: string; text?: string }> }): string {
  return result.content?.find((item) => item.type === "text" && typeof item.text === "string")?.text?.replace(/\*\*/g, "") ?? "";
}
function formatMessageTimestamp(timestamp: number | undefined): string | undefined {
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}
function formatInboundDeliveryMetadata(message: Message): string {
  const parts = [`id ${message.id}`];
  if (typeof message.senderSequence === "number") parts.push(`seq ${message.senderSequence}`);
  if (message.supersedes) parts.push(`supersedes ${message.supersedes}`);
  if (message.retryOf) parts.push(`retry of ${message.retryOf}`);
  if (message.lateReplyTo) parts.push(`late reply to ${message.lateReplyTo}`);
  if (message.noWake) parts.push("sent without waking you");
  const sentAt = formatMessageTimestamp(message.timestamp);
  if (sentAt) parts.push(`sent ${sentAt}`);
  const brokerDeliveredAt = formatMessageTimestamp(message.brokerDeliveredAt);
  if (brokerDeliveredAt) parts.push(`broker delivered ${brokerDeliveredAt}`);
  const receiverReceivedAt = formatMessageTimestamp(message.receiverReceivedAt);
  if (receiverReceivedAt) parts.push(`receiver received ${receiverReceivedAt}`);
  const injectedAt = formatMessageTimestamp(message.injectedAt);
  if (injectedAt) parts.push(`injected ${injectedAt}`);
  return parts.join(" · ");
}
function getNamePollMs(): number {
  const configured = process.env[NAME_POLL_MS_ENV];
  if (configured !== undefined) {
    const value = Number(configured);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return 1000;
}
export default function piIntercomExtension(pi: ExtensionAPI, piVersion = VERSION) {
  let client: IntercomClient | null = null;
  const wakeWithTriggerTurn = triggerTurnRunsPromptLifecycle(piVersion);
  const busyWaitsForBoundary = busyMessagesWaitForBoundary(piVersion);
  const config: IntercomConfig = loadConfig();
  let noWakeTimer: NodeJS.Timeout | null = null;
  let noWakeDueAt = 0;
  // Messages that already had their wake after a run ended in a provider error.
  const errorWokenIds = new Set<string>();
  const askTimeoutMs = getAskTimeoutMs();
  const localExtensions = new Map<string, {
    registration: IntercomExtensionRegistration;
    channel: IntercomExtensionChannel;
    owner?: IntercomExtensionOwner;
    state?: IntercomExtensionState;
  }>();
  let runtimeContext: ExtensionContext | null = null;
  let currentSessionId: string | null = null;
  let currentIntercomSessionId: string | null = null;
  let currentModel = "unknown";
  let sessionStartedAt: number | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let namePollTimer: NodeJS.Timeout | null = null;
  let lastPresenceName: string | null = null;
  let lastPresenceRuntimeFallbackAlias: boolean | null = null;
  const previousIntercomSessionId = process.env[INTERCOM_SESSION_ID_ENV];
  let reconnectPromise: Promise<IntercomClient> | null = null;
  let reconnectPromiseGeneration: number | null = null;
  let startupConnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;
  // Retrying a held session id cannot succeed until its holder exits, so background reconnects stop
  // until the next session start (/reload) or a successful manual connect.
  let sessionHeldBlocked = false;
  let shuttingDown = false;
  let disposed = true;
  let runtimeStarted = false;
  let runtimeGeneration = 0;
  let agentRunning = false;
  const heldInboundMessages: InboundMessageEntry[] = [];
  let heldInboundTimer: NodeJS.Timeout | null = null;
  function dropHeldInboundMessage(messageId: string, receipt: { status: MessageReceiptStatus; detail?: string }): boolean {
    const index = heldInboundMessages.findIndex((entry) => entry.message.id === messageId);
    if (index < 0) return false;
    heldInboundMessages.splice(index, 1);
    if (heldInboundMessages.length === 0) clearHeldInboundTimer();
    emitMessageReceipt(messageId, receipt.status, receipt.detail);
    return true;
  }
  function expireHeldInboundMessages(detail: string): void {
    for (const entry of heldInboundMessages.splice(0)) {
      emitMessageReceipt(entry.message.id, "expired", detail);
    }
    clearHeldInboundTimer();
  }
  const activeTools = new Map<string, string>();
  const replyTracker = new ReplyTracker();

  const seenInboundMessages = new Map<string, number>();
  const latestOutboundReceipts = new Map<string, { status: MessageReceiptStatus; timestamp: number; detail?: string }>();
  const outboxRequestIds = new Set<string>();
  const pendingOutboxRequests = new Map<string, PendingOutboxRequest>();
  function dismissIncomingAsk(messageId: string): void {
    replyTracker.dismissPendingAsk(messageId);
    dropHeldInboundMessage(messageId, { status: "acknowledged", detail: "answered before injection" });
  }
  function hasSeenInboundMessage(from: SessionInfo, message: Message, now = Date.now()): boolean {
    for (const [key, seenAt] of seenInboundMessages) {
      if (now - seenAt > INBOUND_MESSAGE_DEDUPE_RETENTION_MS) {
        seenInboundMessages.delete(key);
      }
    }
    const key = `${from.id}\0${message.id}`;
    if (seenInboundMessages.has(key)) {
      return true;
    }
    seenInboundMessages.set(key, now);
    while (seenInboundMessages.size > INBOUND_MESSAGE_DEDUPE_MAX) {
      const oldestKey = seenInboundMessages.keys().next().value;
      if (typeof oldestKey !== "string") break;
      seenInboundMessages.delete(oldestKey);
    }
    return false;
  }
  function emitMessageReceipt(messageId: string, status: MessageReceiptStatus, detail?: string): void {
    try {
      client?.sendMessageReceipt({
        messageId,
        status,
        timestamp: Date.now(),
        ...(detail ? { detail } : {}),
      });
    } catch {
      // Receipts are diagnostics; message handling should not fail when the sender disconnects.
    }
  }
  function handleMessageControl(control: MessageControl): void {
    replyTracker.dismissPendingAsk(control.messageId);
    const supersededDetail = control.supersededBy ? `superseded by ${control.supersededBy}` : undefined;
    if (dropHeldInboundMessage(control.messageId, control.action === "cancel"
      ? { status: "cancelled", detail: "dropped before injection" }
      : { status: "superseded", detail: supersededDetail })) return;
    if (control.action === "cancel") {
      emitMessageReceipt(control.messageId, "cancellation_requested", "message may already be injected or processed");
      return;
    }
    emitMessageReceipt(control.messageId, "superseded", supersededDetail);
  }
  function latestDeliveryState(messageId: string | null, fallback: string): string {
    if (!messageId) {
      return fallback;
    }
    const receipt = latestOutboundReceipts.get(messageId);
    return receipt ? receipt.status : fallback;
  }
  let replyWaiter: {
    from: string;
    replyTo: string;
    resolve: (message: Message) => void;
    reject: (error: Error) => void;
  } | null = null;
  function waitForReply(from: string, replyTo: string, signal?: AbortSignal, cancelOnAbort?: () => void, getDeliveryState: () => string = () => "unknown"): Promise<Message> {
    if (replyWaiter) {
      return Promise.reject(new Error("Already waiting for a reply"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Cancelled"));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const timeoutDescription = askTimeoutMs % 60000 === 0 ? `${askTimeoutMs / 60000} minutes` : `${askTimeoutMs}ms`;
        rejectReplyWaiter(new Error(`No reply from "${from}" for message ${replyTo} within ${timeoutDescription}. Last known delivery state: ${getDeliveryState()}. This waiter timeout is not cancellation; the delivered message may still be queued or actionable in the recipient session.`));
      }, askTimeoutMs);
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        if (replyWaiter?.replyTo === replyTo) {
          replyWaiter = null;
        }
      };
      const onAbort = () => {
        cancelOnAbort?.();
        cleanup();
        reject(new Error("Cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      replyWaiter = {
        from,
        replyTo,
        resolve: (message) => {
          cleanup();
          resolve(message);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
    });
  }
  function rejectReplyWaiter(error: Error): void {
    replyWaiter?.reject(error);
  }
  function clearReconnectTimer(): void {
    if (!reconnectTimer) {
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  function clearStartupConnectTimer(): void {
    if (!startupConnectTimer) {
      return;
    }
    clearTimeout(startupConnectTimer);
    startupConnectTimer = null;
  }
  function clearNamePollTimer(): void {
    if (!namePollTimer) {
      return;
    }
    clearInterval(namePollTimer);
    namePollTimer = null;
  }
  function getLiveContext(ctx: ExtensionContext | null = runtimeContext, generation = runtimeGeneration): ExtensionContext | null {
    if (disposed || shuttingDown || generation !== runtimeGeneration || !ctx) {
      return null;
    }
    try {
      if (currentSessionId && ctx.sessionManager.getSessionId() !== currentSessionId) {
        return null;
      }
      void ctx.hasUI;
      return ctx;
    } catch {
      // A context that throws while reading session/UI state is no longer usable.
      return null;
    }
  }
  function notifyIfLive(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", generation = runtimeGeneration): void {
    const liveContext = getLiveContext(ctx, generation);
    if (!liveContext?.hasUI) {
      return;
    }
    try {
      liveContext.ui.notify(message, level);
    } catch {
      // The UI can disappear during session shutdown/reload while async overlay work is settling.
    }
  }
  function notifyCommand(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", generation = runtimeGeneration): void {
    const liveContext = getLiveContext(ctx, generation);
    if (!liveContext) return;
    if (!liveContext.hasUI) {
      // Command handlers return void and print mode supplies a no-op UI. Keep
      // command output visible without injecting a synthetic Pi message.
      console.error(message);
      return;
    }
    notifyIfLive(liveContext, message, level, generation);
  }
  function getReconnectDelayMs(): number {
    const backoffMs = [1000, 2000, 5000, 10000, 30000];
    return backoffMs[Math.min(reconnectAttempt, backoffMs.length - 1)]!;
  }
  function currentStatus(): string {
    const activeToolName = activeTools.values().next().value;
    const lifecycleStatus = activeToolName ? `tool:${activeToolName}` : agentRunning ? "thinking" : "idle";
    return config.status ? `${lifecycleStatus} · ${config.status}` : lifecycleStatus;
  }
  function emitLocalExtensionEvent(namespace: string, event: IntercomExtensionEvent): void {
    try {
      localExtensions.get(namespace)?.registration.onEvent(event);
    } catch {
      // One local extension must not break intercom or other extension channels.
    }
  }
  function createExtensionChannel(namespace: string): IntercomExtensionChannel {
    // Stale handles (after unregister or re-registration) must not act on the namespace.
    const liveExtension = () => {
      const extension = localExtensions.get(namespace);
      return extension?.channel === channel ? extension : undefined;
    };
    const channel: IntercomExtensionChannel = {
      namespace,
      snapshot() {
        const extension = liveExtension();
        return {
          connected: Boolean(client?.isConnected()),
          supported: Boolean(client?.supportsFeature(EXTENSION_BUS_FEATURE)),
          ...(extension?.owner ? { owner: extension.owner } : {}),
          ...(extension?.state ? { state: extension.state } : {}),
        };
      },
      publish(payload, options = {}) {
        const extension = liveExtension();
        if (!extension) throw new Error(`Intercom extension channel is unregistered: ${namespace}`);
        const activeClient = client;
        if (!activeClient?.isConnected()) throw new Error("Intercom is not connected");
        const ownerOnly = options.ownerOnly ?? false;
        const ownerEpoch = ownerOnly ? extension.owner?.epoch : undefined;
        if (ownerOnly && !ownerEpoch) throw new Error(`No owner is available for ${namespace}`);
        activeClient.sendExtensionMessage({
          type: "extension_publish",
          namespace,
          audience: options.audience ?? "owner",
          ...(ownerOnly ? { ownerOnly: true, ownerEpoch } : {}),
          payload,
        });
      },
      commitState(payload, expectedRevision) {
        const extension = liveExtension();
        if (!extension) throw new Error(`Intercom extension channel is unregistered: ${namespace}`);
        const activeClient = client;
        if (!activeClient?.isConnected()) throw new Error("Intercom is not connected");
        const ownerEpoch = extension.owner?.epoch;
        if (!ownerEpoch || extension.owner?.sessionId !== activeClient.sessionId) {
          throw new Error(`Current session is not the owner of ${namespace}`);
        }
        activeClient.sendExtensionMessage({
          type: "extension_state_commit",
          namespace,
          ownerEpoch,
          expectedRevision: expectedRevision ?? extension.state?.revision ?? 0,
          payload,
        });
      },
      async listSessions() {
        const activeClient = client;
        if (!activeClient?.isConnected()) throw new Error("Intercom is not connected");
        return activeClient.listSessions();
      },
      unregister() {
        if (!liveExtension()) return;
        localExtensions.delete(namespace);
        const activeClient = client;
        // Offline or on an older broker there is nothing to withdraw: the
        // capability list is rebuilt from localExtensions on the next register.
        if (activeClient?.isConnected() && activeClient.supportsFeature(EXTENSION_BUS_FEATURE)) {
          activeClient.updateExtensionCapabilities(currentExtensionCapabilities());
        }
      },
    };
    return channel;
  }
  function currentExtensionCapabilities() {
    return [...localExtensions.values()].map(({ registration }) => ({
      namespace: registration.namespace,
      ownerEligible: registration.ownerEligible,
    }));
  }
  function registerLocalExtension(registration: IntercomExtensionRegistration): void {
    if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/.test(registration.namespace)) {
      throw new Error(`Invalid intercom extension namespace: ${registration.namespace}`);
    }
    if (localExtensions.has(registration.namespace)) {
      throw new Error(`Intercom extension namespace already registered: ${registration.namespace}`);
    }
    const channel = createExtensionChannel(registration.namespace);
    localExtensions.set(registration.namespace, { registration, channel });
    const activeClient = client;
    const connected = Boolean(activeClient?.isConnected());
    const supported = Boolean(activeClient?.supportsFeature(EXTENSION_BUS_FEATURE));
    // Write the capability update before exposing a connected channel. Socket
    // framing preserves this order if onReady publishes synchronously.
    if (activeClient && connected && supported) {
      activeClient.updateExtensionCapabilities(currentExtensionCapabilities());
    }
    registration.onReady(channel);
    if (connected) {
      emitLocalExtensionEvent(registration.namespace, { type: "connection", connected: true, supported });
    }
  }
  // Whether the last register frame listed any namespace: an unregister() during the handshake must still reach the broker.
  let registrationAdvertisedExtensions = false;
  function buildRegistration(): SessionRegistration {
    const liveContext = getLiveContext();
    if (!liveContext || !currentSessionId || sessionStartedAt === null) {
      throw new Error("Intercom runtime not initialized");
    }
    registrationAdvertisedExtensions = localExtensions.size > 0;

    const identity = buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId);
    const tmuxPane = currentTmuxPane();
    // Herdr TUI exports a launch-time pane alias whose visible id changes when
    // the pane moves, so registration also carries the stable Pi session file and
    // the broker resolves both against a fresh snapshot. The Herdr app's
    // herdr-core terminal address is stable across moves. Workspace and tab are
    // never registered.
    const herdrHost = currentHerdrHost();
    const herdrPaneId = herdrHost?.kind === "tui" ? herdrHost.paneId : undefined;
    const herdrTerminalId = herdrHost?.kind === "app" ? herdrHost.terminalId : undefined;
    const herdrSessionPath = herdrPaneId ? liveContext.sessionManager.getSessionFile() : undefined;
    return {
      ...identity,
      cwd: liveContext.cwd,
      model: currentModel,
      pid: process.pid,
      startedAt: sessionStartedAt,
      lastActivity: Date.now(),
      status: currentStatus(),
      ...(tmuxPane ? { tmuxPane } : {}),
      ...(herdrPaneId ? { herdrPaneId } : {}),
      ...(herdrTerminalId ? { herdrTerminalId } : {}),
      ...(herdrSessionPath ? { herdrSessionPath } : {}),
      // handleIncomingMessage confirms every message it accepts; one that lands mid-reload goes unconfirmed.
      acknowledgesReceipts: true,
      ...(localExtensions.size > 0
        ? {
            extensions: currentExtensionCapabilities(),
          }
        : {}),
    };
  }
  // Snapshot the live session's context-window usage for presence. getContextUsage()
  // (stock SDK) reports { tokens, contextWindow, percent }, with tokens/percent null
  // right after a compaction (before the next assistant response). We emit null in
  // that case to CLEAR a peer's stale value rather than freeze the old percentage.
  // Feature-detected so an older runtime without getContextUsage() just omits it.
  function currentContextUsage(): { contextPct?: number | null; contextTokens?: number | null; contextWindow?: number } {
    const usage = getLiveContext()?.getContextUsage?.();
    if (!usage) {
      return {};
    }
    const result: { contextPct?: number | null; contextTokens?: number | null; contextWindow?: number } = {
      contextPct: typeof usage.percent === "number" && Number.isFinite(usage.percent) ? Math.round(usage.percent) : null,
      contextTokens: typeof usage.tokens === "number" && Number.isFinite(usage.tokens) ? usage.tokens : null,
    };
    if (typeof usage.contextWindow === "number" && usage.contextWindow > 0) {
      result.contextWindow = usage.contextWindow;
    }
    return result;
  }

  function syncPresenceIdentity(sessionId: string): void {
    if (!client || !getLiveContext()) {
      return;
    }
    const identity = buildPresenceIdentity(pi, currentIntercomSessionId ?? sessionId);
    lastPresenceName = identity.name;
    lastPresenceRuntimeFallbackAlias = identity.runtimeFallbackAlias;
    client.updatePresence({ ...identity, status: currentStatus(), ...currentContextUsage() });
  }
  function startNamePoll(): void {
    clearNamePollTimer();
    const initialIdentity = currentSessionId ? buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId) : null;
    lastPresenceName = initialIdentity?.name ?? null;
    lastPresenceRuntimeFallbackAlias = initialIdentity?.runtimeFallbackAlias ?? null;
    namePollTimer = setInterval(() => {
      if (!currentSessionId || !getLiveContext()) {
        return;
      }
      const identity = buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId);
      if (identity.name !== lastPresenceName || identity.runtimeFallbackAlias !== lastPresenceRuntimeFallbackAlias) {
        syncPresenceIdentity(currentSessionId);
      }
    }, getNamePollMs());
    namePollTimer.unref?.();
  }
  function publishIntercomSessionId(sessionId: string): void {
    process.env[INTERCOM_SESSION_ID_ENV] = sessionId;
  }
  function restoreIntercomSessionId(): void {
    if (previousIntercomSessionId === undefined) {
      delete process.env[INTERCOM_SESSION_ID_ENV];
      return;
    }
    process.env[INTERCOM_SESSION_ID_ENV] = previousIntercomSessionId;
  }
  function syncPresenceStatus(): void {
    if (!client || !currentSessionId || !getLiveContext()) {
      return;
    }
    // context% rides the status heartbeat so peers see live usage at turn boundaries.
    client.updatePresence({ status: currentStatus(), ...currentContextUsage() });
  }
  function currentSessionTargetMatches(to: string, resolvedTo?: string | null, activeClient?: IntercomClient): boolean {
    const targets = new Set<string>();
    const addTarget = (target: string | undefined | null) => {
      const trimmed = target?.trim();
      if (trimmed) targets.add(trimmed.toLowerCase());
    };
    addTarget(currentSessionId);
    addTarget(currentIntercomSessionId);
    addTarget(activeClient?.sessionId);
    addTarget(pi.getSessionName());
    if (currentSessionId) addTarget(buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId).name);
    return Boolean(resolvedTo && activeClient?.sessionId && resolvedTo === activeClient.sessionId)
      || targets.has(to.trim().toLowerCase());
  }
  function buildOutboxResult(request: OutboxRequestTrace, status: IntercomOutboxResultStatus, options: {
    code?: IntercomOutboxResultCode;
    detail?: string;
    messageId?: string;
  } = {}): IntercomOutboxResultV1 {
    return {
      version: 1,
      requestId: request.requestId,
      status,
      ...(options.code ? { code: options.code } : {}),
      ...(request.extensionId ? { extensionId: request.extensionId } : {}),
      ...(request.extensionName ? { extensionName: request.extensionName } : {}),
      ...(options.messageId ? { messageId: options.messageId } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
    };
  }
  function emitOutboxResult(result: IntercomOutboxResultV1, request: OutboxRequestTrace): void {
    pi.appendEntry("intercom_outbox_result", {
      ...result,
      ...(request.to ? { to: request.to } : {}),
      ...(request.message ? { message: { text: request.message } } : {}),
      timestamp: Date.now(),
    });
    pi.events.emit(INTERCOM_OUTBOX_RESULT_EVENT, result);
  }
  function settleOutboxRequest(requestId: string, status: IntercomOutboxResultStatus, options: {
    code?: IntercomOutboxResultCode;
    detail?: string;
    messageId?: string;
  } = {}): boolean {
    const pending = pendingOutboxRequests.get(requestId);
    if (!pending) {
      return false;
    }
    pendingOutboxRequests.delete(requestId);
    emitOutboxResult(buildOutboxResult(pending.request, status, options), pending.request);
    return true;
  }
  function failPendingOutboxRequests(generation: number, code: IntercomOutboxResultCode, detail: string): void {
    for (const [requestId, pending] of [...pendingOutboxRequests]) {
      if (pending.generation === generation) {
        settleOutboxRequest(requestId, "failed", { code, detail });
      }
    }
  }
  function resolveOutboxTarget(sessions: SessionInfo[], currentId: string, to: string): { ok: true; target: OutboxTarget } | { ok: false; code: "target_not_found" | "target_ambiguous" | "self_target"; detail: string } {
    const byId = sessions.find((session) => session.id === to);
    const lowerName = to.toLowerCase();
    const byName = byId ? [] : sessions.filter((session) => session.name?.toLowerCase() === lowerName);
    const byPrefix = byId || byName.length > 0 ? [] : sessions.filter((session) => session.id.startsWith(to));
    const matches = byId ? [byId] : byName.length > 0 ? byName : byPrefix;
    if (matches.length === 0) {
      return { ok: false, code: "target_not_found", detail: `Session "${to}" is not currently connected.` };
    }
    if (matches.length > 1) {
      return { ok: false, code: "target_ambiguous", detail: `Multiple sessions match "${to}".` };
    }
    const target = matches[0]!;
    if (target.id === currentId) {
      return { ok: false, code: "self_target", detail: "Cannot message the current session." };
    }
    return { ok: true, target: { id: target.id, label: target.name || target.id } };
  }
  function handleOutboxRequest(payload: unknown): void {
    const parsed = parseOutboxRequestPayload(payload);
    if (parsed.ok === false) {
      if (parsed.requestId) {
        const trace: OutboxRequestTrace = {
          requestId: parsed.requestId,
          ...(parsed.extensionId ? { extensionId: parsed.extensionId } : {}),
          ...(parsed.extensionName ? { extensionName: parsed.extensionName } : {}),
        };
        emitOutboxResult(buildOutboxResult(trace, "rejected", { code: "invalid_request", detail: parsed.detail }), trace);
      }
      return;
    }

    const request = parsed.request;
    const trace: OutboxRequestTrace = {
      requestId: request.requestId,
      extensionId: request.extensionId,
      extensionName: request.extensionName,
      to: request.to,
      message: request.message,
    };
    if (outboxRequestIds.has(request.requestId)) {
      emitOutboxResult(buildOutboxResult(trace, "rejected", { code: "duplicate_request", detail: "requestId has already been used in this session runtime" }), trace);
      return;
    }
    outboxRequestIds.add(request.requestId);

    const outboxGeneration = runtimeGeneration;
    pendingOutboxRequests.set(request.requestId, { generation: outboxGeneration, request: trace });

    void (async () => {
      const liveContext = getLiveContext(runtimeContext, outboxGeneration);
      if (!liveContext) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: "Intercom session is not active" });
        return;
      }
      if (config.confirmSend && !liveContext.hasUI) {
        settleOutboxRequest(request.requestId, "blocked", { code: "confirmation_unavailable", detail: "confirmSend is enabled but no UI is available" });
        return;
      }

      let activeClient: IntercomClient;
      try {
        activeClient = await ensureConnected("background");
      } catch (error) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: getErrorMessage(error) });
        return;
      }
      if (!getLiveContext(liveContext, outboxGeneration)) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended before target resolution" });
        return;
      }

      let target: OutboxTarget;
      try {
        const currentClientSessionId = activeClient.sessionId;
        const sessions = await activeClient.listSessions();
        if (!currentClientSessionId) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: "Current session is not registered with intercom" });
          return;
        }
        const resolved = resolveOutboxTarget(sessions, currentClientSessionId, request.to);
        if (resolved.ok === false) {
          settleOutboxRequest(request.requestId, "blocked", { code: resolved.code, detail: resolved.detail });
          return;
        }
        target = resolved.target;
      } catch (error) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: getErrorMessage(error) });
        return;
      }
      if (!getLiveContext(liveContext, outboxGeneration)) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended before confirmation" });
        return;
      }

      if (config.confirmSend) {
        let confirmed = false;
        try {
          confirmed = await liveContext.ui.confirm(
            "Send extension message",
            `Allow ${request.extensionName} (${request.extensionId}) to send to "${target.label}":\n\n${request.message}`,
          );
        } catch (error) {
          settleOutboxRequest(request.requestId, "blocked", { code: "confirmation_unavailable", detail: getErrorMessage(error) });
          return;
        }
        if (!getLiveContext(liveContext, outboxGeneration)) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended during confirmation" });
          return;
        }
        if (!confirmed) {
          settleOutboxRequest(request.requestId, "rejected", { code: "user_cancelled", detail: "User cancelled the outbox request" });
          return;
        }
      }

      try {
        if (!getLiveContext(liveContext, outboxGeneration) || client !== activeClient || !activeClient.isConnected()) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended before delivery" });
          return;
        }
        const result = await activeClient.send(target.id, {
          messageId: request.requestId,
          text: request.message,
          provenance: {
            type: "extension_outbox",
            extensionId: request.extensionId,
            extensionName: request.extensionName,
            requestId: request.requestId,
          },
        });
        if (!getLiveContext(liveContext, outboxGeneration)) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended during delivery" });
          return;
        }
        if (!result.delivered) {
          settleOutboxRequest(request.requestId, "failed", { code: "delivery_failed", messageId: result.id, detail: result.reason ?? "Delivery failed" });
          return;
        }
        pi.appendEntry("intercom_sent", {
          to: target.label,
          message: { text: request.message },
          messageId: result.id,
          timestamp: Date.now(),
          extension: { id: request.extensionId, name: request.extensionName, requestId: request.requestId },
        });
        settleOutboxRequest(request.requestId, "sent", { messageId: result.id });
      } catch (error) {
        const live = getLiveContext(liveContext, outboxGeneration);
        settleOutboxRequest(request.requestId, "failed", {
          code: live ? "session_unavailable" : "session_ended",
          detail: getErrorMessage(error),
        });
      }
    })();
  }
  function shouldTriggerInboundMessage(entry: InboundMessageEntry, forceTrigger = false): boolean {
    if (forceTrigger) {
      return true;
    }
    if (entry.message.noWake) {
      return false;
    }
    if (config.inboundTrigger === "always") {
      return true;
    }
    if (config.inboundTrigger === "replies") {
      return Boolean(entry.message.replyTo);
    }
    return false;
  }
  function sendIncomingMessage(entry: InboundMessageEntry, delivery: "trigger" | "steer", generation = runtimeGeneration, forceTrigger = false): void {
    if (runtimeStarted && !getLiveContext(runtimeContext, generation)) {
      emitMessageReceipt(entry.message.id, "expired", "session context no longer active before injection");
      return;
    }
    const injectedMessage = { ...entry.message, injectedAt: Date.now() };
    const replyCommand = delivery === "steer" && entry.replyCommand && entry.message.expectsReply
      ? intercomCallHint(config.toolExposure, `intercom({ action: "reply", replyTo: ${JSON.stringify(entry.message.id)}, message: "..." })`)
      : entry.replyCommand;
    const deliveredEntry = { ...entry, message: injectedMessage, replyCommand };
    replyTracker.queueTurnContext({ from: entry.from, message: injectedMessage, receivedAt: Date.now() });
    const senderDisplay = injectedMessage.crossMachine
      ? `${relaySenderName(injectedMessage.crossMachine.origin)} · unverified cross-machine`
      : entry.from.name || entry.from.id.slice(0, 8);
    const replyInstruction = replyCommand
      ? `\n\nTo reply, use the intercom tool${config.toolExposure === "deferred" ? " from a codemode script" : ""}: ${replyCommand}`
      : "";
    const deliveryMetadata = formatInboundDeliveryMetadata(injectedMessage);
    const trigger = delivery === "trigger" && shouldTriggerInboundMessage(entry, forceTrigger);
    const triggerContext = trigger ? getLiveContext(runtimeContext, generation) : undefined;
    const startTurn = wakeWithTriggerTurn && triggerContext?.isIdle() === true;
    pi.sendMessage(
      {
        customType: "intercom_message",
        content: `**From ${senderDisplay}** (${entry.from.cwd})${replyInstruction}\n\n_${deliveryMetadata}_\n\n${entry.bodyText}`,
        display: true,
        details: deliveredEntry,
      },
      startTurn
        ? { triggerTurn: true }
        : trigger ? undefined
        // A busy session: not Pi's steering queue, which Esc clears. Pi appends the message at the next turn boundary,
        // or as the run ends, and agent_before_settle below gives the run one more turn to read it.
        : delivery === "steer" && busyWaitsForBoundary ? { triggerTurn: false }
        : { deliverAs: "steer" }
    );
    // Only a message that would have started a turn without noWake: inboundTrigger still applies.
    if (delivery === "trigger" && !trigger && entry.message.noWake && config.noWakeDelayMs !== undefined
      && shouldTriggerInboundMessage({ ...entry, message: { ...entry.message, noWake: false } }, forceTrigger)) {
      scheduleIdleWake(generation, config.noWakeDelayMs);
    }
    // Pi before 1.2.0 skips before_agent_start for sendMessage({ triggerTurn: true }) turns (pi#5581),
    // so wake an idle session there with a user prompt that runs the normal prompt lifecycle.
    if (!wakeWithTriggerTurn && triggerContext?.isIdle() && !isIdleWakePending(triggerContext.sessionManager)) {
      reserveIdleWake(triggerContext.sessionManager);
      pi.sendUserMessage("New intercom message above.", { deliverAs: "steer" });
    }
    emitMessageReceipt(injectedMessage.id, "injected");
  }
  function clearNoWakeTimer(): void {
    if (noWakeTimer) clearTimeout(noWakeTimer);
    noWakeTimer = null;
  }
  // A wake for an intercom message that an idle session holds unread, after delayMs, unless a turn has read it by then:
  // a noWake message (noWakeDelayMs), or one that a run ending in a provider error left. Messages that come meanwhile
  // share the one wake.
  function scheduleIdleWake(generation: number, delayMs: number): void {
    // One timer: a wake due sooner replaces a later one.
    if (noWakeTimer && noWakeDueAt <= Date.now() + delayMs) return;
    clearNoWakeTimer();
    noWakeDueAt = Date.now() + delayMs;
    noWakeTimer = setTimeout(() => {
      noWakeTimer = null;
      const ctx = getLiveContext(runtimeContext, generation);
      if (!ctx) return;
      // Busy without a run (compaction), or another wake on its way: look again later. A run start clears the timer.
      if (!ctx.isIdle() || isIdleWakePending(ctx.sessionManager)) {
        scheduleIdleWake(generation, delayMs);
        return;
      }
      let unread = false;
      try {
        unread = branchHasUnreadIntercomMessage(ctx.sessionManager.getBranch());
      } catch {
        // A replaced session: its messages went with it.
        return;
      }
      if (!unread) return;
      if (wakeWithTriggerTurn) {
        pi.sendMessage({ customType: "intercom_wake", content: "New intercom message above.", display: false }, { triggerTurn: true });
        return;
      }
      reserveIdleWake(ctx.sessionManager);
      pi.sendUserMessage("New intercom message above.", { deliverAs: "steer" });
    }, delayMs);
    noWakeTimer.unref();
  }
  /**
   * Whether the branch holds a recent unread noWake message that would have started a turn without noWake. An old one
   * (Esc or a busy run left it unread) does not start a turn hours later.
   */
  function hasUnreadNoWakeToWake(ctx: ExtensionContext): boolean {
    try {
      return unreadIntercomEntries(ctx.sessionManager.getBranch()).unread.some((entry) => {
        const delivered = deliveredEntryOf(entry);
        const injectedAt = delivered?.message.injectedAt;
        return delivered?.message.noWake === true && typeof injectedAt === "number" && Date.now() - injectedAt <= RESTART_WAKE_MAX_AGE_MS
          && shouldTriggerInboundMessage({ ...delivered, message: { ...delivered.message, noWake: false } });
      });
    } catch {
      // A replaced session: its messages went with it.
      return false;
    }
  }
  function sendIncomingBrokerMessage(entry: InboundMessageEntry, delivery: "trigger" | "steer", generation = runtimeGeneration): void {
    sendIncomingMessage(entry, delivery, generation);
  }
  function deliverIncomingBrokerMessage(entry: InboundMessageEntry, ctx: ExtensionContext, generation: number): void {
    const activeContext = getLiveContext(ctx, generation);
    if (!activeContext) return;
    if (!activeContext.isIdle()) {
      if (!activeContext.hasUI) {
        if (!isBusyAutoReplyAsk(entry.message)) {
          emitMessageReceipt(entry.message.id, "expired", BUSY_NON_INTERACTIVE_DETAIL);
          return;
        }
        const activeClient = client;
        if (activeClient?.isConnected()) {
          void (async () => {
            try {
              const result = await activeClient.send(entry.from.id, {
                text: "This agent is running in non-interactive mode and cannot respond to intercom messages while it is working. It will continue its current task and exit when done.",
                replyTo: entry.message.id,
              });
              if (result.delivered && getLiveContext(ctx, generation)) dismissIncomingAsk(entry.message.id);
            } catch {
              // Best-effort reply; keep the busy non-interactive session running either way.
            }
          })();
        }
        return;
      }
      sendIncomingBrokerMessage(entry, "steer", generation);
      return;
    }
    sendIncomingBrokerMessage(entry, "trigger", generation);
  }
  function flushHeldInboundMessages(ctx: ExtensionContext, generation: number): void {
    if (!getLiveContext(ctx, generation)) return;
    if (config.busyDelivery === "human-first" && ctx.hasUI) {
      if (ctx.isIdle() && !isIdleWakePending(ctx.sessionManager) && heldInboundMessages.length > 0) {
        deliverIncomingBrokerMessage(heldInboundMessages.shift()!, ctx, generation);
      }
      if (heldInboundMessages.length === 0) clearHeldInboundTimer();
      return;
    }
    while (heldInboundMessages.length > 0 && (ctx.isIdle() || agentRunning) && getLiveContext(ctx, generation)) {
      deliverIncomingBrokerMessage(heldInboundMessages.shift()!, ctx, generation);
    }
    if (heldInboundMessages.length === 0) clearHeldInboundTimer();
  }
  function clearHeldInboundTimer(): void {
    if (heldInboundTimer) clearInterval(heldInboundTimer);
    heldInboundTimer = null;
  }
  function holdIncomingBrokerMessage(entry: InboundMessageEntry, ctx: ExtensionContext, generation: number): void {
    heldInboundMessages.push(entry);
    emitMessageReceipt(entry.message.id, "queued", "held until delivery is safe");
    if (!heldInboundTimer) {
      heldInboundTimer = setInterval(() => flushHeldInboundMessages(ctx, generation), 100);
      heldInboundTimer.unref();
    }
  }
  function handleIncomingMessage(ctx: ExtensionContext, from: SessionInfo, message: Message): void {
    const messageGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, messageGeneration);
    if (!liveContext) {
      emitMessageReceipt(message.id, "expired", "session context no longer active on receipt");
      return;
    }
    const matchesReplyWaiter = replyWaiter !== null
      && ((from.name || from.id).toLowerCase() === replyWaiter.from.toLowerCase() || from.id === replyWaiter.from)
      && message.replyTo === replyWaiter.replyTo;
    const seenAt = seenInboundMessages.get(`${from.id}\0${message.id}`);
    const alreadyAccepted = seenAt !== undefined && Date.now() - seenAt <= INBOUND_MESSAGE_DEDUPE_RETENTION_MS;
    // Refuse before any proof receipt, so the sender hears "not delivered" instead of "delivered".
    // A duplicate of an accepted message stays a duplicate.
    if (!matchesReplyWaiter && !alreadyAccepted && !isBusyAutoReplyAsk(message) && !liveContext.hasUI && !liveContext.isIdle() && agentRunning) {
      emitMessageReceipt(message.id, "expired", BUSY_NON_INTERACTIVE_DETAIL);
      return;
    }
    const receiverReceivedAt = Date.now();
    if (hasSeenInboundMessage(from, message, receiverReceivedAt)) {
      emitMessageReceipt(message.id, "acknowledged", "duplicate message id suppressed");
      return;
    }
    const receivedMessage = { ...message, receiverReceivedAt };
    emitMessageReceipt(receivedMessage.id, "receiver_received");
    if (matchesReplyWaiter) {
      emitMessageReceipt(receivedMessage.id, "acknowledged", "matched reply waiter");
      replyWaiter!.resolve(receivedMessage);
      return;
    }
    const attachmentText = receivedMessage.content.attachments?.length
      ? formatAttachments(receivedMessage.content.attachments)
      : "";
    const bodyText = `${receivedMessage.content.text}${attachmentText}`;
    const replyCommand = config.replyHint && receivedMessage.crossMachine
      ? intercomCallHint(config.toolExposure, `intercom({ action: "send", to: ${JSON.stringify(relaySenderName(receivedMessage.crossMachine.origin))}, message: "..." })`)
      : config.replyHint && receivedMessage.expectsReply
        ? intercomCallHint(config.toolExposure, `intercom({ action: "reply", message: "..." })`)
        : undefined;
    replyTracker.recordIncomingMessage(from, receivedMessage, receiverReceivedAt);
    emitMessageReceipt(receivedMessage.id, "acknowledged", "accepted by receiver");
    const entry = { from, message: receivedMessage, replyCommand, bodyText };
    // Busy without an agent run cannot steer; manual compaction can discard an appended custom entry.
    if (heldInboundMessages.length > 0 || (!liveContext.isIdle() && (!agentRunning || (config.busyDelivery === "human-first" && liveContext.hasUI)))) {
      holdIncomingBrokerMessage(entry, liveContext, messageGeneration);
    } else {
      deliverIncomingBrokerMessage(entry, liveContext, messageGeneration);
    }
  }
  function attachClientHandlers(nextClient: IntercomClient): void {
    nextClient.onBrokerMessage((message: BrokerMessage) => {
      if (client !== nextClient) return;
      switch (message.type) {
        case "registered": {
          const supported = message.features?.includes(EXTENSION_BUS_FEATURE) ?? false;
          if (supported && (localExtensions.size > 0 || registrationAdvertisedExtensions)) {
            nextClient.updateExtensionCapabilities(currentExtensionCapabilities());
          }
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "connection", connected: true, supported });
          }
          break;
        }
        case "extension_owner": {
          const extension = localExtensions.get(message.namespace);
          if (!extension) break;
          extension.owner = message.ownerId && message.ownerEpoch
            ? { sessionId: message.ownerId, epoch: message.ownerEpoch }
            : undefined;
          emitLocalExtensionEvent(message.namespace, { type: "owner", ...(extension.owner ? { owner: extension.owner } : {}) });
          break;
        }
        case "extension_message": {
          const extension = localExtensions.get(message.namespace);
          if (!extension) break;
          emitLocalExtensionEvent(message.namespace, {
            type: "message",
            fromSessionId: message.fromSessionId,
            ...(message.ownerId && message.ownerEpoch
              ? { owner: { sessionId: message.ownerId, epoch: message.ownerEpoch } }
              : {}),
            payload: message.payload,
          });
          break;
        }
        case "extension_state": {
          const extension = localExtensions.get(message.namespace);
          if (!extension) break;
          extension.state = { revision: message.revision, payload: message.payload };
          emitLocalExtensionEvent(message.namespace, { type: "state", state: extension.state });
          break;
        }
        case "extension_state_result":
          emitLocalExtensionEvent(message.namespace, {
            type: "state_result",
            committed: message.committed,
            revision: message.revision,
            ...(message.reason ? { reason: message.reason } : {}),
          });
          break;
        case "message_receipt":
          latestOutboundReceipts.set(message.receipt.messageId, {
            status: message.receipt.status,
            timestamp: message.receipt.timestamp,
            ...(message.receipt.detail ? { detail: message.receipt.detail } : {}),
          });
          break;
        case "message_control":
          handleMessageControl(message.control);
          break;
        case "session_joined":
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "session_joined", session: message.session });
          }
          break;
        case "session_left":
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "session_left", sessionId: message.sessionId });
          }
          break;
        case "presence_update":
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "presence_update", session: message.session });
          }
          break;
      }
    });
    nextClient.on("message", (from, message) => {
      const liveContext = getLiveContext();
      if (client !== nextClient) {
        return;
      }
      if (!liveContext) {
        emitMessageReceipt(message.id, "expired", "session context no longer active on receipt");
        return;
      }
      handleIncomingMessage(liveContext, from, message);
    });
    nextClient.on("disconnected", (error: Error) => {
      if (client !== nextClient) {
        return;
      }
      rejectReplyWaiter(new Error(`Disconnected while waiting for reply: ${error.message}`, { cause: error }));
      markLocalExtensionsDisconnected();
      client = null;
      if (!shuttingDown && !disposed) {
        clearReconnectTimer();
        scheduleReconnect();
      }
    });
    nextClient.on("error", () => {
      // Keep broker/socket noise out of the TUI. Reconnect logic runs from the disconnect path.
    });
  }
  function markLocalExtensionsDisconnected(): void {
    for (const [namespace, extension] of localExtensions) {
      extension.owner = undefined;
      emitLocalExtensionEvent(namespace, { type: "connection", connected: false, supported: false });
      emitLocalExtensionEvent(namespace, { type: "owner" });
    }
  }
  function scheduleReconnect(): void {
    if (disposed || shuttingDown || sessionHeldBlocked || reconnectTimer || reconnectPromise || !getLiveContext()) {
      return;
    }
    const scheduledGeneration = runtimeGeneration;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (scheduledGeneration !== runtimeGeneration || !getLiveContext()) {
        return;
      }
      reconnectAttempt += 1;
      void ensureConnected("background").catch(() => {
        // ensureConnected("background") already queued the next retry.
      });
    }, getReconnectDelayMs());
  }
  function reportSessionHeld(ctx: ExtensionContext, generation: number, error: IntercomSessionHeldError): void {
    if (sessionHeldBlocked || !getLiveContext(ctx, generation)) return;
    sessionHeldBlocked = true;
    const message = `Intercom is offline: session id ${currentIntercomSessionId} is held by process ${error.holder.pid} in ${error.holder.cwd}. Close that session and run /reload, or give this session its own PI_INTERCOM_STABLE_ID.`;
    notifyIfLive(ctx, message, "warning", generation);
    pi.appendEntry("intercom_session_held", {
      sessionId: currentIntercomSessionId,
      holder: error.holder,
      error: error.message,
      timestamp: Date.now(),
    });
  }
  async function ensureConnected(reason: "startup" | "background" | "tool" | "overlay"): Promise<IntercomClient> {
    if (!config.enabled) {
      throw new Error("Intercom disabled");
    }
    if (disposed || shuttingDown) {
      throw new Error("Intercom shutting down");
    }
    if (client && client.isConnected()) {
      return client;
    }
    const contextAtStart = getLiveContext();
    const generationAtStart = runtimeGeneration;
    if (!contextAtStart || !currentSessionId || sessionStartedAt === null) {
      throw new Error("Intercom runtime not initialized");
    }
    clearReconnectTimer();
    if (reconnectPromise && reconnectPromiseGeneration === generationAtStart) {
      return reconnectPromise;
    }
    const nextReconnectPromise = (async () => {
      const nextClient = new IntercomClient();
      client = nextClient;
      attachClientHandlers(nextClient);
      let retryAfterFailure = false;
      try {
        await spawnBrokerIfNeeded(config.brokerCommand, config.brokerArgs);
        await nextClient.connect(buildRegistration(), currentIntercomSessionId ?? currentSessionId);
        if (!getLiveContext(contextAtStart, generationAtStart)) {
          await nextClient.disconnect();
          throw new Error("Intercom runtime no longer active");
        }
        client = nextClient;
        reconnectAttempt = 0;
        sessionHeldBlocked = false;
        return nextClient;
      } catch (error) {
        if (client === nextClient) {
          client = null;
        }
        if (error instanceof IntercomSessionHeldError) {
          reportSessionHeld(contextAtStart, generationAtStart, error);
        }
        retryAfterFailure = reason === "background";
        throw toError(error);
      } finally {
        if (reconnectPromise === nextReconnectPromise) {
          reconnectPromise = null;
          reconnectPromiseGeneration = null;
        }
        // scheduleReconnect() skips while reconnectPromise is set, so queue the retry only after clearing it.
        if (retryAfterFailure && getLiveContext(contextAtStart, generationAtStart)) {
          scheduleReconnect();
        }
      }
    })();
    reconnectPromise = nextReconnectPromise;
    reconnectPromiseGeneration = generationAtStart;
    return nextReconnectPromise;
  }
  async function resolveSessionTarget(activeClient: IntercomClient, nameOrId: string): Promise<DeliveryTarget | null> {
    const sessions = await activeClient.listSessions();
    const byId = sessions.find(s => s.id === nameOrId);
    if (byId) {
      return sessionDeliveryTarget(byId, sessions);
    }
    const lowerName = nameOrId.toLowerCase();
    const byName = sessions.filter(s => s.name?.toLowerCase() === lowerName);
    if (byName.length > 1) {
      const prefixes = sessionIdPrefixes(sessions);
      const ids = byName.map((session) => prefixes.get(session.id)!).join(", ");
      throw new Error(`Multiple sessions named "${nameOrId}" are connected. Address one by the id shown in parentheses by "list" (${ids}).`);
    }
    if (byName.length === 1) {
      return sessionDeliveryTarget(byName[0]!, sessions);
    }

    const byIdPrefix = sessions.filter(s => s.id.startsWith(nameOrId));
    if (byIdPrefix.length === 1) {
      return sessionDeliveryTarget(byIdPrefix[0]!, sessions);
    }
    if (byIdPrefix.length > 1) {
      throw new Error(`Multiple sessions match ID prefix "${nameOrId}". Use a longer session ID prefix.`);
    }
    return null;
  }
  /**
   * Sends to `firstTarget` and, only when that is the raw unresolved string and the broker answered
   * E_TARGET_NOT_FOUND for it, retries once with the unique connected session whose name starts with
   * it. Raw-first lets the broker queue for (send) or refuse (ask) an offline session addressed by its
   * exact name before a connected session whose name merely extends it can capture the message.
   * `attempt` must use a fresh message id per call. Throws when several connected names share the prefix.
   */
  async function sendWithNamePrefixFallback(activeClient: IntercomClient, target: PrefixTarget, attempt: (target: string) => Promise<SendResult>): Promise<PrefixSend> {
    const { rawTo, firstTarget, display } = target;
    const result = await attempt(firstTarget);
    if (result.delivered || firstTarget !== rawTo || result.code !== "E_TARGET_NOT_FOUND") {
      return { result, display, resolution: "" };
    }
    const sessions = await activeClient.listSessions();
    const lowerName = rawTo.toLowerCase();
    const byNamePrefix = sessions.filter(s => s.name?.toLowerCase().startsWith(lowerName) ?? false);
    if (byNamePrefix.length > 1) {
      const prefixes = sessionIdPrefixes(sessions);
      const candidates = byNamePrefix.map((session) => `"${session.name}" (${prefixes.get(session.id)!})`).join(", ");
      throw new Error(`Multiple session names start with "${rawTo}": ${candidates}. Use the full name or the id shown in parentheses by "list".`);
    }
    const match = byNamePrefix[0];
    if (!match || match.id === activeClient.sessionId) {
      return { result, display, resolution: "", noMatchText: describeNoSessionMatch(sessions, rawTo) };
    }
    return { result: await attempt(match.id), display: match.name!, resolution: ` ("${rawTo}" resolved to "${match.name}")` };
  }
  /** Blocking variant: each attempt registers its reply waiter before sending and releases it when refused, so a retry can register its own. */
  async function askWithNamePrefixFallback(activeClient: IntercomClient, target: PrefixTarget, payload: Omit<Parameters<IntercomClient["send"]>[1], "messageId" | "expectsReply">, wait: {
    signal: AbortSignal | undefined;
    onAttempt: (askId: string) => void;
    deliveryState: () => string;
  }): Promise<PrefixSend & { reply: Promise<Message> }> {
    let reply!: Promise<Message>;
    const sent = await sendWithNamePrefixFallback(activeClient, target, async (attemptTo) => {
      // The listSessions round trip before a retry can outlive an abort; never send an ask nobody can cancel.
      if (wait.signal?.aborted) {
        throw new Error("Cancelled");
      }
      const askId = randomUUID();
      wait.onAttempt(askId);
      reply = waitForReply(attemptTo, askId, wait.signal, () => activeClient.cancelAsk(askId), wait.deliveryState);
      reply.catch(() => undefined);
      const result = await activeClient.send(attemptTo, { ...payload, messageId: askId, expectsReply: true });
      if (!result.delivered) {
        rejectReplyWaiter(new Error(undeliveredText(attemptTo, result)));
        await reply.catch(() => undefined);
      }
      return result;
    });
    return { ...sent, reply };
  }
  function editDistance(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        row.push(Math.min(row[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + cost));
      }
      previous = row;
    }
    return previous[b.length]!;
  }
  function nearestSessionName(sessions: SessionInfo[], to: string): SessionInfo | null {
    const needle = to.toLowerCase();
    let best: SessionInfo | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const session of sessions) {
      if (!session.name) {
        continue;
      }
      const candidate = session.name.toLowerCase();
      const limit = Math.max(2, Math.floor(Math.max(candidate.length, needle.length) / 4));
      const distance = editDistance(candidate, needle);
      if (distance <= limit && distance < bestDistance) {
        best = session;
        bestDistance = distance;
      }
    }
    return best;
  }
  function describeNoSessionMatch(sessions: SessionInfo[], to: string): string {
    const nearest = nearestSessionName(sessions, to);
    if (nearest?.name) {
      const prefixes = sessionIdPrefixes(sessions);
      return `No connected session matches "${to}". Nearest name: "${nearest.name}" (${prefixes.get(nearest.id)!}). Run intercom list and address the session by its full name or the id shown in parentheses.`;
    }
    return `No connected session matches "${to}". Run intercom list for connected sessions.`;
  }
  async function resolveSupervisorTarget(activeClient: IntercomClient, metadata: ChildOrchestratorMetadata): Promise<string | null> {
    if (metadata.orchestratorSessionId) {
      const bySessionId = await resolveSessionTarget(activeClient, metadata.orchestratorSessionId);
      if (bySessionId) {
        return bySessionId.id;
      }
    }
    return (await resolveSessionTarget(activeClient, metadata.orchestratorTarget))?.id ?? null;
  }
  async function resolveCwdDeliveryTarget(activeClient: IntercomClient, options: {
    to?: string;
    cwd: string;
    openProjectPaneIfMissing?: boolean;
    focus?: boolean;
    signal?: AbortSignal;
  }): Promise<DeliveryTarget> {
    const sessions = await activeClient.listSessions();
    const currentSessionId = activeClient.sessionId;
    if (!currentSessionId) {
      throw new Error("Current session is not registered with intercom.");
    }
    const currentSession = sessions.find((session) => session.id === currentSessionId);
    if (!currentSession) {
      throw new Error("Current session is missing from intercom session list.");
    }

    const targetCwd = options.cwd && options.cwd !== "."
      ? resolvePath(currentSession.cwd, options.cwd)
      : currentSession.cwd;
    const existing = resolveTargetInCwd({
      sessions,
      currentSessionId,
      targetCwd,
      ...(options.to ? { to: options.to } : {}),
    });
    if (existing.kind === "found" && existing.session) {
      return sessionDeliveryTarget(existing.session, sessions);
    }
    if (!options.openProjectPaneIfMissing) {
      throw new Error(`${existing.reason ?? `No intercom session is connected in ${targetCwd}.`} If the user wants a long-lived peer there in its own Herdr pane, pass openProjectPaneIfMissing: true; otherwise tell the user no session is running there.`);
    }

    const beforeSessionIds = new Set(sessions.map((session) => session.id));
    const projectPane = await openProjectPane({ cwd: targetCwd, focus: options.focus, placement: config.herdr.projectPlacement, signal: options.signal });
    const session = await waitForProjectSession(activeClient, {
      projectRoot: projectPane.projectRoot,
      currentSessionId,
      beforeSessionIds,
      ...(options.to ? { to: options.to } : {}),
      signal: options.signal,
    });
    return { ...sessionDeliveryTarget(session, [...sessions, session]), projectPane };
  }
  /** Shared by send, handover, and /handover. Never throws; failures are returned as error results. */
  async function deliverMessage(
    connectedClient: IntercomClient,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
    request: DeliveryRequest,
    onUpdate?: (result: IntercomToolResult) => void,
  ): Promise<IntercomToolResult> {
    const { to, cwd, openProjectPaneIfMissing, focus, message, attachments, replyTo, supersedes, retryOf, noWake } = request;
    try {
      const crossMachineTarget = Boolean(to?.includes("@"));
      const crossMachineRestriction = explicitCrossMachineSendRestriction({
        to, cwd, openProjectPaneIfMissing, attachments, replyTo, supersedes, retryOf, noWake,
      });
      if (crossMachineRestriction) {
        return {
          content: [{ type: "text", text: crossMachineRestriction }],
          details: { error: true, crossMachine: false },
        };
      }
      if (crossMachineTarget) {
        try {
          parseCrossMachineTarget(to!);
        } catch (error) {
          return {
            content: [{ type: "text", text: getErrorMessage(error) }],
            details: { error: true, crossMachine: false },
          };
        }
      }
      if (openProjectPaneIfMissing && !cwd) {
        return {
          content: [{ type: "text", text: "openProjectPaneIfMissing requires a target cwd." }],
          details: { error: true },
        };
      }
      const confirmSend = !replyTo && config.confirmSend && ctx.hasUI;
      const attachmentText = attachments?.length ? formatAttachments(attachments) : "";
      if (confirmSend && cwd && openProjectPaneIfMissing) {
        const confirmed = await ctx.ui.confirm(
          "Send message",
          `Send to "${to ?? cwd}":\n\n${message}${attachmentText}`,
        );
        if (!confirmed) {
          return {
            content: [{ type: "text", text: "Message cancelled by user" }],
            details: {},
          };
        }
      }
      if (confirmSend && crossMachineTarget) {
        const confirmed = await ctx.ui.confirm("Send message", `Send to "${to}":\n\n${message}`);
        if (!confirmed) {
          return {
            content: [{ type: "text", text: "Message cancelled by user" }],
            details: {},
          };
        }
      }
      if (crossMachineTarget) {
        if (request.handover && signal?.aborted) {
          return { content: [{ type: "text", text: "Handover was cancelled before delivery." }], details: { error: true } };
        }
        const identity = buildPresenceIdentity(pi, connectedClient.sessionId ?? ctx.sessionManager.getSessionId());
        try {
          const remote = await sendCrossMachine(to!, message, {
            name: identity.name,
            sessionId: connectedClient.sessionId ?? ctx.sessionManager.getSessionId(),
            machine: config.crossMachine.machineName,
          }, {
            remoteCommand: config.crossMachine.remoteCommand,
          });
          const remoteTarget = relaySenderName({ name: remote.agent.name, machine: remote.machine.label });
          pi.appendEntry("intercom_sent", {
            to: remoteTarget,
            message: { text: message },
            timestamp: Date.now(),
            crossMachine: true,
          });
          return {
            content: [{ type: "text", text: `Message sent to ${remoteTarget} over SSH (origin identity is SSH-asserted)` }],
            details: { delivered: true, crossMachine: true, machine: remote.machine.label, target: remote.agent.name, trust: "ssh-asserted" },
          };
        } catch (remoteError) {
          return {
            content: [{ type: "text", text: `Explicit cross-machine message to "${to}" was not delivered: ${getErrorMessage(remoteError)}` }],
            details: { error: true, crossMachine: false },
          };
        }
      }
      const pinnedAttachments = pinFileAttachments(attachments);
      const target: DeliveryTarget = cwd
        ? await resolveCwdDeliveryTarget(connectedClient, { to, cwd, openProjectPaneIfMissing, focus, signal })
        : (await resolveSessionTarget(connectedClient, to!)) ?? { id: to!, label: to! };
      const sendTo = target.id;
      const targetDisplay = target.label;
      onUpdate?.({ content: [{ type: "text", text: `Recipient: ${targetDisplay}` }], details: { recipientLabel: targetDisplay } });
      if (sendTo === connectedClient.sessionId) {
        return {
          content: [{ type: "text", text: "Cannot message the current session" }],
          details: { error: true },
        };
      }
      const activeReplyMismatch = replyTo ? null : replyTracker.findActiveReplyTargetMismatch(sendTo);
      if (activeReplyMismatch) {
        const senderLabel = activeReplyMismatch.from.name || activeReplyMismatch.from.id;
        return {
          content: [{ type: "text", text: `This turn is responding to an intercom ask from "${senderLabel}". Use ${intercomCallHint(config.toolExposure, `intercom({ action: "reply", message: "..." })`)} or set replyTo: "${activeReplyMismatch.message.id}". Refusing non-reply send to "${targetDisplay}" to avoid a misdirected reply.` }],
          details: { error: true, replyTo: activeReplyMismatch.message.id },
        };
      }
      const inferredAsk = replyTo || request.handover ? null : replyTracker.findUniquePendingAskFrom(sendTo);
      const effectiveReplyTo = replyTo ?? inferredAsk?.message.id;
      if (confirmSend && !(cwd && openProjectPaneIfMissing)) {
        const confirmed = await ctx.ui.confirm(
          "Send message",
          `Send to "${targetDisplay}":\n\n${message}${attachmentText}`,
        );
        if (!confirmed) {
          return {
            content: [{ type: "text", text: "Message cancelled by user" }],
            details: { recipientLabel: targetDisplay },
          };
        }
      }
      if (request.handover && signal?.aborted) {
        return { content: [{ type: "text", text: "Handover was cancelled before delivery." }], details: { error: true } };
      }
      const { result, display, resolution, noMatchText } = await sendWithNamePrefixFallback(connectedClient, { rawTo: cwd ? "" : to!, firstTarget: sendTo, display: targetDisplay }, (attemptTo) => connectedClient.send(attemptTo, {
        text: message,
        attachments: pinnedAttachments,
        replyTo: effectiveReplyTo,
        supersedes,
        retryOf,
        // A reply, explicit or inferred, answers a waiting asker, so it always wakes.
        ...(noWake && !effectiveReplyTo ? { noWake: true } : {}),
      }));
      if (!result.delivered) {
        if (effectiveReplyTo && isClosedAskReply(result)) {
          dismissIncomingAsk(effectiveReplyTo);
          return {
            content: [{ type: "text", text: closedAskText(display, to ?? target.id, config.toolExposure) }],
            details: { ...deliveryDetails(result), error: true },
          };
        }
        return {
          content: [{ type: "text", text: noMatchText ?? `${undeliveredText(display, result)}${resolution}` }],
          details: { ...deliveryDetails(result), recipientLabel: display, ...(noMatchText ? { error: true } : {}) },
        };
      }
      pi.appendEntry("intercom_sent", {
        to: display,
        message: { text: message, attachments, replyTo: effectiveReplyTo, supersedes, retryOf },
        messageId: result.id,
        timestamp: Date.now(),
      });
      if (effectiveReplyTo) {
        dismissIncomingAsk(effectiveReplyTo);
      }
      return {
        content: [{
          type: "text",
          text: result.delivery === "queued"
            ? queuedText(display, inferredAsk ? "reply (inferred from pending ask)" : "message")
            : target.projectPane
              ? `Opened Herdr project pane ${target.projectPane.paneId} for ${target.projectPane.projectRoot} and sent message to ${targetDisplay}`
              : `${inferredAsk ? `Reply sent to ${targetDisplay} (inferred from pending ask)` : `Message sent to ${display}${resolution}`}${result.demoted ? `. ${LATE_REPLY_NOTE}` : ""}`,
        }],
        details: {
          ...deliveryDetails(result),
          recipientLabel: display,
          ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
          ...(target.projectPane ? { openedProjectPane: true, paneId: target.projectPane.paneId, projectRoot: target.projectPane.projectRoot } : {}),
        },
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Failed to send: ${getErrorMessage(error)}` }],
        details: { error: true },
      };
    }
  }
  async function buildHandoverText(
    connectedClient: IntercomClient,
    ctx: ExtensionContext,
    options: { goal?: string; crossMachine: boolean },
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const [body, git] = await Promise.all([
      generateHandoverBody(ctx, options.goal, signal),
      readGitState(ctx.cwd),
    ]);
    if (signal?.aborted) {
      throw new Error("Handover generation was aborted.");
    }
    const sessionId = connectedClient.sessionId ?? ctx.sessionManager.getSessionId();
    return formatHandoverMessage({
      senderName: pi.getSessionName()?.trim() || sessionId.slice(0, 8),
      senderCwd: ctx.cwd,
      sessionFile: options.crossMachine ? undefined : ctx.sessionManager.getSessionFile(),
      git,
      body,
    });
  }
  function deliverLocalSubagentRelayMessage(sender: "subagent-control" | "subagent-result", status: string, messageText: string): void {
    const liveContext = getLiveContext();
    const now = Date.now();
    sendIncomingMessage({
      from: {
        id: sender,
        name: sender,
        cwd: liveContext?.cwd ?? "",
        model: sender,
        pid: process.pid,
        startedAt: now,
        lastActivity: now,
        status,
      },
      message: {
        id: randomUUID(),
        timestamp: now,
        content: { text: messageText },
      },
      bodyText: messageText,
    }, "trigger", runtimeGeneration, true);
  }
  function recordSubagentDeliveryError(entryType: string, to: string, message: string, error: unknown): void {
    pi.appendEntry(entryType, {
      to,
      message,
      error: getErrorMessage(error),
      timestamp: Date.now(),
    });
  }
  function startSessionRuntime(ctx: ExtensionContext): void {
    const previousClient = client;
    failPendingOutboxRequests(runtimeGeneration, "session_ended", "Session replaced");
    shuttingDown = false;
    disposed = false;
    runtimeStarted = true;
    runtimeGeneration += 1;
    outboxRequestIds.clear();
    reconnectAttempt = 0;
    sessionHeldBlocked = false;
    clearReconnectTimer();
    clearStartupConnectTimer();
    clearNamePollTimer();
    rejectReplyWaiter(new Error("Session replaced"));
    replyTracker.reset();
    // A timer of the replaced session would block the next one and then find no live context.
    clearNoWakeTimer();
    errorWokenIds.clear();
    if (previousClient) {
      client = null;
      void previousClient.disconnect().catch(() => undefined);
    }
    runtimeContext = ctx;
    currentSessionId = ctx.sessionManager.getSessionId();
    let claimedIntercomSessionId: string | undefined;
    const identityRequest: IntercomSessionIdentityRequestV1 = {
      version: 1,
      claim: (stableId) => {
        claimedIntercomSessionId ??= (typeof stableId === "string" && stableId.trim()) || undefined;
      },
    };
    pi.events.emit(INTERCOM_SESSION_IDENTITY_EVENT, identityRequest);
    currentIntercomSessionId = claimedIntercomSessionId ?? resolveConfiguredIntercomSessionId(currentSessionId, config);
    publishIntercomSessionId(currentIntercomSessionId);
    currentModel = ctx.model?.id ?? "unknown";
    sessionStartedAt = Date.now();
    const initialPresenceIdentity = buildPresenceIdentity(pi, currentIntercomSessionId);
    lastPresenceName = initialPresenceIdentity.name;
    lastPresenceRuntimeFallbackAlias = initialPresenceIdentity.runtimeFallbackAlias;
    agentRunning = false;
    expireHeldInboundMessages("session replaced before injection");
    activeTools.clear();
    startNamePoll();
    const startupGeneration = runtimeGeneration;
    startupConnectTimer = setTimeout(() => {
      startupConnectTimer = null;
      if (!getLiveContext(ctx, startupGeneration)) {
        return;
      }
      void ensureConnected("startup").catch(() => {
        if (!getLiveContext(ctx, startupGeneration)) {
          return;
        }
        scheduleReconnect();
      });
    }, 0);
  }
  function emitResultDelivery(requestId: string | undefined, delivered: boolean, error?: unknown): void {
    if (!requestId) return;
    pi.events.emit(SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT, {
      requestId,
      delivered,
      ...(error ? { error: getErrorMessage(error) } : {}),
    });
  }
  function relaySubagentIntercomPayload(payload: unknown, options: {
    sender: "subagent-control" | "subagent-result";
    status: string;
    errorEntryType: string;
    acknowledge?: boolean;
  }): void {
    const parsed = parseSubagentIntercomPayload(payload);
    if (!parsed) return;

    const relayGeneration = runtimeGeneration;
    void (async () => {
      const relayStillLive = () => !runtimeStarted || Boolean(getLiveContext(runtimeContext, relayGeneration));
      if (!relayStillLive()) {
        return;
      }
      if (currentSessionTargetMatches(parsed.to)) {
        deliverLocalSubagentRelayMessage(options.sender, options.status, parsed.message);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, true);
        return;
      }

      let activeClient: IntercomClient;
      let target: string;
      try {
        activeClient = await ensureConnected("background");
        target = (await resolveSessionTarget(activeClient, parsed.to))?.id ?? parsed.to;
      } catch (error) {
        if (!relayStillLive()) return;
        recordSubagentDeliveryError(options.errorEntryType, parsed.to, parsed.message, error);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, false, error);
        return;
      }

      if (!relayStillLive()) {
        return;
      }
      if (currentSessionTargetMatches(parsed.to, target, activeClient)) {
        deliverLocalSubagentRelayMessage(options.sender, options.status, parsed.message);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, true);
        return;
      }

      try {
        const { result } = await sendWithNamePrefixFallback(activeClient, { rawTo: parsed.to, firstTarget: target, display: parsed.to }, (attemptTo) => activeClient.send(attemptTo, { text: parsed.message }));
        if (!relayStillLive()) return;
        if (!result.delivered) {
          const error = new Error(result.reason ?? "Session may not exist or has disconnected.");
          recordSubagentDeliveryError(options.errorEntryType, parsed.to, parsed.message, error);
          if (options.acknowledge) emitResultDelivery(parsed.requestId, false, error);
          return;
        }
        if (options.acknowledge) emitResultDelivery(parsed.requestId, true);
      } catch (error) {
        if (!relayStillLive()) return;
        recordSubagentDeliveryError(options.errorEntryType, parsed.to, parsed.message, error);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, false, error);
      }
    })();
  }
  const unsubscribeExtensionRegister = pi.events.on(INTERCOM_EXTENSION_REGISTER_EVENT, (payload) => {
    if (!payload || typeof payload !== "object") return;
    const registration = payload as Partial<IntercomExtensionRegistration>;
    if (
      typeof registration.namespace !== "string"
      || typeof registration.ownerEligible !== "boolean"
      || typeof registration.onEvent !== "function"
      || typeof registration.onReady !== "function"
    ) {
      return;
    }
    registerLocalExtension(registration as IntercomExtensionRegistration);
  });
  pi.events.emit(INTERCOM_EXTENSION_REGISTRY_READY_EVENT, { version: 1 });
  const unsubscribeSubagentControlIntercom = pi.events.on(SUBAGENT_CONTROL_INTERCOM_EVENT, (payload) => {
    relaySubagentIntercomPayload(payload, {
      sender: "subagent-control",
      status: "needs_attention",
      errorEntryType: "intercom_control_error",
    });
  });
  const unsubscribeSubagentResultIntercom = pi.events.on(SUBAGENT_RESULT_INTERCOM_EVENT, (payload) => {
    relaySubagentIntercomPayload(payload, {
      sender: "subagent-result",
      status: "result",
      errorEntryType: "intercom_result_error",
      acknowledge: true,
    });
  });
  const unsubscribeOutboxRequest = pi.events.on(INTERCOM_OUTBOX_REQUEST_EVENT, handleOutboxRequest);
  pi.on("session_start", (event, ctx) => {
    if (!config.enabled) {
      return;
    }
    startSessionRuntime(ctx);
    // A reload or a restart drops the timer of a noWake message that is still unread. A session that the user opens
    // with /resume, /new or a fork does not start a turn by itself.
    if ((event.reason === "reload" || event.reason === "startup") && config.noWakeDelayMs !== undefined && hasUnreadNoWakeToWake(ctx)) {
      scheduleIdleWake(runtimeGeneration, config.noWakeDelayMs);
    }
  });
  
  pi.on("session_shutdown", async () => {
    unsubscribeExtensionRegister();
    unsubscribeSubagentControlIntercom();
    unsubscribeSubagentResultIntercom();
    unsubscribeOutboxRequest();
    shuttingDown = true;
    disposed = true;
    failPendingOutboxRequests(runtimeGeneration, "session_ended", "Session shutting down");
    runtimeGeneration += 1;
    clearStartupConnectTimer();
    clearReconnectTimer();
    clearNamePollTimer();
    restoreIntercomSessionId();
    rejectReplyWaiter(new Error("Session shutting down"));
    replyTracker.reset();
    clearNoWakeTimer();
    agentRunning = false;
    expireHeldInboundMessages("session shut down before injection");
    activeTools.clear();
    if (client) {
      await client.disconnect();
      client = null;
    }
    runtimeContext = null;
    currentSessionId = null;
    currentIntercomSessionId = null;
    sessionStartedAt = null;
  });
  pi.on("turn_end", (event, ctx) => {
    if (!getLiveContext(ctx)) {
      return;
    }
    replyTracker.endTurn();
    // Aborted/error turns cannot consume a steer; leave their peers for the idle trigger.
    if (config.busyDelivery === "human-first" && ctx.hasUI && event.message.role === "assistant"
      && event.message.stopReason !== "aborted" && event.message.stopReason !== "error"
      && heldInboundMessages.length > 0 && agentRunning
      && !ctx.isIdle() && !ctx.hasPendingMessages() && getLiveContext(ctx)) {
      sendIncomingBrokerMessage(heldInboundMessages.shift()!, "steer", runtimeGeneration);
      if (heldInboundMessages.length === 0) clearHeldInboundTimer();
    }
  });
  // A message Pi appended as a busy run ended (busyWaitsForBoundary) would otherwise wait for the next prompt. Pi skips
  // this boundary after Esc; after a provider error the message waits for the next turn instead of a retry here.
  pi.on("agent_before_settle", (event) => {
    if (!busyWaitsForBoundary || event.outcome !== "completed" || !getLiveContext()) return undefined;
    return event.context.canContinue && hasUnreadIntercomMessage(event.context) ? { continue: true } : undefined;
  });
  // agent_before_settle does not continue a run that ended in a provider error, so a message that Pi appended as it
  // ended (busyWaitsForBoundary) waits unread. Wake the idle session once for each such message, so a provider that
  // keeps failing cannot cause a loop.
  pi.on("agent_settled", (event, ctx) => {
    // Esc, also during Pi's retry wait, gives control to the user (agent_settled.aborted, Pi 1.1.0 and later).
    if (!busyWaitsForBoundary || (event as { aborted?: boolean }).aborted === true || !getLiveContext(ctx)) return;
    let found: ReturnType<typeof unreadIntercomEntries>;
    try {
      found = unreadIntercomEntries(ctx.sessionManager.getBranch());
    } catch {
      // A replaced session: its messages went with it.
      return;
    }
    if (found.lastStopReason !== "error") return;
    const fresh = found.unread.map((entry) => deliveredEntryOf(entry)?.message.id).filter((id): id is string => id !== undefined && !errorWokenIds.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) errorWokenIds.add(id);
    scheduleIdleWake(runtimeGeneration, PROVIDER_ERROR_WAKE_DELAY_MS);
  });
  pi.on("agent_start", (_event, ctx) => {
    if (!getLiveContext(ctx)) {
      return;
    }
    // This turn reads every message that came without waking the session.
    clearNoWakeTimer();
    releaseIdleWake(ctx.sessionManager);
    agentRunning = true;
    if (runtimeContext) flushHeldInboundMessages(runtimeContext, runtimeGeneration);
    activeTools.clear();
    syncPresenceStatus();
  });
  pi.on("tool_execution_start", (event) => {
    if (!getLiveContext()) {
      return;
    }
    activeTools.set(event.toolCallId, event.toolName);
    syncPresenceStatus();
  });
  pi.on("tool_execution_end", (event) => {
    if (!getLiveContext()) {
      return;
    }
    activeTools.delete(event.toolCallId);
    syncPresenceStatus();
  });
  pi.on("agent_end", () => {
    if (!getLiveContext()) {
      return;
    }
    agentRunning = false;
    activeTools.clear();
    syncPresenceStatus();
  });
  pi.on("turn_start", (_event, ctx) => {
    let sessionId: string;
    try {
      sessionId = ctx.sessionManager.getSessionId();
    } catch {
      return;
    }
    if (!currentSessionId || sessionId !== currentSessionId) {
      if (!config.enabled) {
        return;
      }
      startSessionRuntime(ctx);
      replyTracker.beginTurn();
      return;
    }
    if (!getLiveContext(ctx)) {
      return;
    }
    syncPresenceIdentity(sessionId);
    replyTracker.beginTurn();
  });
  pi.on("model_select", (event, ctx) => {
    if (!getLiveContext(ctx)) {
      return;
    }
    currentModel = event.model.id;
    if (client) {
      client.updatePresence({
        ...buildPresenceIdentity(pi, currentIntercomSessionId ?? ctx.sessionManager.getSessionId()),
        model: event.model.id,
        status: currentStatus(),
      });
    }
  });

  // Key by the outer CustomMessage, which the host reuses across child rebuilds.
  const inlineMessageExpansion = new WeakMap<object, { globalExpanded: boolean; expanded: boolean }>();
  pi.registerMessageRenderer("intercom_message", (message, options, theme) => {
    const details = message.details as { from: SessionInfo; message: Message; replyCommand?: string; bodyText?: string } | undefined;
    if (!details) return undefined;
    let expansionState = inlineMessageExpansion.get(message);
    if (!expansionState) {
      expansionState = { globalExpanded: options.expanded, expanded: options.expanded };
      inlineMessageExpansion.set(message, expansionState);
    } else if (expansionState.globalExpanded !== options.expanded) {
      // Reset in the callback, even when two global changes occur before render.
      expansionState.globalExpanded = options.expanded;
      expansionState.expanded = options.expanded;
    }
    return new InlineMessageComponent(details.from, details.message, theme, details.replyCommand, details.bodyText, !options.expanded, expansionState);
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "intercom" && event.toolName !== "contact_supervisor") {
      return;
    }
    if (!event.details || typeof event.details !== "object") {
      return;
    }

    const details = event.details as { error?: unknown; delivered?: unknown };
    if (details.error === true || details.delivered === false) {
      return { isError: true };
    }
  });

  const childOrchestratorMetadata = readChildOrchestratorMetadata();
  const nativeSupervisorChannelAvailable = Boolean(process.env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV]?.trim());
  if (childOrchestratorMetadata && !nativeSupervisorChannelAvailable) {
    pi.registerTool(defineTool({
      name: "contact_supervisor",
      label: "Contact Supervisor",
      description: "Subagent-only tool for contacting the supervisor agent that delegated this task. Use need_decision when blocked, uncertain, needing approval, or facing a product/API/scope decision before continuing; this waits for the supervisor's reply. Use interview_request when multiple structured questions need supervisor answers; this also waits for a reply. Use progress_update only for meaningful progress or unexpected discoveries that change the plan; this does not wait for a reply. Do not use for routine completion handoffs.",
      promptSnippet: "Subagent-only: contact the supervisor for decisions, structured interviews, or meaningful plan-changing updates. Do not use for routine completion handoffs.",
      promptGuidelines: [
        "Use contact_supervisor with reason='need_decision' when a subagent is blocked, uncertain, needs approval, or faces a product/API/scope decision before continuing.",
        "Use contact_supervisor with reason='interview_request' when the child needs multiple structured answers from the supervisor in one blocking exchange.",
        "Use contact_supervisor with reason='progress_update' only for meaningful progress or unexpected discoveries that change the plan.",
        "Do not use contact_supervisor for routine completion handoffs; return the final subagent result normally.",
      ],
      parameters: Type.Object({
        reason: StringEnum(["need_decision", "progress_update", "interview_request"] as const, {
          description: "Contact reason: 'need_decision' waits for a reply; 'interview_request' sends structured questions and waits for a reply; 'progress_update' sends a non-blocking update",
        }),
        message: Type.Optional(Type.String({
          description: "Decision request, optional interview note, or meaningful progress update for the supervisor",
        })),
        interview: Type.Optional(Type.Object({
          title: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          questions: Type.Array(Type.Object({
            id: Type.String(),
            type: StringEnum(["single", "multi", "text", "image", "info"] as const, {
              description: "Question type: single, multi, text, image, or info",
            }),
            question: Type.String(),
            options: Type.Optional(Type.Array(Type.Any())),
            context: Type.Optional(Type.String()),
          })),
        }, { description: "Structured interview request for reason='interview_request'" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reason = params.reason as ContactSupervisorReason;
        if (reason !== "need_decision" && reason !== "progress_update" && reason !== "interview_request") {
          return {
            content: [{ type: "text", text: "Invalid reason. Use 'need_decision', 'interview_request', or 'progress_update'." }],
            details: { error: true },
          };
        }
        if ((reason === "need_decision" || reason === "progress_update") && typeof params.message !== "string") {
          return {
            content: [{ type: "text", text: `Missing 'message' parameter for reason '${reason}'.` }],
            details: { error: true },
          };
        }
        const interviewValidation = reason === "interview_request"
          ? validateSupervisorInterviewRequest(params.interview)
          : undefined;
        if (interviewValidation?.ok === false) {
          return {
            content: [{ type: "text", text: `Invalid interview request: ${interviewValidation.error}` }],
            details: { error: true },
          };
        }
        const supervisorInterview = interviewValidation?.ok === true ? interviewValidation.interview : undefined;

        let connectedClient: IntercomClient;
        try {
          connectedClient = await ensureConnected("tool");
        } catch (error) {
          return {
            content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }

        syncPresenceIdentity(ctx.sessionManager.getSessionId());

        if (signal?.aborted) {
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }

        const metadata = childOrchestratorMetadata;
        let resolvedSupervisor: string | null;
        try {
          resolvedSupervisor = await resolveSupervisorTarget(connectedClient, metadata);
        } catch (error) {
          return {
            content: [{ type: "text", text: `Failed to resolve supervisor target: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }
        // A stable supervisor id is authoritative: an unresolved one goes to the broker raw, so its
        // mailbox lookup by id applies, and never falls back to a name-prefix guess.
        const sendTo = resolvedSupervisor ?? metadata.orchestratorSessionId ?? metadata.orchestratorTarget;
        const supervisorTarget: PrefixTarget = {
          rawTo: metadata.orchestratorSessionId ? "" : metadata.orchestratorTarget,
          firstTarget: sendTo,
          display: metadata.orchestratorTarget,
        };
        const supervisorFailureText = (sent: PrefixSend, blocking: boolean) => {
          const guidance = blocking ? " Blocking requests are not queued; use a progress update or retry after the supervisor reconnects." : "";
          if (sent.noMatchText) {
            return `${sent.noMatchText}${guidance}`;
          }
          if (blocking && (sent.result.code === "E_TARGET_DISCONNECTED" || sent.result.code === "E_TARGET_NOT_FOUND")) {
            return `Supervisor "${metadata.orchestratorTarget}" is not currently connected.${guidance}`;
          }
          return `${undeliveredText(sent.display, sent.result)}${sent.resolution}`;
        };
        if (signal?.aborted) {
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }
        if (sendTo === connectedClient.sessionId) {
          return {
            content: [{ type: "text", text: "Cannot message the current session" }],
            details: { error: true },
          };
        }

        if (reason === "progress_update") {
          const message = params.message as string;
          try {
            const sent = await sendWithNamePrefixFallback(connectedClient, supervisorTarget, (attemptTo) => connectedClient.send(attemptTo, {
              text: formatChildOrchestratorMessage("update", metadata, message),
            }));
            const { result } = sent;
            if (!result.delivered) {
              return {
                content: [{ type: "text", text: supervisorFailureText(sent, false) }],
                details: deliveryDetails(result),
              };
            }
            pi.appendEntry("intercom_sent", {
              to: metadata.orchestratorTarget,
              message: { text: message, reason },
              messageId: result.id,
              timestamp: Date.now(),
              subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
            });
            return {
              content: [{ type: "text", text: result.delivery === "queued" ? queuedText(metadata.orchestratorTarget, "progress update") : `Progress update sent to supervisor ${metadata.orchestratorTarget}${sent.resolution}` }],
              details: { messageId: result.id, delivered: true },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to send progress update: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        if (replyWaiter) {
          return {
            content: [{ type: "text", text: "Already waiting for a reply" }],
            details: { error: true },
          };
        }

        let deliveryState = "created";
        let questionId: string | null = null;
        try {
          if (signal?.aborted) {
            return {
              content: [{ type: "text", text: "Cancelled" }],
              details: { error: true },
            };
          }
          const requestText = reason === "interview_request"
            ? formatChildOrchestratorMessage("interview", metadata, formatSupervisorInterviewRequest(supervisorInterview!, typeof params.message === "string" ? params.message : undefined))
            : formatChildOrchestratorMessage("ask", metadata, params.message as string);
          const sent = await askWithNamePrefixFallback(connectedClient, supervisorTarget, { text: requestText }, {
            signal,
            onAttempt: (askId) => { questionId = askId; },
            deliveryState: () => latestDeliveryState(questionId, deliveryState),
          });
          const sendResult = sent.result;
          deliveryState = sendResult.delivered ? "socket_delivered" : "delivery_failed";
          if (!sendResult.delivered) {
            return {
              content: [{ type: "text", text: supervisorFailureText(sent, true) }],
              details: { error: true },
            };
          }
          pi.appendEntry("intercom_sent", {
            to: metadata.orchestratorTarget,
            message: {
              text: reason === "interview_request" ? requestText : params.message,
              reason,
              ...(reason === "interview_request" ? { interview: supervisorInterview } : {}),
            },
            messageId: sendResult.id,
            timestamp: Date.now(),
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          const replyMessage = await sent.reply;
          const replyText = replyMessage.content.text;
          const replyAttachments = replyMessage.content.attachments?.length
            ? formatAttachments(replyMessage.content.attachments)
            : "";
          const structuredReply = reason === "interview_request" ? parseStructuredSupervisorReply(replyText, supervisorInterview!) : undefined;
          pi.appendEntry("intercom_received", {
            from: metadata.orchestratorTarget,
            message: { text: replyText, attachments: replyMessage.content.attachments },
            messageId: replyMessage.id,
            timestamp: replyMessage.timestamp,
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          return {
            content: [{ type: "text", text: `**Reply from supervisor${sent.resolution}:**\n${replyText}${replyAttachments}` }],
            details: structuredReply
              ? structuredReply.value !== undefined
                ? { structuredReply: structuredReply.value }
                : { structuredReplyParseError: structuredReply.error }
              : {},
          };
        } catch (error) {
          rejectReplyWaiter(toError(error));
          return {
            content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
            details: { error: true, ...(questionId ? { messageId: questionId, deliveryState: latestDeliveryState(questionId, deliveryState) } : {}) },
          };
        }
      },
      renderCall(args, theme, context) {
        const reason = typeof args.reason === "string" ? args.reason : "contact";
        const messageText = context.expanded && typeof args.message === "string"
          ? args.message
          : previewText(args.message, 96);
        const interview = args.interview && typeof args.interview === "object" ? args.interview as { title?: unknown } : undefined;
        let text = theme.fg("toolTitle", theme.bold("contact_supervisor "));
        text += theme.fg(reason === "need_decision" ? "warning" : reason === "progress_update" ? "muted" : "accent", reason);
        if (typeof interview?.title === "string" && interview.title.trim()) {
          text += " " + theme.fg("accent", interview.title.trim());
        }
        if (messageText) {
          text += "\n  " + theme.fg("dim", messageText);
        }
        return new Text(text, 0, 0);
      },
      renderResult(result, { isPartial }, theme, context) {
        if (isPartial) {
          return new Text(theme.fg("warning", "Waiting for supervisor..."), 0, 0);
        }
        const details = result.details as { delivered?: boolean; error?: boolean; messageId?: string; reason?: string; structuredReplyParseError?: string } | undefined;
        const textContent = firstTextContent(result);
        const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
        const parseWarning = typeof details?.structuredReplyParseError === "string";
        let text = failed
          ? theme.fg("error", "✗ ")
          : parseWarning
            ? theme.fg("warning", "⚠ ")
            : theme.fg("success", "✓ ");
        text += theme.fg(failed ? "error" : "text", textContent);
        if (parseWarning) {
          text += "\n" + theme.fg("warning", `Structured reply parse issue: ${details.structuredReplyParseError}`);
        }
        return new Text(text, 0, 0);
      },
    }));
  }

  pi.registerTool(defineTool({
    name: "intercom",
    label: "Intercom",
    exposure: config.toolExposure,
    description: `Send a message to another pi session running on this machine.
Use this to communicate findings, request help, or coordinate work with other sessions.

Target a session by name, full session ID, or the short id shown in parentheses
by "list" (a leading prefix of the ID is enough). Prefer the short id when two
sessions share a name. Re-list before reusing a session ID; skip if it resolves to self.

Usage:
  intercom({ action: "list" })                    → List active sessions
  intercom({ action: "list-cwd" })                → List sessions in the current working directory
  intercom({ action: "list-cwd", cwd: "/path" })  → List sessions in a specific directory
  intercom({ action: "send", to: "name-or-id", message: "..." })  → Send message
  intercom({ action: "send", to: "name-or-id", message: "...", noWake: true }) → Information only: an idle receiver reads it on its next turn instead of starting one
  intercom({ action: "send", cwd: "/path", openProjectPaneIfMissing: true, message: "..." }) → Open a visible Herdr project pane when needed, then send
  intercom({ action: "ask", to: "name-or-id", message: "..." })   → Ask and wait for reply
  intercom({ action: "handover", to: "name-or-id", message: "next task" }) → Summarize this session and hand it over; the receiver acts on it
  intercom({ action: "handover", cwd: "/path", openProjectPaneIfMissing: true }) → Hand over to the session in that project, opening a Herdr pane when needed
  intercom({ action: "cancel", messageId: "..." })                 → Request cancellation of a sent message
  intercom({ action: "reply", message: "..." })                      → Reply to the active/single pending ask
  intercom({ action: "pending" })                                      → List unresolved inbound asks
  intercom({ action: "status" })                  → Show connection status`,
    promptSnippet:
      "Use to coordinate with other local pi sessions: list peers, send updates, ask for help, or check intercom connectivity.",

    parameters: Type.Object({
      action: StringEnum(["list", "list-cwd", "send", "ask", "handover", "reply", "pending", "status", "cancel"] as const, {
        description: "Action: 'list', 'list-cwd', 'send', 'ask', 'handover', 'reply', 'pending', 'status', or 'cancel'. 'handover' summarizes this session with the current model and sends it to the target, which acts on it; 'message' is the optional next task.",
      }),
      to: Type.Optional(Type.String({
        description: "Target session: name, full session ID, or the short id shown in parentheses by 'list' (a leading ID prefix resolves; when no session has this exact name or ID, a leading name prefix shared by exactly one connected session also resolves, otherwise use the full name). For send/ask/handover with cwd, omit to target the sole live session in that cwd or the newly opened project-pane session. For 'reply', disambiguates the pending ask.",
      })),
      message: Type.Optional(Type.String({
        description: "Message to send (for 'send', 'ask', or 'reply' action). For 'handover', the optional next task for the receiver.",
      })),
      attachments: Type.Optional(Type.Array(Type.Object({
        type: StringEnum(["file", "snippet", "context"] as const),
        name: Type.String(),
        content: Type.String(),
        language: Type.Optional(Type.String()),
      }))),
      replyTo: Type.Optional(Type.String({
        description: "Message ID to reply to (for threading or responding to an 'ask')",
      })),
      messageId: Type.Optional(Type.String({
        description: "Message ID for actions that operate on an existing message, such as 'cancel'.",
      })),
      supersedes: Type.Optional(Type.String({
        description: "Previous message ID this send/ask explicitly supersedes. Only works for the same sender and receiver.",
      })),
      retryOf: Type.Optional(Type.String({
        description: "Previous message ID this send/ask is a user-authored retry of. Retries always send a new message ID.",
      })),
      cwd: Type.Optional(Type.String({
        description: "Working directory filter for 'list-cwd'. For send/ask/handover, scopes target lookup to that directory; omit 'to' to target the sole live peer there. Absolute, or relative to the current session's cwd; '.' means the current cwd.",
      })),
      openProjectPaneIfMissing: Type.Optional(Type.Boolean({
        description: "For send/ask/handover with cwd, open a visible Herdr project pane and launch Pi there when no matching live session is connected.",
      })),
      focus: Type.Optional(Type.Boolean({
        description: "For openProjectPaneIfMissing, focus the new Herdr pane. Defaults to true.",
      })),
      workspaceId: Type.Optional(Type.String({
        description: "For 'list': only show peers in this Herdr workspace ID.",
      })),
      tabId: Type.Optional(Type.String({
        description: "For 'list': only show peers in this Herdr tab ID.",
      })),
      noWake: Type.Optional(Type.Boolean({
        description: "For 'send' only: true delivers the message without starting a turn in an idle receiver; it reads the message on its next turn. Use for information that needs no action or reply. Ignored when the send is a reply to an ask.",
      })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      let connectedClient: IntercomClient;
      try {
        connectedClient = await ensureConnected("tool");
      } catch (error) {
        return {
          content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
          details: { error: true },
        };
      }

      syncPresenceIdentity(ctx.sessionManager.getSessionId());

      const { action, to, message, attachments, replyTo, messageId, supersedes, retryOf, cwd, openProjectPaneIfMissing, focus, noWake, workspaceId, tabId } = params;

      switch (action) {
        case "list": {
          try {
            const mySessionId = connectedClient.sessionId;
            const sessions = await connectedClient.listSessions();
            const currentSession = sessions.find(s => s.id === mySessionId);
            const location = [workspaceId && `workspace: ${workspaceId}`, tabId && `tab: ${tabId}`].filter(Boolean).join(", ");
            const otherSessions = sessions.filter((s) => s.id !== mySessionId && (!location || (
              s.herdrLocation?.status === "current"
              && (!workspaceId || s.herdrLocation.workspace.id === workspaceId)
              && (!tabId || s.herdrLocation.tab.id === tabId)
            )));

            if (!currentSession) {
              return {
                content: [{ type: "text", text: "Current session is missing from intercom session list." }],
                details: { error: true },
              };
            }

            const prefixes = sessionIdPrefixes(sessions);
            const currentSection = `**Current session:**\n${formatSessionListRow(currentSession, currentSession.cwd, true, prefixes.get(currentSession.id)!)}`;
            const otherHeading = location ? `**Other sessions (${location}):**` : "**Other sessions:**";
            const otherSection = otherSessions.length === 0
              ? `${otherHeading}\n${location ? "No other sessions in this Herdr location." : "No other sessions connected."}`
              : `${otherHeading}\n${otherSessions.map((session) => formatSessionListRow(session, currentSession.cwd, false, prefixes.get(session.id)!)).join("\n")}`;

            return {
              content: [{ type: "text", text: `${currentSection}\n\n${otherSection}` }],
              details: { roster: { peers: otherSessions.length, total: sessions.length } },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to list sessions: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "list-cwd": {
          try {
            const mySessionId = connectedClient.sessionId;
            const sessions = await connectedClient.listSessions();
            const currentSession = sessions.find(s => s.id === mySessionId);

            if (!currentSession) {
              return {
                content: [{ type: "text", text: "Current session is missing from intercom session list." }],
                details: { error: true },
              };
            }

            // Default to the current session's cwd; an explicit `cwd` overrides
            // (relative paths resolved against it, "." meaning the current cwd).
            const filterCwd = cwd && cwd !== "."
              ? resolvePath(currentSession.cwd, cwd)
              : currentSession.cwd;

            const otherSessions = sessions.filter(
              s => s.id !== mySessionId && sameCwd(s.cwd, filterCwd),
            );

            // Fail loud: filtering by a directory with no peers while the
            // session's OWN cwd has some otherwise reads as a misleading empty
            // result (common when a caller passes a guessed parent cwd).
            let emptyNote = "No other sessions in this directory.";
            if (otherSessions.length === 0 && !sameCwd(filterCwd, currentSession.cwd)) {
              const here = sessions.filter(
                s => s.id !== mySessionId && sameCwd(s.cwd, currentSession.cwd),
              ).length;
              if (here > 0) {
                emptyNote += ` Your session's cwd is ${currentSession.cwd} (${here} peer${here === 1 ? "" : "s"} there) — call list-cwd without a cwd argument to list them.`;
              }
            }

            const prefixes = sessionIdPrefixes(sessions);
            const currentSection = `**Current session:**\n${formatSessionListRow(currentSession, currentSession.cwd, true, prefixes.get(currentSession.id)!)}`;
            const otherSection = otherSessions.length === 0
              ? `**Other sessions (cwd: ${filterCwd}):**\n${emptyNote}`
              : `**Other sessions (cwd: ${filterCwd}):**\n${otherSessions.map((session) => formatSessionListRow(session, currentSession.cwd, false, prefixes.get(session.id)!)).join("\n")}`;

            return {
              content: [{ type: "text", text: `${currentSection}\n\n${otherSection}` }],
              details: { roster: { peers: otherSessions.length, total: sessions.length, cwd: filterCwd } },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to list sessions: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "cancel": {
          if (!messageId) {
            return {
              content: [{ type: "text", text: "Missing 'messageId' parameter" }],
              details: { error: true },
            };
          }
          try {
            const result = await connectedClient.cancelMessage(messageId);
            if (!result.delivered) {
              const errorText = result.reason ?? "Message may not exist or may belong to another sender.";
              return {
                content: [{ type: "text", text: `Cancellation for ${messageId} was not delivered: ${errorText}` }],
                details: { messageId, delivered: false, reason: result.reason },
              };
            }
            return {
              content: [{ type: "text", text: `Cancellation requested for ${messageId}` }],
              details: { messageId, delivered: true },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to cancel message: ${getErrorMessage(error)}` }],
              details: { error: true, messageId },
            };
          }
        }

        case "send": {
          if ((!to && !cwd) || !message) {
            return {
              content: [{ type: "text", text: missingSendFieldsText("send", params as Record<string, unknown>) }],
              details: { error: true },
            };
          }
          return deliverMessage(connectedClient, ctx, _signal, {
            to, cwd, openProjectPaneIfMissing, focus, message, attachments, replyTo, supersedes, retryOf, noWake,
          }, _onUpdate);
        }

        case "handover": {
          if (!to && !cwd) {
            return {
              content: [{ type: "text", text: "Missing 'to' or 'cwd' parameter" }],
              details: { error: true },
            };
          }
          if (replyTo || supersedes || retryOf || attachments?.length) {
            return {
              content: [{ type: "text", text: "Handover always sends a new message; replyTo, supersedes, retryOf, and attachments are not supported." }],
              details: { error: true },
            };
          }
          let handoverText: string;
          try {
            handoverText = await buildHandoverText(connectedClient, ctx, { goal: message, crossMachine: Boolean(to?.includes("@")) }, _signal);
          } catch (error) {
            return {
              content: [{ type: "text", text: `Handover failed: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
          return deliverMessage(connectedClient, ctx, _signal, { to, cwd, openProjectPaneIfMissing, focus, message: handoverText, handover: true }, _onUpdate);
        }

        case "ask": {
          if ((!to && !cwd) || !message) {
            return {
              content: [{ type: "text", text: missingSendFieldsText("ask", params as Record<string, unknown>) }],
              details: { error: true },
            };
          }

          if (replyWaiter) {
            return {
              content: [{ type: "text", text: "Already waiting for a reply" }],
              details: { error: true },
            };
          }

          if (to?.includes("@")) {
            return {
              content: [{ type: "text", text: `Cross-machine ask is not supported. Use send to ${to}; the peer's answer arrives as a new message.` }],
              details: { error: true },
            };
          }

          if (_signal?.aborted) {
            return {
              content: [{ type: "text", text: "Cancelled" }],
              details: { error: true },
            };
          }
          let deliveryState = "created";
          let questionId: string | null = null;

          try {
            if (openProjectPaneIfMissing && !cwd) {
              return {
                content: [{ type: "text", text: "openProjectPaneIfMissing requires a target cwd." }],
                details: { error: true },
              };
            }
            let target: DeliveryTarget;
            if (cwd) {
              target = await resolveCwdDeliveryTarget(connectedClient, { to, cwd, openProjectPaneIfMissing, focus, signal: _signal });
            } else {
              target = (await resolveSessionTarget(connectedClient, to!)) ?? { id: to!, label: to! };
            }
            const sendTo = target.id;
            const targetDisplay = target.label;
            _onUpdate?.({ content: [{ type: "text", text: `Recipient: ${targetDisplay}` }], details: { recipientLabel: targetDisplay } });
            if (_signal?.aborted) {
              return {
                content: [{ type: "text", text: "Cancelled" }],
                details: { error: true },
              };
            }
            if (sendTo === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            if (replyWaiter) {
              return {
                content: [{ type: "text", text: "Already waiting for a reply" }],
                details: { error: true },
              };
            }
            const sent = await askWithNamePrefixFallback(connectedClient, { rawTo: cwd ? "" : to!, firstTarget: sendTo, display: targetDisplay }, { text: message, attachments: pinFileAttachments(attachments), replyTo, supersedes, retryOf }, {
              signal: _signal,
              onAttempt: (askId) => { questionId = askId; },
              deliveryState: () => latestDeliveryState(questionId, deliveryState),
            });
            const { result: sendResult, display: askTarget, resolution } = sent;

            deliveryState = sendResult.delivery;
            if (!sendResult.delivered) {
              const errorText = sent.noMatchText
                ? `${sent.noMatchText} ${BLOCKING_ASK_GUIDANCE}`
                : sendResult.code === "E_TARGET_DISCONNECTED"
                  ? `Session "${askTarget}" is not currently connected. ${BLOCKING_ASK_GUIDANCE}`
                  : `${undeliveredText(askTarget, sendResult)}${resolution}`;
              return {
                content: [{ type: "text", text: errorText }],
                details: { error: true, ...deliveryDetails(sendResult) },
              };
            }
            pi.appendEntry("intercom_sent", {
              to: askTarget,
              message: { text: message, attachments, replyTo, supersedes, retryOf },
              messageId: sendResult.id,
              timestamp: Date.now(),
            });
            const replyMessage = await sent.reply;
            const replyText = replyMessage.content.text;
            const replyAttachments = replyMessage.content.attachments?.length
              ? formatAttachments(replyMessage.content.attachments)
              : "";
            pi.appendEntry("intercom_received", {
              from: askTarget,
              message: { text: replyText, attachments: replyMessage.content.attachments },
              messageId: replyMessage.id,
              timestamp: replyMessage.timestamp,
            });
            return {
              content: [{ type: "text", text: `**Reply from ${askTarget}${resolution}:**\n${replyText}${replyAttachments}` }],
              details: { recipientLabel: askTarget, ...(target.projectPane ? { openedProjectPane: true, paneId: target.projectPane.paneId, projectRoot: target.projectPane.projectRoot } : {}) },
            };
          } catch (error) {
            rejectReplyWaiter(toError(error));
            return {
              content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
              details: { error: true, ...(questionId ? { messageId: questionId, deliveryState: latestDeliveryState(questionId, deliveryState) } : {}) },
            };
          }
        }

        case "reply": {
          if (!message) {
            return {
              content: [{ type: "text", text: "Missing 'message' parameter" }],
              details: { error: true },
            };
          }

          try {
            const target = replyTracker.resolveReplyTarget({ to, replyTo });
            if (target.from.id === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            const result = await connectedClient.send(target.from.id, {
              text: message,
              attachments: pinFileAttachments(attachments),
              replyTo: target.message.id,
            });
            if (!result.delivered) {
              const closedAsk = isClosedAskReply(result);
              if (closedAsk || result.reason === "Session not found") {
                dismissIncomingAsk(target.message.id);
              }
              return {
                content: [{ type: "text", text: closedAsk ? closedAskText(target.from.name || target.from.id, undefined, config.toolExposure) : undeliveredText(target.from.name || target.from.id, result) }],
                details: { ...deliveryDetails(result), ...(closedAsk ? { error: true } : {}) },
              };
            }
            dismissIncomingAsk(target.message.id);
            pi.appendEntry("intercom_sent", {
              to: target.from.name || target.from.id,
              message: { text: message, attachments, replyTo: target.message.id },
              messageId: result.id,
              timestamp: Date.now(),
            });
            return {
              content: [{ type: "text", text: result.delivery === "queued" ? queuedText(target.from.name || target.from.id, "reply") : `Reply sent to ${target.from.name || target.from.id}${result.demoted ? `. ${LATE_REPLY_NOTE}` : ""}` }],
              details: { ...deliveryDetails(result), replyTo: target.message.id, recipientLabel: target.from.name || target.from.id },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to reply: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "pending": {
          const pendingAsks = replyTracker.listPending();
          if (pendingAsks.length === 0) {
            return {
              content: [{ type: "text", text: "No unresolved inbound asks." }],
              details: {},
            };
          }

          const now = Date.now();
          const lines = pendingAsks.map(({ from, message, receivedAt }) => {
            const preview = message.content.text.replace(/\s+/g, " ").slice(0, 80);
            const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
            return `- ${from.name || from.id} · ${message.id} · ${elapsedSeconds}s ago · ${preview}`;
          });
          return {
            content: [{ type: "text", text: `**Pending asks:**\n${lines.join("\n")}` }],
            details: {},
          };
        }

        case "status": {
          try {
            const mySessionId = connectedClient.sessionId;
            const sessions = await connectedClient.listSessions();
            const pool = getIntercomScopeId();
            const mySession = sessions.find((session) => session.id === mySessionId);
            const shortId = (mySessionId ?? "unknown").slice(0, 8);
            return {
              content: [{
                type: "text",
                text: `**Intercom status:**\nConnected: Yes\nSession ID: ${mySessionId}\nSession name: ${mySession?.name ?? "(unnamed)"} (short id: ${shortId})${pool ? `\nPool: ${pool}` : ""}\nActive sessions: ${sessions.length}`,
              }],
              details: {},
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to get status: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown action: ${action}` }],
            details: { error: true },
          };
      }
    },
    renderCall(args, theme, context) {
      const action = typeof args.action === "string" ? args.action : "intercom";
      const target = typeof context.state.recipientLabel === "string"
        ? context.state.recipientLabel
        : typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
      const messageText = context.expanded && typeof args.message === "string"
        ? args.message
        : previewText(args.message, 96);
      const attachmentCount = Array.isArray(args.attachments) ? args.attachments.length : 0;
      let text = theme.fg("toolTitle", theme.bold("intercom "));
      text += theme.fg(action === "ask" ? "warning" : action === "reply" ? "success" : "accent", action);
      if (target) {
        text += " " + theme.fg("muted", "→") + " " + theme.fg("accent", target);
      }
      if (attachmentCount > 0) {
        text += " " + theme.fg("dim", `(${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"})`);
      }
      if (messageText) {
        text += "\n  " + theme.fg("dim", messageText);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { isPartial }, theme, context) {
      const details = result.details as { recipientLabel?: string; delivered?: boolean; error?: boolean; messageId?: string; reason?: string; roster?: { peers: number; total: number; cwd?: string } } | undefined;
      // Row-local state also restores the original recipient name from saved results without a broker lookup.
      if (details?.recipientLabel && context.state.recipientLabel !== details.recipientLabel) {
        context.state.recipientLabel = details.recipientLabel;
        // Pi's invalidate re-runs this renderer; calling it mid-render would add the result row twice.
        queueMicrotask(() => context.invalidate());
      }
      if (isPartial) {
        return new Text(theme.fg("warning", "Intercom working..."), 0, 0);
      }
      const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
      let text = failed ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
      if (details?.roster && !failed && !context.expanded) {
        // Collapsed rows are display-only; the model still receives the full roster text.
        const { peers, total, cwd: rosterCwd } = details.roster;
        const where = rosterCwd ? ` in ${rosterCwd}` : "";
        text += theme.fg("text", peers === 0 ? `no other sessions${where}` : `${peers} other session${peers === 1 ? "" : "s"}${where}`);
        text += theme.fg("dim", ` (${total} connected)`);
        return new Text(text, 0, 0);
      }
      text += theme.fg(failed ? "error" : "text", firstTextContent(result));
      if (details?.messageId && !context.expanded) {
        text += theme.fg("dim", ` (${details.messageId.slice(0, 8)})`);
      }
      if (details?.reason && context.expanded) {
        text += "\n" + theme.fg("dim", `Reason: ${details.reason}`);
      }
      return new Text(text, 0, 0);
    },
  }));

  function insertIntoEditor(ctx: ExtensionContext, text: string): boolean {
    if (!ctx.hasUI) return false;
    const ui = ctx.ui as { getEditorText?: () => string; setEditorText?: (text: string) => void };
    if (typeof ui.setEditorText !== "function") return false;
    const existing = typeof ui.getEditorText === "function" ? ui.getEditorText() : "";
    ui.setEditorText(existing.trim() ? `${existing.trimEnd()}\n\n${text}` : text);
    return true;
  }

  async function insertIntercomId(ctx: ExtensionContext): Promise<void> {
    const commandGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, commandGeneration);
    if (!liveContext) return;
    let contactClient: IntercomClient;
    try {
      contactClient = await ensureConnected("tool");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", commandGeneration);
      return;
    }
    const sessionId = contactClient.sessionId;
    if (!sessionId || !getLiveContext(liveContext, commandGeneration)) return;
    const snippet = formatIntercomContactSnippet(sessionId, config.toolExposure);
    if (insertIntoEditor(liveContext, snippet)) {
      notifyIfLive(liveContext, `Inserted intercom contact target: ${sessionId}`, "info", commandGeneration);
      return;
    }
    notifyIfLive(liveContext, `Intercom contact target: ${sessionId}`, "info", commandGeneration);
  }

  async function setIntercomAlias(args: string, ctx: ExtensionContext): Promise<void> {
    const commandGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, commandGeneration);
    if (!liveContext) return;

    let alias = args.trim();
    const opensAliasInput = !alias || alias.toLowerCase() === "menu";
    if (opensAliasInput) {
      if (!liveContext.hasUI) {
        const currentAlias = pi.getSessionName()?.trim();
        notifyCommand(
          liveContext,
          alias ? "The alias menu requires an interactive UI; use /alias <name>." : currentAlias ? `Session alias: ${currentAlias}` : "No session alias set. Use /alias <name>.",
          alias ? "warning" : "info",
          commandGeneration,
        );
        return;
      }

      const currentAlias = pi.getSessionName()?.trim();
      let entered: string | undefined;
      try {
        entered = await liveContext.ui.input(
          "Set session alias",
          currentAlias ? `Current alias: ${currentAlias}` : "Enter an alias",
        );
      } catch (error) {
        notifyCommand(liveContext, `Unable to set session alias: ${getErrorMessage(error)}`, "error", commandGeneration);
        return;
      }
      if (entered === undefined) return;
      alias = entered.trim();
      if (!alias) {
        notifyCommand(liveContext, "Session alias cannot be empty.", "warning", commandGeneration);
        return;
      }
    }

    if (!getLiveContext(liveContext, commandGeneration)) return;
    try {
      pi.setSessionName(alias);
    } catch (error) {
      notifyCommand(liveContext, `Unable to set session alias: ${getErrorMessage(error)}`, "error", commandGeneration);
      return;
    }

    // Pi's session_info_changed event updates the built-in UI, but it is not
    // an ExtensionAPI event. Push the new identity directly so broker peers
    // see the alias without waiting for the idle name poll.
    syncPresenceIdentity(liveContext.sessionManager.getSessionId());
    notifyCommand(liveContext, `Session alias set: ${alias}`, "info", commandGeneration);
  }

  async function runIntercomPoolCommand(args: string, ctx: ExtensionContext): Promise<void> {
    const commandGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, commandGeneration);
    if (!liveContext) return;
    const requested = args.trim();
    if (!requested) {
      notifyCommand(liveContext, `Intercom pool: ${getIntercomScopeId() ?? "default"}`, "info", commandGeneration);
      return;
    }
    const nextPool = requested === "default" ? undefined : requested;
    // A connect already in flight registered with the old pool; let it settle first.
    await reconnectPromise?.catch(() => undefined);
    if (!getLiveContext(liveContext, commandGeneration)) return;
    if (nextPool === getIntercomScopeId()) {
      notifyCommand(liveContext, `Already in intercom pool: ${requested}`, "info", commandGeneration);
      return;
    }
    if (replyWaiter) {
      // The reply is routed inside the current pool and would be lost after the switch.
      notifyCommand(liveContext, `Cannot switch intercom pool while waiting for a reply from "${replyWaiter.from}". Wait for the reply or cancel the ask first.`, "warning", commandGeneration);
      return;
    }

    setIntercomScopeId(nextPool);
    const previousClient = client;
    client = null;
    clearReconnectTimer();
    markLocalExtensionsDisconnected();
    await previousClient?.disconnect().catch(() => undefined);
    if (!getLiveContext(liveContext, commandGeneration)) return;
    try {
      await ensureConnected("background");
    } catch (error) {
      if (getLiveContext(liveContext, commandGeneration)) {
        // A tool connect that started during the switch may own this failed attempt, and it does not retry.
        scheduleReconnect();
      }
      notifyCommand(liveContext, `Switched to intercom pool ${requested}, but intercom is unavailable: ${getErrorMessage(error)}. Retrying in the background.`, "warning", commandGeneration);
      return;
    }
    notifyCommand(liveContext, `Joined intercom pool: ${requested}`, "info", commandGeneration);
  }

  async function runHandoverCommand(args: string, ctx: ExtensionContext): Promise<void> {
    const commandGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, commandGeneration);
    if (!liveContext) return;
    if (!liveContext.hasUI || (liveContext as ExtensionContext & { mode?: string }).mode !== "tui") {
      notifyCommand(liveContext, "/handover requires the interactive terminal UI; use the intercom tool's handover action instead.", "error", commandGeneration);
      return;
    }
    const input = args.trim();
    if (!input) {
      await openHandoverPicker(liveContext, commandGeneration);
      return;
    }
    const target = input.split(/\s+/, 1)[0]!;
    const goal = input.slice(target.length).trim() || undefined;
    const isPath = /^(\/|\.\.?\/|~(\/|$))/.test(target);
    const request = isPath ? { cwd: expandHomePath(target), openProjectPaneIfMissing: true } : { to: target };
    await performHandover(liveContext, commandGeneration, request, { goal, crossMachine: !isPath && target.includes("@") });
  }

  async function openHandoverPicker(ctx: ExtensionContext, generation: number, preselectSessionId?: string): Promise<void> {
    let pickerClient: IntercomClient;
    try {
      pickerClient = await ensureConnected("tool");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", generation);
      return;
    }
    if (!getLiveContext(ctx, generation)) return;
    syncPresenceIdentity(ctx.sessionManager.getSessionId());

    let sessions: SessionInfo[];
    try {
      sessions = await pickerClient.listSessions();
    } catch (error) {
      notifyIfLive(ctx, `Failed to list sessions: ${getErrorMessage(error)}`, "error", generation);
      return;
    }
    const currentSession = sessions.find((session) => session.id === pickerClient.sessionId);
    if (!currentSession) {
      notifyIfLive(ctx, "Current session is missing from intercom session list", "error", generation);
      return;
    }
    if (!getLiveContext(ctx, generation)) return;

    const discoveryDeps = { run: runCommand, herdrBin: process.env.HERDR_BIN_PATH ?? "herdr" };
    const lister: RemoteSessionLister = {
      listMachines: () => listSavedMachines(discoveryDeps),
      listAgents: (machine) => listMachineAgents(machine, discoveryDeps),
    };
    const picked = await ctx.ui.custom<HandoverPickerResult | undefined>(
      (tui, theme, keybindings, done) => new HandoverPicker(tui, theme, keybindings, { currentSession, sessions, lister, preselectSessionId }, done),
      { overlay: true, overlayOptions: { width: 88 } },
    ).catch(() => undefined);
    if (!picked || !getLiveContext(ctx, generation)) return;

    const { target, goal } = picked;
    if (target.kind === "local") {
      await performHandover(ctx, generation, { to: target.session.id }, { goal, crossMachine: false });
      return;
    }
    if (target.kind === "remote") {
      await performHandover(ctx, generation, { to: target.target }, { goal, crossMachine: true });
      return;
    }
    const path = (await ctx.ui.input("Project path for the new session", "~/dev/project"))?.trim();
    if (!getLiveContext(ctx, generation)) return;
    if (!path) {
      notifyIfLive(ctx, "Handover cancelled", "info", generation);
      return;
    }
    await performHandover(ctx, generation, { cwd: expandHomePath(path), openProjectPaneIfMissing: true }, { goal, crossMachine: false });
  }

  async function performHandover(
    ctx: ExtensionContext,
    generation: number,
    request: Pick<DeliveryRequest, "to" | "cwd" | "openProjectPaneIfMissing">,
    options: { goal?: string; crossMachine: boolean },
  ): Promise<void> {
    let handoverClient: IntercomClient;
    try {
      handoverClient = await ensureConnected("tool");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", generation);
      return;
    }
    if (!getLiveContext(ctx, generation)) return;

    const generated = await ctx.ui.custom<{ text: string } | { error: string } | null>((tui, theme, _keybindings, done) => {
      const loader = new BorderedLoader(tui, theme, "Generating handover...");
      loader.onAbort = () => done(null);
      buildHandoverText(handoverClient, ctx, options, loader.signal).then(
        (text) => done({ text }),
        (error) => done(loader.signal.aborted ? null : { error: getErrorMessage(error) }),
      );
      return loader;
    });
    if (!getLiveContext(ctx, generation)) return;
    if (!generated) {
      notifyIfLive(ctx, "Handover cancelled", "info", generation);
      return;
    }
    if ("error" in generated) {
      notifyIfLive(ctx, `Handover failed: ${generated.error}`, "error", generation);
      return;
    }

    const edited = await ctx.ui.editor("Edit handover", generated.text);
    if (!getLiveContext(ctx, generation)) return;
    if (edited === undefined || !edited.trim()) {
      notifyIfLive(ctx, "Handover cancelled", "info", generation);
      return;
    }

    try {
      handoverClient = await ensureConnected("tool");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", generation);
      return;
    }
    const result = await deliverMessage(handoverClient, ctx, undefined, { ...request, message: edited, handover: true });
    const failed = result.details.error === true || result.details.delivered === false;
    notifyIfLive(ctx, failed ? firstTextContent(result) : `Handover: ${firstTextContent(result)}`, failed ? "error" : "info", generation);
  }

  async function openIntercomOverlay(ctx: ExtensionContext): Promise<void> {
    const overlayGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, overlayGeneration);
    if (!liveContext?.hasUI || (liveContext as ExtensionContext & { mode?: string }).mode !== "tui") return;

    let overlayClient: IntercomClient;
    try {
      overlayClient = await ensureConnected("overlay");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }
    if (!getLiveContext(ctx, overlayGeneration)) return;

    syncPresenceIdentity(ctx.sessionManager.getSessionId());

    let currentSession: SessionInfo;
    let sessions: SessionInfo[];
    let duplicates: Set<string>;
    try {
      const mySessionId = overlayClient.sessionId;
      const allSessions = await overlayClient.listSessions();
      if (!getLiveContext(ctx, overlayGeneration)) return;
      const foundCurrentSession = allSessions.find(s => s.id === mySessionId);
      if (!foundCurrentSession) {
        notifyIfLive(ctx, "Current session is missing from intercom session list", "error", overlayGeneration);
        return;
      }
      currentSession = foundCurrentSession;
      duplicates = duplicateSessionNames(allSessions);
      sessions = allSessions.filter(s => s.id !== mySessionId);
    } catch (error) {
      notifyIfLive(ctx, `Failed to list sessions: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }

    const selection = await ctx.ui.custom<SessionListSelection | undefined>(
      (_tui, theme, keybindings, done) => new SessionListOverlay(theme, keybindings, currentSession, sessions, done, getIntercomScopeId()),
      { overlay: true, overlayOptions: { width: 88 } }
    ).catch(() => undefined);

    if (!selection || !getLiveContext(ctx, overlayGeneration)) return;
    if (selection.action === "handover") {
      await openHandoverPicker(ctx, overlayGeneration, selection.session.id);
      return;
    }
    const selectedSession = selection.session;

    try {
      overlayClient = await ensureConnected("overlay");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }
    if (!getLiveContext(ctx, overlayGeneration)) return;

    const targetLabel = formatSessionLabel(selectedSession, duplicates);

    const result = await ctx.ui.custom<ComposeResult>(
      (tui, theme, keybindings, done) => new ComposeOverlay(tui, theme, keybindings, selectedSession, targetLabel, overlayClient, done),
      { overlay: true, overlayOptions: { width: 72 } }
    ).catch(() => undefined);

    if (result?.sent && result.messageId && result.text && getLiveContext(ctx, overlayGeneration)) {
      pi.appendEntry("intercom_sent", {
        to: selectedSession.name || selectedSession.id,
        message: { text: result.text },
        messageId: result.messageId,
        timestamp: Date.now(),
      });
      notifyIfLive(ctx, result.queued ? queuedText(targetLabel) : `Message sent to ${targetLabel}`, "info", overlayGeneration);
    }
  }

  pi.registerCommand("intercom", {
    description: "Open session intercom overlay",
    handler: async (_args, ctx) => openIntercomOverlay(ctx),
  });

  pi.registerCommand("intercom-id", {
    description: "Insert a stable pi-intercom handoff snippet for this session into the editor",
    handler: async (_args, ctx) => insertIntercomId(ctx),
  });

  pi.registerCommand("intercom-pool", {
    description: "Show or switch this session's intercom pool (usage: /intercom-pool, /intercom-pool <name>, or /intercom-pool default)",
    handler: async (args, ctx) => runIntercomPoolCommand(args, ctx),
  });

  pi.registerCommand("alias", {
    description: "Set the current session alias (usage: /alias <name> or /alias menu)",
    handler: async (args, ctx) => setIntercomAlias(args, ctx),
  });

  pi.registerCommand("handover", {
    description: "Summarize this session and hand it over to another session (usage: /handover to pick a session, or /handover <target or project path> [next task])",
    handler: async (args, ctx) => runHandoverCommand(args, ctx),
  });

  pi.registerShortcut("alt+m", {
    description: "Open session intercom",
    handler: async (ctx) => openIntercomOverlay(ctx),
  });
}
