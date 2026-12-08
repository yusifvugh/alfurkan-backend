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