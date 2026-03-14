import { resolveKeybaseSelf, runKeybaseChatApi } from "./exec.js";
import { parseKeybaseTarget } from "./targets.js";
import { buildTargetOptions, normalizeMessageId } from "./keybase-api.js";
import type { ResolvedKeybaseAccount } from "./types.js";

export async function keybaseRead(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  limit?: number;
  timeoutMs?: number;
}): Promise<{ ok: true; messages: unknown[]; pagination?: unknown }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const num = typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.trunc(params.limit) : 20;
  const payload: Record<string, unknown> = {
    method: "read",
    params: {
      options: {
        ...buildTargetOptions({ target: parsed, selfUsername: self.username }),
        pagination: { num: Math.max(1, Math.min(200, num)) },
      },
    },
  };
  const result = await runKeybaseChatApi<{ result?: { messages?: unknown[]; pagination?: unknown } }>({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  return {
    ok: true,
    messages: result.result?.messages ?? [],
    pagination: result.result?.pagination,
  };
}

export async function keybaseEdit(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  messageId: unknown;
  text: string;
  timeoutMs?: number;
}): Promise<{ ok: true; id?: string }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const body = params.text.trim();
  if (!body) {
    throw new Error("Keybase edit requires non-empty message text");
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const payload: Record<string, unknown> = {
    method: "edit",
    params: {
      options: {
        ...buildTargetOptions({ target: parsed, selfUsername: self.username }),
        message_id: normalizeMessageId(params.messageId),
        message: { body },
      },
    },
  };
  const response = await runKeybaseChatApi<{ result?: { id?: unknown } }>({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  const id = response.result?.id;
  return { ok: true, id: typeof id === "number" || typeof id === "string" ? String(id) : undefined };
}

export async function keybaseDelete(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  messageId: unknown;
  timeoutMs?: number;
}): Promise<{ ok: true; id?: string }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const payload: Record<string, unknown> = {
    method: "delete",
    params: {
      options: {
        ...buildTargetOptions({ target: parsed, selfUsername: self.username }),
        message_id: normalizeMessageId(params.messageId),
      },
    },
  };
  const response = await runKeybaseChatApi<{ result?: { id?: unknown } }>({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  const id = response.result?.id;
  return { ok: true, id: typeof id === "number" || typeof id === "string" ? String(id) : undefined };
}

export async function keybasePin(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  messageId: unknown;
  timeoutMs?: number;
}): Promise<{ ok: true }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const payload: Record<string, unknown> = {
    method: "pin",
    params: {
      options: {
        ...buildTargetOptions({ target: parsed, selfUsername: self.username }),
        message_id: normalizeMessageId(params.messageId),
      },
    },
  };
  await runKeybaseChatApi({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  return { ok: true };
}

export async function keybaseUnpin(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  messageId: unknown;
  timeoutMs?: number;
}): Promise<{ ok: true }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const payload: Record<string, unknown> = {
    method: "unpin",
    params: {
      options: {
        ...buildTargetOptions({ target: parsed, selfUsername: self.username }),
        message_id: normalizeMessageId(params.messageId),
      },
    },
  };
  await runKeybaseChatApi({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  return { ok: true };
}

export async function keybaseGetMessage(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  messageId: unknown;
  timeoutMs?: number;
}): Promise<{ ok: true; message: unknown }> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const payload: Record<string, unknown> = {
    method: "get",
    params: {
      options: {
        ...buildTargetOptions({ target: parsed, selfUsername: self.username }),
        message_ids: [normalizeMessageId(params.messageId)],
      },
    },
  };
  const response = await runKeybaseChatApi<{ result?: { messages?: Array<{ msg?: unknown }> } }>({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  const message = response.result?.messages?.[0]?.msg ?? null;
  if (!message) {
    throw new Error("Keybase get returned no messages");
  }
  return { ok: true, message };
}

export async function keybaseEmojiList(params: {
  account: ResolvedKeybaseAccount;
  timeoutMs?: number;
}): Promise<{ ok: true; emojis: unknown }> {
  const payload: Record<string, unknown> = {
    method: "emojilist",
  };
  const response = await runKeybaseChatApi<{ result?: { emojis?: unknown } }>({
    account: params.account,
    payload,
    timeoutMs: params.timeoutMs,
  });
  return { ok: true, emojis: response.result?.emojis ?? null };
}

