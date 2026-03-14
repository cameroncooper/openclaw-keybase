import type {
  DmPolicy,
  GroupPolicy,
  GroupToolPolicyBySenderConfig,
  GroupToolPolicyConfig,
  OpenClawConfig,
} from "openclaw/plugin-sdk";

export const CHANNEL_ID = "keybase" as const;
export const DEFAULT_HISTORY_LIMIT = 50;
export const DEFAULT_SMART_GATE_MAX_HISTORY_TURNS = 8;
export const DEFAULT_SMART_GATE_RECENT_BOT_WITHIN_MS = 30 * 60 * 1000;
export const DEFAULT_TEXT_CHUNK_LIMIT = 3500;

export type KeybaseReplyGateMode = "mention" | "heuristic" | "smart" | "always";

export type KeybaseSmartGateConfig = {
  enabled?: boolean;
  classifierCommand?: string[];
  classifierTimeoutMs?: number;
  threshold?: number;
  maxHistoryTurns?: number;
  requireRecentBotWithinMs?: number;
};

export type KeybaseGroupConfig = {
  enabled?: boolean;
  allowFrom?: Array<string | number>;
  requireMention?: boolean;
  replyGateMode?: KeybaseReplyGateMode;
  recordGatedMessages?: boolean;
  tools?: GroupToolPolicyConfig;
  toolsBySender?: GroupToolPolicyBySenderConfig;
  skills?: string[];
  systemPrompt?: string;
};

export type KeybaseActionConfig = {
  reactions?: boolean;
  read?: boolean;
  edit?: boolean;
  delete?: boolean;
  pins?: boolean;
  emoji?: boolean;
};

export type KeybaseBridgeConfig = {
  enabled?: boolean;
  socketPath?: string;
};

export type KeybaseAccountConfig = {
  name?: string;
  enabled?: boolean;
  cliPath?: string;
  useLocalListen?: boolean;
  listenArgs?: string[];
  actions?: KeybaseActionConfig;
  bridge?: KeybaseBridgeConfig;
  dmPolicy?: DmPolicy;
  allowFrom?: Array<string | number>;
  groupPolicy?: GroupPolicy;
  groupAllowFrom?: Array<string | number>;
  groups?: Record<string, KeybaseGroupConfig | undefined>;
  teams?: string[];
  requireMention?: boolean;
  replyGateMode?: KeybaseReplyGateMode;
  smartGate?: KeybaseSmartGateConfig;
  historyLimit?: number;
  textChunkLimit?: number;
  chunkMode?: "length" | "newline";
  blockStreaming?: boolean;
  responsePrefix?: string;
  defaultTo?: string;
  maxOutboundTextChars?: number;
  maxOutboundTextRejection?: string;
  recordGatedMessages?: boolean;
};

export type KeybaseConfig = KeybaseAccountConfig & {
  accounts?: Record<string, KeybaseAccountConfig | undefined>;
};

export type CoreConfig = OpenClawConfig & {
  channels?: OpenClawConfig["channels"] & {
    keybase?: KeybaseConfig;
  };
};

export type ResolvedKeybaseAccount = {
  accountId: string;
  enabled: boolean;
  name?: string;
  configured: boolean;
  cliPath: string;
  config: KeybaseAccountConfig;
};

export type ParsedKeybaseTarget =
  | {
      kind: "user";
      normalized: string;
      username: string;
      display: string;
    }
  | {
      kind: "team";
      normalized: string;
      team: string;
      topic: string;
      display: string;
    }
  | {
      kind: "conv";
      normalized: string;
      conversationId: string;
      display: string;
    };

export type KeybaseInboundMessage = {
  conversationId: string;
  messageId?: string;
  replyToId?: string;
  timestamp: number;
  senderUsername: string;
  senderId?: string;
  senderLabel: string;
  contentType?: string;
  attachment?: {
    filename?: string;
    mimeType?: string;
    title?: string;
    size?: number;
  };
  body: string;
  rawBody: string;
  isGroup: boolean;
  chatType: "direct" | "group" | "channel";
  isFromSelf: boolean;
  membersType?: string;
  conversationName?: string;
  teamName?: string;
  topicName?: string;
  conversationLabel: string;
  raw: unknown;
};

export type KeybaseClassifierDecision = {
  replyExpected: boolean;
  confidence?: number;
  reason?: string;
};

export type KeybaseProbe = {
  ok: boolean;
  version?: string;
  username?: string;
  uid?: string;
  error?: string;
};
