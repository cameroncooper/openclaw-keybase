import { describe, expect, it } from "vitest";
import {
  looksLikeKeybaseTargetId,
  normalizeConversationKeyCandidates,
  normalizeKeybaseMessagingTarget,
  parseKeybaseTarget,
} from "./targets.js";

describe("keybase targets", () => {
  it("normalizes user/team/conv targets", () => {
    expect(normalizeKeybaseMessagingTarget("user:Alice")).toBe("user:alice");
    expect(normalizeKeybaseMessagingTarget("team:MyTeam#General")).toBe("team:myteam#general");
    expect(normalizeKeybaseMessagingTarget("conv:0123456789abcdef")).toBe(
      "conv:0123456789abcdef",
    );
    expect(normalizeKeybaseMessagingTarget("conv:0123456789abcdef#251")).toBe(
      "conv:0123456789abcdef/msg:251",
    );
    expect(normalizeKeybaseMessagingTarget("conv:0123456789abcdef/msg:251")).toBe(
      "conv:0123456789abcdef/msg:251",
    );
  });

  it("parses shorthand targets", () => {
    expect(parseKeybaseTarget("alice")).toEqual({
      kind: "user",
      username: "alice",
      normalized: "user:alice",
      display: "alice",
    });
    expect(parseKeybaseTarget("myteam/general")).toEqual({
      kind: "team",
      team: "myteam",
      topic: "general",
      normalized: "team:myteam#general",
      display: "myteam#general",
    });
  });

  it("detects likely ids and key candidates", () => {
    expect(looksLikeKeybaseTargetId("team:myteam#general")).toBe(true);
    expect(looksLikeKeybaseTargetId("1234567890abcdef1234")).toBe(true);
    expect(looksLikeKeybaseTargetId("conv:0123456789abcdef#251")).toBe(true);
    expect(
      looksLikeKeybaseTargetId("conv:0123456789abcdef#251", "conv:0123456789abcdef/msg:251"),
    ).toBe(true);
    expect(looksLikeKeybaseTargetId("")).toBe(false);
    expect(
      normalizeConversationKeyCandidates({
        conversationId: "abc12345",
        teamName: "myteam",
        topicName: "dev",
      }),
    ).toEqual(["conv:abc12345", "team:myteam#dev", "team:myteam#*", "team:myteam", "*"]);
  });
});
