import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeEnv } from "openclaw/plugin-sdk";
import { resolveKeybaseAccount } from "./accounts.js";
import { assertKeybaseNonRootUser, resolveKeybaseSelf } from "./exec.js";
import { handleKeybaseInbound } from "./inbound.js";
import { getKeybaseRuntime } from "./runtime.js";
import type { CoreConfig, KeybaseInboundMessage, ResolvedKeybaseAccount } from "./types.js";
import { parseKeybaseListenEvent } from "./listen-event.js";
import { monitorKeybaseBridge } from "./bridge-client.js";

export type KeybaseMonitorOptions = {
  accountId?: string;
  config?: CoreConfig;
  account?: ResolvedKeybaseAccount;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  statusSink?: (patch: {
    running?: boolean;
    lastStartAt?: number;
    lastStopAt?: number;
    lastError?: string | null;
    lastInboundAt?: number;
    lastOutboundAt?: number;
    selfUsername?: string | null;
  }) => void;
  onMessage?: (message: KeybaseInboundMessage) => void | Promise<void>;
};

function parseProcCmdline(raw: string): string[] {
  return raw
    .split("\0")
    .map((part) => part.trim())
    .filter(Boolean);
}

async function readProcCmdline(pid: number): Promise<string[] | null> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`, "utf8");
    const args = parseProcCmdline(raw);
    return args.length > 0 ? args : null;
  } catch {
    return null;
  }
}

async function readProcUid(pid: number): Promise<number | null> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/status`, "utf8");
    const uidLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("Uid:"))
      ?.trim();
    if (!uidLine) {
      return null;
    }
    const parts = uidLine.split(/\s+/);
    const uid = Number.parseInt(parts[1] ?? "", 10);
    return Number.isFinite(uid) ? uid : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-unmodified-loop-condition
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isPidAlive(pid);
}

function argvMatchesExactListener(params: {
  argv: string[];
  expectedCliPath: string;
  expectedArgs: string[];
}): boolean {
  const argv = params.argv;
  if (argv.length !== params.expectedArgs.length + 1) {
    return false;
  }
  const argvExec = path.basename(argv[0] ?? "").toLowerCase();
  const expectedExec = path.basename(params.expectedCliPath).toLowerCase();
  if (!argvExec || !expectedExec || argvExec !== expectedExec) {
    return false;
  }
  for (let i = 0; i < params.expectedArgs.length; i += 1) {
    if ((argv[i + 1] ?? "") !== params.expectedArgs[i]) {
      return false;
    }
  }
  return true;
}

async function killExactMatchingKeybaseListeners(params: {
  account: ResolvedKeybaseAccount;
  expectedArgs: string[];
  runtime: RuntimeEnv;
}): Promise<void> {
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    return;
  }
  const myUid = process.getuid();
  let entries: string[] = [];
  try {
    entries = await fs.readdir("/proc");
  } catch {
    return;
  }
  let matched = 0;
  let killed = 0;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const uid = await readProcUid(pid);
    if (uid == null || uid !== myUid) {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const argv = await readProcCmdline(pid);
    if (!argv) {
      continue;
    }
    if (
      !argvMatchesExactListener({
        argv,
        expectedCliPath: params.account.cliPath,
        expectedArgs: params.expectedArgs,
      })
    ) {
      continue;
    }
    matched += 1;
    try {
      process.kill(pid, "SIGTERM");
      killed += 1;
    } catch {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const exited = await waitForPidExit(pid, 1500);
    if (!exited) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  if (matched > 0) {
    params.runtime.log?.(
      `keybase listener dedupe: matched=${matched} terminated=${killed} args=${params.expectedArgs.join(" ")}`,
    );
  }
}

export async function monitorKeybaseProvider(
  opts: KeybaseMonitorOptions,
): Promise<{ stop: () => void }> {
  const core = getKeybaseRuntime();
  const cfg = opts.config ?? (core.config.loadConfig() as CoreConfig);
  const account =
    opts.account ??
    resolveKeybaseAccount({
      cfg,
      accountId: opts.accountId,
    });
  const runtime: RuntimeEnv = opts.runtime ?? {
    log: (...args: unknown[]) => core.logging.getChildLogger().info(args.map(String).join(" ")),
    error: (...args: unknown[]) => core.logging.getChildLogger().error(args.map(String).join(" ")),
    exit: () => {
      throw new Error("Runtime exit not available");
    },
  };
  assertKeybaseNonRootUser();

  const logger = core.logging.getChildLogger({
    channel: "keybase",
    accountId: account.accountId,
  });
  const self = await resolveKeybaseSelf({ account, timeoutMs: 10_000 });
  if (self.username) {
    opts.statusSink?.({ selfUsername: self.username });
  }
  const selfUsername = self.username;
  let resolveRunning: (() => void) | null = null;

  // Keep this promise pending until abort/stop/exit, so the gateway doesn't
  // treat the channel as "exited" and auto-restart repeatedly.
  const runningPromise = new Promise<void>((resolve) => {
    resolveRunning = resolve;
  });

  const dispatchMessage = async (message: KeybaseInboundMessage) => {
    try {
      if (opts.onMessage) {
        await opts.onMessage(message);
      } else {
        await handleKeybaseInbound({
          message,
          account,
          config: cfg,
          runtime,
          statusSink: opts.statusSink,
          selfUsername,
        });
      }
    } catch (error) {
      runtime.error?.(`keybase inbound failed: ${String(error)}`);
      opts.statusSink?.({
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const bridgeCfg = account.config.bridge;
  if (bridgeCfg && bridgeCfg.enabled) {
    opts.statusSink?.({
      running: true,
      lastStartAt: Date.now(),
      lastError: null,
    });
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let stopping = false;
    let activeBridgeStop: (() => void) | null = null;

    const stop = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      try {
        activeBridgeStop?.();
      } catch {
        // ignore
      }
      opts.statusSink?.({
        running: false,
        lastStopAt: Date.now(),
      });
      resolveRunning?.();
    };

    opts.abortSignal?.addEventListener("abort", stop, { once: true });

    // Reconnect loop: if the bridge (or its underlying api-listen) restarts,
    // reconnect so inbound chat keeps flowing without requiring a gateway restart.
    void (async () => {
      let backoffMs = 250;
      const maxBackoffMs = 5000;
      while (!stopping && !opts.abortSignal?.aborted) {
        try {
          const bridge = await monitorKeybaseBridge({
            accountId: account.accountId,
            socketPath: bridgeCfg.socketPath,
            runtime,
            abortSignal: opts.abortSignal,
            selfUsername,
            onMessage: dispatchMessage,
          });
          activeBridgeStop = bridge.stop;
          backoffMs = 250;
          await bridge.disconnected;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          runtime.error?.(`keybase bridge connect failed: ${msg}`);
          opts.statusSink?.({ lastError: msg });
        }
        if (stopping || opts.abortSignal?.aborted) {
          break;
        }
        await sleep(backoffMs);
        backoffMs = Math.min(maxBackoffMs, Math.trunc(backoffMs * 2));
      }
    })();

    await runningPromise;
    return { stop };
  }

  const args = ["chat", "api-listen"];
  if (account.config.useLocalListen !== false) {
    args.push("--local");
  }
  for (const arg of account.config.listenArgs ?? []) {
    if (typeof arg === "string" && arg.trim()) {
      args.push(arg.trim());
    }
  }
  if (core.logging.shouldLogVerbose()) {
    logger.debug?.(`[${account.accountId}] starting keybase listener: ${account.cliPath} ${args.join(" ")}`);
  }

  await killExactMatchingKeybaseListeners({
    account,
    expectedArgs: args,
    runtime,
  });

  const child = spawn(account.cliPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  opts.statusSink?.({
    running: true,
    lastStartAt: Date.now(),
    lastError: null,
  });

  let stopping = false;
  let buffer = "";

  const onLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (core.logging.shouldLogVerbose()) {
        logger.debug?.(`[${account.accountId}] ignoring non-JSON listener line: ${trimmed}`);
      }
      return;
    }
    const inbound = parseKeybaseListenEvent({
      payload: parsed,
      selfUsername,
    });
    if (!inbound) {
      return;
    }
    void dispatchMessage(inbound);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      onLine(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    const line = chunk.trim();
    if (line) {
      runtime.error?.(`[keybase] ${line}`);
      opts.statusSink?.({ lastError: line });
    }
  });

  child.on("error", (error) => {
    runtime.error?.(`keybase listener process error: ${String(error)}`);
    opts.statusSink?.({
      running: false,
      lastStopAt: Date.now(),
      lastError: error instanceof Error ? error.message : String(error),
    });
    resolveRunning?.();
  });

  child.on("close", (code, signal) => {
    if (!stopping && (code !== 0 || signal)) {
      const detail = `keybase listener stopped unexpectedly (code=${String(code)} signal=${String(signal)})`;
      runtime.error?.(detail);
      opts.statusSink?.({ lastError: detail });
    }
    opts.statusSink?.({
      running: false,
      lastStopAt: Date.now(),
    });
    resolveRunning?.();
  });

  const stop = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    if (!child.killed) {
      child.kill("SIGTERM");
    }
    resolveRunning?.();
  };
  opts.abortSignal?.addEventListener("abort", stop, { once: true });

  await runningPromise;
  return { stop };
}
