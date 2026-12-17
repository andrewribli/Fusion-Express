import { useCallback, useEffect, useState } from "react";
import {
  useNavigation,
  type CompositeNavigationProp,
} from "@react-navigation/native";
import type { BottomTabNavigationProp } from "@react-navigation/bottom-tabs";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  cancelAbandonedUnpaidCheckouts,
  fetchOrdersByCustomer,
  needsCheckoutPayment,
  needsPaymentCaptureConfirm,
  ORDER_STATUS_LABELS,
} from "@fusion-express/shared";
import type { Order } from "@fusion-express/shared/types";
import { useAuth } from "../../src/auth";
import type { RootStackParamList, TabsParamList } from "../../src/navigation";
import {
  Card,
  EmptyState,
  LoadingBlock,
  Page,
  PrimaryButton,
  ScreenHeader,
} from "../../src/ui";

type OrdersNav = CompositeNavigationProp<
  BottomTabNavigationProp<TabsParamList, "Orders">,
  NativeStackNavigationProp<RootStackParamList>
>;

function statusTone(
  status: Order["status"],
  opts?: { paymentReceived?: boolean },
): string {
  // Pay-before: paid without capture is not settled — keep amber.
  if (status === "paid" && opts?.paymentReceived !== true) {
    return "text-amber-600";
  }
  if (status === "delivered" || status === "completed" || status === "paid") {
    return "text-emerald-700";
  }
  if (status === "pending") return "text-amber-600";
  return "text-fusion";
}

export default function OrdersScreen() {
  const navigation = useNavigation<OrdersNav>();
  const { user, loading: authLoading } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!user) {
      setOrders([]);
      return;
    }
    setLoading(true);
    setError("");
    try {
      await cancelAbandonedUnpaidCheckouts(user.uid);
      setOrders(await fetchOrdersByCustomer(user.uid));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load orders");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  if (authLoading) {
    return (
      <Page>
        <ScreenHeader title="Your orders" />
        <LoadingBlock />
      </Page>
    );
  }

  if (!user) {
    return (
      <Page>
        <ScreenHeader title="Your orders" />
        <EmptyState
          title="Sign in to see your orders"
          body="Open the Profile tab with your university email. Orders are tied to your signed-in account."
          actionLabel="Go to Profile"
          onAction={() => navigation.navigate("Profile")}
        />
      </Page>
    );
  }

  return (
    <Page>
      <ScreenHeader
        title="Your orders"
        right={
          <Pressable onPress={() => void load()}>
            <Text className="text-sm font-semibold text-fusion">Refresh</Text>
          </Pressable>
        }
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 py-4 pb-10"
      >
        {error ? (
          <Card className="mb-3 border-red-100 bg-red-50">
            <Text className="text-sm text-red-700">{error}</Text>
            <PrimaryButton
              label="Retry"
              className="mt-3"
              onPress={() => void load()}
            />
          </Card>
        ) : null}

        {loading ? (
          <LoadingBlock label="Loading orders…" />
        ) : orders.length === 0 ? (
          <EmptyState
            title="No orders yet"
            body="Browse the shop and place your first delivery to your hall lobby."
            actionLabel="Shop now"
            onAction={() => navigation.navigate("Shop")}
          />
        ) : (
          orders.map((order) => {
            const needsCheckout = needsCheckoutPayment(order);
            const needsCapture = needsPaymentCaptureConfirm(order);
            const needsPayAction = needsCheckout || needsCapture;
            return (
            <Pressable
              key={order.id}
              className="mb-3"
              onPress={() =>
                navigation.navigate("Track", {
                  orderId: order.id,
                  ...(needsPayAction ? { pay: true } : {}),
                })
              }
            >
              <Card
                className={
                  needsPayAction ? "border-[#ED1C24]/40 bg-red-50" : undefined
                }
              >
                <View className="flex-row items-start justify-between gap-3">
                  <View className="flex-1">
                    <Text className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                      Order
                    </Text>
                    <Text className="mt-0.5 font-bold text-gray-900">
                      {order.id}
                    </Text>
                  </View>
                  <Text
                    className={`text-sm font-bold ${statusTone(order.status, {
                      paymentReceived: order.paymentReceived,
                    })}`}
                  >
                    {needsCapture
                      ? "Confirm payment capture"
                      : needsCheckout
                        ? `Awaiting payment · $${order.total}`
                        : ORDER_STATUS_LABELS[order.status]}
                  </Text>
                </View>
                <Text className="mt-3 text-sm text-gray-600">
                  Total ${order.total}
                </Text>
                <Text className="mt-2 text-xs font-semibold text-fusion">
                  {needsCheckout ? "Pay to release order ›" : "Track order ›"}
                </Text>
              </Card>
            </Pressable>
            );
          })
        )}
      </ScrollView>
    </Page>
  );
}
