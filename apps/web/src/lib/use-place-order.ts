"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { useCart } from "@/context/CartContext";
import { useUser } from "@/context/UserContext";
import {
  formatDeliveryAddress,
  getLobbyForHall,
} from "@/data/cuhk-locations";
import { resolveOrderDeliveryFee } from "@/lib/order-delivery";
import {
  getEstimatedDeliveryTime,
  isOverOrderLimit,
  ORDER_LIMIT_MESSAGE,
  resolveSpecialInstructions,
} from "@/lib/constants";
import { friendlyPlaceOrderError } from "@/lib/auth-errors";
import { redirectToAirwallexCheckout } from "@/lib/airwallex-checkout";
import {
  canteenCollegeForRestaurant,
  restaurantIdFromOrderItems,
} from "@/data/canteen/colleges";
import { isCanteenCart } from "@/lib/canteen/cart";
import { cartCampusError } from "@/lib/cart-campus";
import { requestNotificationPermission } from "@/lib/notifications";
import { createOrder } from "@/lib/orders";
import { getUnitPrice, lineTotal } from "@/lib/pricing";
import { getAuthClient, isFirebaseConfigured } from "@/lib/firebase";
import type { CampusId } from "@fusion-express/shared/campus";

function loginForCheckout(path: string): string {
  return `/login?next=${encodeURIComponent(path)}`;
}

async function paymentAuthHeaders(): Promise<HeadersInit> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (!isFirebaseConfigured()) return headers;
  const user = getAuthClient().currentUser;
  if (!user) return headers;
  try {
    headers.Authorization = `Bearer ${await user.getIdToken()}`;
  } catch (err) {
    console.error("Could not get ID token for payment intent", err);
  }
  return headers;
}

/**
 * Pay-before-delivery: create pending order → Airwallex intent → hosted checkout.
 * Runners are notified only after webhook/confirm marks the order paid.
 *
 * Groceries charge estimated total (subtotal + delivery + tip). Canteen charges
 * exact menu total. Receipt variance settlement is a follow-up — see
 * docs/PAYMENT_BEFORE_DELIVERY.md.
 */
export function usePlaceOrder() {
  const router = useRouter();
  const { user, ensureGuestCheckout } = useUser();
  const { items, sessionId, clearCart } = useCart();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const placeOrder = useCallback(
    async (opts: {
      campus: CampusId;
      college: string;
      hall: string;
      customerNote?: string;
      tip?: number;
    }) => {
      if (!opts.campus || !opts.college || !opts.hall || items.length === 0) {
        setError("Add items and choose your campus and dorm first.");
        return;
      }
      const campusError = cartCampusError(items, opts.campus);
      if (campusError) {
        setError(campusError);
        return;
      }

      const canteen = isCanteenCart(items);
      const checkoutPath = canteen ? "/canteen/checkout" : "/checkout";

      if (!user?.uid || user.isGuest) {
        setError("Sign in to place an order.");
        router.push(loginForCheckout(checkoutPath));
        return;
      }

      const fullName =
        user.fullName && user.fullName !== "Guest"
          ? user.fullName.trim()
          : user.email?.split("@")[0] || "Customer";

      setLoading(true);
      setError("");

      try {
        await requestNotificationPermission();

        const customer = await ensureGuestCheckout({
          fullName,
          campus: opts.campus,
          college: opts.college,
          hall: opts.hall,
        });

        if (!customer?.uid || customer.isGuest) {
          setError("Sign in to place an order.");
          router.push(loginForCheckout(checkoutPath));
          return;
        }

        const orderItems = items.map(({ item, quantity }) => {
          const isCustom =
            item.id.startsWith("custom-") || item.subcategory === "custom";
          return {
            itemId: item.id,
            name: item.name,
            price: getUnitPrice(item),
            quantity,
            ...(item.weightKg != null ? { weightKg: item.weightKg } : {}),
            ...(isCustom ? { isCustom: true as const } : {}),
          };
        });
        const orderSubtotal = items.reduce(
          (sum, line) => sum + lineTotal(line.item, line.quantity),
          0,
        );
        if (isOverOrderLimit(orderSubtotal)) {
          setError(ORDER_LIMIT_MESSAGE);
          return;
        }
        const fee = resolveOrderDeliveryFee(items, opts.college, opts.campus);
        const tipAmount = Math.max(0, opts.tip ?? 0);
        // Canteen: exact menu total. Groceries: estimated total at checkout.
        const total = orderSubtotal + fee.deliveryFee + tipAmount;
        const estimatedDeliveryAt = getEstimatedDeliveryTime();
        const lobbyPoint = getLobbyForHall(opts.hall, opts.campus);
        const customerName = customer.fullName.trim();
        const { customerAvatarStamp } = await import(
          "@fusion-express/shared/avatars"
        );
        const avatarStamp = customerAvatarStamp({
          avatarId: customer.avatarId,
          photoURL: customer.photoURL,
          photoUrl: customer.photoUrl,
          showRealPhotoToRunners: customer.showRealPhotoToRunners,
          uid: customer.uid,
          email: customer.email,
        });
        const restaurantId = canteen
          ? restaurantIdFromOrderItems(
              orderItems.map((item) => ({ itemId: item.itemId })),
            )
          : null;
        const canteenCollege = canteen
          ? canteenCollegeForRestaurant(restaurantId) ?? undefined
          : undefined;
        const orderChannel = canteen
          ? ("canteen" as const)
          : opts.campus === "cityu"
            ? ("taste" as const)
            : ("fusion" as const);

        const orderId = await createOrder({
          sessionId,
          customerId: customer.uid,
          customerName,
          customerEmail: customer.email,
          ...avatarStamp,
          campus: opts.campus,
          orderChannel,
          canteenRestaurantId: restaurantId ?? undefined,
          canteenCollege,
          items: orderItems,
          status: "pending",
          college: opts.college,
          hall: opts.hall,
          lobbyPoint,
          zone: fee.zone,
          totalWeight: fee.weightKg,
          customerNote: resolveSpecialInstructions(
            [
              opts.customerNote?.trim(),
              ...new Set(
                items
                  .map(({ item }) => item.itemNote)
                  .filter((note): note is string => Boolean(note)),
              ),
            ]
              .filter(Boolean)
              .join("\n"),
          ),
          subtotal: orderSubtotal,
          deliveryFee: fee.deliveryFee,
          tip: tipAmount || undefined,
          total,
          paymentReceived: false,
          paymentProvider: "airwallex",
          awaitingOnlinePayment: true,
          fusionPaidByPlatform: false,
          estimatedDeliveryAt,
        });

        const intentRes = await fetch("/api/payments/create-intent", {
          method: "POST",
          headers: await paymentAuthHeaders(),
          body: JSON.stringify({ orderId, amount: total, currency: "HKD" }),
        });
        const intentData = (await intentRes.json().catch(() => ({}))) as {
          error?: string;
          intentId?: string;
          clientSecret?: string;
          currency?: string;
          env?: "demo" | "prod";
          alreadyPaid?: boolean;
          needsConfirm?: boolean;
        };
        // Race / stamp recovery — finish on Track (confirm), not a new HPP.
        if (intentData.alreadyPaid || intentData.needsConfirm) {
          clearCart();
          router.push(`/track?orderId=${encodeURIComponent(orderId)}&pay=1`);
          return;
        }
        if (
          !intentRes.ok ||
          !intentData.intentId ||
          !intentData.clientSecret ||
          !intentData.env
        ) {
          throw new Error(
            intentData.error ??
              "Could not start Airwallex checkout. Your order was saved — open Track to retry payment.",
          );
        }

        clearCart();
        const successUrl = `${window.location.origin}/checkout/payment-return?orderId=${encodeURIComponent(orderId)}`;

        try {
          await redirectToAirwallexCheckout({
            intentId: intentData.intentId,
            clientSecret: intentData.clientSecret,
            currency: intentData.currency ?? "HKD",
            env: intentData.env,
            successUrl,
          });
        } catch (redirectErr) {
          console.error("Airwallex redirect failed", redirectErr);
          router.push(`/track?orderId=${orderId}&pay=1`);
        }
      } catch (err) {
        setError(friendlyPlaceOrderError(err));
      } finally {
        setLoading(false);
      }
    },
    [clearCart, ensureGuestCheckout, items, router, sessionId, user],
  );

  return { placeOrder, loading, error, setError };
}
