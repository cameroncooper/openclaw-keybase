import type { ParsedKeybaseTarget } from "./types.js";

export type KeybaseChatApiResponse = {
  result?: Record<string, unknown>;
  error?: string | { code?: number; message?: string };
  status?: string;
};

export function readErrorMessage(response: KeybaseChatApiResponse): string | null {
  if (!response.error) {
    return null;
  }
  if (typeof response.error === "string") {
    return response.error.trim() || null;
  }
  const message = response.error.message?.trim();
  if (message) {
    return message;
  }
  const code = response.error.code;
  return typeof code === "number" ? `error code ${code}` : "unknown Keybase API error";
}

export function buildChannel(params: {
  target: ParsedKeybaseTarget;
  selfUsername?: string;
}): Record<string, unknown> {
  const target = params.target;
  if (target.kind === "user") {
    // Keybase "send" v1 is picky about DM channel identity; prefer the
    // full "self,other" name when we know self.
    const self = params.selfUsername?.trim();
    const name = self ? [self, target.username].join(",") : target.username;
    return {
      name,
      members_type: "impteamnative",
    };
  }
  if (target.kind === "team") {
    return {
      name: target.team,
      members_type: "team",
      topic_name: target.topic,
    };
  }
  return {};
}

export function buildTargetOptions(params: {
  target: ParsedKeybaseTarget;
  selfUsername?: string;
}): Record<string, unknown> {
  if (params.target.kind === "conv") {
    return { conversation_id: params.target.conversationId };
  }
  return {
    channel: buildChannel({ target: params.target, selfUsername: params.selfUsername }),
  };
}

export function normalizeMessageId(raw: unknown, contextLabel = "Keybase action"): number {
  if (raw == null) {
    throw new Error(`${contextLabel} requires numeric messageId`);
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error(`${contextLabel} requires numeric messageId`);
    }
    const asNumber = Number(trimmed);
    if (Number.isSafeInteger(asNumber) && asNumber > 0) {
      return asNumber;
    }
  }
  throw new Error(`${contextLabel} requires numeric messageId (e.g. 223)`);
}
