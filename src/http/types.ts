export interface VercelRequestLike {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}
export interface VercelResponseLike {
  status(code: number): VercelResponseLike;
  json(body: unknown): unknown;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}
export type Handler = (req: VercelRequestLike, res: VercelResponseLike) => Promise<unknown>;