#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { Bridge } from "./bridge.js";
import { ConfigError, loadConfig, type BridgeConfig } from "./config.js";
import { DingTalkApi } from "./dingtalk/api.js";
import { conversationKind } from "./dingtalk/message.js";
import { startDingTalkStream } from "./dingtalk/stream.js";
import { consoleLogger as log } from "./log.js";
import { SdkRaftGateway } from "./raft/gateway.js";
import { StateStore } from "./state.js";

function loadEnvFile(): void {
  const file = path.resolve(process.env.ENV_FILE ?? ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Discover mode: connect to DingTalk and print the ids needed for the allow lists. Nothing is sent anywhere. */
async function discover(config: BridgeConfig): Promise<() => void> {
  const stream = await startDingTalkStream({
    clientId: config.dingtalk.clientId,
    clientSecret: config.dingtalk.clientSecret,
    log,
    onMessage: async (message) => {
      log.info("discovered", {
        conversationId: message.conversationId,
        kind: conversationKind(message),
        conversationTitle: message.conversationTitle,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        msgtype: message.msgtype,
      });
    },
  });
  log.info("discover mode: @mention the robot in a group or message it directly; ids are printed here");
  return () => stream.stop();
}

async function run(config: BridgeConfig): Promise<() => Promise<void>> {
  const raft = await SdkRaftGateway.create(config.raft);
  const dingtalk = new DingTalkApi({ clientId: config.dingtalk.clientId, clientSecret: config.dingtalk.clientSecret });
  const state = new StateStore(path.join(config.stateDir, "state.json"));
  await state.load();

  const bridge = new Bridge({ config, raft, dingtalk, state, log });
  await bridge.init();
  log.info("raft identity confirmed", { handle: bridge.handle, channel: config.raft.channel, target: config.raft.targetAgent });

  const abort = new AbortController();
  const polling = bridge.runPollLoop(abort.signal);
  const stream = await startDingTalkStream({
    clientId: config.dingtalk.clientId,
    clientSecret: config.dingtalk.clientSecret,
    log,
    onMessage: (message) => bridge.handleDingTalkMessage(message),
  });

  return async () => {
    stream.stop();
    abort.abort();
    await polling;
    await state.save();
  };
}

async function main(): Promise<void> {
  loadEnvFile();
  let config: BridgeConfig;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      log.error(error.message);
      process.exit(2);
    }
    throw error;
  }

  const stop = config.mode === "discover" ? await discover(config) : await run(config);
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("stopping", { signal });
    Promise.resolve(stop())
      .catch((error: unknown) => log.error("shutdown failed", { error: String(error) }))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  log.error("bridge failed to start", { error: String(error) });
  process.exit(1);
});
