import { EncryptionError } from "./errors";
import type { Fernet } from "./fernet";

export function fieldEncryption(key?: string): Fernet["transform"] {
  const node = globalThis.process;
  const secret = key ?? (node?.versions?.node ? node.env?.ENCRYPTION_KEY : undefined);
  if (!secret) throw new EncryptionError("Encrypted fields require encryptionKey or ENCRYPTION_KEY.");
  // A padded 32-byte key ends with two zero pad bits in the last digit, then "=".
  if (typeof secret !== "string" || !/^[\w-]{42}[AEIMQUYcgkosw048]=$/.test(secret)) {
    throw new EncryptionError("Expected a Fernet key (32 bytes in URL-safe base64).");
  }

  let cipher: Promise<Fernet> | undefined;
  return async (rows, columns, mode) => {
    cipher ??= import("./fernet").then((m) => m.importFernet(secret)).catch(() => {
      throw new EncryptionError("Cannot initialize field encryption. Check Web Crypto support.");
    });
    return (await cipher).transform(rows, columns, mode);
  };
}
