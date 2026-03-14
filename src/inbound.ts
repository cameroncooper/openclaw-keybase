import fs from "node:fs/promises";
import {
  buildPendingHistoryContextFromMap,
  clearHistoryEntriesIfEnabled,
  createReplyPrefixOptions,
  logInboundDrop,
  recordPendingHistoryEntryIfEnabled,
  resolveControlCommandGate,
  resolveChannelMediaMaxBytes,
  resolveMentionGatingWithBypass,
  resolveSenderCommandAuthorization,
  type HistoryEntry,
  type OpenClawConfig,
  type RuntimeEnv,
  withTempDownloadPath,
} from "openclaw/plugin-sdk";
import { runKeybaseChatApi } from "./exec.js";
import { sendAttachmentKeybase, sendMessageKeybase } from "./send.js";
import { formatKeybaseConversationLabel } from "./targets.js";
import {
  isSenderAllowed,
  normalizeAllowFromEntries,
  resolveGroupConfig,
  resolveReplyGateMode,
} from "./inbound-policy.js";
import { evaluateSmartHeuristic, isPresenceCheckMessage, maybeRunSmartClassifier } from "./inbound-gate.js";
import { getKeybaseRuntime } from "./runtime.js";
import {
  CHANNEL_ID,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_SMART_GATE_RECENT_BOT_WITHIN_MS,
  type CoreConfig,
  type KeybaseInboundMessage,
  type ResolvedKeybaseAccount,
} from "./types.js";
import { asRecord, isHttpUrl, readStringField } from "./util.js";

export { evaluateSmartHeuristic, parseClassifierDecision } from "./inbound-gate.js";

type ConversationTurn = {
  sender: string;
  body: string;
  timestamp: number;
  isBot: boolean;
  messageId?: string;
};

type KeybaseReplyContext = {
  senderUsername?: string;
  body?: string;
};

const pendingHistories = new Map<string, HistoryEntry[]>();
const conversationTurns = new Map<string, ConversationTurn[]>();
const botMessageIdsByConversation = new Map<string, string[]>();
const lastBotReplyAtByConversation = new Map<string, number>();

function normalizeKeybaseApiMessageId(raw?: string): number | string | undefined {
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

function extractSenderUsernameFromMessage(rawMessage: unknown): string | undefined {
  const message = asRecord(rawMessage);
  if (!message) {
    return undefined;
  }
  const nestedMsg = asRecord(message.msg);
  const nestedMessage = asRecord(message.message);
  const senderCandidates = [
    asRecord(message.sender),
    asRecord(message.from),
    nestedMsg ? asRecord(nestedMsg.sender) : null,
    nestedMsg ? asRecord(nestedMsg.from) : null,
    nestedMessage ? asRecord(nestedMessage.sender) : null,
    nestedMessage ? asRecord(nestedMessage.from) : null,
  ];
  for (const sender of senderCandidates) {
    if (!sender) {
      continue;
    }
    const username = readStringField(sender.username, sender.name, sender.uid, sender.id);
    if (username) {
      return username;
    }
  }
  return readStringField(
    message.sender_username,
    nestedMsg?.sender_username,
    nestedMessage?.sender_username,
  );
}

function extractMessageBodyFromMessage(rawMessage: unknown): string | undefined {
  const message = asRecord(rawMessage);
  if (!message) {
    return undefined;
  }
  const nestedMsg = asRecord(message.msg);
  const nestedMessage = asRecord(message.message);
  const candidates = [nestedMsg, nestedMessage, message].filter(
    (value): value is Record<string, unknown> => Boolean(value),
  );
  for (const candidate of candidates) {
    const content = asRecord(candidate.content);
    const text = content ? asRecord(content.text) : null;
    const attachment = content ? asRecord(content.attachment) : null;
    const attachmentObject = attachment ? asRecord(attachment.object) : null;
    const attachmentPreview = attachment ? asRecord(attachment.preview) : null;
    const body = readStringField(
      text?.body,
      content?.body,
      candidate.body,
      asRecord(candidate.message)?.body,
      attachmentObject?.title,
      attachmentObject?.filename,
      attachmentPreview?.title,
      attachmentPreview?.filename,
    );
    if (body) {
      return body;
    }
    const contentType = readStringField(content?.type, candidate.type);
    if (contentType && contentType.toLowerCase() !== "text") {
      return `[Keybase ${contentType}]`;
    }
  }
  return undefined;
}

export function extractReplyContextFromMessage(rawMessage: unknown): KeybaseReplyContext | null {
  const senderUsername = extractSenderUsernameFromMessage(rawMessage);
  const body = extractMessageBodyFromMessage(rawMessage);
  if (!senderUsername && !body) {
    return null;
  }
  return {
    senderUsername,
    body,
  };
}

function buildKeybaseDownloadChannel(message: KeybaseInboundMessage): Record<string, unknown> | null {
  const membersType = message.membersType?.trim();
  const name = message.conversationName?.trim();
  if (!membersType || !name) {
    return null;
  }
  const lower = membersType.toLowerCase();
  if (lower === "team") {
    return {
      name,
      members_type: "team",
      topic_name: message.topicName?.trim() || "general",
    };
  }
  return {
    name,
    members_type: membersType,
  };
}


function pushConversationTurn(conversationId: string, entry: ConversationTurn, limit: number) {
  const history = conversationTurns.get(conversationId) ?? [];
  history.push(entry);
  while (history.length > limit) {
    history.shift();
  }
  conversationTurns.set(conversationId, history);
  if (conversationTurns.size > 1000) {
    const first = conversationTurns.keys().next().value;
    if (first) {
      conversationTurns.delete(first);
    }
  }
}

function rememberBotMessage(params: {
  conversationId: string;
  messageId?: string;
  timestamp: number;
}) {
  lastBotReplyAtByConversation.set(params.conversationId, params.timestamp);
  cacheKnownBotMessageId({
    conversationId: params.conversationId,
    messageId: params.messageId,
  });
}

function cacheKnownBotMessageId(params: { conversationId: string; messageId?: string }) {
  if (!params.messageId) {
    return;
  }
  const messageId = params.messageId.trim();
  if (!messageId) {
    return;
  }
  const ids = botMessageIdsByConversation.get(params.conversationId) ?? [];
  if (!ids.includes(messageId)) {
    ids.push(messageId);
  }
  while (ids.length > 250) {
    ids.shift();
  }
  botMessageIdsByConversation.set(params.conversationId, ids);
}

function hasKnownBotMessageId(params: { conversationId: string; messageId?: string }): boolean {
  const messageId = params.messageId?.trim();
  if (!messageId) {
    return false;
  }
  const ids = botMessageIdsByConversation.get(params.conversationId) ?? [];
  return ids.includes(messageId);
}

async function resolveReplyContextFromParentMessage(params: {
  account: ResolvedKeybaseAccount;
  conversationId: string;
  replyToId?: string;
}): Promise<KeybaseReplyContext | null> {
  const replyToId = params.replyToId?.trim();
  if (!replyToId) {
    return null;
  }
  const apiMessageId = normalizeKeybaseApiMessageId(replyToId);
  if (apiMessageId === undefined) {
    return null;
  }
  try {
    const response = await runKeybaseChatApi<{
      result?: { messages?: Array<{ msg?: unknown }> };
    }>({
      account: params.account,
      payload: {
        method: "get",
        params: {
          options: {
            conversation_id: params.conversationId,
            message_ids: [apiMessageId],
          },
        },
      },
      timeoutMs: 3000,
    });
    const parentMessage = response.result?.messages?.[0]?.msg;
    if (!parentMessage) {
      return null;
    }
    return extractReplyContextFromMessage(parentMessage);
  } catch {
    return null;
  }
}

async function resolveReplyToBotImplicitMention(params: {
  account: ResolvedKeybaseAccount;
  conversationId: string;
  replyToId?: string;
  selfUsername?: string;
  replyContext?: KeybaseReplyContext | null;
}): Promise<boolean> {
  const replyToId = params.replyToId?.trim();
  if (!replyToId) {
    return false;
  }
  const replyContext =
    params.replyContext !== undefined
      ? params.replyContext
      : await resolveReplyContextFromParentMessage({
          account: params.account,
          conversationId: params.conversationId,
          replyToId,
        });
  const parentSender = replyContext?.senderUsername?.trim().toLowerCase();
  if (!parentSender) {
    return false;
  }
  const selfNames = new Set(
    [params.selfUsername, params.account.accountId]
      .map((value) => value?.trim().toLowerCase())
      .filter(Boolean) as string[],
  );
  if (!selfNames.has(parentSender)) {
    return false;
  }
  cacheKnownBotMessageId({
    conversationId: params.conversationId,
    messageId: replyToId,
  });
  return true;
}


async function deliverKeybaseReply(params: {
  payload: { text?: string; mediaUrls?: string[]; mediaUrl?: string; replyToId?: string };
  account: ResolvedKeybaseAccount;
  target: string;
  conversationId: string;
  cfg: OpenClawConfig;
  statusSink?: (patch: { lastOutboundAt?: number }) => void;
}) {
  const core = getKeybaseRuntime();
  const text = params.payload.text ?? "";
  const mediaUrls =
    params.payload.mediaUrls?.length && params.payload.mediaUrls.length > 0
      ? params.payload.mediaUrls
      : params.payload.mediaUrl
        ? [params.payload.mediaUrl]
        : [];
  if (!text.trim() && mediaUrls.length === 0) {
    return;
  }

  const maxBytes =
    resolveChannelMediaMaxBytes({
      cfg: params.cfg,
      resolveChannelLimitMb: () => undefined,
      accountId: params.account.accountId,
    }) ?? 50 * 1024 * 1024;

  let remainingText = text.trim();
  const failedMedia: string[] = [];
  let lastResultMessageId: string | undefined;
  const sendTimestampBase = Date.now();

  for (let i = 0; i < mediaUrls.length; i += 1) {
    const src = mediaUrls[i]?.trim();
    if (!src) {
      continue;
    }
    try {
      const title = i === 0 && remainingText ? remainingText : undefined;
      const attachResult = !isHttpUrl(src)
        ? await sendAttachmentKeybase({
            account: params.account,
            to: params.target,
            filePath: src,
            title,
            replyToId: params.payload.replyToId,
          })
        : await (async () => {
            const media = await core.media.loadWebMedia(src, { maxBytes });
            const fileName = media.fileName ?? "attachment.bin";
            return await withTempDownloadPath(
              { prefix: "keybase-attach", fileName },
              async (tmpPath) => {
                await fs.writeFile(tmpPath, media.buffer);
                return await sendAttachmentKeybase({
                  account: params.account,
                  to: params.target,
                  filePath: tmpPath,
                  title,
                  replyToId: params.payload.replyToId,
                });
              },
            );
          })();
      lastResultMessageId = attachResult.messageId ?? lastResultMessageId;
      rememberBotMessage({
        conversationId: params.conversationId,
        messageId: attachResult.messageId,
        timestamp: sendTimestampBase,
      });
      pushConversationTurn(
        params.conversationId,
        {
          sender: "assistant",
          body: title ? `${title} [attachment]` : "[attachment]",
          timestamp: sendTimestampBase,
          isBot: true,
          messageId: attachResult.messageId,
        },
        120,
      );
      if (i === 0 && remainingText) {
        remainingText = "";
      }
    } catch {
      failedMedia.push(src);
    }
  }

  // If any uploads failed (or we only had text), fall back to sending a text message.
  const mediaBlock = failedMedia.map((url) => `Attachment: ${url}`).join("\n");
  const combined = [remainingText, mediaBlock].filter(Boolean).join(remainingText && mediaBlock ? "\n\n" : "");
  let result: { target: string; messageId?: string } | null = null;
  if (combined.trim()) {
    result = await sendMessageKeybase({
      account: params.account,
      to: params.target,
      text: combined,
      replyToId: params.payload.replyToId,
    });
    lastResultMessageId = result.messageId ?? lastResultMessageId;
  }

  const now = Date.now();
  if (result?.messageId) {
    rememberBotMessage({
      conversationId: params.conversationId,
      messageId: result.messageId,
      timestamp: now,
    });
  }
  if (result && combined.trim()) {
    pushConversationTurn(
      params.conversationId,
      {
        sender: "assistant",
        body: combined,
        timestamp: now,
        isBot: true,
        messageId: result.messageId,
      },
      120,
    );
  }
  params.statusSink?.({ lastOutboundAt: now });
  core.channel.activity.record({
    channel: CHANNEL_ID,
    accountId: params.account.accountId,
    direction: "outbound",
    at: now,
  });
}

export async function handleKeybaseInbound(params: {
  message: KeybaseInboundMessage;
  account: ResolvedKeybaseAccount;
  config: CoreConfig;
  runtime: RuntimeEnv;
  selfUsername?: string;
  statusSink?: (patch: {
    lastInboundAt?: number;
    lastOutboundAt?: number;
    lastError?: string | null;
  }) => void;
}): Promise<void> {
  const core = getKeybaseRuntime();
  const { message, account, config, runtime, statusSink } = params;
  const cfg = config as OpenClawConfig;

  const rawBody = message.body?.trim() ?? "";
  if (!rawBody) {
    return;
  }

  const now = message.timestamp || Date.now();
  statusSink?.({ lastInboundAt: now });
  core.channel.activity.record({
    channel: CHANNEL_ID,
    accountId: account.accountId,
    direction: "inbound",
    at: now,
  });

  pushConversationTurn(
    message.conversationId,
    {
      sender: message.senderUsername,
      body: rawBody,
      timestamp: now,
      isBot: message.isFromSelf,
      messageId: message.messageId,
    },
    120,
  );

  if (message.isFromSelf) {
    rememberBotMessage({
      conversationId: message.conversationId,
      messageId: message.messageId,
      timestamp: now,
    });
    return;
  }

  const dmPolicy = account.config.dmPolicy ?? "pairing";
  const defaultGroupPolicy = config.channels?.defaults?.groupPolicy;
  const groupPolicy = account.config.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
  const accountAllowFrom = normalizeAllowFromEntries(account.config.allowFrom);
  const storeAllowFrom = await core.channel.pairing.readAllowFromStore(CHANNEL_ID).catch(() => []);
  const storeAllow = normalizeAllowFromEntries(storeAllowFrom);

  // Group DMs (impteam/impteamnative with 3+ participants) are treated as "direct"
  // chats for policy and reply gating. To keep them safe without per-conversation
  // config, require that *all* non-self participants are allowlisted (or dmPolicy=open).
  const membersType = message.membersType?.trim().toLowerCase() ?? "";
  const conversationName = message.conversationName?.trim() ?? "";
  const isImpteamConversation = Boolean(membersType && membersType.startsWith("impteam"));
  const participants = isImpteamConversation && conversationName.includes(",")
    ? conversationName
        .split(",")
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean)
    : [];
  const selfNames = new Set(
    [params.selfUsername, account.accountId]
      .map((v) => v?.trim().toLowerCase())
      .filter(Boolean) as string[],
  );
  const otherParticipants = participants.filter((p) => !selfNames.has(p));
  const isGroupDm = isImpteamConversation && otherParticipants.length > 1;
  const effectiveDmAllowFrom = dedupeStrings([...accountAllowFrom, ...storeAllow]);
  if (isGroupDm && dmPolicy !== "open") {
    const allAllowed =
      effectiveDmAllowFrom.includes("*") ||
      otherParticipants.every((username) =>
        isSenderAllowed({
          senderUsername: username,
          senderId: undefined,
          allowFrom: effectiveDmAllowFrom,
        }),
      );
    if (!allAllowed) {
      runtime.log?.(
        `keybase: drop group DM ${message.conversationId} (participant not allowlisted; dmPolicy=${dmPolicy})`,
      );
      return;
    }
  }

  // Reply gating: treat group DMs like group chats (mention/heuristic/smart) even
  // though they are
  // policy-scoped as "direct" for allowlisting. This avoids always-reply behavior in
  // multi-party DMs.
  const treatAsGroupForGating = message.isGroup || isGroupDm;

  const groupInfo = resolveGroupConfig({ account, message });
  const groupAllowFrom = normalizeAllowFromEntries(groupInfo.groupConfig?.allowFrom);
  const outerGroupAllow = normalizeAllowFromEntries(account.config.groupAllowFrom);
  const effectiveGroupAllowFrom =
    groupAllowFrom.length > 0
      ? dedupeStrings([...groupAllowFrom, ...storeAllow])
      : dedupeStrings([...outerGroupAllow, ...storeAllow]);

  const configuredAllowForCommand = message.isGroup
    ? effectiveGroupAllowFrom
    : dedupeStrings([...accountAllowFrom, ...storeAllow]);
  const commandAuth = await resolveSenderCommandAuthorization({
    cfg,
    rawBody,
    isGroup: message.isGroup,
    dmPolicy,
    configuredAllowFrom: configuredAllowForCommand,
    senderId: message.senderUsername,
    isSenderAllowed: (senderId, allowFrom) =>
      isSenderAllowed({
        senderUsername: senderId,
        senderId: message.senderId,
        allowFrom,
      }),
    readAllowFromStore: () => core.channel.pairing.readAllowFromStore(CHANNEL_ID),
    shouldComputeCommandAuthorized: core.channel.commands.shouldComputeCommandAuthorized,
    resolveCommandAuthorizedFromAuthorizers: core.channel.commands.resolveCommandAuthorizedFromAuthorizers,
  });
  const hasControlCommand = core.channel.text.hasControlCommand(rawBody, cfg);
  const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
    cfg,
    surface: CHANNEL_ID,
  });
  const useAccessGroups = cfg.commands?.useAccessGroups !== false;
  const commandGate = resolveControlCommandGate({
    useAccessGroups,
    authorizers: [
      {
        configured: commandAuth.effectiveAllowFrom.length > 0,
        allowed: commandAuth.senderAllowedForCommands,
      },
    ],
    allowTextCommands,
    hasControlCommand,
  });
  const commandAuthorized = commandGate.commandAuthorized;

  if (message.isGroup) {
    if (groupPolicy === "disabled") {
      runtime.log?.(
        `keybase: drop group message ${message.conversationId} (groupPolicy=disabled)`,
      );
      return;
    }
    if (groupPolicy === "allowlist" && !groupInfo.allowlisted) {
      runtime.log?.(
        `keybase: drop group message ${message.conversationId} (not in allowlist)`,
      );
      return;
    }
    if (!groupInfo.allowlisted && groupInfo.groupConfig?.enabled === false) {
      runtime.log?.(`keybase: drop group message ${message.conversationId} (group disabled)`);
      return;
    }
    if (
      effectiveGroupAllowFrom.length > 0 &&
      !isSenderAllowed({
        senderUsername: message.senderUsername,
        senderId: message.senderId,
        allowFrom: effectiveGroupAllowFrom,
      })
    ) {
      runtime.log?.(
        `keybase: drop group sender ${message.senderLabel} (not in groupAllowFrom)`,
      );
      return;
    }
  } else {
    if (dmPolicy === "disabled") {
      runtime.log?.(`keybase: drop DM sender=${message.senderLabel} (dmPolicy=disabled)`);
      return;
    }
    if (dmPolicy !== "open") {
      const dmAllowed = isSenderAllowed({
        senderUsername: message.senderUsername,
        senderId: message.senderId,
        allowFrom: commandAuth.effectiveAllowFrom,
      });
      if (!dmAllowed) {
        if (dmPolicy === "pairing") {
          const { code, created } = await core.channel.pairing.upsertPairingRequest({
            channel: CHANNEL_ID,
            id: message.senderUsername.toLowerCase(),
            meta: { name: message.senderUsername },
          });
          if (created) {
            try {
              const pairingReply = core.channel.pairing.buildPairingReply({
                channel: CHANNEL_ID,
                idLine: `Your Keybase id: ${message.senderUsername}`,
                code,
              });
              await sendMessageKeybase({
                account,
                to: `user:${message.senderUsername}`,
                text: pairingReply,
              });
              statusSink?.({ lastOutboundAt: Date.now() });
            } catch (error) {
              runtime.error?.(`keybase pairing reply failed: ${String(error)}`);
            }
          }
        }
        runtime.log?.(`keybase: drop DM sender=${message.senderLabel} (dmPolicy=${dmPolicy})`);
        return;
      }
    }
  }

  if (commandGate.shouldBlock) {
    logInboundDrop({
      log: (line) => runtime.log?.(line),
      channel: CHANNEL_ID,
      reason: "control command (unauthorized)",
      target: message.senderLabel,
    });
    return;
  }

  const route = core.channel.routing.resolveAgentRoute({
    cfg,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    peer: {
      kind: message.chatType,
      id: message.conversationId,
    },
  });

  const mentionRegexes = core.channel.mentions.buildMentionRegexes(cfg, route.agentId);
  const hydratedReplyContext =
    message.replyToId?.trim()
      ? await resolveReplyContextFromParentMessage({
          account,
          conversationId: message.conversationId,
          replyToId: message.replyToId,
        })
      : undefined;
  const selfNameForMention = (params.selfUsername?.trim() || account.accountId?.trim() || "").trim();
  const explicitBotMention =
    Boolean(selfNameForMention) &&
    new RegExp(`\\b@?${selfNameForMention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(rawBody);
  const wasMentioned =
    explicitBotMention || core.channel.mentions.matchesMentionPatterns(rawBody, mentionRegexes);
  const knownImplicitMention = hasKnownBotMessageId({
    conversationId: message.conversationId,
    messageId: message.replyToId,
  });
  const implicitMention =
    knownImplicitMention ||
    (treatAsGroupForGating
      ? await resolveReplyToBotImplicitMention({
          account,
          conversationId: message.conversationId,
          replyToId: message.replyToId,
          selfUsername: params.selfUsername,
          replyContext: hydratedReplyContext,
        })
      : false);
  const hasAnyMention = /(^|\s)@[a-z0-9_.-]+/i.test(rawBody);
  const requireMention =
    groupInfo.groupConfig?.requireMention ?? account.config.requireMention ?? true;
  const replyGateMode = treatAsGroupForGating
    ? resolveReplyGateMode({
        account,
        groupConfig: groupInfo.groupConfig,
      })
    : "always";
  const recordGatedMessages =
    groupInfo.groupConfig?.recordGatedMessages ?? account.config.recordGatedMessages ?? true;
  const mentionGate = resolveMentionGatingWithBypass({
    isGroup: treatAsGroupForGating,
    requireMention: replyGateMode === "mention" ? requireMention : false,
    canDetectMention: Boolean(selfNameForMention) || mentionRegexes.length > 0,
    wasMentioned,
    implicitMention,
    hasAnyMention,
    allowTextCommands,
    hasControlCommand,
    commandAuthorized: commandAuthorized === true,
  });

  const canDetect = Boolean(selfNameForMention) || mentionRegexes.length > 0;
  runtime.log?.(
    `keybase: gate-diag conv=${message.conversationId} mode=${replyGateMode} treatAsGroup=${treatAsGroupForGating} ` +
    `mentionSkip=${mentionGate.shouldSkip} wasMentioned=${wasMentioned} implicit=${implicitMention} ` +
    `canDetect=${canDetect} selfName=${selfNameForMention || "(empty)"} reqMention=${requireMention} ` +
    `bypass=${mentionGate.shouldBypassMention} hasCtrlCmd=${hasControlCommand} cmdAuth=${commandAuthorized} ` +
    `matchedKey=${groupInfo.matchedKey ?? "none"} recordGated=${recordGatedMessages}`,
  );

  // Presence checks ("@bot you still here?") should never depend on the model.
  // In particular, some runners may treat `HEARTBEAT_OK` as a suppressed token,
  // which can lead to "no visible reply" when the user expected a simple ack.
  const presenceAckAllowed =
    !treatAsGroupForGating || mentionGate.effectiveWasMentioned || commandAuthorized === true;
  if (!hasControlCommand && presenceAckAllowed && isPresenceCheckMessage(rawBody)) {
    const to = `conv:${message.conversationId}`;
    const now = Date.now();
    try {
      const result = await sendMessageKeybase({
        account,
        to,
        text: "Yep.",
        replyToId: message.replyToId,
      });
      rememberBotMessage({
        conversationId: message.conversationId,
        messageId: result.messageId,
        timestamp: now,
      });
      pushConversationTurn(
        message.conversationId,
        {
          sender: "assistant",
          body: "Yep.",
          timestamp: now,
          isBot: true,
          messageId: result.messageId,
        },
        120,
      );
      statusSink?.({ lastOutboundAt: now });
    } catch (error) {
      runtime.error?.(`keybase presence ack failed: ${String(error)}`);
    }
    return;
  }

  const historyLimit = account.config.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  const historyKey = treatAsGroupForGating ? route.sessionKey : "";
  const pendingEntry: HistoryEntry = {
    sender: message.senderUsername,
    body: rawBody,
    timestamp: message.timestamp,
    messageId: message.messageId,
  };
  const recordPending = () =>
    recordPendingHistoryEntryIfEnabled({
      historyMap: pendingHistories,
      historyKey,
      limit: historyLimit,
      entry: historyKey ? pendingEntry : null,
    });

  const recordInboundSessionSnapshot = async (snapshot?: { gatedReason?: string }) => {
    const to = `conv:${message.conversationId}`;
    const from =
      message.chatType === "direct"
        ? `keybase:${message.senderUsername}`
        : message.chatType === "channel"
          ? `keybase:channel:${message.conversationId}`
          : `keybase:group:${message.conversationId}`;

    const storePath = core.channel.session.resolveStorePath(config.session?.store, {
      agentId: route.agentId,
    });
    const envelope = core.channel.reply.resolveEnvelopeFormatOptions(cfg);
    const previousTimestamp = core.channel.session.readSessionUpdatedAt({
      storePath,
      sessionKey: route.sessionKey,
    });
    const body = core.channel.reply.formatAgentEnvelope({
      channel: "Keybase",
      from: message.conversationLabel,
      timestamp: message.timestamp,
      previousTimestamp,
      envelope,
      body: rawBody,
    });
    const combinedBody =
      treatAsGroupForGating && historyKey
        ? buildPendingHistoryContextFromMap({
            historyMap: pendingHistories,
            historyKey,
            limit: historyLimit,
            currentMessage: body,
            formatEntry: (entry) =>
              core.channel.reply.formatAgentEnvelope({
                channel: "Keybase",
                from: message.conversationLabel,
                timestamp: entry.timestamp,
                body: `${entry.sender}: ${entry.body}${entry.messageId ? ` [id:${entry.messageId}]` : ""}`,
                envelope,
              }),
          })
        : body;
    const inboundHistory =
      treatAsGroupForGating && historyLimit > 0
        ? (pendingHistories.get(historyKey) ?? []).map((entry) => ({
            sender: entry.sender,
            body: entry.body,
            timestamp: entry.timestamp,
          }))
        : undefined;

    const groupLabel = formatKeybaseConversationLabel({
      conversationId: message.conversationId,
      teamName: message.teamName,
      topicName: message.topicName,
      conversationName: message.conversationName,
    });

    const ctxPayload = core.channel.reply.finalizeInboundContext({
      Body: combinedBody,
      BodyForAgent: rawBody,
      InboundHistory: inboundHistory,
      RawBody: rawBody,
      CommandBody: rawBody,
      From: from,
      To: to,
      SessionKey: route.sessionKey,
      AccountId: route.accountId,
      ChatType: message.chatType,
      ConversationLabel: groupLabel,
      GroupSubject: treatAsGroupForGating ? groupLabel : undefined,
      GroupChannel: message.chatType === "channel" ? `#${message.topicName ?? "general"}` : undefined,
      GroupSpace: message.teamName ?? undefined,
      SenderName: message.senderUsername,
      SenderUsername: message.senderUsername,
      SenderId: message.senderId ?? message.senderUsername,
      Provider: CHANNEL_ID,
      Surface: CHANNEL_ID,
      MessageSid: message.messageId,
      ReplyToId: message.replyToId,
      ReplyToBody: hydratedReplyContext?.body,
      ReplyToSender: hydratedReplyContext?.senderUsername,
      ReplyToIsQuote: hydratedReplyContext?.body ? true : undefined,
      Timestamp: message.timestamp,
      WasMentioned: treatAsGroupForGating ? mentionGate.effectiveWasMentioned : undefined,
      CommandAuthorized: commandAuthorized,
      OriginatingChannel: CHANNEL_ID,
      OriginatingTo: to,
      ReplyGated: snapshot?.gatedReason ? true : undefined,
      ReplyGateReason: snapshot?.gatedReason,
    });

    await core.channel.session.recordInboundSession({
      storePath,
      sessionKey: ctxPayload.SessionKey ?? route.sessionKey,
      ctx: ctxPayload,
      onRecordError: (error) => {
        runtime.error?.(`keybase: failed updating session meta: ${String(error)}`);
      },
    });
  };

  if (replyGateMode === "mention" && treatAsGroupForGating && mentionGate.shouldSkip) {
    runtime.log?.(
      `keybase: skip group message ${message.conversationId} (mention required, not mentioned)`,
    );
    if (recordGatedMessages) {
      try {
        await recordInboundSessionSnapshot({ gatedReason: "mention_required" });
      } catch (error) {
        runtime.error?.(`keybase: failed recording gated session snapshot: ${String(error)}`);
      }
    }
    recordPending();
    return;
  }

  if (replyGateMode === "heuristic" && treatAsGroupForGating && !mentionGate.effectiveWasMentioned) {
    const recentBotWithinMs =
      account.config.smartGate?.requireRecentBotWithinMs ?? DEFAULT_SMART_GATE_RECENT_BOT_WITHIN_MS;
    const heuristic = evaluateSmartHeuristic({
      body: rawBody,
      recentBotAt: lastBotReplyAtByConversation.get(message.conversationId),
      now,
      recentBotWithinMs,
    });
    const shouldReply = heuristic.replyExpected === true;
    const reason = heuristic.reason || "not reply-worthy";
    if (!shouldReply) {
      runtime.log?.(`keybase: heuristic gate skipped ${message.conversationId} (${reason})`);
      if (recordGatedMessages) {
        try {
          await recordInboundSessionSnapshot({ gatedReason: reason });
        } catch (error) {
          runtime.error?.(`keybase: failed recording gated session snapshot: ${String(error)}`);
        }
      }
      recordPending();
      return;
    }
  }

  if (replyGateMode === "smart" && treatAsGroupForGating && !mentionGate.effectiveWasMentioned) {
    runtime.log?.(`keybase: smart gate evaluating ${message.conversationId} from ${message.senderUsername}`);
    const smartGate = account.config.smartGate;
    const recentBotWithinMs =
      smartGate?.requireRecentBotWithinMs ?? DEFAULT_SMART_GATE_RECENT_BOT_WITHIN_MS;
    const heuristic = evaluateSmartHeuristic({
      body: rawBody,
      recentBotAt: lastBotReplyAtByConversation.get(message.conversationId),
      now,
      recentBotWithinMs,
    });
    // Smart gate:
    // - Heuristic can only short-circuit "YES, reply"
    // - Otherwise, run classifier for better analysis (or fail safe if unavailable)
    if (heuristic.replyExpected === true) {
      runtime.log?.(`keybase: smart gate allowed ${message.conversationId} (heuristic: ${heuristic.reason})`);
    } else {
      const classifierConfigured =
        Array.isArray(smartGate?.classifierCommand) && smartGate.classifierCommand.length > 0;
      let shouldReply = false;
      let reason = "smart_gate_classifier_missing";
      if (smartGate?.enabled === false) {
        reason = "smart_gate_disabled";
      } else if (classifierConfigured) {
        const classifierDecision = await maybeRunSmartClassifier({
          account,
          message,
          runtime,
          routeAgentId: route.agentId,
          history: conversationTurns.get(message.conversationId) ?? [],
        });
        if (classifierDecision) {
          shouldReply = classifierDecision.replyExpected;
          reason = classifierDecision.reason ?? "classifier";
        } else {
          reason = "smart_gate_classifier_unavailable";
        }
      }
      if (!shouldReply) {
        runtime.log?.(`keybase: smart gate skipped ${message.conversationId} (${reason})`);
        if (recordGatedMessages) {
          try {
            await recordInboundSessionSnapshot({ gatedReason: reason });
          } catch (error) {
            runtime.error?.(`keybase: failed recording gated session snapshot: ${String(error)}`);
          }
        }
        recordPending();
        return;
      }
      runtime.log?.(`keybase: smart gate allowed ${message.conversationId} (classifier: ${reason})`);
    }
  }

  const preview = rawBody.replace(/\s+/g, " ").slice(0, 160);
  const inboundLabel =
    message.chatType === "direct"
      ? `Keybase DM from ${message.senderUsername}`
      : `Keybase message in ${message.conversationLabel} from ${message.senderUsername}`;
  core.system.enqueueSystemEvent(`${inboundLabel}: ${preview}`, {
    sessionKey: route.sessionKey,
    contextKey: `keybase:message:${message.conversationId}:${message.messageId ?? "unknown"}`,
  });

  const to = `conv:${message.conversationId}`;
  const from =
    message.chatType === "direct"
      ? `keybase:${message.senderUsername}`
      : message.chatType === "channel"
        ? `keybase:channel:${message.conversationId}`
        : `keybase:group:${message.conversationId}`;

  const storePath = core.channel.session.resolveStorePath(config.session?.store, {
    agentId: route.agentId,
  });
  const envelope = core.channel.reply.resolveEnvelopeFormatOptions(cfg);
  const previousTimestamp = core.channel.session.readSessionUpdatedAt({
    storePath,
    sessionKey: route.sessionKey,
  });
  const body = core.channel.reply.formatAgentEnvelope({
    channel: "Keybase",
    from: message.conversationLabel,
    timestamp: message.timestamp,
    previousTimestamp,
    envelope,
    body: rawBody,
  });
  const combinedBody =
    message.isGroup && historyKey
      ? buildPendingHistoryContextFromMap({
          historyMap: pendingHistories,
          historyKey,
          limit: historyLimit,
          currentMessage: body,
          formatEntry: (entry) =>
            core.channel.reply.formatAgentEnvelope({
              channel: "Keybase",
              from: message.conversationLabel,
              timestamp: entry.timestamp,
              body: `${entry.sender}: ${entry.body}${entry.messageId ? ` [id:${entry.messageId}]` : ""}`,
              envelope,
            }),
        })
      : body;
  const inboundHistory =
    message.isGroup && historyLimit > 0
      ? (pendingHistories.get(historyKey) ?? []).map((entry) => ({
          sender: entry.sender,
          body: entry.body,
          timestamp: entry.timestamp,
        }))
      : undefined;
  const groupLabel = formatKeybaseConversationLabel({
    conversationId: message.conversationId,
    teamName: message.teamName,
    topicName: message.topicName,
    conversationName: message.conversationName,
  });

  let mediaPath: string | undefined;
  let mediaType: string | undefined;
  if (message.contentType?.toLowerCase() === "attachment" && message.messageId) {
    const apiMessageId = normalizeKeybaseApiMessageId(message.messageId);
    const channel = buildKeybaseDownloadChannel(message);
    if (apiMessageId !== undefined && channel) {
      const maxBytes =
        resolveChannelMediaMaxBytes({
          cfg,
          resolveChannelLimitMb: () => undefined,
          accountId: account.accountId,
        }) ?? 50 * 1024 * 1024;
      try {
        const fileNameHint = message.attachment?.filename?.trim() || "attachment.bin";
        const downloadTimeoutMs = 60_000;
        await withTempDownloadPath(
          { prefix: "keybase-download", fileName: fileNameHint },
          async (tmpPath) => {
            await runKeybaseChatApi({
              account,
              timeoutMs: downloadTimeoutMs,
              payload: {
                method: "download",
                params: {
                  options: {
                    channel,
                    message_id: apiMessageId,
                    output: tmpPath,
                  },
                },
              },
            });
            const buffer = await fs.readFile(tmpPath);
            const contentType = message.attachment?.mimeType?.trim() || "application/octet-stream";
            const saved = await core.channel.media.saveMediaBuffer(buffer, contentType, "inbound", maxBytes);
            mediaPath = saved.path;
            mediaType = saved.contentType;
          },
        );
      } catch (error) {
        runtime.error?.(
          `keybase: attachment download failed for ${message.conversationId} msg ${message.messageId}: ${String(error)}`,
        );
      }
    }
  }

  const ctxPayload = core.channel.reply.finalizeInboundContext({
    Body: combinedBody,
    BodyForAgent: rawBody,
    InboundHistory: inboundHistory,
    RawBody: rawBody,
    CommandBody: rawBody,
    From: from,
    To: to,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: message.chatType,
    ConversationLabel: groupLabel,
    GroupSubject: message.isGroup ? groupLabel : undefined,
    GroupChannel: message.chatType === "channel" ? `#${message.topicName ?? "general"}` : undefined,
    GroupSpace: message.teamName ?? undefined,
    SenderName: message.senderUsername,
    SenderUsername: message.senderUsername,
    SenderId: message.senderId ?? message.senderUsername,
    Provider: CHANNEL_ID,
    Surface: CHANNEL_ID,
    MessageSid: message.messageId,
    ReplyToId: message.replyToId,
    ReplyToBody: hydratedReplyContext?.body,
    ReplyToSender: hydratedReplyContext?.senderUsername,
    ReplyToIsQuote: hydratedReplyContext?.body ? true : undefined,
    Timestamp: message.timestamp,
    WasMentioned: message.isGroup ? mentionGate.effectiveWasMentioned : undefined,
    CommandAuthorized: commandAuthorized,
    MediaPath: mediaPath,
    MediaType: mediaType,
    MediaUrl: mediaPath,
    OriginatingChannel: CHANNEL_ID,
    OriginatingTo: to,
  });

  await core.channel.session.recordInboundSession({
    storePath,
    sessionKey: ctxPayload.SessionKey ?? route.sessionKey,
    ctx: ctxPayload,
    onRecordError: (error) => {
      runtime.error?.(`keybase: failed updating session meta: ${String(error)}`);
    },
  });

  const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
    cfg,
    agentId: route.agentId,
    channel: CHANNEL_ID,
    accountId: account.accountId,
  });

  const targetConversation = `conv:${message.conversationId}`;
  const dispatchResult = await core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: ctxPayload,
    cfg,
    dispatcherOptions: {
      ...prefixOptions,
      deliver: async (payload) => {
        await deliverKeybaseReply({
          payload: payload as {
            text?: string;
            mediaUrls?: string[];
            mediaUrl?: string;
            replyToId?: string;
          },
          account,
          target: targetConversation,
          conversationId: message.conversationId,
          cfg,
          statusSink,
        });
      },
      onError: (error, info) => {
        runtime.error?.(`keybase ${info.kind} reply failed: ${String(error)}`);
      },
    },
    replyOptions: {
      skillFilter: groupInfo.groupConfig?.skills,
      onModelSelected,
      disableBlockStreaming:
        typeof account.config.blockStreaming === "boolean" ? !account.config.blockStreaming : undefined,
    },
  });

  if (message.isGroup && historyKey) {
    clearHistoryEntriesIfEnabled({
      historyMap: pendingHistories,
      historyKey,
      limit: historyLimit,
    });
  }

  if (dispatchResult.counts.final > 0) {
    runtime.log?.(
      `keybase: delivered ${dispatchResult.counts.final} final repl${
        dispatchResult.counts.final === 1 ? "y" : "ies"
      } to ${targetConversation}`,
    );
  }
}
