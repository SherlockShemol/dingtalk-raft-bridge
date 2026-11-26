/**
 * A robot message delivered by DingTalk Stream mode (topic `/v1.0/im/bot/messages/get`).
 * Only the fields the bridge uses are typed; DingTalk may send more.
 */
export interface DingTalkIncomingMessage {
  msgId: string;
  msgtype: string;
  conversationId: string;
  /** "1" = one-to-one chat with the robot, "2" = group chat. */
  conversationType: string;
  conversationTitle?: string;
  senderId: string;
  senderNick: string;
  senderStaffId?: string;
  senderCorpId?: string;
  chatbotUserId?: string;
  robotCode?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  createAt?: number;
  isAdmin?: boolean;
  isInAtList?: boolean;
  text?: { content?: string };
  content?: unknown;
}

export type ConversationKind = "single" | "group";

export function conversationKind(msg: Pick<DingTalkIncomingMessage, "conversationType">): ConversationKind {
  return msg.conversationType === "1" ? "single" : "group";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the `data` string of a Stream callback. Returns null when required fields are missing. */
export function parseIncomingMessage(raw: string): DingTalkIncomingMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const required = ["msgId", "msgtype", "conversationId", "conversationType", "senderId"] as const;
  for (const key of required) {
    if (typeof value[key] !== "string" || value[key] === "") return null;
  }
  return {
    ...(value as unknown as DingTalkIncomingMessage),
    senderNick: typeof value.senderNick === "string" && value.senderNick ? value.senderNick : "钉钉用户",
  };
}

export type ExtractedText =
  | { ok: true; text: string }
  | { ok: false; reason: "unsupported"; msgtype: string };

/** Text the user typed. Text and the text parts of rich text are supported; pictures, files, audio and video are not yet. */
export function extractText(msg: DingTalkIncomingMessage): ExtractedText {
  if (msg.msgtype === "text") {
    return { ok: true, text: (msg.text?.content ?? "").trim() };
  }
  if (msg.msgtype === "richText" && isRecord(msg.content) && Array.isArray(msg.content.richText)) {
    const parts = msg.content.richText
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean);
    if (parts.length > 0) return { ok: true, text: parts.join("").trim() };
  }
  return { ok: false, reason: "unsupported", msgtype: msg.msgtype };
}

export type BridgeCommand =
  | { kind: "message"; text: string }
  | { kind: "new"; text: string }
  | { kind: "help" };

const NEW_COMMANDS = ["/new", "/新话题"];
const HELP_COMMANDS = ["/help", "/帮助"];

/** `/new [text]` starts a new Raft thread for this conversation; `/help` explains the bridge. */
export function parseCommand(text: string): BridgeCommand {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  for (const command of HELP_COMMANDS) {
    if (lower === command) return { kind: "help" };
  }
  for (const command of NEW_COMMANDS) {
    if (lower === command || lower.startsWith(`${command} `) || lower.startsWith(`${command}\n`)) {
      return { kind: "new", text: trimmed.slice(command.length).trim() };
    }
  }
  return { kind: "message", text: trimmed };
}
