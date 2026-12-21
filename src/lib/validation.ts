import { z } from "zod";
import { badRequest } from "./errors.js";

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw badRequest("Validation failed", r.error.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    })));
  }
  return r.data;
}

export const nonEmpty = (max: number) => z.string().trim().min(1).max(max);
export const optionalNonEmpty = (max: number) => z.string().trim().max(max).optional();

// Opaque server ids (UUIDs) that end up in Firestore document paths. The
// charset is exactly what Firestore document ids allow for our ids: no '/'
// (which would create nested segments), no '.'/'..'.
export const safeId = (max = 128) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/, "invalid id characters");