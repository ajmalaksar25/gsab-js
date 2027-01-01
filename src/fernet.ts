import { base64ToBytes, bytesToBase64Url, getCrypto } from "./crypto";
import { EncryptionError } from "./errors";
import { WRITE_CHUNK_SIZE } from "./rows";

const HEADER = 1 + 8 + 16;
const MAC = 32;
const DECRYPT_ERROR = "Cannot decrypt cell. Check the encryption key and cell contents.";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function decode(text: string) {
  return base64ToBytes(text.replace(/-/g, "+").replace(/_/g, "/"));
}

export interface Fernet {
  encrypt(text: string): Promise<string>;
  decrypt(text: unknown, age?: { now: number; ttl: number }): Promise<string>;
  transform<K extends string | number>(rows: Record<K, unknown>[], columns: K[], mode: "encrypt" | "decrypt"): Promise<void>;
}

export async function importFernet(key: string): Promise<Fernet> {
  const crypto = await getCrypto();
  const { subtle } = crypto;
  const bytes = decode(key);
  const [signing, encryption] = await Promise.all([
    subtle.importKey("raw", bytes.subarray(0, 16), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]),
    subtle.importKey("raw", bytes.subarray(16), "AES-CBC", false, ["encrypt", "decrypt"]),
  ]);

  async function encrypt(text: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const ciphertext = await subtle.encrypt({ name: "AES-CBC", iv }, encryption, encoder.encode(text));
    const token = new Uint8Array(HEADER + ciphertext.byteLength + MAC);
    token[0] = 0x80;
    new DataView(token.buffer).setBigUint64(1, BigInt(now));
    token.set(iv, 9);
    token.set(new Uint8Array(ciphertext), HEADER);
    token.set(new Uint8Array(await subtle.sign("HMAC", signing, token.subarray(0, -MAC))), token.length - MAC);
    const encoded = bytesToBase64Url(token);
    return encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=");
  }

  async function decrypt(text: unknown, age?: { now: number; ttl: number }): Promise<string> {
    try {
      if (typeof text !== "string" || text.length % 4 || !/^[\w-]+={0,2}$/.test(text)) throw new Error();
      const token = decode(text);
      if (token[0] !== 0x80 || token.length < HEADER + 16 + MAC || (token.length - HEADER - MAC) % 16) throw new Error();
      if (age) {
        const timestamp = Number(new DataView(token.buffer).getBigUint64(1));
        if (timestamp + age.ttl < age.now || timestamp > age.now + 60) throw new Error();
      }
      const valid = await subtle.verify("HMAC", signing, token.subarray(-MAC), token.subarray(0, -MAC));
      if (!valid) throw new Error();
      const iv = token.subarray(9, HEADER);
      return decoder.decode(await subtle.decrypt({ name: "AES-CBC", iv }, encryption, token.subarray(HEADER, -MAC)));
    } catch {
      throw new EncryptionError(DECRYPT_ERROR);
    }
  }

  async function transform<K extends string | number>(
    rows: Record<K, unknown>[], columns: K[], mode: "encrypt" | "decrypt",
  ): Promise<void> {
    const writing = mode === "encrypt";
    const pending: Promise<void>[] = [];
    async function convert(row: Record<K, unknown>, column: K, value: unknown): Promise<void> {
      row[column] = writing ? await encrypt(JSON.stringify(value)) : JSON.parse(await decrypt(value));
    }
    try {
      for (const row of rows) {
        for (const column of columns) {
          const value = row[column];
          if (value == null) continue;
          if (value === "") {
            if (!writing) row[column] = null;
            continue;
          }
          pending.push(convert(row, column, value));
          if (pending.length === WRITE_CHUNK_SIZE) {
            await Promise.all(pending);
            pending.length = 0;
          }
        }
      }
      await Promise.all(pending);
    } catch {
      throw new EncryptionError(writing ? "Cannot encrypt cell." : DECRYPT_ERROR);
    }
  }

  return { encrypt, decrypt, transform };
}
