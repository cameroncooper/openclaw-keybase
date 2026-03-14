import net from "node:net";
import { resolveDefaultSocketPath } from "./socket-path.js";
import { safeJsonParse } from "./util.js";
import type { ResolvedKeybaseAccount } from "./types.js";

type BridgeRpcResponse =
  | {
      id?: number | string;
      ok?: boolean;
      result?: unknown;
      error?: string;
    }
  | Record<string, unknown>;

let rpcRequestSeq = Date.now();

function nextRequestId(): number {
  rpcRequestSeq += 1;
  if (!Number.isSafeInteger(rpcRequestSeq) || rpcRequestSeq > Number.MAX_SAFE_INTEGER - 10_000) {
    rpcRequestSeq = 1;
  }
  return rpcRequestSeq;
}

function resolveBridgeSocketPath(account: ResolvedKeybaseAccount): string {
  return account.config.bridge?.socketPath?.trim() || resolveDefaultSocketPath(account.accountId);
}

export async function callKeybaseBridgeRpc<T = unknown>(params: {
  account: ResolvedKeybaseAccount;
  method: "chatApi" | "command";
  rpcParams?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<T> {
  const socketPath = resolveBridgeSocketPath(params.account);
  const requestId = nextRequestId();
  const timeoutMs = Math.max(1000, Math.min(120_000, Math.trunc(params.timeoutMs ?? 15_000)));

  return await new Promise<T>((resolve, reject) => {
    const client = net.createConnection({ path: socketPath });
    client.setEncoding("utf8");

    let settled = false;
    let buffer = "";

    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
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
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        reject(new Error(`keybase bridge rpc timeout (${params.method})`));
      });
    }, timeoutMs + 1000);

    client.on("error", (error) => {
      finish(() => {
        reject(new Error(`keybase bridge rpc failed (${params.method}): ${String(error)}`));
      });
    });

    client.on("close", () => {
      if (settled) {
        return;
      }
      finish(() => {
        reject(new Error(`keybase bridge rpc disconnected before response (${params.method})`));
      });
    });

    client.on("connect", () => {
      client.write(
        JSON.stringify({
          id: requestId,
          method: params.method,
          params: params.rpcParams ?? {},
        }) + "\n",
      );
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
        const response = parsed as BridgeRpcResponse;
        if (response.id !== requestId) {
          continue;
        }
        if (response.ok === false) {
          finish(() => {
            reject(new Error(typeof response.error === "string" ? response.error : "bridge rpc error"));
          });
          return;
        }
        finish(() => {
          resolve(response.result as T);
        });
        return;
      }
    });
  });
}

export async function callKeybaseBridgeChatApi<T = Record<string, unknown>>(params: {
  account: ResolvedKeybaseAccount;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<T> {
  return callKeybaseBridgeRpc<T>({
    account: params.account,
    method: "chatApi",
    timeoutMs: params.timeoutMs,
    rpcParams: {
      payload: params.payload,
      timeoutMs: params.timeoutMs,
    },
  });
}

export async function callKeybaseBridgeCommand(params: {
  account: ResolvedKeybaseAccount;
  args: string[];
  timeoutMs?: number;
  input?: string;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const result = await callKeybaseBridgeRpc<{
    code?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  }>({
    account: params.account,
    method: "command",
    timeoutMs: params.timeoutMs,
    rpcParams: {
      args: params.args,
      timeoutMs: params.timeoutMs,
      input: params.input,
    },
  });
  return {
    code: typeof result?.code === "number" || result?.code === null ? result.code : null,
    stdout: typeof result?.stdout === "string" ? result.stdout : "",
    stderr: typeof result?.stderr === "string" ? result.stderr : "",
  };
}

