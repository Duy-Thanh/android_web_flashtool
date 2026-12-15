// Factory Reset Protection (FRP) pre-check.
//
// If a phone is wiped while a Google account (and a screen lock) is set up, FRP stays armed
// in its own partition, which a data wipe does not touch. A different OS installed after that
// typically cannot set a PIN, pattern or password ("Screen lock was already changed. Try
// again with the new screen lock"). The only clean way out is to remove the account and the
// screen lock in the current OS before wiping, so check for both over ADB first.

export interface FrpState {
  /** Number of Google accounts, or null if it could not be read. */
  googleAccounts: number | null;
  /** Whether a PIN/pattern/password is set, or null if it could not be read. */
  screenLock: boolean | null;
}

export function parseAccounts(dumpsysAccount: string): number | null {
  if (!/Accounts:/i.test(dumpsysAccount)) return null;
  return (dumpsysAccount.match(/Account \{name=[^}]*type=com\.google\}/g) ?? []).length;
}

export function parseScreenLock(dumpsysLockSettings: string): boolean | null {
  // Android 12+: per-user "CredentialType: PIN|PASSWORD|PATTERN|NONE".
  const types = [...dumpsysLockSettings.matchAll(/CredentialType:\s*(\w+)/g)].map((m) => m[1].toUpperCase());
  if (types.length === 0) return null;
  return types.some((t) => t !== "NONE" && t !== "SWIPE");
}
