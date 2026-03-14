import { formatKeybaseConversationLabel } from "./targets.js";
import type { KeybaseInboundMessage } from "./types.js";
import { asRecord, readStringField } from "./util.js";

type KeybaseRecord = Record<string, unknown>;

function readId(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) {
        return trimmed;
      }
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      const n = Math.trunc(value);
      if (n > 0) {
        return String(n);
      }
    }
  }
  return undefined;
}

function readMessageRecord(root: KeybaseRecord): KeybaseRecord | null {
  const msg = asRecord(root.msg);
  const message = asRecord(root.message);
  const event = asRecord(root.event);
  const nestedMsg = msg ? asRecord(msg.msg) : null;
  const nestedMessage = msg ? asRecord(msg.message) : null;
  const candidates = [nestedMsg, nestedMessage, msg, message, event, root].filter(
    (value): value is KeybaseRecord => Boolean(value),
  );
  for (const candidate of candidates) {
    if (
      candidate.content ||
      candidate.channel ||
      candidate.sender ||
      candidate.conversation_id ||
      candidate.conv_id
    ) {
      return candidate;
    }
  }
  return candidates[0] ?? null;
}

function parseTimestamp(message: KeybaseRecord): number {
  const sentAtMs = message.sent_at_ms;
  if (typeof sentAtMs === "number" && Number.isFinite(sentAtMs) && sentAtMs > 0) {
    return sentAtMs;
  }
  const sentAt = message.sent_at;
  if (typeof sentAt === "number" && Number.isFinite(sentAt) && sentAt > 0) {
    return sentAt > 10_000_000_000 ? sentAt : sentAt * 1000;
  }
  const ctime = message.ctime;
  if (typeof ctime === "number" && Number.isFinite(ctime) && ctime > 0) {
    return ctime > 10_000_000_000 ? ctime : ctime * 1000;
  }
  const timestamp = message.timestamp;
  if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
    return timestamp > 10_000_000_000 ? timestamp : timestamp * 1000;
  }
  return Date.now();
}

function parseChatType(params: {
  membersType?: string;
  conversationName?: string;
}): "direct" | "group" | "channel" {
  const membersType = params.membersType?.toLowerCase();
  if (membersType === "team") {
    return "channel";
  }
  // Keybase impteam/impteamnative conversations are "DM-like", even when they
  // contain 3+ participants (group DMs). Treat them as direct for policy.
  if (membersType && membersType.startsWith("impteam")) {
    return "direct";
  }
  const conversationName = params.conversationName?.trim() ?? "";
  if (!conversationName) {
    return "direct";
  }
  const members = conversationName.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (members.length > 2) {
    return "group";
  }
  return "direct";
}

function buildFallbackConversationId(params: {
  membersType?: string;
  conversationName?: string;
  messageId?: string;
  timestamp: number;
}): string {
  const part = params.conversationName?.trim() || params.messageId || String(params.timestamp);
  const prefix = params.membersType?.trim() || "chat";
  return `${prefix}:${part}`;
}

export function parseKeybaseListenEvent(params: {
  payload: unknown;
  selfUsername?: string;
}): KeybaseInboundMessage | null {
  const root = asRecord(params.payload);
  if (!root) {
    return null;
  }
  const rootType = readStringField(root.type);
  if (rootType && !rootType.toLowerCase().includes("chat")) {
    return null;
  }
  const message = readMessageRecord(root);
  if (!message) {
    return null;
  }
  const channel = asRecord(message.channel);
  const sender = asRecord(message.sender) ?? asRecord(message.from);
  const content = asRecord(message.content);
  const text = content ? asRecord(content.text) : null;

  const contentType = readStringField(content?.type, message.type) ?? "text";
  const attachment = contentType.toLowerCase() === "attachment" ? asRecord(content?.attachment) : null;
  const attachmentObject = attachment ? asRecord(attachment.object) : null;
  const attachmentPreview = attachment ? asRecord(attachment.preview) : null;
  const attachmentFilename = readStringField(attachmentObject?.filename, attachmentPreview?.filename);
  const attachmentMimeType = readStringField(attachmentObject?.mimeType, attachmentPreview?.mimeType);
  const attachmentTitle = readStringField(attachmentObject?.title);
  const attachmentSize = typeof attachmentObject?.size === "number" ? attachmentObject.size : undefined;

  const body = readStringField(
    (text as any)?.body,
    (content as any)?.body,
    (message as any).body,
    asRecord((message as any).message)?.body,
    attachmentTitle,
    attachmentFilename,
  );
  const normalizedBody = body ?? (contentType !== "text" ? `[Keybase ${contentType}]` : "");
  if (!normalizedBody.trim()) {
    return null;
  }

  const senderUsername = readStringField(
    (sender as any)?.username,
    (sender as any)?.name,
    (message as any).sender_username,
  );
  if (!senderUsername) {
    return null;
  }
  const senderId = readStringField((sender as any)?.uid, (sender as any)?.id, (message as any).sender_uid);
  const senderLabel = senderId ? `${senderUsername} (${senderId})` : senderUsername;

  const conversationId =
    readStringField(
      (message as any).conversation_id,
      (message as any).conv_id,
      (channel as any)?.conversation_id,
      (channel as any)?.conv_id,
      asRecord((message as any).conversation)?.id,
    ) ??
    buildFallbackConversationId({
      membersType: readStringField((channel as any)?.members_type),
      conversationName: readStringField((channel as any)?.name),
      messageId: readId((message as any).id, (message as any).msg_id),
      timestamp: parseTimestamp(message),
    });

  const membersType = readStringField((channel as any)?.members_type, (message as any).members_type);
  const conversationName = readStringField((channel as any)?.name, (message as any).channel_name);
  const topicName = readStringField((channel as any)?.topic_name, (message as any).topic_name);
  const teamName = membersType?.toLowerCase() === "team" ? conversationName : undefined;
  const chatType = parseChatType({
    membersType,
    conversationName,
  });
  const messageId = readId((message as any).id, (message as any).msg_id, (message as any).message_id);
  const replyToId = readId(
    (message as any).reply_to,
    (message as any).replyto,
    (message as any).replyTo,
    (text as any)?.reply_to,
    (text as any)?.replyto,
    (text as any)?.replyTo,
    asRecord((message as any).reply_to)?.id,
    asRecord((message as any).replyTo)?.id,
  );
  const timestamp = parseTimestamp(message);
  const conversationLabel = formatKeybaseConversationLabel({
    conversationId,
    conversationName,
    teamName,
    topicName,
  });
  const selfUsername = params.selfUsername?.trim().toLowerCase();
  const isFromSelf = Boolean(selfUsername && senderUsername.toLowerCase() === selfUsername);

  return {
    conversationId,
    messageId,
    replyToId,
    timestamp,
    senderUsername,
    senderId,
    senderLabel,
    contentType,
    attachment:
      attachment || attachmentTitle || attachmentFilename || attachmentMimeType
        ? {
            filename: attachmentFilename,
            mimeType: attachmentMimeType,
            title: attachmentTitle,
            size: attachmentSize,
          }
        : undefined,
    body: normalizedBody.trim(),
    rawBody: normalizedBody,
    isGroup: chatType !== "direct",
    chatType,
    isFromSelf,
    membersType,
    conversationName,
    teamName,
    topicName,
    conversationLabel,
    raw: params.payload,
  };
}

