import type { RuntimeEnv } from "openclaw/plugin-sdk";
import { getKeybaseRuntime } from "./runtime.js";
import {
  CHANNEL_ID,
  DEFAULT_SMART_GATE_MAX_HISTORY_TURNS,
  type KeybaseClassifierDecision,
  type KeybaseInboundMessage,
  type ResolvedKeybaseAccount,
} from "./types.js";

type ConversationTurn = {
  sender: string;
  body: string;
  timestamp: number;
  isBot: boolean;
  messageId?: string;
};

export function isPresenceCheckMessage(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  if (lower.length > 120) {
    return false;
  }
  const withoutMentions = lower.replace(/@[a-z0-9_.-]+/gi, " ").replace(/\s+/g, " ").trim();
  const normalized = withoutMentions.replace(/[^\w\s?]/g, " ").replace(/\s+/g, " ").trim();
  return /^(quick permissions check\s*)?(are you( still)? here|you( still)? here|you there|still there|ping)\s*\??$/.test(
    normalized,
  );
}

export function evaluateSmartHeuristic(params: {
  body: string;
  recentBotAt?: number;
  now: number;
  recentBotWithinMs: number;
}): { replyExpected?: boolean; reason: string } {
  const text = params.body.trim();
  if (!text) {
    return { replyExpected: false, reason: "empty_message" };
  }
  const lower = text.toLowerCase();
  if (
    /^(ok|okay|thanks|thank you|thx|got it|cool|great|nice|ty|👍|🙏)\b/.test(lower) &&
    !lower.includes("?")
  ) {
    return { replyExpected: false, reason: "ack_only" };
  }
  if (/[?]\s*$/.test(text) || /\b(can you|could you|would you|please|how|why|what)\b/i.test(text)) {
    return { replyExpected: true, reason: "question_like" };
  }
  const lastBotAt = params.recentBotAt;
  const hasRecentBot = Boolean(
    typeof lastBotAt === "number" && params.now - lastBotAt <= params.recentBotWithinMs,
  );
  if (hasRecentBot && /\b(you|your|yours|bot)\b/i.test(text)) {
    return { replyExpected: true, reason: "recent_bot_reference" };
  }
  if (hasRecentBot && text.length >= 18) {
    return { reason: "recent_context_inconclusive" };
  }
  return { replyExpected: false, reason: "no_heuristic_signal" };
}

export function parseClassifierDecision(
  raw: string,
  threshold?: number,
): KeybaseClassifierDecision | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === "true" || trimmed === "false") {
    return {
      replyExpected: trimmed === "true",
      reason: "classifier_boolean",
    };
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      replyExpected?: unknown;
      confidence?: unknown;
      reason?: unknown;
    };
    if (typeof parsed.replyExpected !== "boolean") {
      return null;
    }
    const confidence =
      typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
        ? parsed.confidence
        : undefined;
    const meetsThreshold = threshold == null || confidence == null ? true : confidence >= threshold;
    return {
      replyExpected: parsed.replyExpected && meetsThreshold,
      confidence,
      reason: typeof parsed.reason === "string" ? parsed.reason : "classifier_json",
    };
  } catch {
    return null;
  }
}

export async function maybeRunSmartClassifier(params: {
  account: ResolvedKeybaseAccount;
  message: KeybaseInboundMessage;
  runtime: RuntimeEnv;
  routeAgentId?: string;
  history?: ConversationTurn[];
}): Promise<KeybaseClassifierDecision | null> {
  const core = getKeybaseRuntime();
  const smartGate = params.account.config.smartGate;
  const command = smartGate?.classifierCommand;
  if (!Array.isArray(command) || command.length === 0) {
    return null;
  }
  const timeoutMs = Math.max(500, smartGate?.classifierTimeoutMs ?? 2500);
  const maxHistoryTurns = Math.max(1, smartGate?.maxHistoryTurns ?? DEFAULT_SMART_GATE_MAX_HISTORY_TURNS);
  const history = params.history ?? [];
  const recentHistory = history.slice(-maxHistoryTurns);
  const payload = {
    channel: CHANNEL_ID,
    accountId: params.account.accountId,
    conversationId: params.message.conversationId,
    conversationLabel: params.message.conversationLabel,
    agentId: params.routeAgentId,
    message: {
      id: params.message.messageId,
      senderUsername: params.message.senderUsername,
      senderId: params.message.senderId,
      body: params.message.body,
      timestamp: params.message.timestamp,
    },
    history: recentHistory,
  };
  try {
    const result = await core.system.runCommandWithTimeout(command, {
      timeoutMs,
      input: `${JSON.stringify(payload, null, 2)}\n`,
    });
    if (result.code !== 0) {
      params.runtime.error?.(
        `keybase smart classifier failed (exit ${String(result.code)}): ${result.stderr || result.stdout}`,
      );
      return null;
    }
    return parseClassifierDecision(result.stdout, smartGate?.threshold);
  } catch (error) {
    params.runtime.error?.(`keybase smart classifier error: ${String(error)}`);
    return null;
  }
}
