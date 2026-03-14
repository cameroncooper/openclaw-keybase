import { normalizeConversationKeyCandidates, normalizeKeybaseAllowEntry } from "./targets.js";
import type {
  KeybaseGroupConfig,
  KeybaseInboundMessage,
  KeybaseReplyGateMode,
  ResolvedKeybaseAccount,
} from "./types.js";

export function dedupeStrings(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function normalizeAllowFromEntries(values: Array<string | number> | undefined): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  return dedupeStrings(
    values
      .map((entry) => normalizeKeybaseAllowEntry(String(entry)))
      .filter((entry) => entry.length > 0),
  );
}

export function senderMatchesAllowEntry(params: {
  senderUsername: string;
  senderId?: string;
  entry: string;
}): boolean {
  const senderUsername = params.senderUsername.trim().toLowerCase();
  const senderId = params.senderId?.trim().toLowerCase();
  const entry = params.entry.trim().toLowerCase();
  if (!entry) {
    return false;
  }
  if (entry === "*") {
    return true;
  }
  if (entry.startsWith("user:")) {
    return senderUsername === entry.slice("user:".length);
  }
  if (entry.startsWith("keybase:")) {
    return senderUsername === entry.slice("keybase:".length);
  }
  if (senderUsername === entry) {
    return true;
  }
  if (senderId && senderId === entry) {
    return true;
  }
  return false;
}

export function isSenderAllowed(params: {
  senderUsername: string;
  senderId?: string;
  allowFrom: string[];
}): boolean {
  if (params.allowFrom.length === 0) {
    return false;
  }
  return params.allowFrom.some((entry) =>
    senderMatchesAllowEntry({
      senderUsername: params.senderUsername,
      senderId: params.senderId,
      entry,
    }),
  );
}

export function resolveGroupConfig(params: {
  account: ResolvedKeybaseAccount;
  message: KeybaseInboundMessage;
}): {
  allowlisted: boolean;
  matchedKey?: string;
  groupConfig?: KeybaseGroupConfig;
} {
  const candidates = normalizeConversationKeyCandidates({
    conversationId: params.message.conversationId,
    teamName: params.message.teamName,
    topicName: params.message.topicName,
  });
  const groups = params.account.config.groups ?? {};
  for (const key of candidates) {
    const groupConfig = groups[key];
    if (groupConfig) {
      return {
        allowlisted: groupConfig.enabled !== false,
        matchedKey: key,
        groupConfig,
      };
    }
  }
  const teams = dedupeStrings(
    (params.account.config.teams ?? [])
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  const allowlisted = candidates.some((candidate) => teams.includes(candidate));
  return {
    allowlisted,
  };
}

export function resolveReplyGateMode(params: {
  account: ResolvedKeybaseAccount;
  groupConfig?: KeybaseGroupConfig;
}): KeybaseReplyGateMode {
  return params.groupConfig?.replyGateMode ?? params.account.config.replyGateMode ?? "mention";
}
