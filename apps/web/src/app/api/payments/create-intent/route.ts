import { NextRequest, NextResponse } from "next/server";
import {
  airwallexJsEnv,
  hostedCardCheckoutUrl,
  createPaymentIntent,
  getAirwallexEnv,
} from "@/lib/airwallex";
import {
  customerAmountDue,
  hasConfirmedGroceryTotal,
  isAbandonedUnpaidCheckout,
} from "@/lib/order-status";
import {
  getOrderRest,
  patchOrderRest,
  requireAuthRest,
  RestAuthError,
} from "@/lib/firestore-rest";

function createdAtDate(raw: unknown): Date | undefined {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
  if (typeof raw === "string" || typeof raw === "number") {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}

export const runtime = "nodejs";

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const n = Number(value);
  return Number.isFinite(n) && value !== "" && value != null ? n : undefined;
}

/**
 * Create an Airwallex PaymentIntent.
 *
 * Pay-before-delivery (primary): status === pending → charge order.total
 * (canteen = exact menu total; groceries = estimated subtotal + delivery + tip).
 * Receipt variance for Fusion groceries is a follow-up (admin adjust / partial
 * refund / top-up) — do not block checkout on perfect settlement.
 *
 * Legacy unpaid delivered tickets can still pay the receipt total.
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

  let body: { orderId?: string; amount?: number; currency?: string };
  try {
    body = (await request.json()) as { orderId?: string; amount?: number; currency?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const orderId = body.orderId?.trim();
  if (!orderId) {
    return NextResponse.json({ error: "orderId is required" }, { status: 400 });
  }

  try {
    const order = await getOrderRest(orderId);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    if (String(order.customerId ?? "") !== auth.uid) {
      return NextResponse.json({ error: "Not your order." }, { status: 403 });
    }

    const status = String(order.status ?? "");
    if (status === "cancelled") {
      return NextResponse.json(
        { error: "This order was cancelled. Start a new order to pay." },
        { status: 409 },
      );
    }
    // Capture stamp is authoritative — status==paid alone is not alreadyPaid
    // (confirm/webhook can still recover paymentReceived).
    if (status === "paid" && order.paymentReceived !== true) {
      return NextResponse.json(
        {
          error:
            "Payment capture is still confirming. Open tracking to finish.",
          needsConfirm: true,
        },
        { status: 409 },
      );
    }
    if (
      order.paymentReceived === true ||
      status === "customer_paid" ||
      status === "completed"
    ) {
      return NextResponse.json(
        { error: "This order is already paid.", alreadyPaid: true },
        { status: 409 },
      );
    }

    const checkoutPay = status === "pending";
    const postDeliveryPay =
      status === "delivered" || status === "runner_paid";
    if (!checkoutPay && !postDeliveryPay) {
      return NextResponse.json(
        {
          error: `Cannot pay an order in status "${status}". Pay at checkout while the order is pending.`,
        },
        { status: 409 },
      );
    }

    // Expired unpaid checkout: cancel server-side and refuse a new intent so
    // abandoned holds cannot restart Airwallex after the 2h window.
    if (
      checkoutPay &&
      isAbandonedUnpaidCheckout({
        status: "pending",
        paymentReceived: order.paymentReceived === true,
        createdAt: createdAtDate(order.createdAt),
      })
    ) {
      try {
        await patchOrderRest(orderId, {
          status: "cancelled",
          awaitingOnlinePayment: false,
          updatedAt: new Date(),
        });
      } catch (err) {
        console.error("create-intent abandon cancel failed", err);
      }
      return NextResponse.json(
        {
          error:
            "This unpaid checkout expired. Start a new order to pay.",
          abandoned: true,
        },
        { status: 409 },
      );
    }

    let amount: number;
    if (checkoutPay) {
      // Always charge the server-side order total (never trust client amount).
      amount = num(order.total) ?? 0;
      if (!(amount > 0)) {
        return NextResponse.json(
          { error: "Invalid checkout total." },
          { status: 400 },
        );
      }
      const requested =
        typeof body.amount === "number" && body.amount > 0 ? body.amount : undefined;
      if (
        requested != null &&
        Math.abs(requested - amount) > 0.01
      ) {
        return NextResponse.json(
          {
            error: `Checkout amount mismatch. Expected ${amount}, got ${requested}.`,
          },
          { status: 409 },
        );
      }
    } else {
      const grocery = {
        amountPaidByRunner: num(order.amountPaidByRunner),
        finalTotal: num(order.finalTotal),
        actualSubtotal: num(order.actualSubtotal),
        subtotal: num(order.subtotal) ?? 0,
      };
      if (!hasConfirmedGroceryTotal(grocery) && order.orderChannel !== "canteen") {
        return NextResponse.json(
          {
            error:
              "The receipt total is not in yet. Wait for the runner to upload it.",
          },
          { status: 409 },
        );
      }
      amount = customerAmountDue({
        ...grocery,
        deliveryFee: num(order.deliveryFee) ?? 0,
        tip: num(order.tip),
      });
      if (!(amount > 0)) {
        return NextResponse.json({ error: "Invalid receipt total." }, { status: 400 });
      }
    }

    const currency = (body.currency ?? "HKD").toUpperCase();
    const origin = new URL(request.url).origin;
    const returnUrl = `${origin}/checkout/payment-return?orderId=${encodeURIComponent(orderId)}`;

    const intent = await createPaymentIntent(
      orderId,
      amount,
      currency,
      {
        email: typeof order.customerEmail === "string" ? order.customerEmail : undefined,
        fullName:
          typeof order.customerName === "string" ? order.customerName : undefined,
        phone:
          typeof order.customerPhone === "string" ? order.customerPhone : undefined,
      },
      { returnUrl },
    );

    await patchOrderRest(orderId, {
      airwallexPaymentIntentId: intent.id,
      awaitingOnlinePayment: true,
      paymentProvider: "airwallex",
      updatedAt: new Date(),
    });

    const env = airwallexJsEnv(getAirwallexEnv());
    return NextResponse.json({
      ok: true,
      intentId: intent.id,
      clientSecret: intent.clientSecret,
      amount: intent.amount,
      currency: intent.currency,
      status: intent.status,
      env,
      orderId,
      checkoutUrl: hostedCardCheckoutUrl({
        env,
        intentId: intent.id,
        clientSecret: intent.clientSecret,
        currency: intent.currency,
        successUrl: returnUrl,
      }),
    });
  } catch (err) {
    console.error("create-intent failed", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Could not start Airwallex payment.",
      },
      { status: 502 },
    );
  }
}
