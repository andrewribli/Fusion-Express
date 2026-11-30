/**
 * Fusion grocery pre-payment experiment (branch experiment/fusion-pre-pay).
 *
 * Charge formula (Andrew): Cart Subtotal + Delivery Fee + HK$15 buffer.
 * Tip (if the customer adds one on web) is included in the charged total on top
 * of that formula. Delivery fee is the distance-band runner earn ($15–$20).
 * A separate $2 platform fee may exist on ASC-shipped builds; this experiment
 * does not add it unless `order.platformFee` is already set — if charged, keep
 * it out of runner earn and include it in `fusionEstimatedChargeTotal`.
 *
 * True-up after the runner enters `actual_receipt_total` is MANUAL only
 * (Airwallex dashboard). Do not automate refunds or extra charges.
 */

export const PRICE_ADJUSTMENT_BUFFER_HKD = 15;

export type FusionPaymentStatus =
  | "estimated_paid"
  | "actual_calculated"
  | "settled";

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export function formatHkd(n: number): string {
  return `HK$${roundMoney(n).toFixed(2)}`;
}

/** Upfront Airwallex charge for a Fusion/grocery order. */
export function fusionEstimatedChargeTotal(input: {
  subtotal: number;
  deliveryFee: number;
  tip?: number;
}): number {
  return roundMoney(
    Number(input.subtotal ?? 0) +
      Number(input.deliveryFee ?? 0) +
      Number(input.tip ?? 0) +
      PRICE_ADJUSTMENT_BUFFER_HKD,
  );
}

/**
 * Positive → refund owed to customer (overpaid).
 * Negative → extra charge needed from customer (underpaid).
 * Compares estimated paid vs (actual grocery receipt + delivery + tip).
 */
export function fusionAdjustmentDifference(order: {
  estimated_total?: number | null;
  airwallexPaidAmount?: number | null;
  actual_receipt_total?: number | null;
  deliveryFee?: number;
  tip?: number;
}): number | null {
  const estimated =
    order.estimated_total != null
      ? Number(order.estimated_total)
      : order.airwallexPaidAmount != null
        ? Number(order.airwallexPaidAmount)
        : null;
  const actual =
    order.actual_receipt_total != null
      ? Number(order.actual_receipt_total)
      : null;
  if (estimated == null || !(estimated > 0) || actual == null || !(actual >= 0)) {
    return null;
  }
  const shouldHavePaid = roundMoney(
    actual + Number(order.deliveryFee ?? 0) + Number(order.tip ?? 0),
  );
  return roundMoney(estimated - shouldHavePaid);
}

export const PRICE_BUFFER_CHECKOUT_LABEL =
  "Price Adjustment Buffer (Refundable): +HK$15.00";

export const PRICE_BUFFER_CHECKOUT_SUBTEXT =
  "Supermarket prices vary. This buffer ensures your runner can pay instantly. Any unused amount will be refunded after purchase.";
