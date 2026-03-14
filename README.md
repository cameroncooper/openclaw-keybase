# OpenClaw Keybase Plugin

`@cameroncooper/openclaw-keybase` adds a first-class Keybase chat channel to [OpenClaw](https://github.com/openclaw/openclaw) using the Keybase CLI JSON API:

- Inbound messages via `keybase chat api-listen`
- Outbound messages via `keybase chat api -m '{...}'`
- One OpenClaw session per Keybase conversation (`conversation_id`)

## Installation

```bash
openclaw install @cameroncooper/openclaw-keybase
```

Or from a local checkout:

```bash
openclaw install --local extensions/keybase
```

## Requirements

- Keybase CLI installed and available in `PATH` (or set `channels.keybase.cliPath`)
- Keybase service running and logged in for the same OS user running OpenClaw
- **Do not run as root**: Keybase CLI does not support UID 0

## Minimal config

```yaml
channels:
  keybase:
    enabled: true
    dmPolicy: pairing
    allowFrom:
      - "*"
    groupPolicy: allowlist
    teams:
      - "team:myteam#general"
```

## Target formats

- `user:<username>` — DM a user
- `team:<team>#<topic>` — post in a team channel (`topic` defaults to `general`)
- `conv:<conversation_id>` — direct stable conversation target
- Action shorthand (for `react`/`edit`/`delete`/`pin`/`unpin`/`reactions`): `conv:<conversation_id>#<message_id>` or `conv:<conversation_id>/msg:<message_id>`

You can also set a default outbound target:

```yaml
channels:
  keybase:
    defaultTo: "team:myteam#general"
```

## DM policy

`dmPolicy` controls who can message the bot in direct messages:

- `pairing` (default) — unknown senders receive a one-time pairing code; approve via `openclaw pair approve --channel keybase`
- `open` — accept DMs from anyone in `allowFrom` (must include `"*"` for truly open access)
- `disabled` — ignore all DMs

For multi-party (group) DMs, all non-self participants must be individually allowlisted unless `dmPolicy: open`.

## Group reply gating

`replyGateMode` controls behavior for group/team conversations:

- `mention` (default) — reply only when explicitly/implicitly mentioned
- `heuristic` — heuristic-only gating (no LLM call)
- `smart` — heuristic first; classifier runs only when heuristic is inconclusive
- `always` — always reply in group chats

Heuristic-only config:

```yaml
channels:
  keybase:
    replyGateMode: heuristic
    smartGate:
      requireRecentBotWithinMs: 1800000
```

Smart (heuristic + classifier fallback) config:

```yaml
channels:
  keybase:
    replyGateMode: smart
    smartGate:
      enabled: true
      threshold: 0.65
      maxHistoryTurns: 8
      classifierCommand: ["python3", "path/to/keybase-smart-gate-openai.py"]
      classifierTimeoutMs: 4000
```

When `classifierCommand` is set, the plugin sends a JSON payload on stdin and expects either:

- `true` / `false`, or
- JSON with `replyExpected` (+ optional `confidence` and `reason`)

The included `keybase-smart-gate-openai.py` script reads `OPENAI_API_KEY` from the process environment or `~/.openclaw/.env` (env vars take precedence).

Classifier tuning env vars:

| Variable | Default |
|---|---|
| `KEYBASE_SMART_OPENAI_MODEL` | `gpt-5-mini` |
| `KEYBASE_SMART_MAX_COMPLETION_TOKENS` | `600` |
| `KEYBASE_SMART_HTTP_TIMEOUT_SECONDS` | `8` |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` |

## Per-group overrides

Use `groups` to override policy, tools, skills, and system prompt per conversation:

```yaml
channels:
  keybase:
    groups:
      "team:myteam#general":
        requireMention: true
        replyGateMode: heuristic
        allowFrom: ["alice", "bob"]
        tools:
          allow: ["web-search", "code-runner"]
        skills: ["devops"]
        systemPrompt: "You are a DevOps assistant."
      "conv:0123456789abcdef":
        replyGateMode: always
        enabled: false
```

## Multi-account support

Run multiple Keybase identities side-by-side:

```yaml
channels:
  keybase:
    enabled: true
    dmPolicy: pairing
    accounts:
      work:
        cliPath: /usr/local/bin/keybase-work
        allowFrom: ["*"]
        dmPolicy: open
      personal:
        enabled: false
```

Base-level config applies to the implicit `default` account. Named accounts under `accounts` inherit base-level values and can override any field.

## Message actions

Supported actions via `openclaw message ... --channel keybase`:

| Action | Description |
|---|---|
| `react` | Add/toggle emoji reaction on a message |
| `reactions` | List reactions on a message |
| `read` | Read recent messages from a conversation |
| `edit` | Edit a sent message |
| `delete` | Delete a message |
| `pin` | Pin a message |
| `unpin` | Unpin a message |
| `emoji-list` | List available custom emoji |

Actions can be disabled globally or per-account:

```yaml
channels:
  keybase:
    actions:
      reactions: true
      read: true
      edit: true
      delete: true
      pins: true
      emoji: true
    accounts:
      work:
        actions:
          delete: false
```

## Media & attachments

**Inbound**: attachments are auto-downloaded via `keybase chat download` and provided to agents as `MediaUrl`/`MediaType`.

**Outbound**: `sendMedia` uploads files via `keybase chat attach`. Supports local file paths (absolute, relative, or `~/...`) and HTTP URLs. If upload fails for a URL, it falls back to sending the URL as text.

Default max attachment size: 50 MB (configurable via global media limits).

## Outbound formatting

Outgoing messages are automatically adapted for Keybase's renderer:

- `**bold**` → `*bold*` (Keybase uses single-asterisk bold)
- `[label](url)` → `label (url)`
- Markdown headings (`#`, `##`, ...) are stripped
- `~~strikethrough~~` is removed
- Code fence language tags (`` ```bash ``) are normalized to plain fences
- Excessive blank lines are collapsed

## Bridge mode (optional)

For setups where multiple OpenClaw instances share the same Keybase user, enable the bridge daemon to own the single `keybase chat api-listen` process and prevent duplicate listeners:

```yaml
channels:
  keybase:
    bridge:
      enabled: true
      socketPath: /run/openclaw-keybase-bridge.default.sock  # optional
```

The plugin auto-reconnects with exponential backoff if the bridge socket drops. In bridge mode, all Keybase API and command calls are routed through the bridge.

See [bridge/README.md](bridge/README.md) for protocol details, running instructions, and a systemd unit example.

## Configuration reference

| Key | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | — | Enable/disable the channel |
| `cliPath` | string | `keybase` | Path to Keybase CLI binary |
| `dmPolicy` | string | `pairing` | `pairing` / `open` / `disabled` |
| `allowFrom` | string[] | — | Allowed DM senders (`"*"` for all) |
| `groupPolicy` | string | `allowlist` | `allowlist` / `open` / `disabled` |
| `groupAllowFrom` | string[] | — | Allowed senders in group chats |
| `teams` | string[] | — | Allowlisted team channels |
| `groups` | object | — | Per-conversation overrides |
| `replyGateMode` | string | `mention` | `mention` / `heuristic` / `smart` / `always` |
| `requireMention` | boolean | `true` | Require @mention in group chats |
| `smartGate` | object | — | Smart gate classifier settings |
| `defaultTo` | string | — | Default outbound target |
| `historyLimit` | number | `50` | Pending history entries for group context |
| `textChunkLimit` | number | `3500` | Max chars per outbound chunk |
| `blockStreaming` | boolean | — | Enable/disable block streaming |
| `responsePrefix` | string | — | Prefix prepended to replies |
| `useLocalListen` | boolean | `true` | Include local echo in api-listen |
| `listenArgs` | string[] | — | Extra args passed to `api-listen` |
| `maxOutboundTextChars` | number | — | Reject messages exceeding this length |
| `maxOutboundTextRejection` | string | — | Custom rejection message template |
| `recordGatedMessages` | boolean | `true` | Record gated messages in session store |
| `chunkMode` | string | — | `length` or `newline` |
| `bridge` | object | — | Bridge daemon settings |
| `actions` | object | — | Toggle individual message actions |
| `accounts` | object | — | Named account overrides |

## Operational notes

- `useLocalListen: true` (default) includes local echo events, which improves heuristic gating context.
- Long-running tasks and subagent updates work through the standard OpenClaw reply dispatcher (tool/block/final events).
- `emoji upload` is not yet supported (Keybase's `emojiadd` requires a channel context that OpenClaw's `emoji-upload` action does not currently provide).
