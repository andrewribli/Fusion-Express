/**
 * TestFlight / sandbox order recipients.
 *
 * TF clients stamp `isTest: true` on orders; the server only emails/pushes
 * these accounts (auth emails stay unrestricted).
 */

export const SANDBOX_TESTER_EMAILS = [
  "andrew.ribli@gmail.com",
  "1155233599@link.cuhk.edu.hk",
] as const;

/** Optional known Firebase UIDs for Andrew Ribli accounts. */
export const SANDBOX_TESTER_UIDS = [
  // Filled when discovered; email match is the primary gate.
] as const;

function normalizeSandboxEmail(email?: string | null): string {
  return String(email ?? "")
    .trim()
    .toLowerCase();
}

/** True for andrew.ribli@…, the CUHK link mail, or any other *andrew*ribli* local-part. */
export function isSandboxTesterEmail(email?: string | null): boolean {
  const e = normalizeSandboxEmail(email);
  if (!e.includes("@")) return false;
  if ((SANDBOX_TESTER_EMAILS as readonly string[]).includes(e)) return true;
  const local = e.split("@")[0] ?? "";
  return local.includes("andrew") && local.includes("ribli");
}

export function isSandboxTesterUid(uid?: string | null): boolean {
  const id = String(uid ?? "").trim();
  if (!id) return false;
  return (SANDBOX_TESTER_UIDS as readonly string[]).includes(id);
}

export function isSandboxTester(opts: {
  email?: string | null;
  uid?: string | null;
}): boolean {
  return isSandboxTesterEmail(opts.email) || isSandboxTesterUid(opts.uid);
}
