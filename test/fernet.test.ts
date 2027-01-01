import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getCrypto } from "../src/crypto.ts";
import { EncryptionError } from "../src/errors.ts";
import { importFernet } from "../src/fernet.ts";

// https://github.com/fernet/spec/tree/20dead475f53f11d20592baf29ad697163afc0cd
function vectors(name: string) {
  return JSON.parse(readFileSync(new URL(`./fixtures/fernet/${name}.json`, import.meta.url), "utf8"));
}

test("Fernet generate.json", async (t) => {
  const [v] = vectors("generate");
  const cipher = await importFernet(v.secret);
  t.mock.method(Date, "now", () => Date.parse(v.now));
  t.mock.method(await getCrypto(), "getRandomValues", () => Uint8Array.from(v.iv));
  assert.equal(await cipher.encrypt(v.src), v.token);
});

test("Fernet verify.json", async () => {
  const [v] = vectors("verify");
  const cipher = await importFernet(v.secret);
  assert.equal(await cipher.decrypt(v.token, { now: Date.parse(v.now) / 1000, ttl: v.ttl_sec }), v.src);
  assert.equal(await cipher.decrypt(v.token), v.src);
});

for (const v of vectors("invalid")) {
  test(`Fernet invalid.json — ${v.desc}`, async () => {
    const cipher = await importFernet(v.secret);
    await assert.rejects(cipher.decrypt(v.token, { now: Date.parse(v.now) / 1000, ttl: v.ttl_sec }), EncryptionError);
  });
}

test("a failed HMAC stops before AES decryption", async (t) => {
  const [v] = vectors("invalid");
  const cipher = await importFernet(v.secret);
  const decrypt = t.mock.method((await getCrypto()).subtle, "decrypt");
  await assert.rejects(cipher.decrypt(v.token), EncryptionError);
  assert.equal(decrypt.mock.callCount(), 0);
});

test("URL-safe tokens round trip without Node Buffer", async () => {
  const [v] = vectors("verify");
  const original = globalThis.Buffer;
  const text = "雪".repeat(12000);
  try {
    Reflect.deleteProperty(globalThis, "Buffer");
    const cipher = await importFernet(v.secret);
    assert.equal(await cipher.decrypt(v.token), v.src);
    assert.equal(await cipher.decrypt(await cipher.encrypt(text)), text);
  } finally {
    globalThis.Buffer = original;
  }
});
