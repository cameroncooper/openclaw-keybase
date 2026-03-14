import { describe, expect, it } from "vitest";
import { parseKeybaseListenEvent } from "./listen-event.js";

describe("keybase monitor parseKeybaseListenEvent", () => {
  it("parses a team channel message", () => {
    const event = {
      type: "chat",
      msg: {
        id: 101,
        conversation_id: "conv-team-1",
        channel: {
          name: "eng-team",
          members_type: "team",
          topic_name: "general",
        },
        sender: {
          username: "alice",
          uid: "uid-alice",
        },
        content: {
          type: "text",
          text: {
            body: "hello from team",
          },
        },
        ctime: 1_700_000_000,
      },
    };
    const parsed = parseKeybaseListenEvent({
      payload: event,
      selfUsername: "openclaw-bot",
    });
    expect(parsed).toMatchObject({
      conversationId: "conv-team-1",
      senderUsername: "alice",
      chatType: "channel",
      isGroup: true,
      conversationLabel: "eng-team#general",
      body: "hello from team",
      isFromSelf: false,
    });
    expect(parsed?.timestamp).toBe(1_700_000_000_000);
  });

  it("flags local self messages and infers direct chats", () => {
    const event = {
      type: "chat",
      msg: {
        id: 102,
        conv_id: "conv-dm-1",
        channel: {
          name: "openclaw-bot,bob",
          members_type: "impteam",
        },
        sender: {
          username: "openclaw-bot",
          uid: "uid-bot",
        },
        content: {
          type: "text",
          text: {
            body: "outbound test",
          },
        },
        sent_at_ms: 1_700_000_123_456,
      },
    };
    const parsed = parseKeybaseListenEvent({
      payload: event,
      selfUsername: "openclaw-bot",
    });
    expect(parsed).toMatchObject({
      conversationId: "conv-dm-1",
      senderUsername: "openclaw-bot",
      chatType: "direct",
      isGroup: false,
      isFromSelf: true,
      body: "outbound test",
    });
    expect(parsed?.timestamp).toBe(1_700_000_123_456);
  });

  it("treats impteamnative group DMs as direct chats", () => {
    const event = {
      type: "chat",
      msg: {
        id: 103,
        conversation_id: "conv-group-dm-1",
        channel: {
          name: "openclaw-bot,alice,bob",
          members_type: "impteamnative",
          topic_type: "chat",
        },
        sender: {
          username: "alice",
          uid: "uid-alice",
        },
        content: {
          type: "text",
          text: {
            body: "hello group dm",
          },
        },
        sent_at: 1_700_000_222,
      },
    };
    const parsed = parseKeybaseListenEvent({
      payload: event,
      selfUsername: "openclaw-bot",
    });
    expect(parsed).toMatchObject({
      conversationId: "conv-group-dm-1",
      senderUsername: "alice",
      chatType: "direct",
      isGroup: false,
      body: "hello group dm",
    });
    expect(parsed?.timestamp).toBe(1_700_000_222_000);
  });

  it("parses attachment messages with metadata", () => {
    const event = {
      type: "chat",
      msg: {
        id: 219,
        conversation_id: "conv-attach-1",
        channel: {
          name: "openclaw-bot,bob",
          members_type: "impteamnative",
          topic_type: "chat",
        },
        sender: {
          username: "bob",
          uid: "uid-bob",
        },
        content: {
          type: "attachment",
          attachment: {
            object: {
              filename: "butterbot.jpg",
              mimeType: "image/jpeg",
              size: 38951,
              title: "test attachment",
            },
          },
        },
        sent_at_ms: 1_700_000_333_444,
      },
    };
    const parsed = parseKeybaseListenEvent({
      payload: event,
      selfUsername: "openclaw-bot",
    });
    expect(parsed).toMatchObject({
      conversationId: "conv-attach-1",
      messageId: "219",
      senderUsername: "bob",
      chatType: "direct",
      contentType: "attachment",
      body: "test attachment",
      attachment: {
        filename: "butterbot.jpg",
        mimeType: "image/jpeg",
        title: "test attachment",
        size: 38951,
      },
    });
    expect(parsed?.timestamp).toBe(1_700_000_333_444);
  });

  it("parses reply-to message IDs from camelCase payloads", () => {
    const event = {
      type: "chat",
      msg: {
        id: 301,
        conversation_id: "conv-reply-1",
        channel: {
          name: "openclaw-bot,bob",
          members_type: "impteamnative",
          topic_type: "chat",
        },
        sender: {
          username: "bob",
          uid: "uid-bob",
        },
        content: {
          type: "text",
          text: {
            body: "can you see this reply context",
            replyTo: 299,
          },
        },
        sent_at_ms: 1_700_000_444_555,
      },
    };
    const parsed = parseKeybaseListenEvent({
      payload: event,
      selfUsername: "openclaw-bot",
    });
    expect(parsed).toMatchObject({
      conversationId: "conv-reply-1",
      messageId: "301",
      replyToId: "299",
      senderUsername: "bob",
      chatType: "direct",
      body: "can you see this reply context",
    });
  });
});
