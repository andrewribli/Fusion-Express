import { NextRequest, NextResponse } from "next/server";
import {
  airwallexJsEnv,
  hostedCardCheckoutUrl,
  createPaymentIntent,
  getAirwallexEnv,
  retrievePaymentIntent,
} from "@/lib/airwallex";
import {
  customerAmountDue,
  hasConfirmedGroceryTotal,
  isAbandonedUnpaidCheckout,
} from "@/lib/order-status";
import { assertPrepaidCheckoutIntegrity } from "@fusion-express/shared/prepaid-checkout";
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
    // If a prior intent already SUCCEEDED, queue refund instead of silent cancel.
    if (
      checkoutPay &&
      isAbandonedUnpaidCheckout({
        status: "pending",
        paymentReceived: order.paymentReceived === true,
        createdAt: createdAtDate(order.createdAt),
      })
    ) {
      const priorIntentId =
        typeof order.airwallexPaymentIntentId === "string"
          ? order.airwallexPaymentIntentId.trim()
          : "";
      if (priorIntentId) {
        try {
          const prior = await retrievePaymentIntent(priorIntentId);
          if (
            String(prior.status).toUpperCase() === "SUCCEEDED" &&
            Number(prior.amount) > 0
          ) {
            const amt = Math.round(Number(prior.amount) * 100) / 100;
            await patchOrderRest(orderId, {
              status: "cancelled",
              paymentReceived: true,
              awaitingOnlinePayment: false,
              airwallexPaidAmount: amt,
              airwallexPaidCurrency: prior.currency,
              priceAdjustmentStatus: "refund_pending",
              refundAmount: amt,
              paymentProvider: "airwallex",
              updatedAt: new Date(),
            });
            return NextResponse.json(
              {
                error:
                  "This checkout expired after payment succeeded. A refund has been queued.",
                abandoned: true,
                refundQueued: true,
              },
              { status: 409 },
            );
          }
        } catch (err) {
          console.error("create-intent abandon prior-intent check failed", err);
        }
      }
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
      try {
        assertPrepaidCheckoutIntegrity({
          orderChannel:
            typeof order.orderChannel === "string"
              ? order.orderChannel
              : undefined,
          canteenRestaurantId:
            typeof order.canteenRestaurantId === "string"
              ? order.canteenRestaurantId
              : undefined,
          canteenCollege:
            typeof order.canteenCollege === "string"
              ? order.canteenCollege
              : undefined,
          deliveryFee: num(order.deliveryFee),
          subtotal: num(order.subtotal),
          total: num(order.total),
          tip: num(order.tip),
          heavyBagSurcharge: num(order.heavyBagSurcharge),
          college: typeof order.college === "string" ? order.college : undefined,
          campus: typeof order.campus === "string" ? order.campus : undefined,
          totalWeight: num(order.totalWeight),
          items: Array.isArray(order.items)
            ? (order.items as {
                itemId?: string;
                price?: number;
                quantity?: number;
              }[])
            : undefined,
        });
      } catch (err) {
        return NextResponse.json(
          {
            error:
              err instanceof Error
                ? err.message
                : "Checkout failed integrity checks.",
          },
          { status: 409 },
        );
      }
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

    // Checkout is HKD-only — never trust a client currency (blocks JPY/VND underpay).
    const requestedCurrency = (body.currency ?? "HKD").toUpperCase();
    if (requestedCurrency !== "HKD") {
      return NextResponse.json(
        { error: `Currency must be HKD (got ${requestedCurrency}).` },
        { status: 409 },
      );
    }
    const currency = "HKD";
    const origin = new URL(request.url).origin;
    const returnUrl = `${origin}/checkout/payment-return?orderId=${encodeURIComponent(orderId)}`;
    const env = airwallexJsEnv(getAirwallexEnv());

    // Reuse an open PaymentIntent when present — avoids a second capture if the
    // customer taps Resume Pay before the first webhook lands.
    const existingIntentId =
      typeof order.airwallexPaymentIntentId === "string"
        ? order.airwallexPaymentIntentId.trim()
        : "";
    if (existingIntentId && checkoutPay) {
      try {
        const existing = await retrievePaymentIntent(existingIntentId);
        const st = String(existing.status).toUpperCase();
        if (st === "SUCCEEDED") {
          return NextResponse.json(
            {
              error:
                "Payment capture is still confirming. Open tracking to finish.",
              needsConfirm: true,
            },
            { status: 409 },
          );
        }
        const open =
          st === "REQUIRES_PAYMENT_METHOD" ||
          st === "REQUIRES_CUSTOMER_ACTION" ||
          st === "PENDING" ||
          st === "REQUIRES_CAPTURE";
        if (
          open &&
          existing.clientSecret &&
          Math.abs(Number(existing.amount) - amount) <= 0.01
        ) {
          await patchOrderRest(orderId, {
            awaitingOnlinePayment: true,
            paymentProvider: "airwallex",
            updatedAt: new Date(),
          });
          return NextResponse.json({
            ok: true,
            intentId: existing.id,
            clientSecret: existing.clientSecret,
            amount: existing.amount,
            currency: existing.currency,
            status: existing.status,
            env,
            orderId,
            reused: true,
            checkoutUrl: hostedCardCheckoutUrl({
              env,
              intentId: existing.id,
              clientSecret: existing.clientSecret,
              currency: existing.currency,
              successUrl: returnUrl,
            }),
          });
        }
      } catch (err) {
        console.error("create-intent reuse existing intent failed", err);
      }
    }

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
      {
        returnUrl,
        // Idempotent per order so retries do not mint a second capturable intent.
        requestId: `gracerun-${orderId}-checkout`,
      },
    );

    await patchOrderRest(orderId, {
      airwallexPaymentIntentId: intent.id,
      awaitingOnlinePayment: true,
      paymentProvider: "airwallex",
      updatedAt: new Date(),
    });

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
