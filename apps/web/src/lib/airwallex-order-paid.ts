import "server-only";
import { supermarketPickupLocation } from "@fusion-express/shared/campus";
import { assertPrepaidCheckoutIntegrity } from "@fusion-express/shared/prepaid-checkout";
import {
  sendAdminNewOrderNotice,
  sendNonRunnerOrderNudge,
  sendOrderConfirmation,
  sendRunnerNotification,
} from "@/lib/email";
import {
  getOrderRest,
  listUserAlertRecipientsRest,
  patchOrderRest,
} from "@/lib/firestore-rest";
import { notifyRunnersOfNewPaidOrder } from "@/lib/expo-push";
import { notifyOwnerWhatsAppNewOrder } from "@/lib/whatsapp";

async function mapPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const current = items[index++];
      try {
        await fn(current);
      } catch (err) {
        console.error("paid-order alert email failed", err);
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(items.length, 1)) },
      () => worker(),
    ),
  );
}

/**
 * Mark order paid after Airwallex confirms SUCCEEDED.
 *
 * Pay-before-delivery: pending → paid, then notify runners (email + push).
 * Also recovers `status==paid` without `paymentReceived` (stamp-only).
 * Legacy post-delivery unpaid: delivered/runner_paid → customer_paid
 * (never board-claimable paid; no runner blast — they already have the job).
 */
export async function markOrderPaidFromAirwallex(opts: {
  orderId: string;
  intentId: string;
  amount: number;
  currency: string;
  webhookEventId?: string | null;
}): Promise<{
  updated: boolean;
  notified: boolean;
  prevStatus: string;
  nextStatus?: string;
}> {
  const data = await getOrderRest(opts.orderId);
  if (!data) throw new Error("Order not found");

  const prevStatus = String(data.status ?? "");
  const now = new Date();
  const round2 = (n: number) => Math.round(n * 100) / 100;

  // Capture stamp is the source of truth — status alone is not enough.
  // A second succeeded intent must not be ignored: queue it as refund_pending.
  if (data.paymentReceived === true) {
    const priorIntent = String(data.airwallexPaymentIntentId ?? "");
    const dupAmount = Number(opts.amount);
    const alreadyQueuedDup =
      String(data.airwallexDuplicateIntentId ?? "") === opts.intentId;
    if (alreadyQueuedDup) {
      return {
        updated: false,
        notified: false,
        prevStatus,
        nextStatus: prevStatus,
      };
    }
    if (
      opts.intentId &&
      priorIntent &&
      opts.intentId !== priorIntent &&
      Number.isFinite(dupAmount) &&
      dupAmount > 0
    ) {
      const priorRefund =
        String(data.priceAdjustmentStatus ?? "") === "refund_pending"
          ? Number(data.refundAmount ?? 0)
          : 0;
      const queued = round2(
        (Number.isFinite(priorRefund) && priorRefund > 0 ? priorRefund : 0) +
          dupAmount,
      );
      // Fold duplicate into capture stamp so cancel/ceiling refund the full card total.
      const priorPaid = Number(data.airwallexPaidAmount ?? 0);
      const priorDup = Number(data.airwallexDuplicatePaidAmount ?? 0);
      const capturedTotal = round2(
        (Number.isFinite(priorPaid) && priorPaid > 0 ? priorPaid : 0) +
          dupAmount,
      );
      const dupTotal = round2(
        (Number.isFinite(priorDup) && priorDup > 0 ? priorDup : 0) + dupAmount,
      );
      await patchOrderRest(opts.orderId, {
        priceAdjustmentStatus: "refund_pending",
        refundAmount: queued,
        airwallexPaidAmount: capturedTotal,
        airwallexDuplicateIntentId: opts.intentId,
        airwallexDuplicatePaidAmount: dupTotal,
        updatedAt: now,
      });
      return {
        updated: true,
        notified: false,
        prevStatus,
        nextStatus: prevStatus,
      };
    }
    return {
      updated: false,
      notified: false,
      prevStatus,
      nextStatus: prevStatus,
    };
  }
  if (prevStatus === "customer_paid" || prevStatus === "completed") {
    return {
      updated: false,
      notified: false,
      prevStatus,
      nextStatus: prevStatus,
    };
  }

  // Capture after cancel (abandon race): keep cancelled, stamp capture + refund queue.
  if (prevStatus === "cancelled") {
    const amount = Number(opts.amount);
    if (!(Number.isFinite(amount) && amount > 0)) {
      throw new Error(
        "Refusing to mark paid: order was cancelled and capture amount is missing.",
      );
    }
    await patchOrderRest(opts.orderId, {
      paymentReceived: true,
      awaitingOnlinePayment: false,
      customerPaidAt: now,
      airwallexPaymentIntentId: opts.intentId,
      airwallexPaidAmount: amount,
      airwallexPaidCurrency: opts.currency,
      priceAdjustmentStatus: "refund_pending",
      refundAmount: round2(amount),
      paymentProvider: "airwallex",
      ...(opts.webhookEventId
        ? { airwallexWebhookEventId: opts.webhookEventId }
        : {}),
      updatedAt: now,
    });
    return {
      updated: true,
      notified: false,
      prevStatus,
      nextStatus: "cancelled",
    };
  }

  // Recovery: claimable status without capture stamp (do not leave orphans).
  const stampOnlyRecovery = prevStatus === "paid";
  const checkoutPay = prevStatus === "pending" || stampOnlyRecovery;
  const postDeliveryPay =
    prevStatus === "delivered" || prevStatus === "runner_paid";
  if (!checkoutPay && !postDeliveryPay) {
    throw new Error(
      `Refusing to mark paid from status "${prevStatus}". Expected pending/paid (checkout) or delivered/runner_paid (legacy).`,
    );
  }

  // Pay-before: HKD only, integrity gates, never mark paid under order total.
  if (checkoutPay) {
    const currency = String(opts.currency ?? "").toUpperCase();
    if (currency && currency !== "HKD") {
      throw new Error(
        `Refusing to mark paid: currency ${currency} is not HKD.`,
      );
    }
    assertPrepaidCheckoutIntegrity({
      orderChannel:
        typeof data.orderChannel === "string" ? data.orderChannel : undefined,
      canteenRestaurantId:
        typeof data.canteenRestaurantId === "string"
          ? data.canteenRestaurantId
          : undefined,
      canteenCollege:
        typeof data.canteenCollege === "string"
          ? data.canteenCollege
          : undefined,
      deliveryFee: Number(data.deliveryFee),
      subtotal: Number(data.subtotal),
      total: Number(data.total),
      tip: Number(data.tip ?? 0),
      heavyBagSurcharge: Number(data.heavyBagSurcharge ?? 0),
      college: typeof data.college === "string" ? data.college : undefined,
      campus: typeof data.campus === "string" ? data.campus : undefined,
      totalWeight: Number(data.totalWeight ?? 0),
      items: Array.isArray(data.items)
        ? (data.items as {
            itemId?: string;
            price?: number;
            quantity?: number;
          }[])
        : undefined,
    });
    const expected = Number(data.total);
    if (
      Number.isFinite(expected) &&
      expected > 0 &&
      Number(opts.amount) + 0.01 < expected
    ) {
      throw new Error(
        `Refusing to mark paid: Airwallex amount ${opts.amount} is below order total ${expected}.`,
      );
    }
  }

  // Checkout → claimable `paid`. Legacy post-delivery → `customer_paid`
  // (never regress a delivered job back to board-claimable `paid`).
  // Stamp-only recovery keeps status `paid` and adds paymentReceived.
  const nextStatus = stampOnlyRecovery
    ? "paid"
    : checkoutPay
      ? "paid"
      : "customer_paid";

  await patchOrderRest(opts.orderId, {
    status: nextStatus,
    paymentReceived: true,
    awaitingOnlinePayment: false,
    customerPaidAt: now,
    airwallexPaymentIntentId: opts.intentId,
    airwallexPaidAmount: opts.amount,
    airwallexPaidCurrency: opts.currency,
    ...(opts.webhookEventId
      ? { airwallexWebhookEventId: opts.webhookEventId }
      : {}),
    paymentProvider: "airwallex",
    updatedAt: now,
  });

  let notified = false;
  // Fan-out when checkout payment first clears (pending→paid or stamp recovery).
  if (
    (prevStatus === "pending" || stampOnlyRecovery) &&
    !data.airwallexPaidNotifiedAt
  ) {
    const items = Array.isArray(data.items)
      ? (data.items as { name: string; quantity: number; price: number }[])
      : [];
    const total = Number(data.total ?? opts.amount ?? 0);
    const deliveryLocation = [
      data.college,
      data.hall,
      data.lobbyPoint ? `Lobby: ${data.lobbyPoint}` : "",
    ]
      .filter(Boolean)
      .join(" · ");

    const customerEmail =
      typeof data.customerEmail === "string" ? data.customerEmail : undefined;
    const customerName =
      typeof data.customerName === "string" ? data.customerName : "Customer";
    const channel =
      typeof data.orderChannel === "string" ? data.orderChannel : "fusion";
    const campusRaw =
      typeof data.campus === "string" ? data.campus : "cuhk";
    const campus = campusRaw === "cityu" ? "cityu" : "cuhk";

    try {
      await sendAdminNewOrderNotice({
        customerName,
        customerEmail,
        items,
        deliveryLocation: deliveryLocation || "—",
        hall: typeof data.hall === "string" ? data.hall : undefined,
        channel,
        total,
        orderId: opts.orderId,
      });
    } catch (err) {
      console.error("admin paid-order notice failed", err);
    }

    try {
      const wa = await notifyOwnerWhatsAppNewOrder({
        customerName,
        items,
        deliveryLocation: deliveryLocation || "—",
        total,
        orderId: opts.orderId,
      });
      if (!wa.sent && wa.skipped) {
        console.info("owner WhatsApp skipped:", wa.skipped);
      }
    } catch (err) {
      console.error("owner WhatsApp paid-order failed", err);
    }

    if (customerEmail) {
      try {
        await sendOrderConfirmation(customerEmail, opts.orderId, items, total);
      } catch (err) {
        console.error("customer paid confirmation failed", err);
      }
    }

    const recipients = await listUserAlertRecipientsRest();
    const envRunners = (process.env.RUNNER_ALERT_EMAIL ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean);

    const byEmail = new Map<
      string,
      { email: string; isRunner: boolean }
    >();
    for (const r of recipients) {
      if (customerEmail && r.email === customerEmail) continue;
      if (r.campus !== campus) continue;
      byEmail.set(r.email, r);
    }
    for (const email of envRunners) {
      if (customerEmail && email === customerEmail) continue;
      const existing = byEmail.get(email);
      byEmail.set(email, { email, isRunner: existing?.isRunner ?? true });
    }

    const pickupLocation =
      channel === "canteen"
        ? "Campus canteen (see the app for which one)"
        : supermarketPickupLocation(campus);

    await mapPool([...byEmail.values()], 5, async (person) => {
      if (person.isRunner) {
        await sendRunnerNotification(person.email, opts.orderId, pickupLocation);
      } else {
        await sendNonRunnerOrderNudge(
          person.email,
          opts.orderId,
          pickupLocation,
          campus,
        );
      }
    });

    try {
      const customerId =
        typeof data.customerId === "string" ? data.customerId : "";
      await notifyRunnersOfNewPaidOrder({
        orderId: opts.orderId,
        customerId,
        deliveryLocation: deliveryLocation || "Campus",
        total,
      });
    } catch (err) {
      console.error("paid-order runner push failed", err);
    }

    await patchOrderRest(opts.orderId, {
      airwallexPaidNotifiedAt: now,
      updatedAt: now,
    });
    notified = true;
  }

  return {
    updated: true,
    notified,
    prevStatus,
    nextStatus,
  };
}
