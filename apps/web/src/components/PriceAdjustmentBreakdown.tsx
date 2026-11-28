import {
  formatHkd,
  fusionAdjustmentDifference,
} from "@fusion-express/shared/price-buffer";
import type { Order } from "@/lib/types";

/** Admin / order details: prepaid estimate vs actual receipt true-up. */
export function PriceAdjustmentBreakdown({ order }: { order: Order }) {
  if (
    order.orderChannel === "canteen" ||
    order.actual_receipt_total == null ||
    !(Number(order.actual_receipt_total) >= 0)
  ) {
    return null;
  }

  const estimated =
    order.estimated_total != null
      ? Number(order.estimated_total)
      : order.airwallexPaidAmount != null
        ? Number(order.airwallexPaidAmount)
        : null;
  if (estimated == null || !(estimated > 0)) return null;

  const actual = Number(order.actual_receipt_total);
  const diff = fusionAdjustmentDifference(order);
  if (diff == null) return null;

  const refundOwed = diff > 0;
  const extraNeeded = diff < 0;
  const tone = refundOwed
    ? "border-emerald-200 bg-emerald-50 text-emerald-900"
    : extraNeeded
      ? "border-red-200 bg-red-50 text-red-900"
      : "border-gray-200 bg-gray-50 text-gray-800";

  return (
    <section className={`mt-3 rounded-xl border px-3 py-3 text-sm ${tone}`}>
      <h3 className="text-xs font-semibold uppercase tracking-wide opacity-80">
        Adjustment Breakdown
      </h3>
      <dl className="mt-2 space-y-1">
        <div className="flex justify-between gap-3">
          <dt>Estimated Paid</dt>
          <dd className="font-semibold">{formatHkd(estimated)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt>Actual Receipt</dt>
          <dd className="font-semibold">{formatHkd(actual)}</dd>
        </div>
        <div className="flex justify-between gap-3 border-t border-black/10 pt-1">
          <dt>Difference</dt>
          <dd className="font-bold">
            {diff >= 0 ? "+" : "-"}HK${Math.abs(diff).toFixed(2)}
          </dd>
        </div>
      </dl>
      <p className="mt-2 text-xs opacity-90">
        {refundOwed
          ? "Refund owed to customer (manual Airwallex / FPS true-up)."
          : extraNeeded
            ? "Extra charge needed from customer (manual true-up)."
            : "Exact match — no true-up needed."}
      </p>
      {order.paymentStatus ? (
        <p className="mt-1 text-[11px] uppercase tracking-wide opacity-70">
          paymentStatus: {order.paymentStatus}
        </p>
      ) : null}
    </section>
  );
}
