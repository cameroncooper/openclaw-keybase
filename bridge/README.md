# OpenClaw Keybase bridge

This is an optional **single-instance daemon** for the OpenClaw Keybase plugin.

## Why

- Owns the single `keybase chat api-listen` subprocess (prevents duplicate listeners + duplicate replies).
- Exposes a simple local protocol so the Keybase plugin can subscribe to inbound chat events without spawning `keybase` itself.

## Protocol (v0)

- **Transport**: Unix domain socket
- **Framing**: newline-delimited JSON (JSONL)

Server → client events:

- `{"event":"chat","payload":<raw keybase api-listen json>}`

Client → server RPC:

- Subscribe:
  - `{"id":1,"method":"subscribe","params":{"events":["chat"]}}`
  - Response: `{"id":1,"ok":true,"result":{"subscribed":["chat"]}}`
- Ping:
  - `{"id":2,"method":"ping"}`
- Chat API call:
  - `{"id":3,"method":"chatApi","params":{"payload":{...},"timeoutMs":15000}}`
  - Response: `{"id":3,"ok":true,"result":<parsed json>}`
- Keybase command call:
  - `{"id":4,"method":"command","params":{"args":["whoami","--json"],"timeoutMs":5000}}`
  - Response: `{"id":4,"ok":true,"result":{"code":0,"stdout":"...","stderr":""}}`

RPC execution is serialized inside the bridge to avoid stampedes against the local Keybase service.

## Running

From the installed plugin directory:

```bash
node ~/.openclaw/extensions/keybase/bridge/keybase-bridge.js --account default
```

Socket path default:

- `${XDG_RUNTIME_DIR:-~/.openclaw/run}/openclaw-keybase-bridge.<accountId>.sock`

Pidfile:

- next to the socket: same path but `.pid` (or `<socket>.sock` → `<socket>.pid`)

## systemd user unit

See `openclaw-keybase-bridge@.service.example`.

