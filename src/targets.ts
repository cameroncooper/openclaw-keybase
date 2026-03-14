import type { ParsedKeybaseTarget } from "./types.js";

const PROVIDER_PREFIX_RE = /^(keybase|kb):/i;
const DEFAULT_TEAM_TOPIC = "general";

function stripProviderPrefix(raw: string): string {
  return raw.replace(PROVIDER_PREFIX_RE, "");
}

function normalizeUsername(raw: string): string | undefined {
  const username = raw.replace(/^@+/, "").trim().toLowerCase();
  if (!username) {
    return undefined;
  }
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/i.test(username)) {
    return undefined;
  }
  return username;
}

function normalizeTeamName(raw: string): string | undefined {
  const team = raw.trim().toLowerCase();
  if (!team) {
    return undefined;
  }
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/i.test(team)) {
    return undefined;
  }
  return team;
}

function normalizeTopic(raw?: string | null): string {
  const topic = raw?.trim().toLowerCase() || "";
  if (!topic) {
    return DEFAULT_TEAM_TOPIC;
  }
  return topic.replace(/^#/, "") || DEFAULT_TEAM_TOPIC;
}

function normalizeConversationId(raw: string): string | undefined {
  const id = raw.trim();
  if (!id) {
    return undefined;
  }
  if (!/^[a-zA-Z0-9:_-]{8,256}$/.test(id)) {
    return undefined;
  }
  return id;
}

function parseTeamParts(raw: string): { team: string; topic: string } | null {
  const cleaned = raw.trim().replace(/^team:/i, "");
  const hashIndex = cleaned.indexOf("#");
  if (hashIndex >= 0) {
    const team = normalizeTeamName(cleaned.slice(0, hashIndex));
    if (!team) {
      return null;
    }
    const topic = normalizeTopic(cleaned.slice(hashIndex + 1));
    return { team, topic };
  }
  const slashIndex = cleaned.indexOf("/");
  if (slashIndex >= 0) {
    const team = normalizeTeamName(cleaned.slice(0, slashIndex));
    if (!team) {
      return null;
    }
    const topic = normalizeTopic(cleaned.slice(slashIndex + 1));
    return { team, topic };
  }
  const team = normalizeTeamName(cleaned);
  if (!team) {
    return null;
  }
  return { team, topic: DEFAULT_TEAM_TOPIC };
}

export function parseKeybaseTarget(raw: string): ParsedKeybaseTarget | null {
  let trimmed = stripProviderPrefix(raw).trim();
  if (!trimmed) {
    return null;
  }
  if (/^conv:/i.test(trimmed)) {
    const conversationId = normalizeConversationId(trimmed.slice("conv:".length));
    if (!conversationId) {
      return null;
    }
    return {
      kind: "conv",
      conversationId,
      normalized: `conv:${conversationId}`,
      display: `conv:${conversationId}`,
    };
  }
  if (/^user:/i.test(trimmed)) {
    const username = normalizeUsername(trimmed.slice("user:".length));
    if (!username) {
      return null;
    }
    return {
      kind: "user",
      username,
      normalized: `user:${username}`,
      display: username,
    };
  }
  if (/^team:/i.test(trimmed)) {
    const parsed = parseTeamParts(trimmed);
    if (!parsed) {
      return null;
    }
    return {
      kind: "team",
      team: parsed.team,
      topic: parsed.topic,
      normalized: `team:${parsed.team}#${parsed.topic}`,
      display: `${parsed.team}#${parsed.topic}`,
    };
  }
  if (trimmed.includes("#") || trimmed.includes("/")) {
    const parsed = parseTeamParts(trimmed);
    if (parsed) {
      return {
        kind: "team",
        team: parsed.team,
        topic: parsed.topic,
        normalized: `team:${parsed.team}#${parsed.topic}`,
        display: `${parsed.team}#${parsed.topic}`,
      };
    }
  }
  if (/^[a-zA-Z0-9:_-]{16,}$/.test(trimmed)) {
    const conversationId = normalizeConversationId(trimmed);
    if (conversationId) {
      return {
        kind: "conv",
        conversationId,
        normalized: `conv:${conversationId}`,
        display: `conv:${conversationId}`,
      };
    }
  }
  const username = normalizeUsername(trimmed);
  if (!username) {
    return null;
  }
  return {
    kind: "user",
    username,
    normalized: `user:${username}`,
    display: username,
  };
}

export function normalizeKeybaseMessagingTarget(raw: string): string | undefined {
  const trimmed = stripProviderPrefix(raw).trim();
  if (!trimmed) {
    return undefined;
  }
  // Common agent mistake for Keybase actions (reactions/edit/delete/etc): passing a numeric message id
  // as the target. Normalize to a synthetic msg:<id> target so the action handler can recover it using
  // toolContext.currentChannelId.
  if (/^\d+$/.test(trimmed)) {
    return `msg:${trimmed}`;
  }
  // Common model/user shorthand when referencing a specific message in a conversation.
  const convWithHashMessage = /^conv:([a-zA-Z0-9:_-]{8,256})#(\d+)$/i.exec(trimmed);
  if (convWithHashMessage) {
    return `conv:${convWithHashMessage[1]}/msg:${convWithHashMessage[2]}`;
  }
  const convWithSlashMessage = /^conv:([a-zA-Z0-9:_-]{8,256})\/msg:(\d+)$/i.exec(trimmed);
  if (convWithSlashMessage) {
    return `conv:${convWithSlashMessage[1]}/msg:${convWithSlashMessage[2]}`;
  }
  return parseKeybaseTarget(trimmed)?.normalized;
}

export function looksLikeKeybaseTargetId(raw: string, normalized?: string): boolean {
  const trimmed = stripProviderPrefix(raw).trim();
  if (!trimmed) {
    return false;
  }
  if (/^\d+$/.test(trimmed)) {
    return true;
  }
  if (typeof normalized === "string" && /^msg:\d+$/.test(normalized.trim())) {
    return true;
  }
  if (typeof normalized === "string" && /^conv:[a-zA-Z0-9:_-]{8,256}\/msg:\d+$/i.test(normalized.trim())) {
    return true;
  }
  if (/^(user|team|conv):/i.test(trimmed)) {
    return true;
  }
  if (/^[a-zA-Z0-9:_-]{16,}$/.test(trimmed)) {
    return true;
  }
  return trimmed.includes("#") || trimmed.includes("/");
}

export function normalizeKeybaseAllowEntry(raw: string): string {
  const trimmed = stripProviderPrefix(String(raw)).trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed === "*") {
    return "*";
  }
  if (/^user:/i.test(trimmed)) {
    return normalizeUsername(trimmed.slice("user:".length)) ?? "";
  }
  if (/^@/.test(trimmed)) {
    return normalizeUsername(trimmed) ?? "";
  }
  return normalizeUsername(trimmed) ?? trimmed.toLowerCase();
}

export function normalizeConversationKeyCandidates(params: {
  conversationId: string;
  teamName?: string;
  topicName?: string;
}): string[] {
  const keys = new Set<string>();
  const conversationId = normalizeConversationId(params.conversationId);
  if (conversationId) {
    keys.add(`conv:${conversationId}`);
  }
  const team = params.teamName ? normalizeTeamName(params.teamName) : undefined;
  if (team) {
    const topic = normalizeTopic(params.topicName);
    keys.add(`team:${team}#${topic}`);
    keys.add(`team:${team}#*`);
    keys.add(`team:${team}`);
  }
  keys.add("*");
  return [...keys];
}

export function formatKeybaseConversationLabel(params: {
  conversationId: string;
  teamName?: string;
  topicName?: string;
  conversationName?: string;
}): string {
  const team = params.teamName ? normalizeTeamName(params.teamName) : undefined;
  if (team) {
    return `${team}#${normalizeTopic(params.topicName)}`;
  }
  const name = params.conversationName?.trim();
  if (name) {
    return name;
  }
  return `conv:${params.conversationId}`;
}
