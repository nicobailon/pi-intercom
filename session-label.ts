import type { Message, SessionInfo } from "./types.ts";

const MAX_TAB_LABEL_LENGTH = 60;

function cleanLabel(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  const cleaned = label.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, MAX_TAB_LABEL_LENGTH).trim();
  return cleaned || undefined;
}

/** The host tab a person knows an unnamed session by. Hosts number untitled tabs, so those use the workspace. */
export function sessionTab(session: SessionInfo): string | undefined {
  const location = session.hostLocation ?? session.herdrLocation;
  if (!session.runtimeFallbackAlias || location?.status !== "current") return undefined;
  const tab = cleanLabel(location.tab.label);
  return tab && !/^\d+$/.test(tab) ? tab : cleanLabel(location.workspace.label) ?? tab;
}

/** The shortest ID prefix of at least 8 characters, ending at a group, that no other listed session shares. */
export function sessionIdPrefixes(sessions: Array<{ id: string }>): Map<string, string> {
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

/** "tab (id)" for an unnamed session. Display only: tab labels repeat, so the ID, which is an address, always follows. */
export function sessionTabLabel(session: SessionInfo, idPrefix = session.id.slice(0, 8)): string | undefined {
  const tab = sessionTab(session);
  return tab ? `${tab} (${idPrefix})` : undefined;
}

/** The same label for a received message, from the tab its sender reported. A session's own name always wins. */
export function senderTabLabel(from: SessionInfo, message: Message): string | undefined {
  const tab = from.runtimeFallbackAlias ? cleanLabel(message.senderTab) : undefined;
  if (!tab) return undefined;
  const reported = message.senderIdPrefix;
  const idPrefix = typeof reported === "string" && reported.length >= 8 && from.id.startsWith(reported) ? reported : from.id.slice(0, 8);
  return `${tab} (${idPrefix})`;
}
