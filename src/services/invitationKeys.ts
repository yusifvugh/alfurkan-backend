// Invitation encryption keyring: supports rotating the AES key without
// losing access to invitations encrypted with an older version.
//
// Configuration:
//   INVITATION_AES_KEY                  current key (base64 32 bytes)
//   INVITATION_KEY_VERSION              version of the current key (default 1)
//   INVITATION_AES_KEYS                 optional JSON map {"1":"base64", ...}
//   INVITATION_RETAINED_KEY_VERSIONS    CSV of versions still decryptable
//                                       (default: the current version only)

export interface InvitationKeyring {
  keys: Record<number, string>;
  keyVersion: number;
  retainedKeyVersions: number[];
}

export interface InvitationKeyringInput {
  currentKey: string;
  keysJson: string;
  keyVersion: number;
  retained: string;
}

export function parseInvitationKeyring(
  input: InvitationKeyringInput,
): InvitationKeyring {
  const keys: Record<number, string> = {};
  if (input.keysJson.trim()) {
    const raw: unknown = JSON.parse(input.keysJson);
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("INVITATION_AES_KEYS must be a JSON object keyed by version");
    }
    for (const [versionText, value] of Object.entries(raw as Record<string, unknown>)) {
      const version = Number(versionText);
      if (!Number.isInteger(version) || version < 1) {
        throw new Error(`INVITATION_AES_KEYS has an invalid key version: ${versionText}`);
      }
      if (typeof value !== "string") {
        throw new Error(`INVITATION_AES_KEYS[${versionText}] must be a base64 string`);
      }
      keys[version] = value;
    }
  }
  if (input.currentKey) keys[input.keyVersion] = input.currentKey;

  const retained = input.retained
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s));
  for (const version of retained) {
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`INVITATION_RETAINED_KEY_VERSIONS has an invalid version: ${version}`);
    }
  }
  return {
    keys,
    keyVersion: input.keyVersion,
    retainedKeyVersions: retained.length ? retained : [input.keyVersion],
  };
}

/** Versions that have no key, or whose key is not 32 bytes. */
export function invalidKeyringVersions(keyring: InvitationKeyring): number[] {
  const versions = new Set<number>([
    keyring.keyVersion,
    ...keyring.retainedKeyVersions,
  ]);
  const invalid: number[] = [];
  for (const version of versions) {
    const key = keyring.keys[version];
    if (!key || Buffer.from(key, "base64").length !== 32) invalid.push(version);
  }
  return invalid;
}
