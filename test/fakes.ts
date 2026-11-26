import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bridge } from "../src/bridge.js";
import type { BridgeConfig } from "../src/config.js";
import type { DingTalkReplyTarget, DingTalkSender } from "../src/dingtalk/api.js";
import type { DingTalkIncomingMessage } from "../src/dingtalk/message.js";
import { silentLogger } from "../src/log.js";
import type { BridgeRaftEvent, RaftGateway, RaftReceiveBatch } from "../src/raft/gateway.js";
import { StateStore } from "../src/state.js";

export interface SentRaftMessage {
  target: string;
  content: string;
  idempotencyKey: string;
  messageId: string;
}

/** In-memory Raft: idempotent sends and a queue of inbox batches. */
export class FakeRaft implements RaftGateway {
  sent: SentRaftMessage[] = [];
  batches: RaftReceiveBatch[] = [];
  receivedSince: Array<number | null> = [];
  failNextSends = 0;
  private counter = 0;
  private byKey = new Map<string, SentRaftMessage>();

  constructor(readonly handle = "DingBridge") {}

  async whoami() {
    return { handle: this.handle };
  }

  async send(target: string, content: string, idempotencyKey: string) {
    if (this.failNextSends > 0) {
      this.failNextSends -= 1;
      throw new Error("raft unavailable");
    }
    const existing = this.byKey.get(idempotencyKey);
    if (existing) return { messageId: existing.messageId };
    this.counter += 1;
    const messageId = `${String(this.counter).padStart(8, "a")}-0000-4000-8000-000000000000`;
    const record = { target, content, idempotencyKey, messageId };
    this.byKey.set(idempotencyKey, record);
    this.sent.push(record);
    return { messageId };
  }

  async receive(since: number | null): Promise<RaftReceiveBatch> {
    this.receivedSince.push(since);
    return this.batches[0] ?? { events: [], lastSeenSeq: null, hasMore: false };
  }

  /** The next receive returns these events (and keeps returning them until `ack()`). */
  queue(events: BridgeRaftEvent[], lastSeenSeq: number, hasMore = false): void {
    this.batches.push({ events, lastSeenSeq, hasMore });
  }

  ack(): void {
    this.batches.shift();
  }
}

export interface MarkdownCall {
  target: DingTalkReplyTarget;
  title: string;
  text: string;
}

export class FakeDingTalk implements DingTalkSender {
  markdown: MarkdownCall[] = [];
  quick: Array<{ webhook: string; text: string }> = [];
  failMarkdown = 0;

  async sendMarkdown(target: DingTalkReplyTarget, title: string, text: string) {
    if (this.failMarkdown > 0) {
      this.failMarkdown -= 1;
      throw new Error("dingtalk 503");
    }
    this.markdown.push({ target, title, text });
  }

  async replyViaSessionWebhook(webhook: string, text: string) {
    this.quick.push({ webhook, text });
  }
}

export const NOW = 1_800_000_000_000;

export function testConfig(overrides: Partial<BridgeConfig> = {}, raft: Partial<BridgeConfig["raft"]> = {}): BridgeConfig {
  return {
    mode: "run",
    dingtalk: { clientId: "dingappkey", clientSecret: "secret" },
    raft: {
      serverUrl: "https://api.raft.build",
      credentialFile: "/tmp/unused.json",
      channel: "#dingtalk",
      targetAgent: "Helper",
      forward: { kind: "target" },
      pollIntervalMs: 1000,
      ...raft,
    },
    allowedConversationIds: new Set(),
    allowedSenderIds: new Set(),
    stateDir: "/tmp/unused",
    ackText: "已转给 {agent}",
    maxChunkChars: 3000,
    ...overrides,
  };
}

let msgCounter = 0;

export function dingMessage(overrides: Partial<DingTalkIncomingMessage> = {}): DingTalkIncomingMessage {
  msgCounter += 1;
  return {
    msgId: `msg-${msgCounter}`,
    msgtype: "text",
    conversationId: "cid-group-1",
    conversationType: "2",
    conversationTitle: "产品群",
    senderId: "sender-1",
    senderNick: "张三",
    senderStaffId: "staff-1",
    robotCode: "dingrobot",
    sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
    sessionWebhookExpiredTime: NOW + 60 * 60 * 1000,
    text: { content: " 你好 " },
    ...overrides,
  };
}

export function raftEvent(overrides: Partial<BridgeRaftEvent> = {}): BridgeRaftEvent {
  return {
    messageId: `reply-${Math.random().toString(16).slice(2, 10)}`,
    seq: 10,
    content: "收到，我查一下。",
    senderType: "agent",
    senderName: "Helper",
    target: null,
    attachmentCount: 0,
    ...overrides,
  };
}

export async function makeBridge(config = testConfig()) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dtrb-test-"));
  const state = new StateStore(path.join(dir, "state.json"), () => NOW);
  await state.load();
  const raft = new FakeRaft();
  const dingtalk = new FakeDingTalk();
  const bridge = new Bridge({ config, raft, dingtalk, state, log: silentLogger, now: () => NOW });
  await bridge.init();
  return { bridge, raft, dingtalk, state, dir };
}
