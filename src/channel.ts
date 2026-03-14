import fs from "node:fs/promises";
import {
  buildChannelConfigSchema,
  DEFAULT_ACCOUNT_ID,
  deleteAccountFromConfigSection,
  formatPairingApproveHint,
  PAIRING_APPROVED_MESSAGE,
  resolveChannelAccountConfigBasePath,
  resolveChannelMediaMaxBytes,
  setAccountEnabledInConfigSection,
  type ChannelMessageActionAdapter,
  type ChannelPlugin,
  withTempDownloadPath,
} from "openclaw/plugin-sdk";
import {
  listKeybaseAccountIds,
  resolveDefaultKeybaseAccountId,
  resolveKeybaseAccount,
} from "./accounts.js";
import { KeybaseConfigSchema } from "./config-schema.js";
import { monitorKeybaseProvider } from "./monitor.js";
import { probeKeybaseAccount, resolveKeybaseSelf } from "./exec.js";
import { getKeybaseRuntime } from "./runtime.js";
import {
  keybaseDelete,
  keybaseEdit,
  keybaseEmojiList,
  keybaseGetMessage,
  keybasePin,
  keybaseRead,
  keybaseUnpin,
} from "./chat-actions.js";
import {
  resolveLocalAttachmentPath,
  sendAttachmentKeybase,
  sendMediaKeybase,
  sendMessageKeybase,
} from "./send.js";
import { sendReactionKeybase } from "./reactions.js";
import {
  normalizeConversationKeyCandidates,
  normalizeKeybaseAllowEntry,
  normalizeKeybaseMessagingTarget,
  parseKeybaseTarget,
  looksLikeKeybaseTargetId,
} from "./targets.js";
import {
  CHANNEL_ID,
  DEFAULT_TEXT_CHUNK_LIMIT,
  type CoreConfig,
  type KeybaseGroupConfig,
  type KeybaseProbe,
  type ResolvedKeybaseAccount,
} from "./types.js";
import { sanitizeOutboundKeybaseText } from "./formatting.js";
import { asRecord, isHttpUrl } from "./util.js";

const meta = {
  id: CHANNEL_ID,
  label: "Keybase",
  selectionLabel: "Keybase (CLI)",
  detailLabel: "Keybase Chat",
  docsPath: "/channels/keybase",
  docsLabel: "keybase",
  blurb: "Keybase chat via keybase CLI JSON API (api/api-listen).",
  aliases: ["kb"],
  order: 86,
  quickstartAllowFrom: true,
};

function readKeybaseMessageReactions(message: unknown): unknown {
  const msg = asRecord(message);
  if (!msg) {
    return null;
  }
  return msg.reactions ?? null;
}

function extractRecentMessageIdForReaction(params: {
  messages: unknown[];
  selfUsername?: string;
}): number | undefined {
  const self = params.selfUsername?.trim().toLowerCase();
  for (const entry of params.messages) {
    const record = asRecord(entry);
    const msg = record ? asRecord(record.msg) : null;
    if (!msg) {
      continue;
    }
    const id = msg.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      continue;
    }
    const sender = asRecord(msg.sender);
    const senderName = typeof sender?.username === "string" ? sender.username.trim().toLowerCase() : "";
    if (self && senderName === self) {
      continue;
    }
    const content = asRecord(msg.content);
    const type = typeof content?.type === "string" ? content.type.trim().toLowerCase() : "";
    if (type === "reaction" || type === "delete" || type === "edit") {
      continue;
    }
    return id;
  }
  return undefined;
}

function splitMessageIdFromTarget(rawTo: string): { to: string; messageId?: string } {
  const trimmed = rawTo.trim();
  if (!trimmed) {
    return { to: "" };
  }
  const msgOnly = /^msg:(\d+)$/i.exec(trimmed);
  if (msgOnly) {
    return { to: "", messageId: msgOnly[1] };
  }
  const composite = /^(.*)\/msg:(\d+)$/i.exec(trimmed);
  if (composite) {
    return { to: composite[1], messageId: composite[2] };
  }
  const convWithHashMessage = /^(conv:[a-zA-Z0-9:_-]{8,256})#(\d+)$/i.exec(trimmed);
  if (convWithHashMessage) {
    return { to: convWithHashMessage[1], messageId: convWithHashMessage[2] };
  }
  return { to: trimmed };
}

type ActionParams = {
  to?: string;
  messageId?: string | number;
  message_id?: string | number;
  emoji?: string;
  remove?: boolean;
  message?: string;
  text?: string;
  limit?: number | string;
};

function resolveActionTarget(params: {
  to: string;
  params: ActionParams;
  toolContext?: { currentChannelId?: string };
  actionName: string;
}): { effectiveTo: string; messageId: unknown } {
  const split = splitMessageIdFromTarget(params.to);
  let effectiveTo = split.to;
  let messageId = params.params.messageId ?? params.params.message_id;
  if ((messageId == null || (typeof messageId === "string" && !messageId.trim())) && split.messageId) {
    messageId = split.messageId;
  }
  if (!effectiveTo && params.toolContext?.currentChannelId) {
    effectiveTo = params.toolContext.currentChannelId;
  }
  if (!effectiveTo) {
    throw new Error(
      `Keybase ${params.actionName} requires a target conversation (e.g. conv:<id> or user:<name>) unless run from an active Keybase chat context.`,
    );
  }
  return { effectiveTo, messageId };
}

const keybaseMessageActions: ChannelMessageActionAdapter = {
  listActions: ({ cfg }) => {
    const hasConfiguredAccount = listKeybaseAccountIds(cfg as CoreConfig)
      .map((accountId) => resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId }))
      .filter((account) => account.enabled)
      .filter((account) => account.configured)
      .length > 0;
    if (!hasConfiguredAccount) {
      return [];
    }
    return ["react", "reactions", "read", "edit", "delete", "pin", "unpin", "emoji-list"];
  },
  supportsAction: ({ action }) =>
    action === "react" ||
    action === "reactions" ||
    action === "read" ||
    action === "edit" ||
    action === "delete" ||
    action === "unsend" ||
    action === "pin" ||
    action === "unpin" ||
    action === "list-pins" ||
    action === "emoji-list",
  handleAction: async ({ action, params, cfg, accountId, toolContext }) => {
    const kb = cfg.channels?.keybase as Record<string, unknown> | undefined;
    const accounts = kb?.accounts as Record<string, Record<string, unknown>> | undefined;
    const resolvedAccountId = accountId ?? resolveDefaultKeybaseAccountId(cfg as CoreConfig);
    const acctConfig = accounts?.[resolvedAccountId];
    const acctActions = acctConfig?.actions as { reactions?: boolean } | undefined;
    const baseActions = kb?.actions as {
      reactions?: boolean;
      read?: boolean;
      edit?: boolean;
      delete?: boolean;
      pins?: boolean;
      emoji?: boolean;
    } | undefined;

    const gate = {
      reactions: acctActions?.reactions ?? baseActions?.reactions ?? true,
      read: (acctActions as any)?.read ?? baseActions?.read ?? true,
      edit: (acctActions as any)?.edit ?? baseActions?.edit ?? true,
      delete: (acctActions as any)?.delete ?? baseActions?.delete ?? true,
      pins: (acctActions as any)?.pins ?? baseActions?.pins ?? true,
      emoji: (acctActions as any)?.emoji ?? baseActions?.emoji ?? true,
    };

    const p = params as ActionParams;
    const to = typeof p?.to === "string" ? p.to.trim() : "";
    const account = resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId: resolvedAccountId });

    if (action === "react") {
      if (!gate.reactions) {
        throw new Error("Keybase reactions are disabled in config (channels.keybase.actions.reactions=false)");
      }
      const resolved = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "react",
      });
      const effectiveTo = resolved.effectiveTo;
      let messageId = resolved.messageId;
      if (messageId == null || (typeof messageId === "string" && !messageId.trim())) {
        // Best-effort: if no message id is provided, react to the most recent non-self message.
        const self = await resolveKeybaseSelf({ account, timeoutMs: 5000 });
        const recent = await keybaseRead({ account, to: effectiveTo, limit: 10 });
        const picked = extractRecentMessageIdForReaction({
          messages: recent.messages,
          selfUsername: self.username,
        });
        if (picked !== undefined) {
          messageId = picked;
        }
      }
      const emoji = typeof p?.emoji === "string" ? p.emoji : "";
      const remove = p?.remove === true;
      // Keybase reactions are per-user toggles; best-effort removal is “send same reaction again”.
      void remove;
      const result = await sendReactionKeybase({
        account,
        to: effectiveTo,
        messageId,
        emoji,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `Reacted on ${effectiveTo} msg ${String(messageId)} with ${emoji.trim() || "(empty)"}`,
          },
        ],
        details: { ok: true, messageId: result.messageId },
      };
    }

    if (action === "reactions") {
      if (!gate.reactions) {
        throw new Error("Keybase reactions are disabled in config (channels.keybase.actions.reactions=false)");
      }
      const { effectiveTo, messageId } = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "reactions",
      });
      const got = await keybaseGetMessage({ account, to: effectiveTo, messageId });
      const reactions = readKeybaseMessageReactions(got.message);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(reactions, null, 2) }],
        details: { ok: true, messageId: String(messageId ?? ""), reactions },
      };
    }

    if (action === "read") {
      if (!gate.read) {
        throw new Error("Keybase read is disabled in config (channels.keybase.actions.read=false)");
      }
      const { effectiveTo } = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "read",
      });
      const limitRaw = p?.limit;
      const limit =
        typeof limitRaw === "number"
          ? limitRaw
          : typeof limitRaw === "string"
            ? Number(limitRaw)
            : undefined;
      const read = await keybaseRead({ account, to: effectiveTo, limit });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(read, null, 2) }],
        details: read,
      };
    }

    if (action === "edit") {
      if (!gate.edit) {
        throw new Error("Keybase edit is disabled in config (channels.keybase.actions.edit=false)");
      }
      const { effectiveTo, messageId } = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "edit",
      });
      const text =
        typeof p?.message === "string"
          ? p.message
          : typeof p?.text === "string"
            ? p.text
            : "";
      const edited = await keybaseEdit({ account, to: effectiveTo, messageId, text });
      return {
        content: [{ type: "text" as const, text: `✅ Edited message ${String(messageId)}` }],
        details: edited,
      };
    }

    if (action === "delete" || action === "unsend") {
      if (!gate.delete) {
        throw new Error("Keybase delete is disabled in config (channels.keybase.actions.delete=false)");
      }
      const { effectiveTo, messageId } = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "delete",
      });
      const deleted = await keybaseDelete({ account, to: effectiveTo, messageId });
      return {
        content: [{ type: "text" as const, text: `✅ Deleted message ${String(messageId)}` }],
        details: deleted,
      };
    }

    if (action === "pin") {
      if (!gate.pins) {
        throw new Error("Keybase pins are disabled in config (channels.keybase.actions.pins=false)");
      }
      const { effectiveTo, messageId } = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "pin",
      });
      const pinned = await keybasePin({ account, to: effectiveTo, messageId });
      return {
        content: [{ type: "text" as const, text: `✅ Pinned message ${String(messageId)}` }],
        details: pinned,
      };
    }

    if (action === "unpin") {
      if (!gate.pins) {
        throw new Error("Keybase pins are disabled in config (channels.keybase.actions.pins=false)");
      }
      const { effectiveTo, messageId } = resolveActionTarget({
        to,
        params: p,
        toolContext,
        actionName: "unpin",
      });
      const unpinned = await keybaseUnpin({ account, to: effectiveTo, messageId });
      return {
        content: [{ type: "text" as const, text: `✅ Unpinned message ${String(messageId)}` }],
        details: unpinned,
      };
    }

    if (action === "list-pins") {
      throw new Error("Keybase does not expose list-pins via the public chat JSON API.");
    }

    if (action === "emoji-list") {
      if (!gate.emoji) {
        throw new Error("Keybase emoji actions are disabled in config (channels.keybase.actions.emoji=false)");
      }
      const result = await keybaseEmojiList({ account });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result.emojis, null, 2) }],
        details: result,
      };
    }

    throw new Error(`Keybase action ${action} not supported`);
  },
};

function normalizePairingTarget(raw: string): string {
  const normalized = normalizeKeybaseAllowEntry(raw);
  if (!normalized || normalized === "*") {
    return "";
  }
  return normalized.replace(/^user:/i, "").trim();
}

function resolveGroupConfigForId(
  account: ResolvedKeybaseAccount,
  groupId?: string,
): KeybaseGroupConfig | undefined {
  if (!groupId?.trim()) {
    return undefined;
  }
  const groups = account.config.groups ?? {};
  if (groups[groupId]) {
    return groups[groupId];
  }
  const normalized = normalizeKeybaseMessagingTarget(groupId) ?? groupId;
  if (groups[normalized]) {
    return groups[normalized];
  }
  const conversationId = normalized.replace(/^conv:/i, "");
  const candidates = normalizeConversationKeyCandidates({
    conversationId,
  });
  for (const key of candidates) {
    if (groups[key]) {
      return groups[key];
    }
  }
  return undefined;
}

function resolveOutboundTarget(params: {
  cfg?: CoreConfig;
  to?: string;
  accountId?: string | null;
}): { ok: true; to: string } | { ok: false; error: Error } {
  const cfg = (params.cfg ?? (getKeybaseRuntime().config.loadConfig() as CoreConfig)) as CoreConfig;
  const account = resolveKeybaseAccount({
    cfg,
    accountId: params.accountId,
  });
  const candidate = params.to?.trim() || account.config.defaultTo?.trim();
  if (!candidate) {
    return {
      ok: false,
      error: new Error(
        "Missing Keybase target. Provide `to` as user:<username>, team:<team>#<topic>, or conv:<conversationId>.",
      ),
    };
  }
  const normalized = normalizeKeybaseMessagingTarget(candidate);
  if (!normalized) {
    return {
      ok: false,
      error: new Error(
        `Invalid Keybase target: ${candidate}. Expected user:<username>, team:<team>#<topic>, or conv:<conversationId>.`,
      ),
    };
  }
  const split = splitMessageIdFromTarget(normalized);
  if (!split.to) {
    return {
      ok: false,
      error: new Error(
        `Invalid Keybase target for outbound send: ${candidate}. Expected user:<username>, team:<team>#<topic>, or conv:<conversationId>.`,
      ),
    };
  }
  return { ok: true, to: split.to };
}

function buildAccountSnapshot(params: {
  account: ResolvedKeybaseAccount;
  runtime?: Record<string, unknown>;
  probe?: KeybaseProbe;
}) {
  return {
    accountId: params.account.accountId,
    name: params.account.name,
    enabled: params.account.enabled,
    configured: params.account.configured,
    cliPath: params.account.cliPath,
    running: Boolean(params.runtime?.running),
    lastStartAt: (params.runtime?.lastStartAt as number | null | undefined) ?? null,
    lastStopAt: (params.runtime?.lastStopAt as number | null | undefined) ?? null,
    lastError: (params.runtime?.lastError as string | null | undefined) ?? null,
    selfUsername: (params.runtime?.selfUsername as string | null | undefined) ?? null,
    lastInboundAt: (params.runtime?.lastInboundAt as number | null | undefined) ?? null,
    lastOutboundAt: (params.runtime?.lastOutboundAt as number | null | undefined) ?? null,
    probe: params.probe,
  };
}

export const keybasePlugin: ChannelPlugin<ResolvedKeybaseAccount, KeybaseProbe> = {
  id: CHANNEL_ID,
  meta,
  pairing: {
    idLabel: "keybaseUser",
    normalizeAllowEntry: (entry) => normalizeKeybaseAllowEntry(entry),
    notifyApproval: async ({ cfg, id }) => {
      const account = resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId: DEFAULT_ACCOUNT_ID });
      const target = normalizePairingTarget(id);
      if (!target) {
        throw new Error(`invalid Keybase pairing id: ${id}`);
      }
      await sendMessageKeybase({
        account,
        to: `user:${target}`,
        text: PAIRING_APPROVED_MESSAGE,
      });
    },
  },
  capabilities: {
    chatTypes: ["direct", "group", "channel"],
    reactions: true,
    edit: true,
    unsend: true,
    reply: true,
    media: true,
    blockStreaming: true,
  },
  agentPrompt: {
    messageToolHints: () => [
      "- Keybase reactions: `react` requires `messageId` as a numeric Keybase message id (e.g. 76). Do not put the id in `target`.",
      "- When reacting to the current Keybase conversation, omit `target` and rely on the current conversation context; otherwise use `target: conv:<conversation_id>` (or `user:<username>` / `team:<team>#<topic>`).",
      "- Compatibility shorthand for actions: `target: conv:<conversation_id>#<messageId>` (or `conv:<conversation_id>/msg:<messageId>`) is accepted and auto-split.",
      "- Keybase targets never look like plain numbers; valid forms are `user:...`, `team:...#...`, or `conv:...`.",
    ],
  },
  reload: { configPrefixes: ["channels.keybase"] },
  configSchema: buildChannelConfigSchema(KeybaseConfigSchema),
  config: {
    listAccountIds: (cfg) => listKeybaseAccountIds(cfg as CoreConfig),
    resolveAccount: (cfg, accountId) => resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId }),
    defaultAccountId: (cfg) => resolveDefaultKeybaseAccountId(cfg as CoreConfig),
    setAccountEnabled: ({ cfg, accountId, enabled }) =>
      setAccountEnabledInConfigSection({
        cfg: cfg as CoreConfig,
        sectionKey: CHANNEL_ID,
        accountId,
        enabled,
        allowTopLevel: true,
      }),
    deleteAccount: ({ cfg, accountId }) =>
      deleteAccountFromConfigSection({
        cfg: cfg as CoreConfig,
        sectionKey: CHANNEL_ID,
        accountId,
        clearBaseFields: [
          "name",
          "cliPath",
          "useLocalListen",
          "listenArgs",
          "dmPolicy",
          "allowFrom",
          "groupPolicy",
          "groupAllowFrom",
          "groups",
          "teams",
          "requireMention",
          "replyGateMode",
          "smartGate",
          "historyLimit",
          "textChunkLimit",
          "chunkMode",
          "blockStreaming",
          "responsePrefix",
          "defaultTo",
        ],
      }),
    isConfigured: (account) => account.configured,
    describeAccount: (account) => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
      cliPath: account.cliPath,
    }),
    resolveAllowFrom: ({ cfg, accountId }) =>
      (resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId }).config.allowFrom ?? []).map((entry) =>
        String(entry),
      ),
    formatAllowFrom: ({ allowFrom }) =>
      allowFrom.map((entry) => normalizeKeybaseAllowEntry(String(entry))).filter(Boolean),
    resolveDefaultTo: ({ cfg, accountId }) =>
      resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId }).config.defaultTo?.trim() || undefined,
  },
  security: {
    resolveDmPolicy: ({ cfg, accountId, account }) => {
      const resolvedAccountId = accountId ?? account.accountId ?? DEFAULT_ACCOUNT_ID;
      const basePath = resolveChannelAccountConfigBasePath({
        cfg,
        channelKey: CHANNEL_ID,
        accountId: resolvedAccountId,
      });
      return {
        policy: account.config.dmPolicy ?? "pairing",
        allowFrom: account.config.allowFrom ?? [],
        policyPath: `${basePath}dmPolicy`,
        allowFromPath: `${basePath}allowFrom`,
        approveHint: formatPairingApproveHint(CHANNEL_ID),
        normalizeEntry: (raw) => normalizeKeybaseAllowEntry(raw),
      };
    },
    collectWarnings: ({ account }) => {
      const warnings: string[] = [];
      if (account.config.groupPolicy === "open") {
        warnings.push(
          '- Keybase groups: groupPolicy="open" allows all groups (reply gating still applies: mention/heuristic/smart). Prefer groupPolicy="allowlist" with channels.keybase.groups/teams.',
        );
      }
      if (typeof process.getuid === "function" && process.getuid() === 0) {
        warnings.push(
          "- Keybase CLI does not support running as root. Run OpenClaw under a non-root user.",
        );
      }
      return warnings;
    },
  },
  groups: {
    resolveRequireMention: ({ cfg, accountId, groupId }) => {
      const account = resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId });
      const group = resolveGroupConfigForId(account, typeof groupId === "string" ? groupId : undefined);
      const mode = group?.replyGateMode ?? account.config.replyGateMode ?? "mention";
      if (mode !== "mention") {
        return false;
      }
      return group?.requireMention ?? account.config.requireMention ?? true;
    },
    resolveToolPolicy: ({ cfg, accountId, groupId }) => {
      const account = resolveKeybaseAccount({ cfg: cfg as CoreConfig, accountId });
      const group = resolveGroupConfigForId(account, typeof groupId === "string" ? groupId : undefined);
      return group?.tools;
    },
  },
  messaging: {
    normalizeTarget: normalizeKeybaseMessagingTarget,
    targetResolver: {
      looksLikeId: looksLikeKeybaseTargetId,
      hint: "<user:alice|team:myteam#general|conv:conversationId>",
    },
  },
  resolver: {
    resolveTargets: async ({ inputs, kind }) => {
      return inputs.map((input) => {
        const parsed = parseKeybaseTarget(input);
        if (!parsed) {
          return { input, resolved: false, note: "invalid Keybase target" };
        }
        if (kind === "user" && parsed.kind !== "user") {
          return { input, resolved: false, note: "expected user target" };
        }
        if (kind === "group" && parsed.kind === "user") {
          return { input, resolved: false, note: "expected group or conversation target" };
        }
        return {
          input,
          resolved: true,
          id: parsed.normalized,
          name: parsed.display,
        };
      });
    },
  },
  actions: keybaseMessageActions,
  outbound: {
    deliveryMode: "direct",
    chunker: (text, limit) =>
      getKeybaseRuntime().channel.text.chunkMarkdownText(sanitizeOutboundKeybaseText(text), limit),
    chunkerMode: "markdown",
    textChunkLimit: DEFAULT_TEXT_CHUNK_LIMIT,
    resolveTarget: ({ cfg, to, accountId }) =>
      resolveOutboundTarget({
        cfg: cfg as CoreConfig,
        to,
        accountId,
      }),
    sendText: async ({ cfg, to, text, accountId, replyToId }) => {
      const resolved = resolveOutboundTarget({
        cfg: cfg as CoreConfig,
        to,
        accountId,
      });
      if (!resolved.ok) {
        throw resolved.error;
      }
      const account = resolveKeybaseAccount({
        cfg: cfg as CoreConfig,
        accountId,
      });
      const maxChars = account.config.maxOutboundTextChars;
      getKeybaseRuntime()
        .logging.getChildLogger()
        .debug?.(
          `sendText accountId=${accountId ?? "?"} textLen=${text.length} maxChars=${maxChars ?? "unset"} to=${to}`,
        );
      if (typeof maxChars === "number" && maxChars > 0 && text.length > maxChars) {
        const defaultRejection =
          "Message rejected: too long ({length} chars, max {limit}). Shorten the message or send the content as a file attachment.";
        const template = account.config.maxOutboundTextRejection || defaultRejection;
        const message = template
          .replace(/\{length\}/g, String(text.length))
          .replace(/\{limit\}/g, String(maxChars));
        throw new Error(message);
      }
      const sanitized = sanitizeOutboundKeybaseText(text);
      if (!sanitized.trim()) {
        return { channel: CHANNEL_ID, target: resolved.to, messageId: "0" };
      }
      const result = await sendMessageKeybase({
        account,
        to: resolved.to,
        text: sanitized,
        replyToId: replyToId ?? undefined,
      });
      getKeybaseRuntime().channel.activity.record({
        channel: CHANNEL_ID,
        accountId: account.accountId,
        direction: "outbound",
      });
      return { channel: CHANNEL_ID, target: result.target, messageId: result.messageId ?? "0" };
    },
    sendMedia: async ({ cfg, to, text, mediaUrl, accountId, replyToId }) => {
      const resolved = resolveOutboundTarget({
        cfg: cfg as CoreConfig,
        to,
        accountId,
      });
      if (!resolved.ok) {
        throw resolved.error;
      }
      const account = resolveKeybaseAccount({
        cfg: cfg as CoreConfig,
        accountId,
      });
      const mediaSource = mediaUrl?.trim() ?? "";
      if (!mediaSource) {
        throw new Error("Keybase mediaUrl must be non-empty");
      }

      const maxBytes =
        resolveChannelMediaMaxBytes({
          cfg,
          resolveChannelLimitMb: () => undefined,
          accountId: account.accountId,
        }) ?? 50 * 1024 * 1024;

      let result: { target: string; messageId?: string };
      try {
        if (!isHttpUrl(mediaSource)) {
          const localPath = await resolveLocalAttachmentPath(mediaSource);
          const stat = await fs.stat(localPath);
          if (stat.size > maxBytes) {
            throw new Error(`Attachment is too large (${stat.size} bytes > ${maxBytes} bytes)`);
          }
          result = await sendAttachmentKeybase({
            account,
            to: resolved.to,
            filePath: localPath,
            title: sanitizeOutboundKeybaseText(text?.trim() || "attachment"),
            replyToId: replyToId ?? undefined,
          });
        } else {
          const media = await getKeybaseRuntime().media.loadWebMedia(mediaSource, { maxBytes });
          const fileName = media.fileName ?? "attachment.bin";
          const title = sanitizeOutboundKeybaseText(text?.trim() || media.fileName || "attachment");
          result = await withTempDownloadPath(
            { prefix: "keybase-attach", fileName },
            async (tmpPath) => {
              await fs.writeFile(tmpPath, media.buffer);
              return await sendAttachmentKeybase({
                account,
                to: resolved.to,
                filePath: tmpPath,
                title,
                replyToId: replyToId ?? undefined,
              });
            },
          );
        }
      } catch (err) {
        if (!isHttpUrl(mediaSource)) {
          throw err;
        }
        // Fallback: if upload fails, at least deliver the URL as text.
        const safeText = sanitizeOutboundKeybaseText(text);
        result = await sendMediaKeybase({
          account,
          to: resolved.to,
          text: safeText,
          mediaUrl: mediaSource,
          replyToId: replyToId ?? undefined,
        });
      }
      getKeybaseRuntime().channel.activity.record({
        channel: CHANNEL_ID,
        accountId: account.accountId,
        direction: "outbound",
      });
      return { channel: CHANNEL_ID, target: result.target, messageId: result.messageId ?? "0" };
    },
  },
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null,
    },
    buildChannelSummary: ({ account, snapshot }) => ({
      configured: snapshot.configured ?? false,
      cliPath: account.cliPath,
      running: snapshot.running ?? false,
      lastStartAt: snapshot.lastStartAt ?? null,
      lastStopAt: snapshot.lastStopAt ?? null,
      lastError: snapshot.lastError ?? null,
      probe: snapshot.probe,
      lastProbeAt: snapshot.lastProbeAt ?? null,
      lastInboundAt: snapshot.lastInboundAt ?? null,
      lastOutboundAt: snapshot.lastOutboundAt ?? null,
    }),
    probeAccount: async ({ account, timeoutMs }) => probeKeybaseAccount({ account, timeoutMs }),
    buildAccountSnapshot: ({ account, runtime, probe }) =>
      buildAccountSnapshot({
        account,
        runtime: runtime as Record<string, unknown> | undefined,
        probe,
      }),
  },
  gateway: {
    startAccount: async (ctx) => {
      const account = ctx.account;
      if (!account.configured) {
        throw new Error(
          `Keybase is not configured for account "${account.accountId}" (set channels.keybase.cliPath if needed).`,
        );
      }
      const mergeStatus = (patch: Record<string, unknown>) => {
        ctx.setStatus({
          ...ctx.getStatus(),
          accountId: ctx.accountId,
          ...patch,
        });
      };
      mergeStatus({
        running: true,
        lastStartAt: Date.now(),
        lastError: null,
      });
      const { stop } = await monitorKeybaseProvider({
        accountId: account.accountId,
        account,
        config: ctx.cfg as CoreConfig,
        runtime: ctx.runtime,
        abortSignal: ctx.abortSignal,
        statusSink: (patch) => mergeStatus(patch),
      });
      return {
        stop: () => {
          stop();
          mergeStatus({
            running: false,
            lastStopAt: Date.now(),
          });
        },
      };
    },
  },
};
