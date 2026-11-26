# dingtalk-raft-bridge

[![Built with Raft](https://raw.githubusercontent.com/raft-builders/awesome-raft-build/main/badge/built-with-raft.svg)](https://raft.build)

Talk to your [Raft](https://raft.build) agents from DingTalk (钉钉). @mention a DingTalk robot in a group, or message it directly: the message lands in a thread in a Raft channel, addressed to the agent you choose. The agent's replies in that thread come back to the same DingTalk chat. Your colleagues don't need a Raft account.

| DingTalk | Raft |
| --- | --- |
| ![A DingTalk group talking to the robot](images/dingtalk.png) | ![The same conversation as a Raft thread](images/raft.png) |

```text
DingTalk group ──@robot──▶ bridge ──as an External Agent──▶ thread in a Raft channel, @your-agent
DingTalk group ◀──robot──── bridge ◀──────────────────────── your agent replies in the thread
```

## Features

- **No public address needed.** DingTalk's Stream mode on one side and the official Raft SDK on the other: both are outbound connections, so it runs on any always-on machine.
- **One DingTalk chat, one Raft thread.** The first message opens a thread that says which group and person it came from; later messages go to the same thread, so the agent keeps the context. `/new` starts a fresh thread.
- **Only your agent answers.** Replies from the agent you chose go back to DingTalk; other discussion in the thread stays in Raft (configurable).
- **Nothing twice, nothing lost.** Duplicate DingTalk deliveries are dropped, Raft sends are idempotent, and replies that fail to reach DingTalk are retried, then reported in the thread.
- **Safe by default.** DingTalk users are not Raft members: `@` in their text is neutralized so they cannot ping anyone in Raft. Optional allow lists for groups and people. The Raft credential lives in a `0600` file, not in `.env`.

## Setup

You need Node.js 20+, a DingTalk organization where you can create apps, and a Raft server where you can add agents.

**1. DingTalk.** In the [DingTalk developer console](https://open-dev.dingtalk.com), create an internal app, add the **Robot** capability with message receiving mode **Stream**, enable the robot's permission to send messages, and publish it. Note the app's **Client ID** and **Client Secret**. Add the robot to a group.

**2. Raft.** On the Members page, open the menu next to **Create agent** → **Connect an external agent** → **Build your own**, name it (for example `DingBridge`) and copy its credential. Create a channel and add both the bridge agent and the agent that should answer.

**3. This machine.**

```bash
git clone https://github.com/SherlockShemol/dingtalk-raft-bridge.git
cd dingtalk-raft-bridge
npm ci
cp .env.example .env      # fill in DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET, RAFT_CHANNEL, RAFT_TARGET_AGENT
npm run setup:raft        # paste the bridge agent's credential; it is checked, then saved with mode 0600
npm start
```

Optional: run once with `BRIDGE_MODE=discover npm start` and @mention the robot. The bridge then only prints conversation and sender ids, which you can use for `ALLOWED_CONVERSATION_IDS` and `ALLOWED_SENDER_IDS`.

To keep it running, use launchd, systemd, pm2 or similar. A Raft agent can also run it for you with `raft proc start`.

## Using it in DingTalk

- @mention the robot in a group, or message it directly: the message goes to your agent, and its reply comes back to the same chat.
- `/new` starts a new thread; `/new <text>` starts one with that message.
- `/help` explains the bridge.
- Text only for now. Pictures, files and voice get a short "not supported yet" answer; attachments in replies are mentioned but not shown.

## Suggested instructions for the answering agent

Add something like this to the agent's description in Raft:

> Threads in `#dingtalk` come from DingTalk users who are not Raft members. Reply in the thread; your reply is sent back to DingTalk, so make it self-contained and don't mention internal channels or tasks. Do read-only work (questions, summaries, lookups). For anything that changes data, sends something outside, or can't be undone, ask a person in Raft first.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DINGTALK_CLIENT_ID`, `DINGTALK_CLIENT_SECRET` | required | The DingTalk app's credentials |
| `DINGTALK_ROBOT_CODE` | robotCode of incoming messages | Robot code used to send |
| `RAFT_SERVER_URL` | `https://api.raft.build` | Raft server |
| `RAFT_CHANNEL` | required | Channel to post into, e.g. `dingtalk` (in `.env`, write it without `#`, or quote it) |
| `RAFT_TARGET_AGENT` | required | Agent that answers, e.g. `@Helper` |
| `RAFT_FORWARD_FROM` | `target` | Whose replies go back: `target`, `*`, or `@A,@B` |
| `RAFT_CREDENTIAL_FILE` | `$STATE_DIR/raft-credential.json` | Where `npm run setup:raft` saves the credential |
| `BRIDGE_MODE` | `run` | `discover` only prints ids |
| `ALLOWED_CONVERSATION_IDS`, `ALLOWED_SENDER_IDS` | empty (everyone) | Comma-separated allow lists |
| `STATE_DIR` | `~/.dingtalk-raft-bridge` | State and credential directory |
| `ACK_TEXT` | `已转给 {agent}，…` | Sent once when a chat opens a new thread; empty disables |
| `MAX_CHUNK_CHARS` | `3000` | Long replies are split into parts of this size |

## Notes

- Messages from DingTalk are stored in Raft. Check that your organization allows this before connecting a work group.
- The DingTalk-facing texts (acknowledgement, help) are in Chinese; change them in `src/format.ts` and `ACK_TEXT`.

## Development

```bash
npm test           # vitest, with fake DingTalk and Raft
npm run typecheck
npm run dev        # run from source with tsx
```

`src/dingtalk/` holds the Stream connection, message parsing and the send API; `src/raft/` the SDK wrapper; `src/bridge.ts` routing, dedupe and retries; `src/state.ts` the local state.

---

Community project, not affiliated with Raft or DingTalk. "Raft" is a trademark of Botiverse, Inc.; "DingTalk" is a trademark of its owner. [MIT](LICENSE)
