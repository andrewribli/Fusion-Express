"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { AppShell } from "@/components/AppShell";
import { LakersWallpaper } from "@/components/LakersWallpaper";
import { OrderChatPanel } from "@/components/OrderChatPanel";
import { OrderProgressBar } from "@/components/OrderProgressBar";
import { RatingModal } from "@/components/RatingModal";
import { RunnerLocationMap } from "@/components/RunnerLocationMap";
import { GuestAccountPrompt } from "@/components/GuestAccountPrompt";
import { StampedAvatar } from "@/components/AvatarBadge";
import { RequireCustomer } from "@/components/RequireAuth";
import { useUser, getUserAccountId } from "@/context/UserContext";
import { formatDeliveryAddress } from "@/data/cuhk-locations";
import { CancelOrderConfirmModal } from "@/components/CancelOrderConfirmModal";
import { CustomerOrderHeading } from "@/components/CustomerOrderHeading";
import {
  cancelAbandonedUnpaidCheckouts,
  cancelOrder,
  describePrepaidRefundPending,
  fetchOrder,
  approvePriceIncrease,
  prepaidAdjustedGrandTotal,
  prepaidTopUpOutstanding,
} from "@/lib/orders";
import {
  canCustomerCancelOrder,
  customerAmountDue,
  groceryAmountDue,
  hasConfirmedGroceryTotal,
  isCustomerPaymentOpen,
  isPrimaryPaymentSettled,
  needsCheckoutPayment,
  needsPaymentCaptureConfirm,
  isTestOrder,
} from "@/lib/order-status";
import {
  CustomerPayPanel,
  OrderProofPhotos,
} from "@/components/CustomerPayPanel";
import { notifyOrderCancelled } from "@/lib/notify-email";
import {
  notifyOrderStatus,
  requestNotificationPermission,
} from "@/lib/notifications";
import { useDeadlineWatch } from "@/lib/use-deadline-watch";
import type { Order } from "@/lib/types";
import { supermarketForCampus } from "@fusion-express/shared/campus";
import { redirectToAirwallexCheckout } from "@/lib/airwallex-checkout";
import { getAuthClient, isFirebaseConfigured } from "@/lib/firebase";

async function paymentAuthHeaders(): Promise<HeadersInit> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (!isFirebaseConfigured()) return headers;
  const current = getAuthClient().currentUser;
  if (!current) return headers;
  try {
    headers.Authorization = `Bearer ${await current.getIdToken()}`;
  } catch {
    /* ignore */
  }
  return headers;
}
function TrackContent() {
  const searchParams = useSearchParams();
  const { user } = useUser();
  const initialId = searchParams.get("orderId") ?? "";
  const autoPay = searchParams.get("pay") === "1";

  const [query, setQuery] = useState(initialId);
  const [order, setOrder] = useState<Order | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [priceActing, setPriceActing] = useState(false);
  const [rated, setRated] = useState(false);
  const lastStatus = useRef<string | null>(null);
  const autoPayStarted = useRef(false);
  useDeadlineWatch(order ? [order] : []);

  const lookup = useCallback(async (id: string) => {
    if (!id.trim()) return;
    setLoading(true);
    const found = await fetchOrder(id.trim());
    if (
      found &&
      lastStatus.current &&
      lastStatus.current !== found.status &&
      !isTestOrder(found)
    ) {
      notifyOrderStatus(found.id, found.status);
    }
    if (found) lastStatus.current = found.status;
    setOrder(found);
    setNotFound(!found);
    if (found?.runnerRating) setRated(true);
    setLoading(false);
  }, []);

  useEffect(() => {
    void requestNotificationPermission();
    if (initialId) void lookup(initialId);
  }, [initialId, lookup]);

  // Track-only visits must still clear stale unpaid checkouts (banner/createOrder
  // sweeps alone leave a zombie pending order with no Pay CTA after 2h).
  useEffect(() => {
    if (!user?.uid) return;
    let cancelled = false;
    void (async () => {
      try {
        const accountId = getUserAccountId(user);
        const cancelledIds = await cancelAbandonedUnpaidCheckouts(accountId);
        if (cancelled || cancelledIds.length === 0) return;
        const id = (order?.id || initialId).trim();
        if (id && cancelledIds.includes(id)) await lookup(id);
      } catch {
        /* ignore — banner/createOrder remain the other rails */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, initialId, order?.id, lookup]);

  useEffect(() => {
    if (!order?.id) return;
    const interval = setInterval(() => lookup(order.id), 5000);
    return () => clearInterval(interval);
  }, [order?.id, lookup]);

  async function handleTrack(e: React.FormEvent) {
    e.preventDefault();
    await lookup(query);
  }

  async function handleApprovePrice() {
    if (!order || !user) return;
    setPriceActing(true);
    try {
      await approvePriceIncrease(order.id, getUserAccountId(user));
      await lookup(order.id);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Could not approve");
    } finally {
      setPriceActing(false);
    }
  }

  async function handleCancelConfirmed() {
    if (!order || !user) return;
    setCancelling(true);
    try {
      await cancelOrder(order.id, getUserAccountId(user));
      void notifyOrderCancelled(order.id);
      setConfirmCancelOpen(false);
      await lookup(order.id);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Could not cancel");
    } finally {
      setCancelling(false);
    }
  }

  const [paying, setPaying] = useState(false);

  async function handleResumePayment() {
    if (!order) return;
    setPaying(true);
    try {
      const res = await fetch("/api/payments/create-intent", {
        method: "POST",
        headers: await paymentAuthHeaders(),
        body: JSON.stringify({ orderId: order.id }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        intentId?: string;
        clientSecret?: string;
        currency?: string;
        env?: "demo" | "prod";
        alreadyPaid?: boolean;
        needsConfirm?: boolean;
      };
      if (data.alreadyPaid) {
        await lookup(order.id);
        return;
      }
      // status==paid without capture stamp — finish via confirm, not a new intent.
      if (data.needsConfirm) {
        const confirmRes = await fetch("/api/payments/confirm", {
          method: "POST",
          headers: await paymentAuthHeaders(),
          body: JSON.stringify({ orderId: order.id }),
        });
        const confirmData = (await confirmRes.json().catch(() => ({}))) as {
          error?: string;
          paid?: boolean;
          alreadyPaid?: boolean;
        };
        if (
          !confirmRes.ok ||
          !(confirmData.paid || confirmData.alreadyPaid)
        ) {
          throw new Error(
            confirmData.error ?? data.error ?? "Could not confirm payment.",
          );
        }
        await lookup(order.id);
        return;
      }
      if (!res.ok || !data.intentId || !data.clientSecret || !data.env) {
        throw new Error(data.error ?? "Could not start payment.");
      }
      const successUrl = `${window.location.origin}/checkout/payment-return?orderId=${encodeURIComponent(order.id)}`;
      await redirectToAirwallexCheckout({
        intentId: data.intentId,
        clientSecret: data.clientSecret,
        currency: data.currency ?? "HKD",
        env: data.env,
        successUrl,
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Could not open Airwallex.");
    } finally {
      setPaying(false);
    }
  }

  useEffect(() => {
    if (!autoPay || !order || autoPayStarted.current || paying) return;
    if (
      !needsCheckoutPayment(order) &&
      !needsPaymentCaptureConfirm(order) &&
      !isCustomerPaymentOpen(order.status, order)
    ) {
      return;
    }
    autoPayStarted.current = true;
    void handleResumePayment();
  }, [autoPay, order, paying]);

  return (
    <main className="mx-auto max-w-[480px] px-4 py-4">
      <form onSubmit={handleTrack} className="space-y-3">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Order ID e.g. FE-1001"
          className="w-full rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm focus:border-fusion-red focus:outline-none focus:ring-2 focus:ring-fusion-red/20"
        />
        <button
          type="submit"
          disabled={loading}
          className="w-full rounded-xl bg-fusion-red py-3 text-sm font-semibold text-white"
        >
          {loading ? "Looking up…" : "Track Order"}
        </button>
      </form>

      {notFound && query && (
        <p className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
          No order found for &ldquo;{query}&rdquo;.
        </p>
      )}

      {order && (
        <div className="mt-6 space-y-4">
          <GuestAccountPrompt />

          <div className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
            <CustomerOrderHeading order={order} />

            <p className="mt-2 text-sm text-gray-700">
              {formatDeliveryAddress(order.college, order.hall)}
            </p>
            <p className="text-xs text-gray-500">Lobby: {order.lobbyPoint}</p>

            {order.status !== "pending" &&
            order.status !== "cancelled" &&
            (order.runnerName || order.runnerStudentId || order.runnerAvatarId || order.runnerPhotoURL) ? (
              <div className="mt-3 rounded-xl border border-[#ED1C24]/20 bg-red-50 px-3 py-2.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#ED1C24]">
                  Your runner
                </p>
                <div className="mt-2 flex items-center gap-3">
                  <StampedAvatar
                    avatarId={order.runnerAvatarId}
                    photoURL={order.runnerPhotoURL}
                    size="md"
                    alt={order.runnerName || "Runner"}
                  />
                  <div className="min-w-0">
                    {order.runnerName ? (
                      <p className="text-base font-extrabold text-gray-900">
                        {order.runnerName}
                      </p>
                    ) : null}
                    {order.runnerStudentId ? (
                      <p className="mt-0.5 text-sm font-semibold text-gray-800">
                        Student ID: {order.runnerStudentId}
                      </p>
                    ) : null}
                  </div>
                </div>
                <p className="mt-1 text-xs text-gray-600">
                  Check this name and photo when they pick up / drop off your order.
                </p>
              </div>
            ) : null}

            {order.customerNote && (
              <p className="mt-2 text-xs text-gray-600">
                Note: {order.customerNote}
              </p>
            )}
            {order.runnerNote && (
              <p className="mt-1 rounded-lg bg-amber-50 px-2 py-1 text-xs text-amber-800">
                Runner: {order.runnerNote}
              </p>
            )}

            <ul className="mt-3 space-y-1 border-t border-gray-100 pt-3 text-sm">
              {order.items.map((item) => (
                <li key={item.itemId} className="flex justify-between">
                  <span>
                    {item.quantity}× {item.name}
                    {item.isCustom ? (
                      <span className="ml-1 text-[11px] font-semibold text-amber-700">
                        (custom)
                      </span>
                    ) : null}
                  </span>
                  <span>
                    ${((item.actualPrice ?? item.price) * item.quantity).toFixed(1)}
                    {item.actualPrice != null && item.actualPrice !== item.price && (
                      <span className="ml-1 text-[11px] text-gray-400">
                        (was ${item.price * item.quantity})
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>

            <div className="mt-2 space-y-1.5 border-t border-gray-100 pt-2 text-sm">
              {(() => {
                const isCanteen =
                  order.orderChannel === "canteen" ||
                  order.items.some((i) => i.itemId.startsWith("canteen:"));
                const foodBeforeDiscount =
                  order.discountApplied && (order.discountAmount ?? 0) > 0
                    ? (order.estimatedSubtotal ??
                        order.subtotal + (order.discountAmount ?? 0))
                    : order.subtotal;
                return (
                  <>
                    <div className="flex justify-between text-gray-600">
                      <span>{isCanteen ? "Food subtotal" : "Estimated Subtotal"}</span>
                      <span>${foodBeforeDiscount}</span>
                    </div>
                    {order.discountApplied && (order.discountAmount ?? 0) > 0 && (
                      <div className="flex justify-between font-medium text-emerald-700">
                        <span>College Discount (10%)</span>
                        <span>
                          −HK${Number(order.discountAmount).toFixed(2)}
                        </span>
                      </div>
                    )}
                    {!isCanteen && (
                      <div className="flex justify-between gap-3">
                        <span className="text-gray-600">
                          Exact subtotal
                          <span className="mt-0.5 block text-[11px] font-normal text-gray-400">
                            To be confirmed by runner
                          </span>
                        </span>
                        {hasConfirmedGroceryTotal(order) ? (
                          <span className="shrink-0 font-medium text-gray-900">
                            ${groceryAmountDue(order)}
                          </span>
                        ) : (
                          <span className="shrink-0 text-gray-400">Pending</span>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
              <div className="flex justify-between text-gray-600">
                <span>Delivery</span>
                <span>${order.deliveryFee}</span>
              </div>
              {order.tip != null && order.tip > 0 && (
                <div className="flex justify-between text-gray-600">
                  <span>Tip</span>
                  <span>${order.tip}</span>
                </div>
              )}
              <div className="flex justify-between font-bold">
                <span>App estimate</span>
                <span>${order.total}</span>
              </div>
              {(hasConfirmedGroceryTotal(order) ||
                order.orderChannel === "canteen") && (
                <div className="flex justify-between font-bold text-[#ED1C24]">
                  <span>Total to pay</span>
                  <span>${customerAmountDue(order)}</span>
                </div>
              )}
            </div>

            {order.priceAdjustmentStatus === "refund_pending" && (
              <p className="mt-3 rounded-xl bg-green-50 px-3 py-2 text-xs text-green-800">
                {describePrepaidRefundPending(order)}
              </p>
            )}
            {order.priceAdjustmentStatus === "refunded" && (
              <p className="mt-3 rounded-xl bg-green-50 px-3 py-2 text-xs text-green-800">
                Refund of ${order.refundAmount} has been marked complete.
              </p>
            )}
            {order.priceAdjustmentStatus === "approved" &&
              order.paymentReceived &&
              prepaidTopUpOutstanding(order) > 0.01 && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
                You approved a top-up of +${prepaidTopUpOutstanding(order)}
                {(order.heavyBagSurcharge ?? 0) > 0
                  ? ` (includes heavy bag $${order.heavyBagSurcharge})`
                  : ""}
                . Checkout already paid the estimate — GraceRun will collect the
                top-up separately (no second full charge here).
              </p>
            )}

            {order.priceAdjustmentStatus === "pending_customer" &&
              user &&
              getUserAccountId(user) === order.customerId && (
                <div className="mt-3 space-y-2 rounded-xl bg-amber-50 px-3 py-3">
                  <p className="text-xs text-amber-900">
                    {(order.heavyBagSurcharge ?? 0) > 0 &&
                    (order.priceDifference ?? 0) === (order.heavyBagSurcharge ?? 0)
                      ? `Heavy bag surcharge $${order.heavyBagSurcharge} was added after checkout.`
                      : `${supermarketForCampus(order.campus)} prices are higher than the app estimate${
                          (order.heavyBagSurcharge ?? 0) > 0
                            ? ` (includes heavy bag $${order.heavyBagSurcharge})`
                            : ""
                        }. New total $${prepaidAdjustedGrandTotal(order)}`}
                    {order.paymentReceived
                      ? canCustomerCancelOrder(order)
                        ? ` You already paid the estimate online — approve to continue (top-up $${prepaidTopUpOutstanding(order)} collected separately), or cancel for a full refund.`
                        : ` You already paid the estimate online — approve to continue (top-up $${prepaidTopUpOutstanding(order)} collected separately). The runner has already purchased, so cancel is no longer available.`
                      : canCustomerCancelOrder(order)
                        ? " Approve to continue, or cancel for a full refund of anything already paid."
                        : " Approve to continue. Cancel is no longer available after purchase."}
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={priceActing}
                      onClick={() => void handleApprovePrice()}
                      className="flex-1 rounded-xl bg-[#ED1C24] py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                    >
                      {priceActing ? "Saving…" : "Approve new total"}
                    </button>
                    {canCustomerCancelOrder(order) ? (
                      <button
                        type="button"
                        disabled={cancelling}
                        onClick={() => setConfirmCancelOpen(true)}
                        className="flex-1 rounded-xl border border-red-200 py-2.5 text-sm font-semibold text-red-600"
                      >
                        Cancel order
                      </button>
                    ) : null}
                  </div>
                </div>
              )}

            {(order.status === "accepted" || order.status === "purchased") && (
              <div className="mt-3">
                <RunnerLocationMap location={order.runnerLocation} />
              </div>
            )}

            {user &&
              getUserAccountId(user) === order.customerId &&
              canCustomerCancelOrder(order) &&
              order.priceAdjustmentStatus !== "pending_customer" && (
              <button
                type="button"
                onClick={() => setConfirmCancelOpen(true)}
                disabled={cancelling}
                className="mt-3 w-full rounded-xl border border-red-200 py-2.5 text-sm font-semibold text-red-600"
              >
                {cancelling ? "Cancelling…" : "Cancel Order"}
              </button>
            )}

            {needsPaymentCaptureConfirm(order) && (
              <div className="mt-3 space-y-2">
                <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Payment capture is still confirming. Tap below to finish —
                  runners cannot claim until it clears.
                </p>
                <button
                  type="button"
                  disabled={paying}
                  onClick={() => void handleResumePayment()}
                  className="w-full rounded-xl bg-fusion-red py-3 text-sm font-semibold text-white disabled:opacity-60"
                >
                  {paying ? "Confirming…" : "Confirm payment capture"}
                </button>
              </div>
            )}

            {needsCheckoutPayment(order) && (
              <div className="mt-3 space-y-2">
                <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Payment required before a runner can claim this order.
                </p>
                <button
                  type="button"
                  disabled={paying}
                  onClick={() => void handleResumePayment()}
                  className="w-full rounded-xl bg-fusion-red py-3 text-sm font-semibold text-white disabled:opacity-60"
                >
                  {paying
                    ? "Opening Airwallex…"
                    : `Pay now · $${order.total}`}
                </button>
              </div>
            )}

            {isCustomerPaymentOpen(order.status, order) && (
              <button
                type="button"
                disabled={paying}
                onClick={() => void handleResumePayment()}
                className="mt-3 w-full rounded-xl bg-fusion-red py-3 text-sm font-semibold text-white disabled:opacity-60"
              >
                {paying
                  ? "Opening Airwallex…"
                  : `Pay card · $${customerAmountDue(order)}`}
              </button>
            )}

            {order.status === "delivered" &&
              order.paymentReceived &&
              order.orderChannel !== "canteen" &&
              hasConfirmedGroceryTotal(order) && (
              <p className="mt-3 rounded-xl bg-blue-50 px-3 py-2 text-xs text-blue-900">
                Checkout total was paid before delivery. If the{" "}
                {supermarketForCampus(order.campus)} receipt differs, admin will
                settle the variance (refund or top-up) — no second primary charge here.
              </p>
            )}

            {order.status === "delivered" &&
              !order.paymentReceived &&
              order.orderChannel !== "canteen" &&
              !hasConfirmedGroceryTotal(order) && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Waiting for the runner to enter the {supermarketForCampus(order.campus)} receipt total. You pay
                that exact amount after it is in.
              </p>
            )}

            <OrderProofPhotos order={order} />
          </div>

          {user && getUserAccountId(user) === order.customerId && (
            <CustomerPayPanel order={order} userId={user.uid} />
          )}

          {(isPrimaryPaymentSettled(order) ||
            order.status === "runner_paid") && (
            <p className="rounded-xl bg-green-50 px-3 py-2 text-sm text-green-800">
              This order is marked paid
              {order.customerPaidAt
                ? ` at ${order.customerPaidAt.toLocaleTimeString("en-HK", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}`
                : ""}
              .
            </p>
          )}

          <OrderProgressBar status={order.status} />

          <OrderChatPanel order={order} compact />

          {(order.status === "delivered" ||
            order.status === "runner_paid" ||
            order.status === "customer_paid" ||
            order.status === "completed") &&
            !order.runnerRating &&
            !rated &&
            user &&
            getUserAccountId(user) === order.customerId && (
              <RatingModal
                orderId={order.id}
                customerId={getUserAccountId(user)}
                runnerName={order.runnerName}
                onDone={() => setRated(true)}
              />
            )}

          {order.runnerRating && (
            <p className="text-center text-sm text-gray-600">
              You rated this delivery {order.runnerRating}★
            </p>
          )}

          <CancelOrderConfirmModal
            open={confirmCancelOpen}
            loading={cancelling}
            paymentReceived={Boolean(order?.paymentReceived)}
            onDismiss={() => {
              if (!cancelling) setConfirmCancelOpen(false);
            }}
            onConfirm={() => void handleCancelConfirmed()}
          />
        </div>
      )}
    </main>
  );
}

export default function TrackPage() {
  return (
    <RequireCustomer>
      <AppShell>
        <LakersWallpaper>
          <AppHeader showBack backHref="/" title="Track Order" />
          <Suspense fallback={<p className="p-4 text-sm text-gray-500">Loading…</p>}>
            <TrackContent />
          </Suspense>
        </LakersWallpaper>
      </AppShell>
    </RequireCustomer>
  );
}
