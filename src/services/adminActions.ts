// External privileged Firebase Auth actions that must run OUTSIDE the request
// transaction (network side effects). Invoked by the admin_action_outbox
// dispatcher and the email_outbox dispatcher, never inside a Firestore txn.

export interface GenerateEmailLinkOptions {
  url: string;
  handleCodeInApp: boolean;
  linkDomain?: string;
}

export interface AdminActions {
  // Revokes all refresh tokens for a UID (session revocation).
  revokeRefreshTokens(uid: string): Promise<void>;
  // Generates a Hosting-based email action link (no Dynamic Links).
  generateEmailActionLink(email: string, opts: GenerateEmailLinkOptions): Promise<string>;
}