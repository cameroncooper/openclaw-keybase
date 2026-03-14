import {
  DmPolicySchema,
  GroupPolicySchema,
  ToolPolicySchema,
  requireOpenAllowFrom,
} from "openclaw/plugin-sdk";
import { z } from "zod";

const KeybaseReplyGateModeSchema = z.enum(["mention", "heuristic", "smart", "always"]);

const KeybaseSmartGateSchema = z
  .object({
    enabled: z.boolean().optional(),
    classifierCommand: z.array(z.string()).optional(),
    classifierTimeoutMs: z.number().int().positive().optional(),
    threshold: z.number().min(0).max(1).optional(),
    maxHistoryTurns: z.number().int().min(1).max(100).optional(),
    requireRecentBotWithinMs: z.number().int().min(0).optional(),
  })
  .strict();

const KeybaseGroupSchema = z
  .object({
    enabled: z.boolean().optional(),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    requireMention: z.boolean().optional(),
    replyGateMode: KeybaseReplyGateModeSchema.optional(),
    recordGatedMessages: z.boolean().optional(),
    tools: ToolPolicySchema,
    toolsBySender: z.record(z.string(), ToolPolicySchema).optional(),
    skills: z.array(z.string()).optional(),
    systemPrompt: z.string().optional(),
  })
  .strict();

const KeybaseActionsSchema = z
  .object({
    reactions: z.boolean().optional(),
    read: z.boolean().optional(),
    edit: z.boolean().optional(),
    delete: z.boolean().optional(),
    pins: z.boolean().optional(),
    emoji: z.boolean().optional(),
  })
  .strict();

const KeybaseBridgeSchema = z
  .object({
    enabled: z.boolean().optional(),
    socketPath: z.string().optional(),
  })
  .strict();

export const KeybaseAccountSchemaBase = z
  .object({
    name: z.string().optional(),
    enabled: z.boolean().optional(),
    cliPath: z.string().optional(),
    useLocalListen: z.boolean().optional(),
    listenArgs: z.array(z.string()).optional(),
    actions: KeybaseActionsSchema.optional(),
    bridge: KeybaseBridgeSchema.optional(),
    dmPolicy: DmPolicySchema.optional().default("pairing"),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groupPolicy: GroupPolicySchema.optional().default("allowlist"),
    groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groups: z.record(z.string(), KeybaseGroupSchema.optional()).optional(),
    teams: z.array(z.string()).optional(),
    requireMention: z.boolean().optional(),
    replyGateMode: KeybaseReplyGateModeSchema.optional(),
    smartGate: KeybaseSmartGateSchema.optional(),
    historyLimit: z.number().int().min(0).optional(),
    textChunkLimit: z.number().int().positive().optional(),
    chunkMode: z.enum(["length", "newline"]).optional(),
    blockStreaming: z.boolean().optional(),
    responsePrefix: z.string().optional(),
    defaultTo: z.string().optional(),
    maxOutboundTextChars: z.number().int().positive().optional(),
    maxOutboundTextRejection: z.string().optional(),
    recordGatedMessages: z.boolean().optional(),
  })
  .strict();

export const KeybaseAccountSchema = KeybaseAccountSchemaBase.superRefine((value, ctx) => {
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message: 'channels.keybase.dmPolicy="open" requires channels.keybase.allowFrom to include "*"',
  });
});

export const KeybaseConfigSchema = KeybaseAccountSchemaBase.extend({
  accounts: z.record(z.string(), KeybaseAccountSchema.optional()).optional(),
}).superRefine((value, ctx) => {
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message: 'channels.keybase.dmPolicy="open" requires channels.keybase.allowFrom to include "*"',
  });
});
