import { NextRequest, NextResponse } from "next/server";
import {
  airwallexJsEnv,
  hostedCardCheckoutUrl,
  createPaymentIntent,
  getAirwallexEnv,
} from "@/lib/airwallex";
import { customerAmountDue, hasConfirmedGroceryTotal } from "@/lib/order-status";
import {
  getOrderRest,
  patchOrderRest,
  requireAuthRest,
  RestAuthError,
} from "@/lib/firestore-rest";

export const runtime = "nodejs";

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const n = Number(value);
  return Number.isFinite(n) && value !== "" && value != null ? n : undefined;
}

/**
 * Fusion pre-pay experiment: charge `estimated_total` (cart + delivery + HK$15
 * buffer [+ tip]) while the order is still in flight.
 * Legacy path: charge receipt total after delivery when no estimated_total.
 * Never creates refunds or extra charges — true-up is manual.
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

  let body: { orderId?: string; mode?: string };
  try {
    body = (await request.json()) as { orderId?: string; mode?: string };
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
    const channel = String(order.orderChannel ?? "");
    if (
      status === "paid" ||
      status === "customer_paid" ||
      status === "runner_paid" ||
      status === "completed" ||
      order.paymentReceived === true
    ) {
      return NextResponse.json(
        { error: "This order is already paid.", alreadyPaid: true },
        { status: 409 },
      );
    }
    if (status === "cancelled") {
      return NextResponse.json(
        { error: "This order was cancelled." },
        { status: 409 },
      );
    }

    const estimated = num(order.estimated_total);
    const grocery = {
      amountPaidByRunner: num(order.amountPaidByRunner),
      finalTotal: num(order.finalTotal),
      actualSubtotal: num(order.actualSubtotal),
      actual_receipt_total: num(order.actual_receipt_total),
      subtotal: num(order.subtotal) ?? 0,
    };

    let amount: number;
    let chargeMode: "estimate" | "receipt";

    // Fusion/grocery pre-pay only — never attach estimated_total to canteen.
    if (channel !== "canteen" && estimated != null && estimated > 0) {
      amount = estimated;
      chargeMode = "estimate";
    } else {
      // Legacy / canteen: charge after delivery (receipt or known canteen total).
      if (status !== "delivered" && status !== "runner_paid") {
        return NextResponse.json(
          { error: "You can pay after the runner marks the order delivered." },
          { status: 409 },
        );
      }
      if (channel !== "canteen" && !hasConfirmedGroceryTotal(grocery)) {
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
      chargeMode = "receipt";
    }

    if (!(amount > 0)) {
      return NextResponse.json({ error: "Invalid charge amount." }, { status: 400 });
    }

    const origin = new URL(request.url).origin;
    const returnUrl = `${origin}/checkout/payment-return?orderId=${encodeURIComponent(orderId)}`;

    const intent = await createPaymentIntent(
      orderId,
      amount,
      "HKD",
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
      chargeMode,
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
