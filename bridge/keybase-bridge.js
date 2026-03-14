#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const args = {
    accountId: process.env.OPENCLAW_KEYBASE_ACCOUNT_ID || "default",
    keybasePath: process.env.KEYBASE_CLI_PATH || "keybase",
    socketPath: "",
    local: true,
    listenArgs: [],
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--account" && argv[i + 1]) {
      args.accountId = String(argv[++i]);
      continue;
    }
    if (a === "--keybase" && argv[i + 1]) {
      args.keybasePath = String(argv[++i]);
      continue;
    }
    if (a === "--socket" && argv[i + 1]) {
      args.socketPath = String(argv[++i]);
      continue;
    }
    if (a === "--no-local") {
      args.local = false;
      continue;
    }
    if (a === "--listen-arg" && argv[i + 1]) {
      args.listenArgs.push(String(argv[++i]));
      continue;
    }
    if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    }
  }
  if (!args.socketPath) {
    const dir = process.env.XDG_RUNTIME_DIR?.trim() || path.join(os.homedir(), ".openclaw", "run");
    args.socketPath = path.join(dir, `openclaw-keybase-bridge.${args.accountId}.sock`);
  }
  return args;
}

function printHelp() {
  // eslint-disable-next-line no-console
  console.log(
    [
      "openclaw-keybase-bridge",
      "",
      "Usage:",
      "  keybase-bridge.js [--account <id>] [--keybase <path>] [--socket <path>] [--no-local] [--listen-arg <arg> ...]",
      "",
      "Files:",
      "  - socket: <socketPath>",
      "  - pidfile: <socketPath>.pid (or .sock → .pid)",
      "",
      "Protocol: JSON lines over a unix socket. Server emits:",
      '  {"event":"chat","payload":<raw keybase api-listen json>}',
      "",
      "Client may send:",
      '  {"id":1,"method":"subscribe","params":{"events":["chat"]}}',
      '  {"id":2,"method":"chatApi","params":{"payload":{...},"timeoutMs":15000}}',
      '  {"id":3,"method":"command","params":{"args":["whoami","--json"],"timeoutMs":5000}}',
      "",
    ].join("\n"),
  );
}

function isRoot() {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function safeJsonParse(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseJsonOutput(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some commands emit logs before JSON. Try last JSON-like line.
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || (!line.startsWith("{") && !line.startsWith("["))) {
      continue;
    }
    try {
      return JSON.parse(line);
    } catch {
      // keep scanning
    }
  }
  return null;
}

function normalizeTimeoutMs(value, fallback = 15000) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  return Math.max(1000, Math.min(120000, Math.trunc(num)));
}

function runCommandWithTimeout(params) {
  return new Promise((resolve, reject) => {
    const timeoutMs = normalizeTimeoutMs(params.timeoutMs, 15000);
    const child = spawn(params.command, params.args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk ?? "");
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk ?? "");
    });

    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (settled) {
          return;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 500);
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (timedOut) {
        const suffix = `command timed out after ${timeoutMs}ms`;
        stderr = stderr.trim() ? `${stderr.trim()}\n${suffix}` : suffix;
      }
      resolve({
        code: timedOut ? null : code,
        stdout,
        stderr,
      });
    });

    try {
      if (typeof params.input === "string") {
        child.stdin.write(params.input);
      }
      child.stdin.end();
    } catch {
      // ignore stdin write errors; close handler will report failure
    }
  });
}

function resolvePidfilePath(socketPath) {
  const p = String(socketPath || "").trim();
  if (!p) {
    return "";
  }
  return p.endsWith(".sock") ? p.slice(0, -".sock".length) + ".pid" : `${p}.pid`;
}

function readProcCmdline(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    // cmdline is NUL-separated
    return raw.split("\u0000").filter(Boolean);
  } catch {
    return null;
  }
}

function isKeybaseApiListenCmd(cmdline) {
  if (!Array.isArray(cmdline) || cmdline.length === 0) {
    return false;
  }
  const joined = cmdline.join(" ").toLowerCase();
  return joined.includes("keybase") && joined.includes("chat") && joined.includes("api-listen");
}

function isProcessAlive(pid) {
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

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-unmodified-loop-condition
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isProcessAlive(pid);
}

async function cleanupStaleChildFromPidfile(pidfilePath) {
  if (!pidfilePath || !fs.existsSync(pidfilePath)) {
    return;
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(pidfilePath, "utf8"));
  } catch {
    return;
  }
  const childPid = Number(data?.childPid);
  if (!Number.isInteger(childPid) || childPid <= 1) {
    return;
  }
  if (!isProcessAlive(childPid)) {
    return;
  }
  const cmdline = readProcCmdline(childPid);
  if (!isKeybaseApiListenCmd(cmdline)) {
    return;
  }
  // eslint-disable-next-line no-console
  console.error(`stale bridge-owned keybase api-listen found (pid=${childPid}); terminating`);
  try {
    process.kill(childPid, "SIGTERM");
  } catch {
    return;
  }
  await waitForExit(childPid, 3000);
}

function writeLine(sock, obj) {
  try {
    sock.write(JSON.stringify(obj) + "\n");
  } catch {
    // ignore
  }
}

async function ensureSocketAvailable(socketPath) {
  if (!fs.existsSync(socketPath)) {
    return;
  }
  await new Promise((resolve) => {
    const test = net.createConnection({ path: socketPath });
    test.once("connect", () => {
      // eslint-disable-next-line no-console
      console.error(`keybase bridge already running (socket=${socketPath})`);
      process.exit(0);
    });
    test.once("error", () => resolve());
  });
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // ignore
  }
}

async function main() {
  if (isRoot()) {
    // eslint-disable-next-line no-console
    console.error("Keybase CLI does not support running as root.");
    process.exit(1);
  }

  const args = parseArgs(process.argv);
  const sock = args.socketPath;
  const pidfile = resolvePidfilePath(sock);
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  await cleanupStaleChildFromPidfile(pidfile);
  await ensureSocketAvailable(sock);

  const clients = new Map();
  let rpcQueue = Promise.resolve();
  const enqueueRpc = (task) => {
    const run = rpcQueue.then(task, task);
    rpcQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const runChatApi = async (requestParams) => {
    const paramsObj =
      requestParams && typeof requestParams === "object" && !Array.isArray(requestParams)
        ? requestParams
        : {};
    const payload =
      paramsObj.payload && typeof paramsObj.payload === "object" && !Array.isArray(paramsObj.payload)
        ? paramsObj.payload
        : null;
    if (!payload) {
      throw new Error("chatApi requires object params.payload");
    }
    const timeoutMs = normalizeTimeoutMs(paramsObj.timeoutMs, 15000);
    const commandResult = await runCommandWithTimeout({
      command: args.keybasePath,
      args: ["chat", "api", "-m", JSON.stringify(payload)],
      timeoutMs,
    });
    if (commandResult.code !== 0) {
      const detail = commandResult.stderr.trim() || commandResult.stdout.trim() || "unknown error";
      throw new Error(
        `keybase chat api failed${commandResult.code != null ? ` (exit ${commandResult.code})` : ""}: ${detail}`,
      );
    }
    const parsed = parseJsonOutput(commandResult.stdout);
    if (!parsed) {
      throw new Error("keybase chat api returned non-JSON output");
    }
    return parsed;
  };

  const runCommand = async (requestParams) => {
    const paramsObj =
      requestParams && typeof requestParams === "object" && !Array.isArray(requestParams)
        ? requestParams
        : {};
    const argsRaw =
      Array.isArray(paramsObj.args) ? paramsObj.args : null;
    if (!argsRaw) {
      throw new Error("command requires params.args array");
    }
    const cmdArgs = [];
    for (const entry of argsRaw) {
      if (typeof entry !== "string") {
        throw new Error("command args must be strings");
      }
      cmdArgs.push(entry);
    }
    const timeoutMs = normalizeTimeoutMs(paramsObj.timeoutMs, 15000);
    const input = typeof paramsObj.input === "string" ? paramsObj.input : undefined;
    return runCommandWithTimeout({
      command: args.keybasePath,
      args: cmdArgs,
      timeoutMs,
      input,
    });
  };

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    const client = { socket, subscribedChat: false, buffer: "" };
    clients.set(socket, client);

    socket.on("data", (chunk) => {
      client.buffer += chunk;
      const lines = client.buffer.split(/\r?\n/);
      client.buffer = lines.pop() || "";
      for (const line of lines) {
        const msg = safeJsonParse(line);
        if (!msg || typeof msg !== "object") {
          continue;
        }
        if (msg.method === "subscribe") {
          const ev = msg.params?.events;
          client.subscribedChat = Array.isArray(ev) ? ev.includes("chat") : true;
          if (typeof msg.id === "number" || typeof msg.id === "string") {
            writeLine(socket, { id: msg.id, ok: true, result: { subscribed: ["chat"] } });
          }
          continue;
        }
        if (msg.method === "ping") {
          if (typeof msg.id === "number" || typeof msg.id === "string") {
            writeLine(socket, { id: msg.id, ok: true, result: { ok: true } });
          }
          continue;
        }
        if (msg.method === "chatApi") {
          if (typeof msg.id !== "number" && typeof msg.id !== "string") {
            continue;
          }
          void enqueueRpc(() => runChatApi(msg.params)).then(
            (result) => {
              writeLine(socket, { id: msg.id, ok: true, result });
            },
            (error) => {
              writeLine(socket, {
                id: msg.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          );
          continue;
        }
        if (msg.method === "command") {
          if (typeof msg.id !== "number" && typeof msg.id !== "string") {
            continue;
          }
          void enqueueRpc(() => runCommand(msg.params)).then(
            (result) => {
              writeLine(socket, { id: msg.id, ok: true, result });
            },
            (error) => {
              writeLine(socket, {
                id: msg.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          );
          continue;
        }
        if (typeof msg.id === "number" || typeof msg.id === "string") {
          writeLine(socket, { id: msg.id, ok: false, error: "unsupported method" });
        }
      }
    });

    socket.on("close", () => {
      clients.delete(socket);
    });
    socket.on("error", () => {
      clients.delete(socket);
    });
  });

  server.listen(sock);

  const listenCmd = ["chat", "api-listen"];
  if (args.local) {
    listenCmd.push("--local");
  }
  for (const a of args.listenArgs) {
    if (String(a).trim()) {
      listenCmd.push(String(a).trim());
    }
  }

  let stopping = false;
  let child = null;
  let restartDelayMs = 250;
  const maxRestartDelayMs = 5000;

  const writePidfile = (childPid) => {
    try {
      fs.writeFileSync(
        pidfile,
        JSON.stringify(
          {
            version: 1,
            accountId: args.accountId,
            socketPath: sock,
            pidfilePath: pidfile,
            daemonPid: process.pid,
            childPid,
            startedAt: Date.now(),
          },
          null,
          2,
        ),
        "utf8",
      );
    } catch {
      // ignore
    }
  };

  const spawnApiListen = () => {
    if (stopping) {
      return;
    }
    // eslint-disable-next-line no-console
    console.error(`starting keybase api-listen: ${args.keybasePath} ${listenCmd.join(" ")}`);

    child = spawn(args.keybasePath, listenCmd, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    writePidfile(child.pid);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    let outBuf = "";
    child.stdout.on("data", (chunk) => {
      outBuf += chunk;
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop() || "";
      for (const line of lines) {
        const parsed = safeJsonParse(line);
        if (!parsed) {
          continue;
        }
        for (const c of clients.values()) {
          if (!c.subscribedChat) {
            continue;
          }
          writeLine(c.socket, { event: "chat", payload: parsed });
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      const msg = String(chunk || "").trim();
      if (!msg) {
        return;
      }
      // Always log stderr so we can debug crash loops even with no clients connected.
      // eslint-disable-next-line no-console
      console.error(`keybase api-listen stderr: ${msg}`);
      for (const c of clients.values()) {
        writeLine(c.socket, { event: "log", level: "error", message: msg });
      }
    });

    child.on("close", (code, signal) => {
      // eslint-disable-next-line no-console
      console.error(`keybase api-listen exited (code=${String(code)} signal=${String(signal)})`);
      if (stopping) {
        return;
      }
      const delay = restartDelayMs;
      restartDelayMs = Math.min(maxRestartDelayMs, Math.trunc(restartDelayMs * 2));
      // eslint-disable-next-line no-console
      console.error(`restarting keybase api-listen in ${delay}ms`);
      setTimeout(() => {
        spawnApiListen();
      }, delay);
    });

    // Reset backoff after a short stable window.
    setTimeout(() => {
      if (!stopping) {
        restartDelayMs = 250;
      }
    }, 20_000);
  };

  spawnApiListen();

  const shutdown = () => {
    stopping = true;
    try {
      if (child && !child.killed) {
        child.kill("SIGTERM");
      }
    } catch {
      // ignore
    }
    try {
      server.close();
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(sock);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(pidfile);
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(String(err));
  process.exit(1);
});

