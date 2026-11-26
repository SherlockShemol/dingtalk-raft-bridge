import type { ConversationKind } from "./dingtalk/message.js";

/**
 * DingTalk users are not Raft members. Their text must not @mention or wake arbitrary Raft
 * members, so `@` in it becomes the full-width `＠`, which Raft does not treat as a mention.
 */
export function neutralizeMentions(text: string): string {
  return text.replace(/@/g, "＠");
}

export interface RaftMessageInput {
  targetAgent: string;
  senderNick: string;
  kind: ConversationKind;
  conversationTitle?: string;
  text: string;
}

/**
 * The top-level message that opens a Raft thread for a DingTalk conversation. It mentions nobody:
 * the request itself goes into the thread, so the agent answers there and the bridge can route it back.
 */
export function formatThreadRoot(input: Omit<RaftMessageInput, "text" | "targetAgent">): string {
  const where =
    input.kind === "single"
      ? "钉钉单聊"
      : `钉钉群「${neutralizeMentions(input.conversationTitle?.trim() || "未命名群")}」`;
  return [
    `**${where}** · ${neutralizeMentions(input.senderNick)} 发起的对话`,
    "来自钉钉的请求，发送人不是 Raft 成员。在本话题里回复，内容会发回钉钉。",
  ].join("\n");
}

/** One DingTalk message, posted in the conversation's Raft thread and addressed to the target agent. */
export function formatThreadMessage(input: Pick<RaftMessageInput, "targetAgent" | "senderNick" | "text">): string {
  return `@${input.targetAgent} ${neutralizeMentions(input.senderNick)}（钉钉）：\n${neutralizeMentions(input.text)}`;
}

/** Text sent to DingTalk for one Raft reply: a leading mention of the bridge itself is dropped. */
export function formatForDingTalk(content: string, bridgeHandle: string, attachmentCount = 0): string {
  let text = content.trim();
  const leading = `@${bridgeHandle}`;
  if (text.startsWith(leading)) text = text.slice(leading.length).trimStart();
  if (attachmentCount > 0) {
    text = `${text}\n\n（这条回复带了 ${attachmentCount} 个附件，钉钉里暂时看不到。）`.trim();
  }
  return text;
}

/** A short markdown title for a DingTalk message: the first line, without markdown markers. */
export function titleFor(text: string, fallback = "Raft 回复"): string {
  const first = text.split("\n").find((line) => line.trim()) ?? "";
  const plain = first.replace(/[#>*_`~[\]]/g, "").trim();
  if (!plain) return fallback;
  return plain.length > 20 ? `${plain.slice(0, 20)}…` : plain;
}

/**
 * Split text into chunks no longer than `max` characters, preferring paragraph breaks, then line
 * breaks, then spaces. Each chunk is non-empty.
 */
export function splitForDingTalk(text: string, max: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf("\n\n");
    if (cut < max * 0.5) cut = window.lastIndexOf("\n");
    if (cut < max * 0.5) cut = window.lastIndexOf(" ");
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export const HELP_TEXT = [
  "这个机器人会把你的消息转给 Raft 里的 agent，agent 的回复会发回这里。",
  "· 直接发消息（群里需要 @我）：接着当前话题聊",
  "· /new：开一个新话题（之后的消息在 Raft 里另起一个话题）",
  "· /new 内容：开新话题并发出这条内容",
  "· /help：显示这段说明",
  "目前只支持文字消息。",
].join("\n");
