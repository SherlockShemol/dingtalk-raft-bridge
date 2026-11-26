/**
 * Save the bridge's Raft credential once, so it never has to sit in .env:
 *
 *   npm run setup:raft            # paste the sk_agent_* credential at the prompt (not echoed)
 *   cat token.txt | npm run setup:raft
 *
 * The credential is checked against Raft first, then stored with mode 0600 at RAFT_CREDENTIAL_FILE
 * (default: ~/.dingtalk-raft-bridge/raft-credential.json). Only the agent's identity is printed.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { bootstrapRaftCredential, createFileCredentialStore } from "@botiverse/raft-sdk";

function expandHome(value: string): string {
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  process.stdout.write(prompt);
  const rl = createInterface({ input: process.stdin, terminal: true });
  // Hide what is typed.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
  const answer = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return answer.trim();
}

async function main(): Promise<void> {
  const envFile = path.resolve(process.env.ENV_FILE ?? ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const serverUrl = process.env.RAFT_SERVER_URL?.trim() || "https://api.raft.build";
  const stateDir = path.resolve(expandHome(process.env.STATE_DIR?.trim() || "~/.dingtalk-raft-bridge"));
  const file = path.resolve(expandHome(process.env.RAFT_CREDENTIAL_FILE?.trim() || path.join(stateDir, "raft-credential.json")));

  const credential = await readSecret("Paste the bridge agent's Raft credential (sk_agent_…): ");
  if (!credential.startsWith("sk_agent_")) {
    console.error("That does not look like an External Agent credential (it should start with sk_agent_).");
    process.exit(2);
  }
  const identity = await bootstrapRaftCredential({ serverUrl, credential, store: createFileCredentialStore(file) });
  console.log(`Saved. This bridge acts as @${identity.agentName} on ${identity.serverUrl}.`);
  console.log(`Credential file: ${file}`);
  console.log(`Scopes: ${identity.scopes.join(", ")}`);
}

main().catch((error: unknown) => {
  const text = String(error instanceof Error ? error.message : error).replace(/sk_agent_[A-Za-z0-9_-]+/g, "[redacted]");
  console.error(`Setup failed: ${text}`);
  process.exit(1);
});
