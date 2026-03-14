import net from "node:net";
import type { RuntimeEnv } from "openclaw/plugin-sdk";
import { parseKeybaseListenEvent } from "./listen-event.js";
import { getKeybaseRuntime } from "./runtime.js";
import { resolveDefaultSocketPath } from "./socket-path.js";
import type { KeybaseInboundMessage } from "./types.js";
import { safeJsonParse } from "./util.js";

type BridgeEvent =
  | {
      event: "chat";
      payload: unknown;
    }
  | {
      event: "log";
      level?: string;
      message?: string;
    };

export async function monitorKeybaseBridge(params: {
  accountId: string;
  socketPath?: string;
  runtime: RuntimeEnv;
  abortSignal?: AbortSignal;
  selfUsername?: string;
  onMessage: (message: KeybaseInboundMessage) => void | Promise<void>;
}): Promise<{ stop: () => void; disconnected: Promise<void> }> {
  const core = getKeybaseRuntime();
  const logger = core.logging.getChildLogger({
    channel: "keybase-bridge",
    accountId: params.accountId,
  });

  const socketPath = params.socketPath?.trim() || resolveDefaultSocketPath(params.accountId);
  const client = net.createConnection({ path: socketPath });
  client.setEncoding("utf8");

  let stopped = false;
  let buffer = "";
  let readyResolved = false;
  let disconnectedResolved = false;
  let resolveDisconnected: (() => void) | null = null;
  const disconnected = new Promise<void>((resolve) => {
    resolveDisconnected = () => {
      if (disconnectedResolved) {
        return;
      }
      disconnectedResolved = true;
      resolve();
    };
  });

  const ready = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (readyResolved) {
        return;
      }
      reject(new Error(`keybase bridge connect timeout (socket=${socketPath})`));
    }, 5000);
    client.once("connect", () => {
      readyResolved = true;
      clearTimeout(timeout);
      resolve();
    });
    client.once("error", (err) => {
      if (readyResolved) {
        return;
      }
      clearTimeout(timeout);
      reject(err);
    });
  });

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    resolveDisconnected?.();
    try {
      client.end();
    } catch {
      // ignore
    }
    try {
      client.destroy();
    } catch {
      // ignore
    }
  };

  params.abortSignal?.addEventListener("abort", stop, { once: true });

  client.on("connect", () => {
    // Subscribe to chat events. JSON-lines RPC, best-effort.
    client.write(
      JSON.stringify({
        id: 1,
        method: "subscribe",
        params: { events: ["chat"] },
      }) + "\n",
    );
  });

  client.on("error", (err) => {
    params.runtime.error?.(`keybase bridge socket error: ${String(err)}`);
    stop();
  });

  client.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const parsed = safeJsonParse(line);
      if (!parsed || typeof parsed !== "object") {
        continue;
      }
      const evt = parsed as Partial<BridgeEvent>;
      if (evt.event === "log") {
        const msg = typeof evt.message === "string" ? evt.message : "";
        if (msg && core.logging.shouldLogVerbose()) {
          logger.debug?.(msg);
        }
        continue;
      }
      if (evt.event !== "chat") {
        continue;
      }
      const inbound = parseKeybaseListenEvent({
        payload: (evt as { payload?: unknown }).payload,
        selfUsername: params.selfUsername,
      });
      if (!inbound) {
        continue;
      }
      void params.onMessage(inbound);
    }
  });

  client.on("close", () => {
    if (!stopped) {
      params.runtime.error?.(`keybase bridge disconnected (socket=${socketPath})`);
    }
    stop();
  });

  await ready;
  return { stop, disconnected };
}

