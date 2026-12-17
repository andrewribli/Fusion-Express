"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useUser, getUserAccountId } from "@/context/UserContext";
import {
  customerAmountDue,
  isCustomerPaymentOpen,
  needsCheckoutPayment,
  needsPaymentCaptureConfirm,
} from "@/lib/order-status";
import {
  cancelAbandonedUnpaidCheckouts,
  fetchOrdersByCustomer,
} from "@/lib/orders";
import type { Order } from "@/lib/types";

/**
 * Chase banner for money owed:
 * - Pay-before: unpaid checkout (pending) — must pay before runners claim
 * - Pay-before: paid without capture stamp — confirm so runners can claim
 * - Legacy: delivered / runner_paid still unpaid
 * Mount on home + orders.
 */
export function UnpaidOrdersBanner({
  tone = "light",
}: {
  tone?: "light" | "dark";
}) {
  const { user } = useUser();
  const [checkoutUnpaid, setCheckoutUnpaid] = useState<Order[]>([]);
  const [postDeliveryUnpaid, setPostDeliveryUnpaid] = useState<Order[]>([]);

  useEffect(() => {
    if (!user?.uid) {
      setCheckoutUnpaid([]);
      setPostDeliveryUnpaid([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const accountId = getUserAccountId(user);
        // Drop stale unpaid checkouts so banners/cap stay honest.
        await cancelAbandonedUnpaidCheckouts(accountId);
        if (cancelled) return;
        const mine = await fetchOrdersByCustomer(accountId);
        if (cancelled) return;
        const mineOnly = mine.filter((o) => o.customerId === accountId);
        setCheckoutUnpaid(
          mineOnly.filter(
            (o) =>
              needsCheckoutPayment(o) || needsPaymentCaptureConfirm(o),
          ),
        );
        setPostDeliveryUnpaid(
          mineOnly.filter(
            (o) =>
              !o.paymentReceived && isCustomerPaymentOpen(o.status, o),
          ),
        );
      } catch {
        if (!cancelled) {
          setCheckoutUnpaid([]);
          setPostDeliveryUnpaid([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Prefer checkout unpaid — it blocks the runner board.
  const mode = checkoutUnpaid.length > 0 ? "checkout" : "delivered";
  const unpaid = mode === "checkout" ? checkoutUnpaid : postDeliveryUnpaid;
  if (unpaid.length === 0) return null;

  const primary = unpaid[0];
  const captureConfirm =
    mode === "checkout" && needsPaymentCaptureConfirm(primary);
  const totalDue =
    mode === "checkout"
      ? unpaid.reduce((sum, o) => sum + (Number(o.total) || 0), 0)
      : unpaid.reduce((sum, o) => sum + customerAmountDue(o), 0);
  const surface =
    tone === "dark"
      ? "border-amber-400/40 bg-amber-500/15 text-amber-50"
      : "border-amber-300 bg-amber-50 text-amber-950";
  const payHref =
    mode === "checkout"
      ? `/track?orderId=${encodeURIComponent(primary.id)}&pay=1`
      : `/pay/${encodeURIComponent(primary.id)}`;

  return (
    <div className={`mx-auto max-w-3xl px-4 pt-3`}>
      <div className={`rounded-2xl border px-4 py-3 shadow-sm ${surface}`}>
        <p className="text-sm font-extrabold">
          {captureConfirm
            ? "Confirm payment capture"
            : mode === "checkout"
              ? "Payment required"
              : "Payment owed"}
          {unpaid.length > 1 ? ` · ${unpaid.length} orders` : ""}
          {!captureConfirm ? ` · $${totalDue.toFixed(1)}` : ""}
        </p>
        <p
          className={`mt-1 text-xs ${tone === "dark" ? "text-amber-100/90" : "text-amber-900/80"}`}
        >
          {primary.hall ? `${primary.hall} · ` : ""}
          {captureConfirm
            ? `Order ${primary.id.slice(0, 8)}… needs capture confirm before a runner can claim it.`
            : mode === "checkout"
              ? `Order ${primary.id.slice(0, 8)}… needs Airwallex before a runner can claim it.`
              : `Order ${primary.id.slice(0, 8)}… was delivered. Pay GraceRun now — email/push may not reach guest accounts.`}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Link
            href={payHref}
            className="inline-flex min-h-10 items-center justify-center rounded-xl bg-[#ED1C24] px-4 text-xs font-bold text-white"
          >
            {captureConfirm
              ? "Confirm capture"
              : mode === "checkout"
                ? "Pay checkout"
                : "Pay now"}
          </Link>
          <Link
            href={`/track?orderId=${encodeURIComponent(primary.id)}`}
            className={`inline-flex min-h-10 items-center justify-center rounded-xl border px-4 text-xs font-bold ${
              tone === "dark"
                ? "border-white/30 text-white"
                : "border-amber-400 text-amber-950"
            }`}
          >
            Track / details
          </Link>
          <Link
            href="/?chat=1"
            className={`inline-flex min-h-10 items-center justify-center rounded-xl border px-4 text-xs font-bold ${
              tone === "dark"
                ? "border-white/30 text-white"
                : "border-amber-400 text-amber-950"
            }`}
          >
            Admin chat
          </Link>
          {unpaid.length > 1 && (
            <Link
              href="/orders"
              className={`inline-flex min-h-10 items-center justify-center rounded-xl px-3 text-xs font-semibold underline ${
                tone === "dark" ? "text-white" : "text-amber-950"
              }`}
            >
              All unpaid
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
