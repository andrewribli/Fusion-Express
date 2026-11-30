"use client";

import { useEffect, useState } from "react";
import { useUser } from "@/context/UserContext";
import { updateUserProfileDoc } from "@/lib/users";

/**
 * Profile opt-out for Expo push + order/status emails.
 * Stored on `/users/{uid}` as `notificationsEnabled` (default true).
 */
export function ProfileNotificationsToggle() {
  const { user, updateProfile } = useUser();
  const [enabled, setEnabled] = useState(user?.notificationsEnabled !== false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setEnabled(user?.notificationsEnabled !== false);
  }, [user?.notificationsEnabled]);

  async function persist(next: boolean) {
    if (!user?.uid) return;
    setBusy(true);
    setError("");
    setEnabled(next);
    try {
      await updateUserProfileDoc(user.uid, { notificationsEnabled: next });
      updateProfile({ ...user, notificationsEnabled: next });
    } catch (err) {
      setEnabled(user.notificationsEnabled !== false);
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  if (!user?.uid) return null;

  return (
    <div className="mt-4 border-t border-gray-100 pt-4">
      <p className="text-sm font-semibold text-gray-900">Disable notifications</p>
      <p className="mt-0.5 text-xs text-gray-500">
        When off, GraceRun skips push alerts and order/status emails for this
        account — including runner new-order buzzes.
      </p>
      <label className="mt-3 flex items-center justify-between gap-3 text-sm text-gray-800">
        <span>Notifications enabled</span>
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy}
          onChange={(e) => void persist(e.target.checked)}
          className="h-4 w-4 accent-[#ED1C24]"
        />
      </label>
      {error ? <p className="mt-2 text-sm text-[#ED1C24]">{error}</p> : null}
    </div>
  );
}
