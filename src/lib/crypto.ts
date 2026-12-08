import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

export function hmac(pepper: string, keyVersion: number, value: string): string {
  return createHmac("sha256", `${pepper}:${keyVersion}`).update(value).digest("hex");
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface EncEnvelope {
  ciphertext: string;
  nonce: string;
  tag: string;
  keyVersion: number;
}

export function encrypt(plain: string, keyB64: string, keyVersion: number): EncEnvelope {
  const key = Buffer.from(keyB64, "base64");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return {
    ciphertext: enc.toString("base64"),
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    keyVersion,
  };
}

export function decrypt(env: EncEnvelope, keyB64: string): string {
  const key = Buffer.from(keyB64, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.nonce, "base64"));
  decipher.setAuthTag(Buffer.from(env.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(env.ciphertext, "base64")), decipher.final()]).toString("utf8");
}