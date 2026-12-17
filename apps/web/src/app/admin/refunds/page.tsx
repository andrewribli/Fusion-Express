"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AppHeader } from "@/components/AppHeader";
import { AppShell } from "@/components/AppShell";
import { LakersWallpaper } from "@/components/LakersWallpaper";
import { OrderChannelBadge } from "@/components/OrderChannelBadge";
import { RequireAdmin } from "@/components/RequireAdmin";
import { formatDeliveryAddress } from "@/data/cuhk-locations";
import {
  adminForceApprovePriceIncrease,
  describePrepaidRefundPending,
  fetchOrdersAwaitingCustomerPriceApproval,
  fetchOrdersNeedingRefund,
  fetchOrdersNeedingTopUp,
  markRefundComplete,
  markTopUpCollected,
  prepaidTopUpOutstanding,
} from "@/lib/orders";
import type { Order } from "@/lib/types";

export default function AdminRefundsPage() {
  const [refunds, setRefunds] = useState<Order[]>([]);
  const [awaitingApproval, setAwaitingApproval] = useState<Order[]>([]);
  const [topUps, setTopUps] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<string | null>(null);

  async function load() {
    setError("");
    const [refundRows, awaitingRows, topUpRows] = await Promise.all([
      fetchOrdersNeedingRefund(),
      fetchOrdersAwaitingCustomerPriceApproval(),
      fetchOrdersNeedingTopUp(),
    ]);
    setRefunds(refundRows);
    setAwaitingApproval(awaitingRows);
    setTopUps(topUpRows);
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await load();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load refunds.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function completeRefund(orderId: string) {
    setSaving(orderId);
    try {
      await markRefundComplete(orderId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not mark refund.");
    } finally {
      setSaving(null);
    }
  }

  async function completeTopUp(orderId: string) {
    setSaving(orderId);
    try {
      await markTopUpCollected(orderId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not mark top-up.");
    } finally {
      setSaving(null);
    }
  }

  async function forceApprove(orderId: string) {
    setSaving(orderId);
    try {
      await adminForceApprovePriceIncrease(orderId);
      await load();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not force-approve top-up.",
      );
    } finally {
      setSaving(null);
    }
  }

  return (
    <RequireAdmin>
      <AppShell hideNav>
        <LakersWallpaper>
          <AppHeader showBack backHref="/admin/users" title="Refunds" />
          <main className="mx-auto max-w-3xl px-4 py-6">
            <div className="rounded-2xl bg-white/95 p-4 shadow-sm sm:p-6">
              <h1 className="text-xl font-bold text-gray-900">
                Manual refunds & top-ups
              </h1>
              <p className="mt-1 text-sm text-gray-500">
                Pay-before: refunds when till is under estimate or order cancelled
                after payment; top-ups when till is over and customer approved.
              </p>
              <p className="mt-2 text-xs">
                <Link href="/admin/users" className="font-medium text-[#ED1C24] underline">
                  Users
                </Link>
                {" · "}
                <Link href="/admin/messaging" className="font-medium text-[#ED1C24] underline">
                  Messaging
                </Link>
                {" · "}
                <Link href="/admin/payouts" className="font-medium text-[#ED1C24] underline">
                  Payouts
                </Link>
                {" · "}
                <Link href="/admin/feedback" className="font-medium text-[#ED1C24] underline">
                  Feedback
                </Link>
              </p>
              {error && (
                <p className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
                  {error}
                </p>
              )}
              {loading ? (
                <p className="mt-4 text-sm text-gray-500">Loading…</p>
              ) : (
                <>
                  <h2 className="mt-6 text-sm font-bold uppercase tracking-wide text-gray-500">
                    Refunds owed
                  </h2>
                  {refunds.length === 0 ? (
                    <p className="mt-2 text-sm text-gray-600">No pending refunds.</p>
                  ) : (
                    <ul className="mt-2 space-y-3">
                      {refunds.map((order) => (
                        <li
                          key={order.id}
                          className="rounded-xl border border-gray-100 p-4 text-sm"
                        >
                          <div className="flex justify-between gap-3">
                            <p className="flex flex-wrap items-center gap-2 font-bold text-gray-900">
                              {order.id}
                              <OrderChannelBadge order={order} />
                            </p>
                            <p className="font-semibold text-green-700">
                              Refund ${order.refundAmount}
                            </p>
                          </div>
                          <p className="mt-1 text-gray-700">{order.customerName}</p>
                          <p className="text-xs text-gray-500">
                            {formatDeliveryAddress(order.college, order.hall)}
                          </p>
                          <p className="mt-1 text-xs text-gray-500">
                            {describePrepaidRefundPending(order, {
                              payoutChannels: false,
                            })}
                          </p>
                          <button
                            type="button"
                            disabled={saving === order.id}
                            onClick={() => void completeRefund(order.id)}
                            className="mt-3 w-full rounded-xl bg-[#ED1C24] py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                          >
                            {saving === order.id
                              ? "Saving…"
                              : "Mark PayMe/FPS refund complete"}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  <h2 className="mt-8 text-sm font-bold uppercase tracking-wide text-gray-500">
                    Awaiting customer approval
                  </h2>
                  {awaitingApproval.length === 0 ? (
                    <p className="mt-2 text-sm text-gray-600">
                      No prepaid till/heavy-bag top-ups waiting on the customer.
                    </p>
                  ) : (
                    <ul className="mt-2 space-y-3">
                      {awaitingApproval.map((order) => (
                        <li
                          key={order.id}
                          className="rounded-xl border border-amber-200 bg-white p-4 text-sm shadow-sm"
                        >
                          <div className="flex justify-between gap-3">
                            <p className="flex flex-wrap items-center gap-2 font-bold text-gray-900">
                              {order.id}
                              <OrderChannelBadge order={order} />
                            </p>
                            <p className="font-semibold text-amber-800">
                              Top-up ${prepaidTopUpOutstanding(order)}
                            </p>
                          </div>
                          <p className="mt-1 text-gray-700">{order.customerName}</p>
                          <p className="text-xs text-gray-500">
                            {formatDeliveryAddress(order.college, order.hall)} ·{" "}
                            {order.status}
                          </p>
                          <p className="mt-1 text-xs text-gray-500">
                            Runner cannot mark delivered until this is approved.
                            Force-approve only if the customer is unreachable —
                            still collect the top-up after delivery.
                          </p>
                          <button
                            type="button"
                            disabled={saving === order.id}
                            onClick={() => void forceApprove(order.id)}
                            className="mt-3 w-full rounded-xl border border-amber-300 bg-amber-50 py-2.5 text-sm font-semibold text-amber-950 disabled:opacity-60"
                          >
                            {saving === order.id
                              ? "Saving…"
                              : "Force approve (unblock runner)"}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  <h2 className="mt-8 text-sm font-bold uppercase tracking-wide text-gray-500">
                    Top-ups to collect
                  </h2>
                  {topUps.length === 0 ? (
                    <p className="mt-2 text-sm text-gray-600">No pending top-ups.</p>
                  ) : (
                    <ul className="mt-2 space-y-3">
                      {topUps.map((order) => (
                        <li
                          key={order.id}
                          className="rounded-xl border border-amber-100 bg-amber-50/40 p-4 text-sm"
                        >
                          <div className="flex justify-between gap-3">
                            <p className="flex flex-wrap items-center gap-2 font-bold text-gray-900">
                              {order.id}
                              <OrderChannelBadge order={order} />
                            </p>
                            <p className="font-semibold text-amber-800">
                              Collect ${prepaidTopUpOutstanding(order)}
                            </p>
                          </div>
                          <p className="mt-1 text-gray-700">{order.customerName}</p>
                          <p className="text-xs text-gray-500">
                            {formatDeliveryAddress(order.college, order.hall)}
                          </p>
                          <p className="mt-1 text-xs text-gray-500">
                            Prepaid estimate → till/heavy net $
                            {order.priceDifference}
                            {(order.topUpCollectedAmount ?? 0) > 0
                              ? ` (already collected $${order.topUpCollectedAmount})`
                              : ""}
                            . New total ${order.total}.
                          </p>
                          <button
                            type="button"
                            disabled={saving === order.id}
                            onClick={() => void completeTopUp(order.id)}
                            className="mt-3 w-full rounded-xl bg-[#ED1C24] py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                          >
                            {saving === order.id
                              ? "Saving…"
                              : "Mark top-up collected"}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          </main>
        </LakersWallpaper>
      </AppShell>
    </RequireAdmin>
  );
}
