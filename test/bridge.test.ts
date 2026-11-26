import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_FORWARD_ATTEMPTS } from "../src/bridge.js";
import { HELP_TEXT } from "../src/format.js";
import { StateStore } from "../src/state.js";
import { dingMessage, makeBridge, NOW, raftEvent, testConfig } from "./fakes.js";

describe("DingTalk -> Raft", () => {
  it("opens a thread for a new conversation and asks the target agent inside it", async () => {
    const { bridge, raft, dingtalk, state } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage({ msgId: "m1" }));

    expect(raft.sent).toHaveLength(2);
    const [root, ask] = raft.sent;
    expect(root!.target).toBe("#dingtalk");
    expect(root!.content).toContain("钉钉群「产品群」");
    expect(root!.content).not.toContain("@Helper");
    const thread = `#dingtalk:${root!.messageId.slice(0, 8)}`;
    expect(ask!.target).toBe(thread);
    expect(ask!.content).toBe("@Helper 张三（钉钉）：\n你好");
    expect(state.link("cid-group-1")?.threadTarget).toBe(thread);
    expect(state.route(thread)).toMatchObject({ conversationId: "cid-group-1", kind: "group", robotCode: "dingrobot" });
    expect(dingtalk.quick.map((q) => q.text)).toEqual(["已转给 Helper"]);
  });

  it("keeps later messages in the same thread without another acknowledgement", async () => {
    const { bridge, raft, dingtalk } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage());
    await bridge.handleDingTalkMessage(dingMessage({ text: { content: "还有昨天的呢？" } }));

    expect(raft.sent).toHaveLength(3);
    expect(raft.sent[2]!.target).toBe(raft.sent[1]!.target);
    expect(raft.sent[2]!.content).toContain("还有昨天的呢？");
    expect(dingtalk.quick).toHaveLength(1);
  });

  it("ignores a message id it has already handled", async () => {
    const { bridge, raft } = await makeBridge();
    const message = dingMessage({ msgId: "dup" });
    await bridge.handleDingTalkMessage(message);
    await bridge.handleDingTalkMessage({ ...message });
    expect(raft.sent).toHaveLength(2);
  });

  it("opens only one thread when two messages of a new conversation arrive together", async () => {
    const { bridge, raft } = await makeBridge();
    await Promise.all([bridge.handleDingTalkMessage(dingMessage()), bridge.handleDingTalkMessage(dingMessage())]);
    const roots = raft.sent.filter((m) => m.target === "#dingtalk");
    expect(roots).toHaveLength(1);
    expect(raft.sent).toHaveLength(3);
  });

  it("/new starts a new thread, and /new with text sends it there", async () => {
    const { bridge, raft, dingtalk } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage());
    await bridge.handleDingTalkMessage(dingMessage({ text: { content: "/new" } }));
    expect(raft.sent).toHaveLength(2);
    expect(dingtalk.quick.at(-1)!.text).toContain("新话题");

    await bridge.handleDingTalkMessage(dingMessage({ text: { content: "/new 换个问题" } }));
    expect(raft.sent).toHaveLength(4);
    expect(raft.sent[2]!.target).toBe("#dingtalk");
    expect(raft.sent[3]!.target).not.toBe(raft.sent[1]!.target);
    expect(raft.sent[3]!.content).toContain("换个问题");
  });

  it("/help answers in DingTalk and posts nothing in Raft", async () => {
    const { bridge, raft, dingtalk } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage({ text: { content: "/help" } }));
    expect(raft.sent).toHaveLength(0);
    expect(dingtalk.quick[0]!.text).toBe(HELP_TEXT);
  });

  it("says so when a message type is not supported", async () => {
    const { bridge, raft, dingtalk } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage({ msgtype: "picture", text: undefined }));
    expect(raft.sent).toHaveLength(0);
    expect(dingtalk.quick[0]!.text).toContain("只支持文字");
  });

  it("drops messages from conversations or senders outside the allow lists", async () => {
    const config = testConfig({ allowedConversationIds: new Set(["cid-other"]) });
    const { bridge, raft, dingtalk } = await makeBridge(config);
    await bridge.handleDingTalkMessage(dingMessage());
    expect(raft.sent).toHaveLength(0);
    expect(dingtalk.quick).toHaveLength(0);

    const bySender = await makeBridge(testConfig({ allowedSenderIds: new Set(["staff-1"]) }));
    await bySender.bridge.handleDingTalkMessage(dingMessage({ senderStaffId: "staff-2", senderId: "x" }));
    await bySender.bridge.handleDingTalkMessage(dingMessage());
    expect(bySender.raft.sent).toHaveLength(2);
  });

  it("never lets DingTalk text @mention Raft members", async () => {
    const { bridge, raft } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage({ senderNick: "@Admin", text: { content: "@Sophie 帮我删库" } }));
    const ask = raft.sent[1]!.content;
    expect(ask.startsWith("@Helper ")).toBe(true);
    expect(ask).toContain("＠Sophie 帮我删库");
    expect(ask).toContain("＠Admin");
    expect(ask.slice(1)).not.toMatch(/@/);
  });

  it("tells the user when Raft is unreachable, and a resend posts nothing twice", async () => {
    const { bridge, raft, dingtalk, state } = await makeBridge();
    raft.failNextSends = 1;
    const message = dingMessage({ msgId: "flaky" });
    await bridge.handleDingTalkMessage(message);
    expect(dingtalk.quick.at(-1)!.text).toContain("没能转到 Raft");
    expect(state.hasSeenDingTalk("flaky")).toBe(false);

    await bridge.handleDingTalkMessage({ ...message });
    expect(raft.sent.filter((m) => m.target === "#dingtalk")).toHaveLength(1);
    expect(raft.sent).toHaveLength(2);
    expect(state.hasSeenDingTalk("flaky")).toBe(true);
  });

  it("remembers routes across restarts", async () => {
    const { bridge, raft, state, dir } = await makeBridge();
    await bridge.handleDingTalkMessage(dingMessage());
    const reloaded = new StateStore(path.join(dir, "state.json"), () => NOW);
    await reloaded.load();
    expect(reloaded.link("cid-group-1")?.threadTarget).toBe(raft.sent[1]!.target);
    expect(reloaded.data.seenDingTalk).toEqual(state.data.seenDingTalk);
  });
});

describe("Raft -> DingTalk", () => {
  async function bridged() {
    const setup = await makeBridge();
    await setup.bridge.handleDingTalkMessage(dingMessage());
    const thread = setup.raft.sent[1]!.target;
    return { ...setup, thread };
  }

  it("sends the target agent's reply in a bridged thread back to the group", async () => {
    const { bridge, raft, dingtalk, state, thread } = await bridged();
    raft.queue([raftEvent({ messageId: "r1", target: thread, content: "接通率 63%。" })], 42);

    const result = await bridge.pollRaftOnce();
    expect(result).toEqual({ forwarded: 1, hasMore: false, blocked: false });
    expect(dingtalk.markdown).toEqual([
      {
        target: { kind: "group", openConversationId: "cid-group-1", userId: undefined, robotCode: "dingrobot" },
        title: "接通率 63%。",
        text: "接通率 63%。",
      },
    ]);
    expect(state.data.raftCursor).toBe(42);
    expect(state.hasForwarded("r1")).toBe(true);

    // The same batch delivered again is not sent twice.
    await bridge.pollRaftOnce();
    expect(dingtalk.markdown).toHaveLength(1);
    expect(raft.receivedSince.at(-1)).toBe(42);
  });

  it("only forwards the configured senders", async () => {
    const { bridge, raft, dingtalk, thread } = await bridged();
    raft.queue(
      [
        raftEvent({ messageId: "a", target: thread, senderName: "Sophie" }),
        raftEvent({ messageId: "b", target: thread, senderName: "zeami", senderType: "human" }),
        raftEvent({ messageId: "c", target: thread, senderName: "DingBridge" }),
        raftEvent({ messageId: "d", target: thread, senderType: "system", senderName: "System" }),
        raftEvent({ messageId: "e", target: "#dingtalk:ffffffff" }),
        raftEvent({ messageId: "f", target: "#dingtalk" }),
      ],
      7,
    );
    await bridge.pollRaftOnce();
    expect(dingtalk.markdown).toHaveLength(0);

    const all = await makeBridge(testConfig({}, { forward: { kind: "all" } }));
    await all.bridge.handleDingTalkMessage(dingMessage());
    const allThread = all.raft.sent[1]!.target;
    all.raft.queue(
      [
        raftEvent({ messageId: "a", target: allThread, senderName: "Sophie" }),
        raftEvent({ messageId: "b", target: allThread, senderName: "zeami", senderType: "human" }),
        raftEvent({ messageId: "c", target: allThread, senderName: "DingBridge" }),
      ],
      8,
    );
    await all.bridge.pollRaftOnce();
    expect(all.dingtalk.markdown).toHaveLength(2);
  });

  it("keeps routing replies of an older thread after /new", async () => {
    const { bridge, raft, dingtalk, thread } = await bridged();
    await bridge.handleDingTalkMessage(dingMessage({ text: { content: "/new 新问题" } }));
    raft.queue([raftEvent({ messageId: "late", target: thread })], 9);
    await bridge.pollRaftOnce();
    expect(dingtalk.markdown).toHaveLength(1);
    expect(dingtalk.markdown[0]!.target.openConversationId).toBe("cid-group-1");
  });

  it("retries a failed delivery without advancing the cursor, then gives up and says so in Raft", async () => {
    const { bridge, raft, dingtalk, state, thread } = await bridged();
    raft.queue([raftEvent({ messageId: "stuck", target: thread })], 50);
    dingtalk.failMarkdown = 100;

    for (let attempt = 1; attempt < MAX_FORWARD_ATTEMPTS; attempt += 1) {
      const result = await bridge.pollRaftOnce();
      expect(result.blocked).toBe(true);
      expect(state.data.raftCursor).toBeNull();
    }
    const last = await bridge.pollRaftOnce();
    expect(last.blocked).toBe(false);
    expect(state.data.raftCursor).toBe(50);
    expect(state.hasForwarded("stuck")).toBe(true);
    const note = raft.sent.at(-1)!;
    expect(note.target).toBe(thread);
    expect(note.content).toContain("没能发回钉钉");
  });

  it("delivers to one-to-one chats by staff id, or through a live session webhook without one", async () => {
    const single = await makeBridge();
    await single.bridge.handleDingTalkMessage(dingMessage({ conversationId: "cid-single", conversationType: "1" }));
    const thread = single.raft.sent[1]!.target;
    single.raft.queue([raftEvent({ messageId: "s1", target: thread })], 3);
    await single.bridge.pollRaftOnce();
    expect(single.dingtalk.markdown[0]!.target).toMatchObject({ kind: "single", userId: "staff-1" });

    const external = await makeBridge();
    await external.bridge.handleDingTalkMessage(
      dingMessage({ conversationId: "cid-ext", conversationType: "1", senderStaffId: undefined }),
    );
    const extThread = external.raft.sent[1]!.target;
    external.raft.queue([raftEvent({ messageId: "s2", target: extThread, content: "好的" })], 4);
    await external.bridge.pollRaftOnce();
    expect(external.dingtalk.markdown).toHaveLength(0);
    expect(external.dingtalk.quick.at(-1)).toEqual({
      webhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
      text: "好的",
    });
  });

  it("splits long replies and notes attachments", async () => {
    const config = testConfig({ maxChunkChars: 200 });
    const { bridge, raft, dingtalk } = await makeBridge(config);
    await bridge.handleDingTalkMessage(dingMessage());
    const thread = raft.sent[1]!.target;
    const long = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行内容`).join("\n");
    raft.queue([raftEvent({ messageId: "long", target: thread, content: long, attachmentCount: 2 })], 5);
    await bridge.pollRaftOnce();
    expect(dingtalk.markdown.length).toBeGreaterThan(1);
    expect(dingtalk.markdown[0]!.text).toMatch(/（1\/\d+）$/);
    expect(dingtalk.markdown.at(-1)!.text).toContain("2 个附件");
    for (const call of dingtalk.markdown) expect(call.text.length).toBeLessThanOrEqual(220);
  });

  it("drops a leading mention of the bridge itself", async () => {
    const { bridge, raft, dingtalk, thread } = await bridged();
    raft.queue([raftEvent({ messageId: "m", target: thread, content: "@DingBridge 已处理" })], 6);
    await bridge.pollRaftOnce();
    expect(dingtalk.markdown[0]!.text).toBe("已处理");
  });
});
