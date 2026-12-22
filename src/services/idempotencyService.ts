import { createHash } from "node:crypto";

export function hashRequest(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function idemPath(key: string): string {
  return `idempotency/${key}`;
}
