#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path
from urllib import error, request


def load_openclaw_dotenv() -> dict[str, str]:
    state_dir = os.environ.get("OPENCLAW_STATE_DIR", str(Path.home() / ".openclaw"))
    env_path = Path(state_dir) / ".env"
    if not env_path.exists():
        return {}
    values: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, raw_value = line.split("=", 1)
        key = key.strip()
        value = raw_value.strip()
        if not key:
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        values[key] = value
    return values


def read_setting(name: str, dotenv: dict[str, str], default: str = "") -> str:
    value = os.environ.get(name)
    if value is not None and value.strip():
        return value.strip()
    from_dotenv = dotenv.get(name, "")
    if from_dotenv.strip():
        return from_dotenv.strip()
    return default


def parse_message_content(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        text_parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                text_parts.append(item["text"])
        return "\n".join(text_parts).strip()
    return ""


def main() -> int:
    raw_input = sys.stdin.read().strip()
    payload = json.loads(raw_input) if raw_input else {}
    dotenv = load_openclaw_dotenv()
    api_key = read_setting("OPENAI_API_KEY", dotenv)
    if not api_key:
        print("OPENAI_API_KEY missing in env and ~/.openclaw/.env", file=sys.stderr)
        return 2

    base_url = read_setting("OPENAI_BASE_URL", dotenv, "https://api.openai.com/v1").rstrip("/")
    model = read_setting("KEYBASE_SMART_OPENAI_MODEL", dotenv, "gpt-5-mini")
    timeout_seconds = float(read_setting("KEYBASE_SMART_HTTP_TIMEOUT_SECONDS", dotenv, "8"))
    max_completion_tokens = int(
        read_setting("KEYBASE_SMART_MAX_COMPLETION_TOKENS", dotenv, "600")
    )
    max_completion_tokens = max(64, min(max_completion_tokens, 4096))

    system_prompt = (
        "You classify whether a Keybase bot should reply to the newest message "
        "in a group conversation.\n\n"
        "The bot works with expert users who ask directly when they need something.\n\n"
        "Return replyExpected: true ONLY when:\n"
        "- The user is clearly asking the bot a question or making a direct request/command.\n"
        "- The user is replying to something the bot said with a follow-up question or action.\n"
        "- The user directly addresses the bot by name.\n\n"
        "Return replyExpected: false when:\n"
        "- The message is a statement, opinion, observation, or status update "
        "(\"I'm working on X\", \"I think Y\", \"we should try Z\").\n"
        "- The user is talking to other humans in the group, not the bot.\n"
        "- The message is sharing information without requesting action.\n"
        "- The message is a reaction or brief acknowledgement.\n\n"
        "When in doubt, return false. The user can @mention the bot if they want a reply.\n\n"
        "Return JSON only: {\"replyExpected\": boolean, \"confidence\": number, \"reason\": string}.\n"
        "Use confidence in [0,1]. Keep reason short (2-5 words)."
    )
    body = {
        "model": model,
        "max_completion_tokens": max_completion_tokens,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
        ],
    }

    req = request.Request(
        f"{base_url}/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
    )

    try:
        with request.urlopen(req, timeout=timeout_seconds) as resp:
            api_response = json.loads(resp.read().decode("utf-8"))
    except error.HTTPError as http_err:
        details = http_err.read().decode("utf-8", errors="replace")
        print(f"OpenAI HTTP {http_err.code}: {details}", file=sys.stderr)
        return 1
    except Exception as err:  # noqa: BLE001
        print(f"OpenAI request failed: {err}", file=sys.stderr)
        return 1

    choices = api_response.get("choices", [])
    message = choices[0].get("message", {}) if choices else {}
    content = parse_message_content(message.get("content"))

    try:
        parsed = json.loads(content)
    except Exception:  # noqa: BLE001
        lowered = content.strip().lower()
        parsed = {"replyExpected": lowered == "true"} if lowered in {"true", "false"} else {}

    reply_expected = parsed.get("replyExpected")
    confidence = parsed.get("confidence")
    reason = parsed.get("reason")
    result = {
        "replyExpected": bool(reply_expected) if isinstance(reply_expected, bool) else False,
        "reason": reason if isinstance(reason, str) and reason.strip() else "openai_classifier",
    }
    if isinstance(confidence, (int, float)):
        result["confidence"] = max(0.0, min(1.0, float(confidence)))
    print(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
