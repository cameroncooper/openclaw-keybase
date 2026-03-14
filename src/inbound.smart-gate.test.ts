import { describe, expect, it } from "vitest";
import {
  evaluateSmartHeuristic,
  extractReplyContextFromMessage,
  parseClassifierDecision,
} from "./inbound.js";

describe("keybase smart gate", () => {
  it("routes clear question-like messages", () => {
    const decision = evaluateSmartHeuristic({
      body: "Can you summarize the last deployment?",
      now: Date.now(),
      recentBotWithinMs: 30 * 60 * 1000,
      recentBotAt: Date.now() - 1000,
    });
    expect(decision.replyExpected).toBe(true);
    expect(decision.reason).toBe("question_like");
  });

  it("skips acknowledgement-only chatter", () => {
    const decision = evaluateSmartHeuristic({
      body: "Thanks, got it",
      now: Date.now(),
      recentBotWithinMs: 30 * 60 * 1000,
      recentBotAt: Date.now() - 1000,
    });
    expect(decision.replyExpected).toBe(false);
    expect(decision.reason).toBe("ack_only");
  });

  it("applies classifier confidence threshold", () => {
    const below = parseClassifierDecision(
      JSON.stringify({ replyExpected: true, confidence: 0.42, reason: "weak" }),
      0.7,
    );
    expect(below).toEqual({
      replyExpected: false,
      confidence: 0.42,
      reason: "weak",
    });

    const above = parseClassifierDecision(
      JSON.stringify({ replyExpected: true, confidence: 0.9, reason: "strong" }),
      0.7,
    );
    expect(above).toEqual({
      replyExpected: true,
      confidence: 0.9,
      reason: "strong",
    });
  });

  it("extracts reply context from nested message payloads", () => {
    const context = extractReplyContextFromMessage({
      msg: {
        sender: { username: "alice" },
        content: {
          type: "text",
          text: {
            body: "Parent reply body",
          },
        },
      },
    });
    expect(context).toEqual({
      senderUsername: "alice",
      body: "Parent reply body",
    });
  });

  it("extracts attachment fallback body from reply context", () => {
    const context = extractReplyContextFromMessage({
      sender: { username: "alice" },
      content: {
        type: "attachment",
        attachment: {
          object: {
            filename: "report.pdf",
          },
        },
      },
    });
    expect(context).toEqual({
      senderUsername: "alice",
      body: "report.pdf",
    });
  });
});
