import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  cancelAbandonedUnpaidCheckouts,
  fetchOrdersByCustomer,
  needsCheckoutPayment,
  needsPaymentCaptureConfirm,
} from "@fusion-express/shared";
import type { Order } from "@fusion-express/shared/types";
import { useAuth } from "./auth";
import type { RootStackParamList } from "./navigation";
import { colors } from "./theme";

/**
 * Pay-before: chase unpaid Airwallex checkout + paid-without-stamp capture
 * confirm on Shop home (web UnpaidOrdersBanner parity).
 * Also clears stale abandoned unpaid holds so the placement cap stays honest.
 */
export function UnpaidCheckoutBanner() {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { user } = useAuth();
  const [unpaid, setUnpaid] = useState<Order[]>([]);

  const load = useCallback(async () => {
    if (!user?.uid) {
      setUnpaid([]);
      return;
    }
    try {
      await cancelAbandonedUnpaidCheckouts(user.uid);
      const mine = await fetchOrdersByCustomer(user.uid);
      setUnpaid(
        mine.filter(
          (o) => needsCheckoutPayment(o) || needsPaymentCaptureConfirm(o),
        ),
      );
    } catch {
      setUnpaid([]);
    }
  }, [user?.uid]);

  useEffect(() => {
    void load();
  }, [load]);

  if (unpaid.length === 0) return null;

  const primary = unpaid[0];
  const captureConfirm = needsPaymentCaptureConfirm(primary);
  const totalDue = unpaid.reduce((sum, o) => sum + (Number(o.total) || 0), 0);

  return (
    <View
      style={{
        marginHorizontal: 16,
        marginTop: 10,
        marginBottom: 4,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: "#FCD34D",
        backgroundColor: "#FFFBEB",
        paddingHorizontal: 14,
        paddingVertical: 12,
      }}
    >
      <Text style={{ fontSize: 14, fontWeight: "800", color: "#78350F" }}>
        {captureConfirm ? "Confirm payment capture" : "Payment required"}
        {unpaid.length > 1 ? ` · ${unpaid.length} orders` : ""}
        {!captureConfirm ? ` · $${totalDue.toFixed(1)}` : ""}
      </Text>
      <Text style={{ marginTop: 4, fontSize: 12, color: "#92400E" }}>
        {primary.hall ? `${primary.hall} · ` : ""}
        {captureConfirm
          ? "Finish capture confirm so a runner can claim this order."
          : "Pay Airwallex before a runner can claim this order."}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          navigation.navigate("Track", { orderId: primary.id, pay: true })
        }
        style={{
          marginTop: 10,
          alignSelf: "flex-start",
          borderRadius: 12,
          backgroundColor: colors.fusion,
          paddingHorizontal: 14,
          paddingVertical: 10,
        }}
      >
        <Text style={{ fontSize: 12, fontWeight: "800", color: "#fff" }}>
          {captureConfirm ? "Confirm capture ›" : "Pay checkout ›"}
        </Text>
      </Pressable>
    </View>
  );
}
