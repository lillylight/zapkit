import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { sql } from "./db";

type KeyName = "wallet-encryption" | "l402-root";
const cache = new Map<KeyName, Promise<Buffer>>();

/** Creates each key once and keeps it in the database, so it survives restarts and is shared by every instance. */
function appKey(name: KeyName): Promise<Buffer> {
  let key = cache.get(name);
  if (!key) {
    key = (async () => {
      await sql("insert into app_keys (name, value) values ($1, $2) on conflict do nothing", [
        name,
        randomBytes(32).toString("hex"),
      ]);
      const [row] = await sql<{ value: string }>("select value from app_keys where name = $1", [name]);
      return Buffer.from(row.value, "hex");
    })();
    cache.set(name, key);
    key.catch(() => cache.delete(name));
  }
  return key;
}

export const l402RootKey = () => appKey("l402-root");

/** The agent id is authenticated too, so an encrypted connection only opens for the agent it was saved for. */
export async function encryptConnection(agentId: string, plaintext: string): Promise<string> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await appKey("wallet-encryption"), iv).setAAD(Buffer.from(agentId));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export async function decryptConnection(agentId: string, encrypted: string): Promise<string> {
  const bytes = Buffer.from(encrypted, "base64");
  const decipher = createDecipheriv("aes-256-gcm", await appKey("wallet-encryption"), bytes.subarray(0, 12))
    .setAAD(Buffer.from(agentId))
    .setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}
