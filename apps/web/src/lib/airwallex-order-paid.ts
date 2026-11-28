import "server-only";
import { getOrderRest, patchOrderRest } from "@/lib/firestore-rest";

const PAID_STATUSES = new Set([
  "paid",
  "customer_paid",
  "runner_paid",
  "completed",
]);

const PREPAY_STATUSES = new Set([
  "pending",
  "accepted",
  "purchased",
  "delivered",
  "runner_paid",
]);

/**
 * Mark an order paid after Airwallex confirms SUCCEEDED.
 *
 * Fusion pre-pay experiment: when `estimated_total` is set, keep workflow
 * status (pending/accepted/…) so runners can still claim/shop, set
 * `paymentReceived` + `paymentStatus: estimated_paid`.
 *
 * Legacy post-delivery path: status must be delivered → status becomes `paid`.
 * Does not create refunds or extra charges.
 */
export async function markOrderPaidFromAirwallex(opts: {
  orderId: string;
  intentId: string;
  amount: number;
  currency: string;
  webhookEventId?: string | null;
}): Promise<{ updated: boolean; prevStatus: string }> {
  const data = await getOrderRest(opts.orderId);
  if (!data) throw new Error("Order not found");

  const prevStatus = String(data.status ?? "");
  if (PAID_STATUSES.has(prevStatus) || data.paymentReceived === true) {
    return { updated: false, prevStatus };
  }

  const estimated =
    typeof data.estimated_total === "number"
      ? data.estimated_total
      : Number(data.estimated_total);
  const isPrepay = Number.isFinite(estimated) && estimated > 0;

  if (isPrepay) {
    if (!PREPAY_STATUSES.has(prevStatus)) {
      throw new Error(
        `Refusing to mark pre-pay paid from status "${prevStatus}".`,
      );
    }
    const now = new Date();
    await patchOrderRest(opts.orderId, {
      // Keep pending/accepted/purchased so the runner board still works.
      paymentReceived: true,
      paymentStatus: "estimated_paid",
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
    return { updated: true, prevStatus };
  }

  if (prevStatus !== "delivered") {
    throw new Error(
      `Refusing to mark paid from status "${prevStatus}". Payment is only after delivery.`,
    );
  }

  const now = new Date();
  await patchOrderRest(opts.orderId, {
    status: "paid",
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

  return { updated: true, prevStatus };
}
