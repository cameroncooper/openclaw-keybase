import { resolveKeybaseSelf, runKeybaseChatApi } from "./exec.js";
import { parseKeybaseTarget } from "./targets.js";
import { buildChannel, normalizeMessageId, readErrorMessage } from "./keybase-api.js";
import type { KeybaseChatApiResponse } from "./keybase-api.js";
import type { ResolvedKeybaseAccount } from "./types.js";

function normalizeReactionBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Keybase react requires emoji");
  }
  // If it's already an emoji code like :+1: or a unicode emoji, just pass through.
  if (trimmed.startsWith(":") || /[^\w+-]/.test(trimmed)) {
    return trimmed;
  }
  // Common CLI inputs: "+1", "thumbsup", "tada" → wrap as :name:
  const token = trimmed.replace(/^:+|:+$/g, "");
  return `:${token}:`;
}

export async function sendReactionKeybase(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  messageId: unknown;
  emoji: string;
  timeoutMs?: number;
}): Promise<{ ok: true; messageId?: string }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const payload: Record<string, unknown> = {
    method: "reaction",
    params: {
      options:
        parsed.kind === "conv"
          ? {
              conversation_id: parsed.conversationId,
              message_id: normalizeMessageId(params.messageId, "Keybase react"),
              message: {
                body: normalizeReactionBody(params.emoji),
              },
            }
          : {
              channel: buildChannel({ target: parsed, selfUsername: self.username }),
              message_id: normalizeMessageId(params.messageId, "Keybase react"),
              message: {
                body: normalizeReactionBody(params.emoji),
              },
            },
    },
  };
  const response = await runKeybaseChatApi<KeybaseChatApiResponse>({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  const error = readErrorMessage(response);
  if (error) {
    throw new Error(`keybase reaction failed: ${error}`);
  }
  const id = response?.result?.id;
  const messageId = typeof id === "number" || typeof id === "string" ? String(id) : undefined;
  return { ok: true, messageId };
}

