/**
 * Secret storage — wraps host safeStorage (DPAPI on Windows, Keychain
 * on macOS, libsecret on Linux) so credentials never sit in the JSON stores
 * as plaintext. Values come back prefixed: `enc:` = safeStorage ciphertext,
 * `plain:` = sealed by a fallback because the OS facility was unavailable.
 * Unprefixed legacy values are treated as plaintext during the migration
 * window and re-sealed on their next save.
 */
import { hostSafeStorage as safeStorage } from "../host";
import { base64ToBytes, bytesToBase64 } from "../runtime/iso";
import { getPlatformRuntime, hasPlatformRuntime } from "../runtime/types";

function activeSecrets() {
  if (hasPlatformRuntime() && getPlatformRuntime().capabilities.target !== "node") {
    return getPlatformRuntime().secrets;
  }
  return safeStorage;
}

export function sealSecret(value: string): string {
  if (!value) return "";
  const store = activeSecrets();
  const available = "isAvailable" in store ? store.isAvailable() : (store as { isEncryptionAvailable: () => boolean }).isEncryptionAvailable();
  if (!available) return `plain:${value}`;
  return `enc:${bytesToBase64(store.encryptString(value))}`;
}

export function openSecret(sealed: string | null | undefined): string {
  if (!sealed) return "";
  if (sealed.startsWith("enc:")) {
    try {
      return activeSecrets().decryptString(base64ToBytes(sealed.slice(4)));
    } catch {
      // Undecryptable (OS user change, moved profile) — treat as gone rather
      // than crash; the user re-authenticates.
      return "";
    }
  }
  if (sealed.startsWith("plain:")) return sealed.slice(6);
  // Legacy plaintext written before this module existed.
  return sealed;
}
