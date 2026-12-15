// Push transport abstraction (FCM in production, fake in tests).
// The notification service only knows this contract; the real sender is
// built in firebase/admin.ts from firebase-admin messaging.

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface PushSendResult {
  /** Tokens FCM reported as permanently invalid (safe to delete server-side). */
  invalidTokens: string[];
}

export interface PushSender {
  sendToTopic(topic: string, payload: PushPayload): Promise<void>;
  sendToTokens(tokens: string[], payload: PushPayload): Promise<PushSendResult>;
  subscribeToTopic(tokens: string[], topic: string): Promise<void>;
  unsubscribeFromTopic(tokens: string[], topic: string): Promise<void>;
}

/** Broadcast topic every registered app device subscribes to. */
export const ALL_USERS_TOPIC = "all_users";
