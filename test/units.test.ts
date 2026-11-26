import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { DingTalkApi, DingTalkApiError } from "../src/dingtalk/api.js";
import { extractText, parseCommand, parseIncomingMessage } from "../src/dingtalk/message.js";
import { formatForDingTalk, splitForDingTalk, titleFor } from "../src/format.js";
import { redact } from "../src/log.js";
import { eventTarget, SdkRaftGateway, threadTargetFor } from "../src/raft/gateway.js";

describe("config", () => {
  const base = {
    DINGTALK_CLIENT_ID: "ding123",
    DINGTALK_CLIENT_SECRET: "s3cret",
    RAFT_CHANNEL: "#dingtalk",
    RAFT_TARGET_AGENT: "@Helper",
    STATE_DIR: "/var/lib/dtrb",
  };

  it("loads a run configuration with defaults", () => {
    const config = loadConfig(base);
    expect(config.mode).toBe("run");
    expect(config.raft.targetAgent).toBe("Helper");
    expect(config.raft.credentialFile).toBe("/var/lib/dtrb/raft-credential.json");
    expect(config.raft.forward).toEqual({ kind: "target" });
    expect(config.ackText).toContain("{agent}");
  });

  it("reports every problem at once", () => {
    try {
      loadConfig({ RAFT_CHANNEL: "#dingtalk:abcd1234", RAFT_POLL_INTERVAL_MS: "10" });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join("\n");
      expect(problems).toContain("DINGTALK_CLIENT_ID");
      expect(problems).toContain("DINGTALK_CLIENT_SECRET");
      expect(problems).toContain("not a thread");
      expect(problems).toContain("RAFT_TARGET_AGENT");
      expect(problems).toContain("RAFT_POLL_INTERVAL_MS");
    }
  });

  it("accepts the channel with or without #", () => {
    expect(loadConfig({ ...base, RAFT_CHANNEL: "dingtalk" }).raft.channel).toBe("#dingtalk");
    expect(loadConfig({ ...base, RAFT_CHANNEL: "#dingtalk" }).raft.channel).toBe("#dingtalk");
  });

  it("needs only DingTalk credentials in discover mode", () => {
    const config = loadConfig({ BRIDGE_MODE: "discover", DINGTALK_CLIENT_ID: "a", DINGTALK_CLIENT_SECRET: "b" });
    expect(config.mode).toBe("discover");
  });

  it("parses forward policies, allow lists and an empty ack", () => {
    const config = loadConfig({
      ...base,
      RAFT_FORWARD_FROM: "@Helper, zeami",
      ALLOWED_CONVERSATION_IDS: "cid1, cid2",
      ACK_TEXT: "",
    });
    expect(config.raft.forward).toEqual({ kind: "list", handles: new Set(["Helper", "zeami"]) });
    expect([...config.allowedConversationIds]).toEqual(["cid1", "cid2"]);
    expect(config.ackText).toBe("");
    expect(loadConfig({ ...base, RAFT_FORWARD_FROM: "*" }).raft.forward).toEqual({ kind: "all" });
  });
});

describe("dingtalk messages", () => {
  it("parses a stream payload and rejects incomplete ones", () => {
    const raw = JSON.stringify({
      msgId: "m",
      msgtype: "text",
      conversationId: "cid",
      conversationType: "2",
      senderId: "s",
      text: { content: "hi" },
    });
    expect(parseIncomingMessage(raw)?.senderNick).toBe("钉钉用户");
    expect(parseIncomingMessage("{}")).toBeNull();
    expect(parseIncomingMessage("not json")).toBeNull();
  });

  it("extracts text from text and rich text, and refuses media", () => {
    const base = { msgId: "m", conversationId: "c", conversationType: "2", senderId: "s", senderNick: "n" };
    expect(extractText({ ...base, msgtype: "text", text: { content: "  hi " } })).toEqual({ ok: true, text: "hi" });
    expect(
      extractText({ ...base, msgtype: "richText", content: { richText: [{ text: "a" }, { type: "picture" }, { text: "b" }] } }),
    ).toEqual({ ok: true, text: "ab" });
    expect(extractText({ ...base, msgtype: "picture" })).toEqual({ ok: false, reason: "unsupported", msgtype: "picture" });
  });

  it("parses commands", () => {
    expect(parseCommand("/help")).toEqual({ kind: "help" });
    expect(parseCommand("/帮助")).toEqual({ kind: "help" });
    expect(parseCommand("/new")).toEqual({ kind: "new", text: "" });
    expect(parseCommand("/NEW 换个问题")).toEqual({ kind: "new", text: "换个问题" });
    expect(parseCommand("/新话题\n内容")).toEqual({ kind: "new", text: "内容" });
    expect(parseCommand("/newsletter")).toEqual({ kind: "message", text: "/newsletter" });
  });
});

describe("formatting", () => {
  it("splits at paragraph or line breaks and never exceeds the limit", () => {
    const text = `${"a".repeat(80)}\n\n${"b".repeat(80)}\n${"c".repeat(80)}`;
    const chunks = splitForDingTalk(text, 100);
    expect(chunks).toEqual(["a".repeat(80), "b".repeat(80), "c".repeat(80)]);
    const hard = splitForDingTalk("x".repeat(250), 100);
    expect(hard.map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it("builds short titles", () => {
    expect(titleFor("## 结论\n正文")).toBe("结论");
    expect(titleFor("")).toBe("Raft 回复");
    expect(titleFor("一二三四五六七八九十一二三四五六七八九十多出来")).toBe("一二三四五六七八九十一二三四五六七八九十…");
  });

  it("drops a leading self-mention only", () => {
    expect(formatForDingTalk("@Bridge hi", "Bridge")).toBe("hi");
    expect(formatForDingTalk("hi @Bridge", "Bridge")).toBe("hi @Bridge");
  });
});

describe("raft targets", () => {
  it("builds the same targets Raft prints", () => {
    expect(eventTarget({ channelType: "channel", channelName: "dingtalk" })).toBe("#dingtalk");
    expect(eventTarget({ channelType: "thread", channelName: "thread-abcd1234", parentChannelName: "dingtalk", parentChannelType: "channel" })).toBe(
      "#dingtalk:abcd1234",
    );
    expect(eventTarget({ channelType: "thread", channelName: "abcd1234", parentChannelName: "alice", parentChannelType: "dm" })).toBe(
      "dm:@alice:abcd1234",
    );
    expect(eventTarget({ channelType: "dm", channelName: "alice" })).toBe("dm:@alice");
    expect(eventTarget({ channelType: "thread", channelName: "thread-x" })).toBeNull();
    expect(threadTargetFor("#dingtalk", "0123456789abcdef")).toBe("#dingtalk:01234567");
  });

  it("goes ahead once with the same key when Raft holds a send", async () => {
    const calls: unknown[] = [];
    const client = {
      messages: {
        send: async (body: Record<string, unknown>) => {
          calls.push(body);
          return body.continueAnyway
            ? { ok: true, status: 200, data: { ok: true, state: "sent", messageId: "11112222-aaaa" } }
            : { ok: true, status: 200, data: { state: "held" } };
        },
      },
    };
    const gateway = new SdkRaftGateway(client as never);
    await expect(gateway.send("#x", "hi", "k1")).resolves.toEqual({ messageId: "11112222-aaaa" });
    expect(calls).toEqual([
      { target: "#x", content: "hi", idempotencyKey: "k1" },
      { target: "#x", content: "hi", idempotencyKey: "k1", continueAnyway: true },
    ]);
  });

  it("maps received events and surfaces failures", async () => {
    const client = {
      events: {
        receive: async () => ({
          ok: true,
          status: 200,
          data: {
            events: [
              {
                type: "message",
                messageId: "m1",
                seq: 5,
                content: "hi",
                senderType: "agent",
                senderName: "Helper",
                channelType: "thread",
                channelName: "thread-abcd1234",
                parentChannelName: "dingtalk",
                attachments: [{ id: "a", filename: "f.png" }],
              },
            ],
            lastSeenSeq: 5,
            lastSeenMessageId: "m1",
            hasMore: false,
            replyTarget: "#dingtalk:abcd1234",
            ackMode: "cursor",
          },
        }),
      },
    };
    const batch = await new SdkRaftGateway(client as never).receive(null);
    expect(batch.events[0]).toMatchObject({ messageId: "m1", target: "#dingtalk:abcd1234", attachmentCount: 1 });
    const failing = { events: { receive: async () => ({ ok: false, status: 500, error: { code: "HTTP_ERROR", message: "boom" } }) } };
    await expect(new SdkRaftGateway(failing as never).receive(1)).rejects.toThrow("boom");
  });
});

describe("DingTalk API", () => {
  function fakeFetch(handler: (url: string, body: Record<string, unknown>) => { status?: number; json: unknown }) {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const impl = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url, headers: init.headers as Record<string, string>, body });
      const { status = 200, json } = handler(url, body);
      return new Response(JSON.stringify(json), { status });
    }) as typeof fetch;
    return { impl, calls };
  }

  it("caches the access token and sends group markdown", async () => {
    let now = 0;
    const { impl, calls } = fakeFetch((url) =>
      url.endsWith("/oauth2/accessToken") ? { json: { accessToken: "tok", expireIn: 7200 } } : { json: { processQueryKey: "q" } },
    );
    const api = new DingTalkApi({ clientId: "id", clientSecret: "sec", fetch: impl, now: () => now });
    const target = { kind: "group" as const, openConversationId: "cid", robotCode: "rc" };
    await api.sendMarkdown(target, "t", "body");
    await api.sendMarkdown(target, "t", "body2");
    expect(calls.filter((c) => c.url.endsWith("/oauth2/accessToken"))).toHaveLength(1);
    const send = calls[1]!;
    expect(send.url).toBe("https://api.dingtalk.com/v1.0/robot/groupMessages/send");
    expect(send.headers["x-acs-dingtalk-access-token"]).toBe("tok");
    expect(send.body).toEqual({
      robotCode: "rc",
      openConversationId: "cid",
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify({ title: "t", text: "body" }),
    });
    now = 7200 * 1000;
    await api.sendMarkdown(target, "t", "body3");
    expect(calls.filter((c) => c.url.endsWith("/oauth2/accessToken"))).toHaveLength(2);
  });

  it("sends one-to-one markdown by staff id and reports rejected ids", async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.endsWith("/oauth2/accessToken")
        ? { json: { accessToken: "tok", expireIn: 7200 } }
        : { json: { processQueryKey: "q", invalidStaffIdList: calls.length > 2 ? ["u1"] : [] } },
    );
    const api = new DingTalkApi({ clientId: "id", clientSecret: "sec", fetch: impl });
    const target = { kind: "single" as const, openConversationId: "cid", userId: "u1", robotCode: "rc" };
    await api.sendMarkdown(target, "t", "x");
    expect(calls[1]!.url).toBe("https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend");
    expect(calls[1]!.body).toMatchObject({ robotCode: "rc", userIds: ["u1"], msgKey: "sampleMarkdown" });
    await expect(api.sendMarkdown(target, "t", "y")).rejects.toBeInstanceOf(DingTalkApiError);
    await expect(api.sendMarkdown({ ...target, userId: undefined }, "t", "z")).rejects.toThrow("staff id");
  });

  it("turns HTTP errors into DingTalkApiError without leaking secrets", async () => {
    const { impl } = fakeFetch(() => ({ status: 400, json: { code: "invalidParameter", message: "bad robotCode" } }));
    const api = new DingTalkApi({ clientId: "id", clientSecret: "sec", fetch: impl });
    const error = await api.accessToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DingTalkApiError);
    expect(String(error)).toContain("bad robotCode");
    expect(String(error)).not.toContain("sec");
  });

  it("replies through a session webhook and checks errcode", async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.endsWith("/oauth2/accessToken") ? { json: { accessToken: "tok", expireIn: 7200 } } : { json: { errcode: 0 } },
    );
    const api = new DingTalkApi({ clientId: "id", clientSecret: "sec", fetch: impl });
    await api.replyViaSessionWebhook("https://oapi.dingtalk.com/robot/sendBySession?session=s", "好");
    expect(calls[1]!.body).toEqual({ msgtype: "text", text: { content: "好" } });

    const failing = fakeFetch((url) =>
      url.endsWith("/oauth2/accessToken") ? { json: { accessToken: "tok", expireIn: 7200 } } : { json: { errcode: 300001 } },
    );
    const api2 = new DingTalkApi({ clientId: "id", clientSecret: "sec", fetch: failing.impl });
    await expect(api2.replyViaSessionWebhook("https://x", "a")).rejects.toThrow("errcode 300001");
  });
});

describe("log redaction", () => {
  it("hides credentials", () => {
    expect(redact("token sk_agent_abc123XYZ in text")).toBe("token [redacted] in text");
    expect(redact('{"accessToken":"abcdefghijklmnop"}')).not.toContain("abcdefghijklmnop");
  });
});
