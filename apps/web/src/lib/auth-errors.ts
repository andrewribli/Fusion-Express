/**
 * Map Firebase Auth / Firestore errors to short user-facing copy.
 * Never surface raw `Firebase: Error (auth/...)` strings in the UI.
 */

function errorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const obj = err as {
      code?: unknown;
      customData?: { code?: unknown };
      cause?: unknown;
    };
    if (typeof obj.code === "string" && obj.code) {
      return obj.code.toLowerCase();
    }
    if (typeof obj.customData?.code === "string" && obj.customData.code) {
      return obj.customData.code.toLowerCase();
    }
    if (obj.cause) return errorCode(obj.cause);
  }
  const message = err instanceof Error ? err.message : String(err ?? "");
  const match = message.match(/\((auth\/[a-z0-9-]+)\)/i);
  return match?.[1]?.toLowerCase() ?? "";
}

function rawMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

function looksLikeBadCredential(code: string, raw: string): boolean {
  return (
    code === "auth/invalid-credential" ||
    code === "auth/wrong-password" ||
    code === "auth/user-not-found" ||
    code === "auth/invalid-email" ||
    /invalid-credential|wrong-password|user-not-found|invalid.login.credentials|invalid_login_credentials/i.test(
      raw,
    )
  );
}

function looksLikeNetwork(code: string, raw: string): boolean {
  return (
    code === "auth/network-request-failed" ||
    code === "unavailable" ||
    /network-request-failed|failed to fetch|networkerror|offline/i.test(raw)
  );
}

export function friendlyAuthError(
  err: unknown,
  fallback = "Something went wrong. Try again.",
): string {
  const code = errorCode(err);
  const raw = rawMessage(err);

  // Credential mistakes must win over network wording — Firebase sometimes
  // surfaces fetch failures when the real issue is a bad password / missing user.
  if (looksLikeBadCredential(code, raw)) {
    return "Wrong email or password";
  }

  switch (code) {
    case "auth/email-already-in-use":
      return "Account already exists";
    case "auth/weak-password":
      return "Password must be at least 6 characters";
    case "auth/too-many-requests":
      return "Too many attempts. Wait a moment and try again.";
    case "auth/user-disabled":
      return "This account has been disabled.";
    case "auth/operation-not-allowed":
      return "Email sign-in is not enabled. Contact support.";
    default:
      break;
  }

  if (/email-already-in-use|already exists|already in use/i.test(raw)) {
    return "Account already exists";
  }
  if (looksLikeNetwork(code, raw)) {
    return "Can't reach login servers. Check your connection, then try again. If you're online, double-check email and password.";
  }
  if (/Firebase:\s*Error\s*\(auth\//i.test(raw) || /^auth\//i.test(raw)) {
    return fallback;
  }
  if (raw && !/Firebase:/i.test(raw)) return raw;
  return fallback;
}

export function friendlyPlaceOrderError(err: unknown): string {
  const code = errorCode(err);
  const raw = rawMessage(err);

  if (
    code === "permission-denied" ||
    /permission-denied|missing or insufficient permissions/i.test(raw)
  ) {
    return "Could not place your order. Sign in and try again.";
  }
  if (
    code === "failed-precondition" ||
    /requires an index|failed-precondition|The query requires an index/i.test(raw)
  ) {
    return "Orders are temporarily unavailable. Please try again shortly.";
  }
  if (looksLikeNetwork(code, raw)) {
    return "Can't reach the server. Check your connection and try again.";
  }
  if (/Firebase:\s*Error/i.test(raw) || /^[a-z]+\/[a-z0-9-]+$/i.test(raw)) {
    return "Could not place order. Try again.";
  }
  return raw || "Could not place order. Try again.";
}
