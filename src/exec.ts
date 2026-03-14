import type { ResolvedKeybaseAccount, KeybaseProbe } from "./types.js";
import { getKeybaseRuntime } from "./runtime.js";
import { callKeybaseBridgeChatApi, callKeybaseBridgeCommand } from "./bridge-rpc.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const ROOT_ERROR_RE = /run as an admin user|Uid:\s*0|uid:\s*0/i;

function parseJsonOutput<T>(text: string): T | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Some commands can print logs before JSON. Prefer the last JSON-looking line.
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || (!line.startsWith("{") && !line.startsWith("["))) {
      continue;
    }
    try {
      return JSON.parse(line) as T;
    } catch {
      // keep searching
    }
  }
  return null;
}

function formatCommandFailure(params: {
  command: string;
  code: number | null;
  stderr: string;
  stdout: string;
}): string {
  const details = params.stderr.trim() || params.stdout.trim();
  const base = `${params.command} failed${params.code != null ? ` (exit ${params.code})` : ""}`;
  if (!details) {
    return base;
  }
  const rootHint = ROOT_ERROR_RE.test(details)
    ? " Keybase CLI cannot run as root; run OpenClaw under a non-root user logged into Keybase."
    : "";
  return `${base}: ${details}${rootHint}`;
}

export async function runKeybaseCommand(params: {
  account: ResolvedKeybaseAccount;
  args: string[];
  timeoutMs?: number;
  input?: string;
}): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (params.account.config.bridge?.enabled) {
    const bridged = await callKeybaseBridgeCommand({
      account: params.account,
      args: params.args,
      timeoutMs,
      input: params.input,
    });
    if (bridged.code !== 0) {
      throw new Error(
        formatCommandFailure({
          command: [params.account.cliPath, ...params.args].join(" "),
          code: bridged.code,
          stderr: bridged.stderr,
          stdout: bridged.stdout,
        }),
      );
    }
    return {
      stdout: bridged.stdout,
      stderr: bridged.stderr,
    };
  }
  const runtime = getKeybaseRuntime();
  const argv = [params.account.cliPath, ...params.args];
  const result = await runtime.system.runCommandWithTimeout(argv, {
    timeoutMs,
    input: params.input,
  });
  if (result.code !== 0) {
    throw new Error(
      formatCommandFailure({
        command: argv.join(" "),
        code: result.code,
        stderr: result.stderr,
        stdout: result.stdout,
      }),
    );
  }
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export async function runKeybaseChatApi<T = Record<string, unknown>>(params: {
  account: ResolvedKeybaseAccount;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<T> {
  if (params.account.config.bridge?.enabled) {
    return callKeybaseBridgeChatApi<T>({
      account: params.account,
      payload: params.payload,
      timeoutMs: params.timeoutMs,
    });
  }
  const { stdout } = await runKeybaseCommand({
    account: params.account,
    args: ["chat", "api", "-m", JSON.stringify(params.payload)],
    timeoutMs: params.timeoutMs,
  });
  const parsed = parseJsonOutput<T>(stdout);
  if (!parsed) {
    throw new Error("keybase chat api returned non-JSON output");
  }
  return parsed;
}

export async function resolveKeybaseSelf(params: {
  account: ResolvedKeybaseAccount;
  timeoutMs?: number;
}): Promise<{ username?: string; uid?: string }> {
  try {
    const { stdout } = await runKeybaseCommand({
      account: params.account,
      args: ["whoami", "--json"],
      timeoutMs: params.timeoutMs,
    });
    const parsed = parseJsonOutput<{
      username?: string;
      uid?: string;
    }>(stdout);
    return {
      username: parsed?.username?.trim() || undefined,
      uid: parsed?.uid?.trim() || undefined,
    };
  } catch {
    return {};
  }
}

export async function probeKeybaseAccount(params: {
  account: ResolvedKeybaseAccount;
  timeoutMs: number;
}): Promise<KeybaseProbe> {
  const timeoutMs = Math.max(1000, params.timeoutMs);
  try {
    const { stdout: versionOut } = await runKeybaseCommand({
      account: params.account,
      args: ["--version"],
      timeoutMs,
    });
    const self = await resolveKeybaseSelf({
      account: params.account,
      timeoutMs,
    });
    return {
      ok: true,
      version: versionOut.trim().split(/\r?\n/).find(Boolean),
      username: self.username,
      uid: self.uid,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function assertKeybaseNonRootUser(): void {
  const getUid = process.getuid;
  if (typeof getUid === "function" && getUid() === 0) {
    throw new Error(
      "Keybase channel cannot run as root. Start OpenClaw with a non-root OS user logged into Keybase.",
    );
  }
}
