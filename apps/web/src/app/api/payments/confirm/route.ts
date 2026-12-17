import { NextRequest, NextResponse } from "next/server";
import { retrievePaymentIntent } from "@/lib/airwallex";
import { markOrderPaidFromAirwallex } from "@/lib/airwallex-order-paid";
import {
  getOrderRest,
  requireAuthRest,
  RestAuthError,
} from "@/lib/firestore-rest";

export const runtime = "nodejs";

/**
 * Fallback when webhooks are not yet configured: customer lands on
 * /checkout/payment-return and we confirm SUCCEEDED with Airwallex, then mark paid.
 */
export async function POST(request: NextRequest) {
  let auth;
  try {
    auth = await requireAuthRest(request);
  } catch (err) {
    if (err instanceof RestAuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { orderId?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const orderId = body.orderId?.trim();
  if (!orderId) {
    return NextResponse.json({ error: "orderId is required" }, { status: 400 });
  }

  try {
    const data = await getOrderRest(orderId);
    if (!data) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    if (String(data.customerId ?? "") !== auth.uid) {
      return NextResponse.json({ error: "Not your order." }, { status: 403 });
    }

    const status = String(data.status ?? "");
    // Require capture stamp — status==paid alone must fall through so we can
    // recover paymentReceived via Airwallex (see markOrderPaidFromAirwallex).
    // Cancelled orders still confirm: a race capture must queue refund_pending.
    if (
      data.paymentReceived === true ||
      status === "completed" ||
      status === "customer_paid"
    ) {
      return NextResponse.json({
        ok: true,
        status,
        alreadyPaid: true,
        paid: true,
      });
    }

    const intentId = String(data.airwallexPaymentIntentId ?? "").trim();
    if (!intentId) {
      return NextResponse.json(
        {
          error:
            status === "cancelled"
              ? "This order was cancelled and has no Airwallex intent to reconcile."
              : "No Airwallex payment intent on this order.",
        },
        { status: 409 },
      );
    }

    let intent;
    try {
      intent = await retrievePaymentIntent(intentId);
    } catch (err) {
      console.error("confirm retrievePaymentIntent failed", err);
      return NextResponse.json(
        { error: "Could not verify payment." },
        { status: 502 },
      );
    }

    if (String(intent.status).toUpperCase() !== "SUCCEEDED") {
      if (status === "cancelled") {
        return NextResponse.json(
          {
            error:
              "This order was cancelled. If Airwallex captured funds, admin will refund.",
            status: intent.status,
            paid: false,
          },
          { status: 409 },
        );
      }
      return NextResponse.json({
        ok: false,
        status: intent.status,
        paid: false,
      });
    }

    const result = await markOrderPaidFromAirwallex({
      orderId,
      intentId,
      amount: intent.amount,
      currency: intent.currency,
    });
    return NextResponse.json({
      ok: true,
      status: result.nextStatus ?? (status === "cancelled" ? "cancelled" : "paid"),
      paid: true,
      refundQueued: status === "cancelled" || result.nextStatus === "cancelled",
      ...result,
    });
  } catch (err) {
    console.error("confirm mark paid failed", err);
    const message = err instanceof Error ? err.message : "Could not mark paid.";
    const status = message.includes("Refusing to mark paid") ? 409 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
