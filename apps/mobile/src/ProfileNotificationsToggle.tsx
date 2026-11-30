import { useEffect, useState } from "react";
import { Switch, Text, View } from "react-native";
import { doc, serverTimestamp, setDoc } from "firebase/firestore";
import { collectionName } from "@fusion-express/shared/app-env";
import { getDb, isFirebaseConfigured } from "@fusion-express/shared/firebase";
import type { MobileUserProfile } from "./auth";

/**
 * Profile opt-out for Expo push + order/status emails (and runner new-order buzz).
 * Stored on `/users/{uid}` as `notificationsEnabled` (default true when unset).
 */
export function ProfileNotificationsToggle({
  profile,
  onUpdated,
}: {
  profile: MobileUserProfile;
  onUpdated: () => Promise<void> | void;
}) {
  const [enabled, setEnabled] = useState(profile.notificationsEnabled !== false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setEnabled(profile.notificationsEnabled !== false);
  }, [profile.notificationsEnabled]);

  async function persist(next: boolean) {
    if (!isFirebaseConfigured()) {
      setError("Firebase is not configured on this build.");
      return;
    }
    setBusy(true);
    setError("");
    setEnabled(next);
    try {
      await setDoc(
        doc(getDb(), collectionName("users"), profile.uid),
        {
          notificationsEnabled: next,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      await onUpdated();
    } catch (err) {
      setEnabled(profile.notificationsEnabled !== false);
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <View className="mt-4">
      <Text className="text-sm font-semibold text-gray-900">
        Disable notifications
      </Text>
      <Text className="mt-0.5 text-xs text-gray-500">
        When off, GraceRun skips push alerts and order/status emails for this
        account — including runner new-order buzzes.
      </Text>
      <View className="mt-3 flex-row items-start justify-between gap-3">
        <Text className="flex-1 text-sm font-medium text-gray-800">
          Notifications enabled
        </Text>
        <Switch
          value={enabled}
          disabled={busy}
          onValueChange={(next) => {
            void persist(next);
          }}
        />
      </View>
      {error ? <Text className="mt-2 text-sm text-red-700">{error}</Text> : null}
    </View>
  );
}
