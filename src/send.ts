import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveKeybaseSelf, runKeybaseChatApi, runKeybaseCommand } from "./exec.js";
import { getKeybaseRuntime } from "./runtime.js";
import { parseKeybaseTarget } from "./targets.js";
import { stripLeadingOpenClawSubagentBanner, toKeybaseSafeFormatting } from "./formatting.js";
import { buildChannel, readErrorMessage } from "./keybase-api.js";
import type { KeybaseChatApiResponse } from "./keybase-api.js";
import { asRecord } from "./util.js";
import type { ParsedKeybaseTarget, ResolvedKeybaseAccount } from "./types.js";

type SendKeybaseOptions = {
  account: ResolvedKeybaseAccount;
  to: string;
  text: string;
  replyToId?: string | null;
  timeoutMs?: number;
};

export type SendKeybaseResult = {
  target: string;
  messageId?: string;
};

function extractMessageId(response: KeybaseChatApiResponse): string | undefined {
  const result = asRecord(response.result);
  if (!result) {
    return undefined;
  }
  const direct = result.message_id ?? result.msg_id ?? result.id;
  if (typeof direct === "string" || typeof direct === "number") {
    return String(direct);
  }
  const message = asRecord(result.message);
  if (!message) {
    return undefined;
  }
  const nestedId = message.id ?? message.message_id ?? message.msg_id;
  if (typeof nestedId === "string" || typeof nestedId === "number") {
    return String(nestedId);
  }
  return undefined;
}

function normalizeReplyToId(raw?: string | null): number | string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const asNumber = Number(trimmed);
  if (Number.isSafeInteger(asNumber) && asNumber > 0) {
    return asNumber;
  }
  return trimmed;
}

function buildSendPayload(params: {
  target: ParsedKeybaseTarget;
  text: string;
  replyToId?: string | null;
  selfUsername?: string;
}): Record<string, unknown> {
  const body = params.text.trim();
  if (!body) {
    throw new Error("Keybase message text must be non-empty");
  }
  const options: Record<string, unknown> =
    params.target.kind === "conv"
      ? {
          // Matches the working bridge payload:
          // options.conversation_id (top-level), not options.channel.conversation_id
          conversation_id: params.target.conversationId,
          message: { body },
        }
      : {
          channel: buildChannel({ target: params.target, selfUsername: params.selfUsername }),
          message: { body },
        };
  const replyTo = normalizeReplyToId(params.replyToId);
  if (replyTo !== undefined) {
    options.reply_to = replyTo;
  }
  return {
    method: "send",
    params: {
      options,
    },
  };
}

function buildAttachPayload(params: {
  target: ParsedKeybaseTarget;
  filePath: string;
  title?: string;
  replyToId?: string | null;
  selfUsername?: string;
}): Record<string, unknown> {
  const filename = params.filePath.trim();
  if (!filename) {
    throw new Error("Keybase attachment filename must be non-empty");
  }
  const title = params.title?.trim();
  const options: Record<string, unknown> =
    params.target.kind === "conv"
      ? {
          conversation_id: params.target.conversationId,
          filename,
          ...(title ? { title } : {}),
        }
      : {
          channel: buildChannel({ target: params.target, selfUsername: params.selfUsername }),
          filename,
          ...(title ? { title } : {}),
        };
  const replyTo = normalizeReplyToId(params.replyToId);
  if (replyTo !== undefined) {
    options.reply_to = replyTo;
  }
  return {
    method: "attach",
    params: {
      options,
    },
  };
}

function expandHomePath(raw: string): string {
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function collectAttachmentCandidateBases(): string[] {
  const bases = new Set<string>();
  bases.add(process.cwd());
  bases.add(os.homedir());

  try {
    const cfg = getKeybaseRuntime().config.loadConfig() as Record<string, unknown> | undefined;
    const agents = (cfg?.agents ?? {}) as Record<string, unknown>;
    const defaults = (agents.defaults ?? {}) as Record<string, unknown>;
    const defaultWorkspace = defaults.workspace;
    if (typeof defaultWorkspace === "string" && defaultWorkspace.trim()) {
      bases.add(defaultWorkspace.trim());
    }
    const list = agents.list;
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (!entry || typeof entry !== "object") {
          continue;
        }
        const workspace = (entry as Record<string, unknown>).workspace;
        if (typeof workspace === "string" && workspace.trim()) {
          bases.add(workspace.trim());
        }
      }
    }
  } catch {
    // Best-effort fallback only.
  }
  return [...bases];
}

export async function resolveLocalAttachmentPath(filePath: string): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed) {
    return trimmed;
  }
  const expanded = expandHomePath(trimmed);
  if (path.isAbsolute(expanded)) {
    return expanded;
  }
  const normalizedRelative = expanded.replace(/^\.\/+/, "");
  const candidates = collectAttachmentCandidateBases().map((base) =>
    path.resolve(base, normalizedRelative),
  );
  for (const candidate of candidates) {
    // eslint-disable-next-line no-await-in-loop
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return path.resolve(process.cwd(), expanded);
}

function isV1OptionsShapeError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("invalid send v1 options") ||
    m.includes("need channel or conversation_id") ||
    m.includes("need channel or conversation id")
  );
}

async function tryKeybaseChatSendFallback(params: {
  account: ResolvedKeybaseAccount;
  target: ParsedKeybaseTarget;
  text: string;
  timeoutMs?: number;
}): Promise<void> {
  const body = params.text.trim();
  if (!body) {
    return;
  }
  if (params.target.kind === "user") {
    await runKeybaseCommand({
      account: params.account,
      args: ["chat", "send", params.target.username, body],
      timeoutMs: params.timeoutMs,
    });
    return;
  }
  if (params.target.kind === "team") {
    await runKeybaseCommand({
      account: params.account,
      args: ["chat", "send", "--channel", params.target.topic, params.target.team, body],
      timeoutMs: params.timeoutMs,
    });
  }
}

export async function sendMessageKeybase(params: SendKeybaseOptions): Promise<SendKeybaseResult> {
  const core = getKeybaseRuntime();
  const sanitized = toKeybaseSafeFormatting(stripLeadingOpenClawSubagentBanner(params.text ?? ""));
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  if (!sanitized.trim()) {
    // Don't emit empty/no-op messages after formatting/suppression.
    return { target: parsed.normalized };
  }
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });

  // Keybase rejects messages over 10,000 bytes. Always chunk defensively here
  // (even if higher-level dispatchers also chunk) so delivery never silently fails.
  const maxChunkChars = 8000;
  const chunks = core.channel.text.chunkMarkdownText(sanitized, maxChunkChars);

  let lastMessageId: string | undefined;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = (chunks[i] ?? "").trim();
    if (!chunk) {
      continue;
    }
    const payload = buildSendPayload({
      target: parsed,
      text: chunk,
      replyToId: i === 0 ? params.replyToId : undefined,
      selfUsername: self.username,
    });
    let response: KeybaseChatApiResponse;
    try {
      response = await runKeybaseChatApi<KeybaseChatApiResponse>({
        account: params.account,
        payload,
        timeoutMs: params.timeoutMs,
      });
      const error = readErrorMessage(response);
      if (error) {
        throw new Error(error);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If Keybase rejects the JSON channel form for DMs/teams, fall back to
      // the `keybase chat send ...` CLI form, which works in more setups.
      if (parsed.kind !== "conv" && isV1OptionsShapeError(msg)) {
        await tryKeybaseChatSendFallback({
          account: params.account,
          target: parsed,
          text: chunk,
          timeoutMs: params.timeoutMs,
        });
        continue;
      }
      throw new Error(`keybase send failed: ${msg}`);
    }
    lastMessageId = extractMessageId(response as KeybaseChatApiResponse) ?? lastMessageId;
  }

  return {
    target: parsed.normalized,
    messageId: lastMessageId,
  };
}

export async function sendMediaKeybase(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  text: string;
  mediaUrl: string;
  replyToId?: string | null;
  timeoutMs?: number;
}): Promise<SendKeybaseResult> {
  // Backwards-compatible behavior: treat mediaUrl as a URL line.
  const mediaLine = params.mediaUrl.trim();
  const text = params.text.trim();
  const combined = [text, mediaLine].filter(Boolean).join(text && mediaLine ? "\n\n" : "");
  return await sendMessageKeybase({
    account: params.account,
    to: params.to,
    text: combined,
    replyToId: params.replyToId,
    timeoutMs: params.timeoutMs,
  });
}

export async function sendAttachmentKeybase(params: {
  account: ResolvedKeybaseAccount;
  to: string;
  filePath: string;
  title?: string;
  replyToId?: string | null;
  timeoutMs?: number;
}): Promise<SendKeybaseResult> {
  const parsed = parseKeybaseTarget(params.to);
  if (!parsed) {
    throw new Error(`Invalid Keybase target: ${params.to}`);
  }
  const resolvedFilePath = await resolveLocalAttachmentPath(params.filePath);
  const self = await resolveKeybaseSelf({ account: params.account, timeoutMs: 5000 });
  const title = params.title ? toKeybaseSafeFormatting(stripLeadingOpenClawSubagentBanner(params.title)) : undefined;
  const payload = buildAttachPayload({
    target: parsed,
    filePath: resolvedFilePath,
    title: title?.trim() || undefined,
    replyToId: params.replyToId,
    selfUsername: self.username,
  });
  let response: KeybaseChatApiResponse;
  try {
    response = await runKeybaseChatApi<KeybaseChatApiResponse>({
      account: params.account,
      payload,
      timeoutMs: params.timeoutMs,
    });
    const error = readErrorMessage(response);
    if (error) {
      throw new Error(error);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`keybase attach failed: ${msg}`);
  }
  return {
    target: parsed.normalized,
    messageId: extractMessageId(response as KeybaseChatApiResponse),
  };
}
