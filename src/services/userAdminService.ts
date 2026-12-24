// Account management from the console. The only thing here that cannot live in
// Firestore is the Firebase Auth user itself, so it sits behind a small
// interface that the Firebase adapter implements and the tests can fake.

export interface AuthUserSummary {
  uid: string;
  email?: string;
  phone?: string;
  displayName?: string;
  anonymous: boolean;
  providers: string[];
  disabled: boolean;
  createdAt?: string;
  lastSignInAt?: string;
}

export interface UserAdmin {
  list(opts?: { pageToken?: string; maxResults?: number }): Promise<{
    users: AuthUserSummary[];
    nextPageToken?: string;
  }>;
  delete(uid: string): Promise<void>;
  /** One account, or null when it no longer exists. */
  get?(uid: string): Promise<AuthUserSummary | null>;
  /** Firebase Auth's own disable flag (blocks new sign-ins/refreshes). */
  setDisabled?(uid: string, disabled: boolean): Promise<void>;
}
