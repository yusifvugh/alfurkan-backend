import type { AppConfig } from "../config/env.js";
import { internal } from "../lib/errors.js";

// Recipient email + one-time action link. The link is a bearer secret: it must
// never be persisted to Firestore or written to logs. Only the provider adapter
// receives it, and only at send time.
export interface EmailRequest {
  to: string;
  subject: string;
  actionUrl: string;
}

export interface EmailResult {
  providerMessageId: string;
}

export interface EmailProvider {
  readonly name: "noop" | "resend";
  /// هل هذا المحوّل يسلّم البريد فعلًا؟ (noop لا يسلّم شيئًا)
  readonly delivers: boolean;
  send(req: EmailRequest): Promise<EmailResult>;
}

// No-op provider: never performs network I/O and never logs recipient/link.
// Used by default and in tests so no real invitation email is ever sent.
class NoopEmailProvider implements EmailProvider {
  readonly name = "noop" as const;
  readonly delivers = false;
  async send(): Promise<EmailResult> {
    return { providerMessageId: "noop" };
  }
}

// Resend adapter. Only constructed when RESEND_API_KEY is configured.
class ResendEmailProvider implements EmailProvider {
  readonly name = "resend" as const;
  readonly delivers = true;
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}
  async send(req: EmailRequest): Promise<EmailResult> {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      // Bound the wait so a hung provider cannot stall the cron function
      // until the host kills it (30s). Same pattern as telegramService.
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: this.from,
        to: [req.to],
        subject: req.subject,
        html: `<p>دعوة للانضمام إلى لوحة إدارة الفرقان</p><p><a href="${req.actionUrl}">قبول الدعوة</a></p>`,
      }),
    });
    if (!res.ok) {
      // Do not log the body (may echo recipient/link). Surface a safe error.
      throw internal(`Email provider responded ${res.status}`);
    }
    const data = (await res.json()) as { id?: string };
    return { providerMessageId: data.id ?? "resend" };
  }
}

export function makeEmailProvider(config: AppConfig): EmailProvider {
  if (config.EMAIL_PROVIDER === "resend") {
    if (!config.RESEND_API_KEY) throw internal("RESEND_API_KEY missing");
    return new ResendEmailProvider(config.RESEND_API_KEY, config.RESEND_FROM_EMAIL ?? "no-reply@alfurkan.app");
  }
  return new NoopEmailProvider();
}