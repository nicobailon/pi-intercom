export const EXTENSION_BUS_FEATURE = "extension-bus-v1";
export const EXACT_SEND_FEATURE = "exact-send-v1";
/** The broker honours `strict` on a send: it is written to the one connected endpoint named by targetId and targetEpoch, or fails. */
export const STRICT_SEND_FEATURE = "strict-send-v1";
/** Broker refused a register because another live process holds the session id. */
export const SESSION_HELD_ERROR_CODE = "E_SESSION_HELD";

export type DeliveryState = "socket_delivered" | "queued" | "failed" | "unknown";

export interface DeliveryDetails {
  delivery: DeliveryState;
  code?: string;
  retryable: boolean;
  outcomeKnown: boolean;
  /** Set when the broker delivered a reply to an ask that was no longer open as a plain message. */
  demoted?: "late_reply";
}

/** The reasons an older peer's validator accepts in herdrLocation; any other fails its whole roster. */
export const HERDR_LOCATION_REASONS = ["herdr_unavailable", "unsupported", "command_failed", "pane_missing", "invalid_response"] as const;

export type HerdrLocation =
  | Omit<Extract<HostLocation, { status: "current" }>, "kind">
  | { status: "not_hosted" }
  | { status: "unavailable"; paneId: string; reason: (typeof HERDR_LOCATION_REASONS)[number]; detail?: string };

/**
 * The pane a session runs in, in its host's own form: `kind` names the host
 * and pane type ("herdr-tui", "herdr-app", "rex", "tmux"), `id` the pane.
 */
export interface HostPane {
  kind: string;
  id: string;
}

/** A hosted session's live place. Each host maps its own levels onto workspace, tab and pane. */
export type HostLocation =
  | {
      status: "current";
      kind: string;
      workspace: { id: string; label: string };
      tab: { id: string; label: string };
      paneId: string;
      /** Time when the broker asked the host. */
      refreshedAt: number;
    }
  | {
      status: "unavailable";
      kind: string;
      paneId: string;
      /** Each host says why in its own words, such as "pane_missing". */
      reason: string;
      detail?: string;
    };

export interface SessionInfo {
  id: string;
  /** Broker-owned lifetime of this live endpoint. */
  endpointEpoch?: string;
  name?: string;
  /** True only when the extension synthesized name for an unnamed runtime. */
  runtimeFallbackAlias?: boolean;
  cwd: string;
  model: string;
  pid: number;
  startedAt: number;
  lastActivity: number;
  status?: string;
  peerUid?: number;
  trustedLocal?: boolean;
  /** Live context-window usage, pushed via presence from the source session's
   *  getContextUsage(). contextPct is 0..100 (rounded); contextTokens /
   *  contextWindow are raw token counts. All optional: unknown right after a
   *  compaction (before the next assistant response), when no model is selected,
   *  or on older clients that never report it. */
  contextPct?: number;
  contextTokens?: number;
  contextWindow?: number;
  /** tmux pane id (e.g. "%212") of the session's terminal, read from
   *  $TMUX_PANE at registration. Present only when the session runs inside a
   *  tmux pane; absent for cloud, headless, IDE-embedded, or Herdr sessions.
   *  The pane id is immutable for the process lifetime — unlike the window
   *  name, which is mutable — so a peer can live-resolve the current window
   *  from it via tmux when it needs to introspect or drive that pane. */
  tmuxPane?: string;
  /** Launch-time Herdr pane alias. It may differ from the current pane id after a move. */
  herdrPaneId?: string;
  /** herdr-core terminal address (HC_TERMINAL_ID) of a session hosted by the Herdr app. */
  herdrTerminalId?: string;
  /** Present on list responses. `current` is freshly resolved for that request;
   *  other states explicitly distinguish non-Herdr sessions from failures. */
  herdrLocation?: HerdrLocation;
  /** The pane the session runs in, whichever host runs it. herdrPaneId and
   *  herdrTerminalId are the older names for a Herdr pane and are still sent. */
  hostPane?: HostPane;
  /** Present on list responses for located sessions, freshly resolved for that
   *  request. herdrLocation is the older name for a Herdr one and is still sent. */
  hostLocation?: HostLocation;
}

export type SessionHolder = Pick<SessionInfo, "pid" | "cwd" | "name">;

export interface CrossMachineOrigin {
  name: string;
  sessionId: string;
  machine: string;
}

export interface CrossMachineProvenance {
  type: "ssh-relay";
  version: 1;
  origin: CrossMachineOrigin;
  trust: "ssh-asserted";
}

export interface Message {
  id: string;
  timestamp: number;
  senderSequence?: number;
  brokerReceivedAt?: number;
  brokerDeliveredAt?: number;
  receiverReceivedAt?: number;
  injectedAt?: number;
  supersedes?: string;
  retryOf?: string;
  replyTo?: string;
  /** Broker-set only: the ask this message answered after the ask was no longer open. Display-only. */
  lateReplyTo?: string;
  expectsReply?: boolean;
  /** Sender asked that this message not start a turn in an idle receiver. */
  noWake?: boolean;
  /** The sender's host tab, shown instead of its synthesized name when it has no name of its own. */
  senderTab?: string;
  /** The start of the sender's ID that no other session in its roster shares, shown with senderTab. */
  senderIdPrefix?: string;
  provenance?: MessageProvenance;
  crossMachine?: CrossMachineProvenance;
  content: {
    text: string;
    attachments?: Attachment[];
  };
}

export interface MessageProvenance {
  type: "extension_outbox";
  extensionId: string;
  extensionName: string;
  requestId: string;
}

export interface Attachment {
  type: "file" | "snippet" | "context";
  name: string;
  content: string;
  language?: string;
  sha256?: string;
}

export type MessageReceiptStatus = "receiver_received" | "queued" | "injected" | "acknowledged" | "expired" | "cancelled" | "superseded" | "cancellation_requested";

export interface MessageReceipt {
  messageId: string;
  status: MessageReceiptStatus;
  timestamp: number;
  detail?: string;
}

export type MessageControlAction = "cancel" | "supersede";

export interface MessageControl {
  messageId: string;
  action: MessageControlAction;
  timestamp: number;
  supersededBy?: string;
  detail?: string;
}

export interface ExtensionCapability {
  namespace: string;
  ownerEligible: boolean;
}

export type SessionRegistration = Omit<SessionInfo, "id" | "endpointEpoch" | "peerUid" | "trustedLocal" | "herdrLocation" | "hostLocation"> & {
  extensions?: ExtensionCapability[];
  /** Broker-only join hint; never returned in the public roster. */
  herdrSessionPath?: string;
  /** Broker-only: the Herdr API socket (HERDR_SOCKET_PATH) of the client's own Herdr session; never returned in the public roster. */
  herdrSocketPath?: string;
  /** Broker-only: the socket of the tmux server that runs the client's pane; never returned in the public roster. */
  tmuxSocketPath?: string;
  /** The client sends `receiver_received` for every message it is handed, so the broker may wait for it before reporting delivery. */
  acknowledgesReceipts?: boolean;
  /** The client sends a frame at least this often, so the broker may drop it after several silent intervals. */
  livenessIntervalMs?: number;
};

export type ClientMessage =
  | { type: "register"; session: SessionRegistration; sessionId?: string; stateId?: string; scopeId?: string }
  | { type: "unregister" }
  | { type: "extension_capabilities_update"; extensions: ExtensionCapability[] }
  | { type: "list"; requestId: string }
  | { type: "send"; to: string; message: Message; targetId?: string; targetEpoch?: string; strict?: boolean }
  | { type: "message_receipt"; receipt: MessageReceipt }
  | { type: "cancel_message"; messageId: string }
  | { type: "cancel_ask"; messageId: string }
  | { type: "presence"; name?: string; runtimeFallbackAlias?: boolean; status?: string; model?: string; contextPct?: number | null; contextTokens?: number | null; contextWindow?: number | null }
  | {
      type: "extension_publish";
      namespace: string;
      audience: "owner" | "capable";
      ownerEpoch?: string;
      ownerOnly?: boolean;
      payload: unknown;
    }
  | {
      type: "extension_state_commit";
      namespace: string;
      ownerEpoch: string;
      expectedRevision: number;
      payload: unknown;
    };

export type BrokerMessage =
  | { type: "registered"; sessionId: string; features?: string[] }
  | { type: "sessions"; requestId: string; sessions: SessionInfo[] }
  | { type: "message"; from: SessionInfo; message: Message }
  | { type: "presence_update"; session: SessionInfo }
  | { type: "session_joined"; session: SessionInfo }
  | { type: "session_left"; sessionId: string }
  | { type: "error"; error: string; code?: string; holder?: SessionHolder }
  | ({ type: "delivered"; messageId: string } & DeliveryDetails)
  | ({ type: "delivery_failed"; messageId: string; reason: string } & DeliveryDetails)
  | { type: "message_receipt"; from: SessionInfo; receipt: MessageReceipt }
  | { type: "message_control"; from: SessionInfo; control: MessageControl }
  | { type: "extension_owner"; namespace: string; ownerId?: string; ownerEpoch?: string }
  | {
      type: "extension_message";
      namespace: string;
      fromSessionId: string;
      ownerId?: string;
      ownerEpoch?: string;
      payload: unknown;
    }
  | {
      type: "extension_state";
      namespace: string;
      revision: number;
      payload: unknown;
    }
  | {
      type: "extension_state_result";
      namespace: string;
      committed: boolean;
      revision: number;
      reason?: string;
    };
