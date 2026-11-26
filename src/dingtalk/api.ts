import type { ConversationKind } from "./message.js";

/** Where a reply goes in DingTalk. */
export interface DingTalkReplyTarget {
  kind: ConversationKind;
  /** Group chats: the open conversation id (the incoming message's conversationId). */
  openConversationId: string;
  /** One-to-one chats: the user's staff id. */
  userId?: string;
  robotCode: string;
}

/** What the bridge needs from DingTalk. Implemented by DingTalkApi; tests use a fake. */
export interface DingTalkSender {
  /** Send a markdown message as the robot, at any time (uses the OpenAPI, not the session webhook). */
  sendMarkdown(target: DingTalkReplyTarget, title: string, text: string): Promise<void>;
  /** Quick text reply through an incoming message's session webhook (valid for a limited time). */
  replyViaSessionWebhook(webhook: string, text: string): Promise<void>;
}

export class DingTalkApiError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "DingTalkApiError";
  }
}

export interface DingTalkApiOptions {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  baseUrl?: string;
}

interface TokenCache {
  value: string;
  expiresAt: number;
}

const DEFAULT_BASE_URL = "https://api.dingtalk.com";
/** Refresh the access token this long before DingTalk says it expires. */
const TOKEN_SAFETY_MS = 5 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export class DingTalkApi implements DingTalkSender {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly baseUrl: string;
  private token: TokenCache | undefined;
  private tokenRequest: Promise<string> | undefined;

  constructor(private readonly options: DingTalkApiOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  }

  /** Internal-app access token, cached until shortly before it expires. */
  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    this.tokenRequest ??= this.fetchToken().finally(() => {
      this.tokenRequest = undefined;
    });
    return this.tokenRequest;
  }

  private async fetchToken(): Promise<string> {
    const body = await this.request("/v1.0/oauth2/accessToken", {
      appKey: this.options.clientId,
      appSecret: this.options.clientSecret,
    });
    const record = asRecord(body);
    const value = record.accessToken;
    const expireIn = Number(record.expireIn ?? 7200);
    if (typeof value !== "string" || !value) {
      throw new DingTalkApiError("DingTalk did not return an access token", undefined, undefined);
    }
    this.token = { value, expiresAt: this.now() + expireIn * 1000 - TOKEN_SAFETY_MS };
    return value;
  }

  async sendMarkdown(target: DingTalkReplyTarget, title: string, text: string): Promise<void> {
    const token = await this.accessToken();
    const msgParam = JSON.stringify({ title, text });
    if (target.kind === "group") {
      await this.request(
        "/v1.0/robot/groupMessages/send",
        { robotCode: target.robotCode, openConversationId: target.openConversationId, msgKey: "sampleMarkdown", msgParam },
        token,
      );
      return;
    }
    if (!target.userId) {
      throw new DingTalkApiError("One-to-one reply needs the user's staff id", undefined, "missing_user_id");
    }
    const body = asRecord(
      await this.request(
        "/v1.0/robot/oToMessages/batchSend",
        { robotCode: target.robotCode, userIds: [target.userId], msgKey: "sampleMarkdown", msgParam },
        token,
      ),
    );
    const invalid = body.invalidStaffIdList;
    if (Array.isArray(invalid) && invalid.length > 0) {
      throw new DingTalkApiError("DingTalk rejected the user id for a one-to-one reply", undefined, "invalid_staff_id");
    }
  }

  async replyViaSessionWebhook(webhook: string, text: string): Promise<void> {
    const token = await this.accessToken();
    const response = await this.fetchImpl(webhook, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": token },
      body: JSON.stringify({ msgtype: "text", text: { content: text } }),
    });
    const body = asRecord(await response.json().catch(() => ({})));
    const errcode = body.errcode;
    if (!response.ok || (typeof errcode === "number" && errcode !== 0)) {
      throw new DingTalkApiError(
        `Session webhook reply failed (${response.status}${errcode !== undefined ? `, errcode ${String(errcode)}` : ""})`,
        response.status,
        errcode !== undefined ? String(errcode) : undefined,
      );
    }
  }

  private async request(pathname: string, payload: unknown, token?: string): Promise<unknown> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers["x-acs-dingtalk-access-token"] = token;
    const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const record = asRecord(body);
      const code = typeof record.code === "string" ? record.code : undefined;
      const message = typeof record.message === "string" ? record.message : response.statusText;
      if (response.status === 401) this.token = undefined;
      throw new DingTalkApiError(`DingTalk ${pathname} failed (${response.status}): ${message}`, response.status, code);
    }
    return body;
  }
}
