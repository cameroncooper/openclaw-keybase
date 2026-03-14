export function stripLeadingOpenClawSubagentBanner(raw: string): string {
  const text = raw.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const first = (lines[0] ?? "").trim();
  if (!first) {
    return raw;
  }
  if (!/^(✅|❌|⏱️)\s+Subagent\b/i.test(first)) {
    return raw;
  }
  let i = 1;
  while (i < lines.length && !(lines[i] ?? "").trim()) {
    i += 1;
  }
  return lines.slice(i).join("\n");
}

export function mapOutsideCodeFences(
  raw: string,
  transform: (outsideText: string) => string,
): string {
  const text = raw.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const out: string[] = [];
  let outside: string[] = [];
  let inFence = false;

  const flushOutside = () => {
    if (outside.length === 0) {
      return;
    }
    const transformed = transform(outside.join("\n"));
    if (transformed) {
      out.push(...transformed.split("\n"));
    }
    outside = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flushOutside();
      // Keybase supports fenced code blocks, but language info strings like ```bash
      // are not consistently rendered across clients. Normalize to plain fences.
      const indentMatch = /^(\s*)```/.exec(line);
      const indent = indentMatch ? indentMatch[1] : "";
      out.push(`${indent}\`\`\``);
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(line);
    } else {
      outside.push(line);
    }
  }
  flushOutside();
  return out.join("\n");
}

export function toKeybaseSafeFormatting(raw: string): string {
  const transformed = mapOutsideCodeFences(raw, (outsideText) => {
    let text = outsideText.replace(/\r\n/g, "\n");

    // Headings → plain text.
    text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");

    // Bold normalization (**bold** → *bold*).
    text = text.replace(/\*\*([^*\n][\s\S]*?[^*\n])\*\*/g, "*$1*");
    text = text.replace(/__([^_\n][\s\S]*?[^_\n])__/g, "*$1*");

    // Links: [label](url) → label (url)
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)");

    // Remove unsupported decorations.
    text = text.replace(/~~([^~\n]+)~~/g, "$1");

    // Collapse excessive blank lines.
    text = text.replace(/\n{4,}/g, "\n\n\n");

    return text;
  });

  return transformed.trim();
}

export function sanitizeOutboundKeybaseText(raw: string): string {
  return toKeybaseSafeFormatting(stripLeadingOpenClawSubagentBanner(raw ?? ""));
}
