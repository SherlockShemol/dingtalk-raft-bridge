import { promises as fs } from "node:fs";
import path from "node:path";
import type { ConversationKind } from "./dingtalk/message.js";

/** Where replies in one Raft thread go back to in DingTalk. Kept after `/new` so late replies still arrive. */
export interface ThreadRoute {
  conversationId: string;
  kind: ConversationKind;
  robotCode: string;
  /** One-to-one chats: the staff id replies are sent to. */
  userId?: string;
  title?: string;
  /** The latest incoming message's session webhook: a fallback when the OpenAPI cannot address the chat. */
  sessionWebhook?: string;
  sessionWebhookExpiresAt?: number;
  createdAt: number;
}

/** The Raft thread a DingTalk conversation currently talks into. */
export interface ConversationLink {
  threadTarget: string;
  updatedAt: number;
}

export interface BridgeStateData {
  schema: "dingtalk-raft-bridge.state.v1";
  /** Inbox cursor: the last Raft seq the bridge finished processing. */
  raftCursor: number | null;
  conversations: Record<string, ConversationLink>;
  threads: Record<string, ThreadRoute>;
  /** DingTalk message id -> time handled. */
  seenDingTalk: Record<string, number>;
  /** Raft message id -> time sent back to DingTalk (or given up on). */
  forwardedRaft: Record<string, number>;
}

const SCHEMA = "dingtalk-raft-bridge.state.v1";
const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEDUPE_MAX = 5000;
const THREADS_MAX = 2000;

export function emptyState(): BridgeStateData {
  return { schema: SCHEMA, raftCursor: null, conversations: {}, threads: {}, seenDingTalk: {}, forwardedRaft: {} };
}

function prune(map: Record<string, number>, now: number): Record<string, number> {
  const entries = Object.entries(map).filter(([, at]) => now - at < DEDUPE_TTL_MS);
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, DEDUPE_MAX));
}

/**
 * The bridge's durable state: one JSON file, written atomically (temp file + rename).
 * Losing it is safe but noisy: the next DingTalk message opens a new Raft thread.
 */
export class StateStore {
  data: BridgeStateData = emptyState();
  private writing: Promise<void> = Promise.resolve();

  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<BridgeStateData>;
      if (parsed.schema !== SCHEMA) throw new Error(`unknown state schema ${String(parsed.schema)}`);
      this.data = { ...emptyState(), ...parsed, schema: SCHEMA };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.data = emptyState();
        return;
      }
      throw error;
    }
  }

  /** Persist the current state. Writes are serialized so an older snapshot never lands after a newer one. */
  save(): Promise<void> {
    const snapshot = JSON.stringify(this.compact(), null, 2);
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temp, snapshot, { mode: 0o600 });
      await fs.rename(temp, this.file);
    });
    return this.writing;
  }

  private compact(): BridgeStateData {
    const now = this.now();
    this.data.seenDingTalk = prune(this.data.seenDingTalk, now);
    this.data.forwardedRaft = prune(this.data.forwardedRaft, now);
    const threads = Object.entries(this.data.threads);
    if (threads.length > THREADS_MAX) {
      threads.sort((a, b) => b[1].createdAt - a[1].createdAt);
      this.data.threads = Object.fromEntries(threads.slice(0, THREADS_MAX));
    }
    return this.data;
  }

  hasSeenDingTalk(msgId: string): boolean {
    return msgId in this.data.seenDingTalk;
  }

  markSeenDingTalk(msgId: string): void {
    this.data.seenDingTalk[msgId] = this.now();
  }

  hasForwarded(messageId: string): boolean {
    return messageId in this.data.forwardedRaft;
  }

  markForwarded(messageId: string): void {
    this.data.forwardedRaft[messageId] = this.now();
  }

  link(conversationId: string): ConversationLink | undefined {
    return this.data.conversations[conversationId];
  }

  setLink(conversationId: string, threadTarget: string, route: Omit<ThreadRoute, "createdAt">): void {
    const now = this.now();
    this.data.conversations[conversationId] = { threadTarget, updatedAt: now };
    const existing = this.data.threads[threadTarget];
    this.data.threads[threadTarget] = { ...route, createdAt: existing?.createdAt ?? now };
  }

  /** Forget the active thread of a conversation (after `/new`). Its route stays so late replies still arrive. */
  clearLink(conversationId: string): void {
    delete this.data.conversations[conversationId];
  }

  route(threadTarget: string): ThreadRoute | undefined {
    return this.data.threads[threadTarget];
  }
}
