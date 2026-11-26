import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from "dingtalk-stream";
import type { Logger } from "../log.js";
import { parseIncomingMessage, type DingTalkIncomingMessage } from "./message.js";

export interface DingTalkStreamOptions {
  clientId: string;
  clientSecret: string;
  log: Logger;
  onMessage(message: DingTalkIncomingMessage): Promise<void>;
}

export interface DingTalkStream {
  stop(): void;
}

/**
 * Connect to DingTalk with Stream mode (an outbound long connection, so no public address is needed)
 * and hand every robot message to `onMessage`. Each delivery is acknowledged right away so DingTalk
 * does not resend it; duplicates that still arrive are filtered by message id in the bridge.
 */
export async function startDingTalkStream(options: DingTalkStreamOptions): Promise<DingTalkStream> {
  const client = new DWClient({ clientId: options.clientId, clientSecret: options.clientSecret });
  client.registerCallbackListener(TOPIC_ROBOT, (event: DWClientDownStream) => {
    try {
      client.socketCallBackResponse(event.headers.messageId, { received: true });
    } catch (error) {
      options.log.warn("dingtalk ack failed", { error: String(error) });
    }
    const message = parseIncomingMessage(event.data);
    if (!message) {
      options.log.warn("dingtalk message ignored: unexpected payload", { messageId: event.headers.messageId });
      return;
    }
    options.onMessage(message).catch((error: unknown) => {
      options.log.error("handling dingtalk message failed", { msgId: message.msgId, error: String(error) });
    });
  });
  await client.connect();
  options.log.info("dingtalk stream connected");
  return {
    stop() {
      client.disconnect();
    },
  };
}
