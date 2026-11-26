import os from "node:os";
import path from "node:path";

export type BridgeMode = "run" | "discover";

/** Whose replies in a bridged Raft thread are sent back to DingTalk. */
export type ForwardPolicy =
  | { kind: "target" }
  | { kind: "all" }
  | { kind: "list"; handles: Set<string> };

export interface BridgeConfig {
  mode: BridgeMode;
  dingtalk: {
    clientId: string;
    clientSecret: string;
    /** Robot code used when sending; falls back to the robotCode on incoming messages, then the client id. */
    robotCode?: string;
  };
  raft: {
    serverUrl: string;
    /** sk_agent_* credential from the environment. Prefer credentialFile. */
    credential?: string;
    /** Absolute path of the Raft SDK file credential store (written by `npm run setup:raft`). */
    credentialFile: string;
    /** Channel the bridge posts into, as `#name`. */
    channel: string;
    /** Agent that handles bridged requests, as a handle without `@`. */
    targetAgent: string;
    forward: ForwardPolicy;
    pollIntervalMs: number;
  };
  /** Empty set = every conversation the robot is in. */
  allowedConversationIds: Set<string>;
  /** Empty set = every sender. Matches senderStaffId or senderId. */
  allowedSenderIds: Set<string>;
  stateDir: string;
  /** Quick acknowledgement sent back to DingTalk when a message is handed to Raft. Empty disables. `{agent}` is replaced. */
  ackText: string;
  /** Longest DingTalk message the bridge sends before splitting. */
  maxChunkChars: number;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function list(value: string | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(value.split(",").map((item) => item.trim()).filter(Boolean));
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function int(env: Env, key: string, fallback: number, min: number, problems: string[]): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    problems.push(`${key} must be an integer >= ${min} (got "${raw}")`);
    return fallback;
  }
  return value;
}

function stripAt(handle: string): string {
  return handle.startsWith("@") ? handle.slice(1) : handle;
}

function parseForward(raw: string | undefined): ForwardPolicy {
  if (!raw || raw === "target") return { kind: "target" };
  if (raw === "*" || raw === "all") return { kind: "all" };
  return { kind: "list", handles: new Set([...list(raw)].map(stripAt)) };
}

export function loadConfig(env: Env = process.env): BridgeConfig {
  const problems: string[] = [];
  const modeRaw = str(env, "BRIDGE_MODE") ?? "run";
  if (modeRaw !== "run" && modeRaw !== "discover") {
    problems.push(`BRIDGE_MODE must be "run" or "discover" (got "${modeRaw}")`);
  }
  const mode: BridgeMode = modeRaw === "discover" ? "discover" : "run";

  const clientId = str(env, "DINGTALK_CLIENT_ID");
  const clientSecret = str(env, "DINGTALK_CLIENT_SECRET");
  if (!clientId) problems.push("DINGTALK_CLIENT_ID is required (the app's AppKey / Client ID)");
  if (!clientSecret) problems.push("DINGTALK_CLIENT_SECRET is required (the app's AppSecret / Client Secret)");

  const stateDir = path.resolve(expandHome(str(env, "STATE_DIR") ?? "~/.dingtalk-raft-bridge"));

  // In a .env file an unquoted "#" starts a comment, so the channel may be written with or without it.
  const channelRaw = str(env, "RAFT_CHANNEL");
  const channel = channelRaw && !channelRaw.startsWith("#") ? `#${channelRaw}` : channelRaw;
  const targetAgent = str(env, "RAFT_TARGET_AGENT");
  const credentialFileRaw = str(env, "RAFT_CREDENTIAL_FILE");
  const credentialFile = path.resolve(expandHome(credentialFileRaw ?? path.join(stateDir, "raft-credential.json")));
  if (mode === "run") {
    if (!channel) problems.push('RAFT_CHANNEL is required, for example RAFT_CHANNEL=dingtalk (in .env, write it without "#" or in quotes)');
    else if (!channel.startsWith("#") || channel.includes(":")) {
      problems.push(`RAFT_CHANNEL must be a channel like "#dingtalk", not a thread or DM (got "${channel}")`);
    }
    if (!targetAgent) problems.push('RAFT_TARGET_AGENT is required, for example "@Helper"');
  }

  const config: BridgeConfig = {
    mode,
    dingtalk: {
      clientId: clientId ?? "",
      clientSecret: clientSecret ?? "",
      robotCode: str(env, "DINGTALK_ROBOT_CODE"),
    },
    raft: {
      serverUrl: str(env, "RAFT_SERVER_URL") ?? "https://api.raft.build",
      credential: str(env, "RAFT_AGENT_CREDENTIAL"),
      credentialFile,
      channel: channel ?? "",
      targetAgent: stripAt(targetAgent ?? ""),
      forward: parseForward(str(env, "RAFT_FORWARD_FROM")),
      pollIntervalMs: int(env, "RAFT_POLL_INTERVAL_MS", 2000, 500, problems),
    },
    allowedConversationIds: list(str(env, "ALLOWED_CONVERSATION_IDS")),
    allowedSenderIds: list(str(env, "ALLOWED_SENDER_IDS")),
    stateDir,
    ackText: env.ACK_TEXT === undefined ? "已转给 {agent}，处理好后会在这里回复。" : env.ACK_TEXT.trim(),
    maxChunkChars: int(env, "MAX_CHUNK_CHARS", 3000, 200, problems),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
