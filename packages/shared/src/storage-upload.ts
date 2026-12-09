/**
 * Shared Storage upload helpers.
 *
 * Path contracts (must stay in sync with storage.rules):
 * - chats/{orderId}/{file}                    order chat (current client)
 * - chats/{orderId}/{uploadId}/{file}         order chat (legacy / alternate)
 * - adminChats/{userId}/{uploadId}/{file}     support / admin↔user photos
 * - receipts|delivery-proofs|bank-statements/{orderId}/{file}
 * - runner-payout-proofs/{orderId}/{file}
 * - payment-submissions/{userId}/{orderId}/{file}
 * - avatars/{userId}/{file}
 * Staging: same paths under test/.
 */

/** Prefer a valid explicit MIME, then the Blob/File type, then image/jpeg. */
export function resolveImageContentType(
  file: { type?: string } | null | undefined,
  explicit?: string | null,
): string {
  const candidates = [explicit, file?.type];
  for (const candidate of candidates) {
    const raw = String(candidate || "")
      .trim()
      .toLowerCase();
    if (raw.startsWith("image/") || raw.startsWith("video/")) return raw;
    if (raw === "application/pdf") return raw;
  }
  return "image/jpeg";
}

/** Storage object path for support / admin↔user chat media. */
export function adminChatMediaStoragePath(
  userId: string,
  fileName: string,
  at = Date.now(),
): string {
  const safe =
    String(fileName || "support.jpg").replace(/[^\w.-]+/g, "_") || "support.jpg";
  return `adminChats/${userId}/${at}/${safe}`;
}

/** Map Firebase Storage errors to short, user-facing copy. */
export function describeStorageError(err: unknown, fallback: string): string {
  if (!err || typeof err !== "object") return fallback;
  const code =
    "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const message =
    "message" in err && typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : "";
  if (
    code === "storage/unauthorized" ||
    /storage\/unauthorized|does not have permission/i.test(message)
  ) {
    return "Photo upload was blocked (permission). Try again, or send a text message instead.";
  }
  if (
    code === "storage/canceled" ||
    /canceled|cancelled/i.test(message)
  ) {
    return "Photo upload canceled.";
  }
  if (
    code === "storage/retry-limit-exceeded" ||
    /network|offline|Failed to fetch/i.test(message)
  ) {
    return "Network error uploading photo. Check connection and try again.";
  }
  if (message && message.length < 160) return message;
  return fallback;
}
