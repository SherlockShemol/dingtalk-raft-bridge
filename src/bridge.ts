import { setTimeout as sleep } from "node:timers/promises";
import type { BridgeConfig } from "./config.js";
import type { DingTalkReplyTarget, DingTalkSender } from "./dingtalk/api.js";
import { conversationKind, extractText, parseCommand, type DingTalkIncomingMessage } from "./dingtalk/message.js";
import {
  formatForDingTalk,
  formatThreadMessage,
  formatThreadRoot,
  HELP_TEXT,
  splitForDingTalk,
  titleFor,
} from "./format.js";
import type { Logger } from "./log.js";
import { threadTargetFor, type BridgeRaftEvent, type RaftGateway } from "./raft/gateway.js";
import type { StateStore, ThreadRoute } from "./state.js";

/** After this many failed attempts to deliver one Raft reply to DingTalk, the bridge gives up on it. */
export const MAX_FORWARD_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 60_000;

export interface BridgeDeps {
  config: BridgeConfig;
  raft: RaftGateway;
  dingtalk: DingTalkSender;
  state: StateStore;
  log: Logger;
  now?: () => number;
}

export interface PollResult {
  forwarded: number;
  hasMore: boolean;
  /** A reply could not be delivered yet; the batch will be received again. */
  blocked: boolean;
}

type ForwardOutcome = "forwarded" | "skipped" | "retry";

const TEXT = {
  unsupported: "暂时只支持文字消息，图片、文件和语音还转不过去。",
  newThread: "好，下一条消息会在 Raft 里开一个新话题。",
  failed: "没能转到 Raft，请稍后再发一次。",
};

export class Bridge {
  private selfHandle = "";
  private readonly queues = new Map<string, Promise<void>>();
  private readonly inflight = new Set<string>();
  private readonly failures = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: BridgeDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Learn the bridge's own handle so its own messages are never sent back to DingTalk. */
  async init(): Promise<void> {
    this.selfHandle = (await this.deps.raft.whoami()).handle;
  }

  get handle(): string {
    return this.selfHandle;
  }

  /**
   * Handle one DingTalk robot message. Messages from the same conversation are processed one at a
   * time, so two quick messages never open two Raft threads.
   */
  handleDingTalkMessage(message: DingTalkIncomingMessage): Promise<void> {
    const key = message.conversationId;
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.processDingTalk(message));
    this.queues.set(key, next);
    void next
      .finally(() => {
        if (this.queues.get(key) === next) this.queues.delete(key);
      })
      .catch(() => undefined);
    return next;
  }

  private isAllowed(message: DingTalkIncomingMessage): boolean {
    const { allowedConversationIds, allowedSenderIds } = this.deps.config;
    if (allowedConversationIds.size > 0 && !allowedConversationIds.has(message.conversationId)) return false;
    if (allowedSenderIds.size > 0) {
      const ids = [message.senderStaffId, message.senderId].filter((id): id is string => Boolean(id));
      if (!ids.some((id) => allowedSenderIds.has(id))) return false;
    }
    return true;
  }

  private async finish(message: DingTalkIncomingMessage): Promise<void> {
    this.deps.state.markSeenDingTalk(message.msgId);
    await this.deps.state.save();
  }

  private async processDingTalk(message: DingTalkIncomingMessage): Promise<void> {
    const { config, state, raft, log } = this.deps;
    if (state.hasSeenDingTalk(message.msgId) || this.inflight.has(message.msgId)) return;
    if (!this.isAllowed(message)) {
      log.info("dingtalk message ignored: not in the allow list", {
        conversationId: message.conversationId,
        senderStaffId: message.senderStaffId,
      });
      await this.finish(message);
      return;
    }

    this.inflight.add(message.msgId);
    try {
      const extracted = extractText(message);
      if (!extracted.ok) {
        await this.quickReply(message, TEXT.unsupported);
        await this.finish(message);
        return;
      }
      const command = parseCommand(extracted.text);
      if (command.kind === "help") {
        await this.quickReply(message, HELP_TEXT);
        await this.finish(message);
        return;
      }
      const forceNew = command.kind === "new";
      if (forceNew) state.clearLink(message.conversationId);
      if (!command.text) {
        if (forceNew) await this.quickReply(message, TEXT.newThread);
        await this.finish(message);
        return;
      }

      const kind = conversationKind(message);
      const existing = forceNew ? undefined : state.link(message.conversationId);
      let threadTarget: string;
      if (existing) {
        threadTarget = existing.threadTarget;
      } else {
        const root = await raft.send(
          config.raft.channel,
          formatThreadRoot({ senderNick: message.senderNick, kind, conversationTitle: message.conversationTitle }),
          `dingtalk-root:${message.msgId}`,
        );
        threadTarget = threadTargetFor(config.raft.channel, root.messageId);
      }
      await raft.send(
        threadTarget,
        formatThreadMessage({ targetAgent: config.raft.targetAgent, senderNick: message.senderNick, text: command.text }),
        `dingtalk:${message.msgId}`,
      );

      state.setLink(message.conversationId, threadTarget, this.routeFor(message));
      await this.finish(message);
      log.info("dingtalk -> raft", { msgId: message.msgId, threadTarget, newThread: !existing });
      if (!existing && config.ackText) {
        await this.quickReply(message, config.ackText.replaceAll("{agent}", config.raft.targetAgent));
      }
    } catch (error) {
      log.error("dingtalk -> raft failed", { msgId: message.msgId, error: String(error) });
      // Not marked as seen: if DingTalk delivers it again it is retried, and the idempotency keys
      // make sure nothing is posted twice in Raft.
      await this.quickReply(message, TEXT.failed);
    } finally {
      this.inflight.delete(message.msgId);
    }
  }

  private routeFor(message: DingTalkIncomingMessage): Omit<ThreadRoute, "createdAt"> {
    const { config } = this.deps;
    const kind = conversationKind(message);
    return {
      conversationId: message.conversationId,
      kind,
      robotCode: config.dingtalk.robotCode ?? message.robotCode ?? config.dingtalk.clientId,
      userId: kind === "single" ? message.senderStaffId : undefined,
      title: message.conversationTitle,
      sessionWebhook: message.sessionWebhook,
      sessionWebhookExpiresAt: message.sessionWebhookExpiredTime,
    };
  }

  /** Best-effort reply through the message's session webhook. Failures are logged, never thrown. */
  private async quickReply(message: DingTalkIncomingMessage, text: string): Promise<void> {
    const webhook = message.sessionWebhook;
    if (!webhook || (message.sessionWebhookExpiredTime ?? 0) <= this.now()) return;
    try {
      await this.deps.dingtalk.replyViaSessionWebhook(webhook, text);
    } catch (error) {
      this.deps.log.warn("dingtalk quick reply failed", { msgId: message.msgId, error: String(error) });
    }
  }

  private shouldForward(senderName: string | undefined): boolean {
    if (!senderName) return false;
    const policy = this.deps.config.raft.forward;
    if (policy.kind === "all") return true;
    if (policy.kind === "list") return policy.handles.has(senderName);
    return senderName === this.deps.config.raft.targetAgent;
  }

  /** Pull one batch of the bridge's Raft inbox and send replies in bridged threads back to DingTalk. */
  async pollRaftOnce(): Promise<PollResult> {
    const { raft, state } = this.deps;
    const batch = await raft.receive(state.data.raftCursor);
    let forwarded = 0;
    for (const event of batch.events) {
      const outcome = await this.forwardEvent(event);
      if (outcome === "retry") {
        // Keep the cursor: the same batch comes back next time, and replies already delivered are skipped.
        await state.save();
        return { forwarded, hasMore: false, blocked: true };
      }
      if (outcome === "forwarded") forwarded += 1;
    }
    if (batch.lastSeenSeq !== null) state.data.raftCursor = batch.lastSeenSeq;
    await state.save();
    return { forwarded, hasMore: batch.hasMore, blocked: false };
  }

  private async forwardEvent(event: BridgeRaftEvent): Promise<ForwardOutcome> {
    const { state, log } = this.deps;
    const messageId = event.messageId;
    if (!messageId || state.hasForwarded(messageId)) return "skipped";
    if (event.senderType !== "agent" && event.senderType !== "human") return "skipped";
    if (!event.senderName || event.senderName === this.selfHandle) return "skipped";
    if (!event.target) return "skipped";
    const route = state.route(event.target);
    if (!route || !this.shouldForward(event.senderName)) return "skipped";
    const text = formatForDingTalk(event.content ?? "", this.selfHandle, event.attachmentCount);
    if (!text) return "skipped";

    try {
      await this.deliver(route, text);
      state.markForwarded(messageId);
      this.failures.delete(messageId);
      log.info("raft -> dingtalk", { messageId, threadTarget: event.target });
      return "forwarded";
    } catch (error) {
      const attempts = (this.failures.get(messageId) ?? 0) + 1;
      this.failures.set(messageId, attempts);
      log.warn("raft -> dingtalk failed", { messageId, attempts, error: String(error) });
      if (attempts < MAX_FORWARD_ATTEMPTS) return "retry";
      // Give up on this reply so one bad message cannot block everything after it, and say so where the agent will see it.
      state.markForwarded(messageId);
      this.failures.delete(messageId);
      await this.deps.raft
        .send(event.target, `（这条回复没能发回钉钉，已放弃重试：${String(error).slice(0, 200)}）`, `bridge-giveup:${messageId}`)
        .catch((noteError: unknown) => log.error("could not post give-up note", { messageId, error: String(noteError) }));
      return "skipped";
    }
  }

  private async deliver(route: ThreadRoute, text: string): Promise<void> {
    const { dingtalk, config } = this.deps;
    const chunks = splitForDingTalk(text, config.maxChunkChars);
    const canUseApi = route.kind === "group" || Boolean(route.userId);
    for (const [index, chunk] of chunks.entries()) {
      const body = chunks.length > 1 ? `${chunk}\n\n（${index + 1}/${chunks.length}）` : chunk;
      if (canUseApi) {
        const target: DingTalkReplyTarget = {
          kind: route.kind,
          openConversationId: route.conversationId,
          userId: route.userId,
          robotCode: route.robotCode,
        };
        await dingtalk.sendMarkdown(target, titleFor(chunk), body);
      } else if (route.sessionWebhook && (route.sessionWebhookExpiresAt ?? 0) > this.now()) {
        await dingtalk.replyViaSessionWebhook(route.sessionWebhook, body);
      } else {
        throw new Error("no way to reach this DingTalk chat: no staff id and the session webhook has expired");
      }
    }
  }

  /** Poll Raft until `signal` aborts: right away while more is queued, otherwise every poll interval, backing off on errors. */
  async runPollLoop(signal: AbortSignal): Promise<void> {
    const base = this.deps.config.raft.pollIntervalMs;
    let delay = base;
    while (!signal.aborted) {
      try {
        const result = await this.pollRaftOnce();
        delay = result.blocked ? Math.min(Math.max(delay * 2, base), MAX_BACKOFF_MS) : result.hasMore ? 0 : base;
      } catch (error) {
        this.deps.log.warn("raft poll failed", { error: String(error) });
        delay = Math.min(Math.max(delay * 2, base), MAX_BACKOFF_MS);
      }
      if (delay > 0) {
        try {
          await sleep(delay, undefined, { signal });
        } catch {
          return;
        }
      }
    }
  }
}
