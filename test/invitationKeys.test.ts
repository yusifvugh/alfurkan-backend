import { describe, expect, it } from "vitest";
import { decrypt, encrypt } from "../src/lib/crypto.js";
import {
  invalidKeyringVersions,
  parseInvitationKeyring,
} from "../src/services/invitationKeys.js";

const k1 = Buffer.alloc(32, 1).toString("base64");
const k2 = Buffer.alloc(32, 2).toString("base64");

describe("invitation keyring", () => {
  it("merges the current key with retained versions", () => {
    const ring = parseInvitationKeyring({
      currentKey: k2,
      keysJson: JSON.stringify({ 1: k1 }),
      keyVersion: 2,
      retained: "1,2",
    });
    expect(ring.keys).toEqual({ 1: k1, 2: k2 });
    expect(ring.retainedKeyVersions).toEqual([1, 2]);
    expect(invalidKeyringVersions(ring)).toEqual([]);
  });

  it("defaults retained versions to the current one", () => {
    const ring = parseInvitationKeyring({
      currentKey: k2,
      keysJson: "",
      keyVersion: 2,
      retained: "",
    });
    expect(ring.retainedKeyVersions).toEqual([2]);
  });

  it("decrypts an envelope written with an older version", () => {
    const envelope = encrypt("admin@example.com", k1, 1);
    const ring = parseInvitationKeyring({
      currentKey: k2,
      keysJson: JSON.stringify({ 1: k1 }),
      keyVersion: 2,
      retained: "1,2",
    });
    expect(decrypt(envelope, ring.keys[envelope.keyVersion]!)).toBe(
      "admin@example.com",
    );
  });

  it("reports missing or malformed keys", () => {
    const ring = parseInvitationKeyring({
      currentKey: "",
      keysJson: JSON.stringify({ 1: "not-a-32-byte-key" }),
      keyVersion: 2,
      retained: "1,2",
    });
    expect(invalidKeyringVersions(ring).sort()).toEqual([1, 2]);
  });

  it("rejects malformed JSON or versions", () => {
    expect(() =>
      parseInvitationKeyring({
        currentKey: k1,
        keysJson: "[]",
        keyVersion: 1,
        retained: "",
      }),
    ).toThrow(/JSON object/);
    expect(() =>
      parseInvitationKeyring({
        currentKey: k1,
        keysJson: "",
        keyVersion: 1,
        retained: "zero",
      }),
    ).toThrow(/invalid version/);
  });
});
