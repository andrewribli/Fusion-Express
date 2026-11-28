import { getAuthClient, isFirebaseConfigured } from "@/lib/firebase";

/** Bearer token headers for /api/payments/* routes. */
export async function paymentAuthHeaders(): Promise<HeadersInit> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (!isFirebaseConfigured()) return headers;
  const current = getAuthClient().currentUser;
  if (!current) return headers;
  try {
    headers.Authorization = `Bearer ${await current.getIdToken()}`;
  } catch {
    /* ignore */
  }
  return headers;
}
