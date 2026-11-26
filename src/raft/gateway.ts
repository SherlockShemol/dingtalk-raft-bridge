import {
  createFileCredentialStore,
  createRaftClient,
  createRaftClientFromStore,
  type RaftClient,
  type RaftEvent,
} from "@botiverse/raft-sdk";

/** A Raft message the bridge received, with the target it was posted in. */
export interface BridgeRaftEvent {
  messageId?: string;
  seq?: number;
  content?: string;
  senderType: RaftEvent["senderType"];
  senderName?: string;
  /** `#channel`, `#channel:shortid`, `dm:@peer`, ... or null when it cannot be built. */
  target: string | null;
  attachmentCount: number;
}

export interface RaftReceiveBatch {
  events: BridgeRaftEvent[];
  lastSeenSeq: number | null;
  hasMore: boolean;
}

/** What the bridge needs from Raft. Implemented with the Raft SDK; tests use a fake. */
export interface RaftGateway {
  /** The bridge's own handle (without `@`). */
  whoami(): Promise<{ handle: string }>;
  /** Post a message and return its id. A retry with the same key never posts twice. */
  send(target: string, content: string, idempotencyKey: string): Promise<{ messageId: string }>;
  /** Pull the next batch of the bridge's inbox after `since` (exclusive). Acknowledged by the next call. */
  receive(since: number | null): Promise<RaftReceiveBatch>;
}

export class RaftGatewayError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "RaftGatewayError";
  }
}

/** The send target of an event, built the way Raft prints `target=` in message headers. */
export function eventTarget(event: Pick<RaftEvent, "channelType" | "channelName" | "parentChannelName" | "parentChannelType">): string | null {
  const { channelType, channelName, parentChannelName, parentChannelType } = event;
  if (!channelName) return null;
  if (channelType === "thread") {
    if (!parentChannelName) return null;
    const shortId = channelName.startsWith("thread-") ? channelName.slice("thread-".length) : channelName;
    return parentChannelType === "dm" ? `dm:@${parentChannelName}:${shortId}` : `#${parentChannelName}:${shortId}`;
  }
  if (channelType === "dm") return `dm:@${channelName}`;
  return `#${channelName}`;
}

/** Thread target for replies to a top-level message posted in `channel`. */
export function threadTargetFor(channel: string, messageId: string): string {
  return `${channel}:${messageId.slice(0, 8)}`;
}

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}

export class SdkRaftGateway implements RaftGateway {
  constructor(private readonly client: RaftClient) {}

  static async create(options: { serverUrl: string; credential?: string; credentialFile: string }): Promise<SdkRaftGateway> {
    if (options.credential) {
      return new SdkRaftGateway(createRaftClient({ serverUrl: options.serverUrl, credential: options.credential, retry: { attempts: 3 } }));
    }
    const store = createFileCredentialStore(options.credentialFile);
    try {
      return new SdkRaftGateway(await createRaftClientFromStore({ store, retry: { attempts: 3 } }));
    } catch (error) {
      if ((error as { code?: unknown }).code === "CREDENTIAL_NOT_FOUND") {
        throw new RaftGatewayError(
          `No Raft credential saved at ${options.credentialFile}. Run "npm run setup:raft" once to save the bridge agent's credential.`,
        );
      }
      throw error;
    }
  }

  async whoami(): Promise<{ handle: string }> {
    const result = await this.client.agent.context();
    if (!result.ok) throw new RaftGatewayError(`Raft context failed: ${result.error.message}`, result.status);
    return { handle: result.data.agent.name };
  }

  async send(target: string, content: string, idempotencyKey: string): Promise<{ messageId: string }> {
    let result = await this.client.messages.send({ target, content, idempotencyKey });
    // The Server holds a send when the conversation has messages the sender has not read.
    // The bridge relays rather than converses, so it goes ahead once with the same key.
    if (result.ok && result.data.state === "held") {
      result = await this.client.messages.send({ target, content, idempotencyKey, continueAnyway: true });
    }
    if (!result.ok) {
      throw new RaftGatewayError(`Raft send to ${target} failed: ${errorText(result.error)}`, result.status);
    }
    const data = result.data;
    if ((data.state === "sent" || data.state === "committed") && typeof data.messageId === "string") {
      return { messageId: data.messageId };
    }
    throw new RaftGatewayError(`Raft send to ${target} was not posted (state: ${String(data.state)})`, result.status);
  }

  async receive(since: number | null): Promise<RaftReceiveBatch> {
    const result = await this.client.events.receive({ since: since ?? "latest", limit: 100, ack: "cursor" });
    if (!result.ok) throw new RaftGatewayError(`Raft receive failed: ${result.error.message}`, result.status);
    return {
      events: result.data.events.map((event) => ({
        messageId: event.messageId,
        seq: event.seq,
        content: event.content,
        senderType: event.senderType,
        senderName: event.senderName,
        target: eventTarget(event),
        attachmentCount: event.attachments.length,
      })),
      lastSeenSeq: result.data.lastSeenSeq,
      hasMore: result.data.hasMore,
    };
  }
}
