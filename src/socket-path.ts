import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveDefaultSocketPath(accountId: string): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  const uidRuntimeDir =
    typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "";
  const dir =
    runtimeDir ||
    (uidRuntimeDir && fs.existsSync(uidRuntimeDir) ? uidRuntimeDir : "") ||
    path.join(os.homedir(), ".openclaw", "run");
  const preferred = path.join(dir, `openclaw-keybase-bridge.${accountId}.sock`);
  if (fs.existsSync(preferred)) {
    return preferred;
  }
  const defaultSock = path.join(dir, "openclaw-keybase-bridge.default.sock");
  if (fs.existsSync(defaultSock)) {
    return defaultSock;
  }
  try {
    const matches = fs
      .readdirSync(dir)
      .filter((name) => /^openclaw-keybase-bridge\.[^.]+\.sock$/i.test(name));
    if (matches.length === 1) {
      return path.join(dir, matches[0] ?? "");
    }
  } catch {
    // ignore
  }
  return preferred;
}
