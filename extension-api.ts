import type { SessionInfo } from "./types.ts";

export const INTERCOM_EXTENSION_REGISTER_EVENT = "intercom:extension-register";
export const INTERCOM_EXTENSION_REGISTRY_READY_EVENT = "intercom:extension-registry-ready";
export const INTERCOM_OUTBOX_REQUEST_EVENT = "intercom:outbox-request";
export const INTERCOM_OUTBOX_RESULT_EVENT = "intercom:outbox-result";
export const INTERCOM_SESSION_IDENTITY_EVENT = "intercom:session-identity";

/**
 * Emitted on the session's own event bus at session start, before the intercom
 * ID is chosen. An extension that owns this session's routing address (for
 * example a subagent launcher) calls `claim` synchronously; the first non-empty
 * claim becomes this session's intercom ID and wins over `PI_INTERCOM_STABLE_ID`
 * and `stableId`, which are process- and machine-wide. The session name stays
 * free for a human-readable label.
 */
export interface IntercomSessionIdentityRequestV1 {
  version: 1;
  claim(stableId: string): void;
}

export type IntercomOutboxResultStatus = "sent" | "rejected" | "blocked" | "failed";

export type IntercomOutboxResultCode =
  | "user_cancelled"
  | "confirmation_unavailable"
  | "session_unavailable"
  | "session_ended"
  | "invalid_request"
  | "duplicate_request"
  | "target_not_found"
  | "target_ambiguous"
  | "target_rebound"
  | "self_target"
  | "delivery_failed";

export interface IntercomOutboxRequestV1 {
  version: 1;
  requestId: string;
  extensionId: string;
  extensionName: string;
  to: string;
  /**
   * The `endpointEpoch` of the target's registration, from `listSessions()`. When set, `to` must be that session's
   * full ID: the message goes to that one registration or fails with `target_not_found` (gone) or `target_rebound`
   * (registered again). It is never resolved by name or prefix, held in a mailbox, or handed to another session.
   */
  targetEpoch?: string;
  message: string;
}

export type IntercomOutboxRequest = IntercomOutboxRequestV1;

export interface IntercomOutboxResultV1 {
  version: 1;
  requestId: string;
  status: IntercomOutboxResultStatus;
  code?: IntercomOutboxResultCode;
  extensionId?: string;
  extensionName?: string;
  messageId?: string;
  detail?: string;
}

export type IntercomOutboxResult = IntercomOutboxResultV1;

export interface IntercomExtensionOwner {
  sessionId: string;
  epoch: string;
}

export interface IntercomExtensionState {
  revision: number;
  payload: unknown;
}

export type IntercomExtensionEvent =
  | { type: "connection"; connected: boolean; supported: boolean }
  | { type: "owner"; owner?: IntercomExtensionOwner }
  | { type: "message"; fromSessionId: string; owner?: IntercomExtensionOwner; payload: unknown }
  | { type: "state"; state: IntercomExtensionState }
  | { type: "state_result"; committed: boolean; revision: number; reason?: string }
  | { type: "session_joined"; session: SessionInfo }
  | { type: "session_left"; sessionId: string }
  | { type: "presence_update"; session: SessionInfo };

export interface IntercomExtensionChannel {
  readonly namespace: string;
  snapshot(): {
    connected: boolean;
    supported: boolean;
    owner?: IntercomExtensionOwner;
    state?: IntercomExtensionState;
  };
  publish(payload: unknown, options?: { audience?: "owner" | "capable"; ownerOnly?: boolean }): void;
  commitState(payload: unknown, expectedRevision?: number): void;
  listSessions(): Promise<SessionInfo[]>;
  /**
   * Leaves this namespace: frees its per-session slot and hands ownership to the next owner-eligible
   * member. Afterwards `publish` and `commitState` throw and `onEvent` stops; repeated calls are no-ops.
   */
  unregister(): void;
}

export interface IntercomExtensionRegistration {
  namespace: string;
  ownerEligible: boolean;
  onEvent(event: IntercomExtensionEvent): void;
  onReady(channel: IntercomExtensionChannel): void;
}
