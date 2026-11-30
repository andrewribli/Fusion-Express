import { useEffect, useRef } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import { useAuth } from "./auth";
import { openFromPushData } from "./linking";
import {
  dismissPendingOrderNotification,
  registerForPushNotifications,
  subscribeRunnerOrderAlerts,
} from "./notifications";

/** Registers push on launch (when signed in) and buzzes runners on new pending orders. */
export function NotificationBootstrap() {
  const { user, profile, loading } = useAuth();
  const lastUid = useRef<string | null>(null);

  useEffect(() => {
    if (loading) return;
    if (!user?.uid) {
      lastUid.current = null;
      return;
    }
    if (lastUid.current === user.uid) return;
    lastUid.current = user.uid;
    void registerForPushNotifications(user.uid);
  }, [user?.uid, loading]);

  useEffect(() => {
    const notifsOn = profile?.notificationsEnabled !== false;
    const isRunner = Boolean(user && profile?.isRunner && notifsOn);
    return subscribeRunnerOrderAlerts(
      isRunner,
      user?.uid,
      user?.email ?? profile?.email,
    );
  }, [
    user,
    user?.uid,
    user?.email,
    profile?.isRunner,
    profile?.email,
    profile?.notificationsEnabled,
  ]);

  useEffect(() => {
    const sub = Notifications.addNotificationReceivedListener((notification) => {
      const data = notification.request.content.data as {
        type?: string;
        orderId?: string;
      };
      if (
        (data.type === "order_taken" || data.type === "order_cancelled") &&
        data.orderId
      ) {
        void dismissPendingOrderNotification(data.orderId);
      }
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    let alive = true;
    async function handle(response: Notifications.NotificationResponse | null) {
      if (!response || !alive) return;
      const id = response.notification.request.identifier;
      const seen = await AsyncStorage.getItem("gracerun.push.handled");
      if (seen === id) return;
      await AsyncStorage.setItem("gracerun.push.handled", id);
      const data = response.notification.request.content.data as {
        type?: string;
        orderId?: string;
        userId?: string;
      };
      if (
        (data.type === "order_taken" || data.type === "order_cancelled") &&
        data.orderId
      ) {
        void dismissPendingOrderNotification(data.orderId);
        return;
      }
      openFromPushData(data);
    }
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      void handle(response);
    });
    void Notifications.getLastNotificationResponseAsync().then((response) =>
      handle(response),
    );
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  return null;
}
