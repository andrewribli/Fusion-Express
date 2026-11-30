import { NextResponse } from "next/server";
import { supermarketForCampus } from "@fusion-express/shared/campus";
import { isSandboxTester } from "@fusion-express/shared/sandbox-testers";
import {
  sendCustomerPaymentReminder,
  sendOrderStatusUpdate,
  sendRunnerPickupReminder,
} from "@/lib/email";
import {
  AdminAuthError,
  assertOrderPartyOrAdmin,
  fetchOrderForEmail,
  paymentInfoFromOrder,
  requireAuthFromRequest,
} from "@/lib/firebase-admin";
import {
  uidHasAppPushRest,
  uidNotificationsEnabledRest,
} from "@/lib/firestore-rest";

function ownerAlertEmails(): string[] {
  const raw =
    process.env.OWNER_ALERT_EMAIL ?? process.env.RUNNER_ALERT_EMAIL ?? "";
  return raw
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean)
    .slice(0, 10);
}

function isDeliveredStatus(status: string): boolean {
  return status === "delivered" || status === "completed";
}

export async function POST(request: Request) {
  let auth;
  try {
    auth = await requireAuthFromRequest(request);
  } catch (err) {
    if (err instanceof AdminAuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    orderId?: string;
    status?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const orderId = body.orderId?.trim();
  const status = (body.status?.trim() || "").slice(0, 64);
  if (!orderId || !status) {
    return NextResponse.json({ error: "Missing fields" }, { status: 400 });
  }

  try {
    const order = await fetchOrderForEmail(orderId, auth.idToken);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    await assertOrderPartyOrAdmin(auth, order);

    // Recipients and payment copy come from the order doc — never from the body.
    const customerEmail = order.customerEmail;
    const runnerEmail = order.runnerEmail;
    const paymentInfo = paymentInfoFromOrder(order);
    const total =
      order.finalTotal ||
      order.amountPaidByRunner ||
      order.total ||
      0;

    // Skip status emails for app users (push covers them).
    // Also skip when the recipient disabled notifications in profile.
    // No owner/hello@ status buzz on delivered — WhatsApp/push cover ops.
    // TF sandbox: Andrew accounts only.
    const [customerHasApp, runnerHasApp, customerNotifsOn, runnerNotifsOn] =
      await Promise.all([
        order.customerId
          ? uidHasAppPushRest(order.customerId)
          : Promise.resolve(false),
        order.runnerUid
          ? uidHasAppPushRest(order.runnerUid)
          : Promise.resolve(false),
        order.customerId
          ? uidNotificationsEnabledRest(order.customerId)
          : Promise.resolve(true),
        order.runnerUid
          ? uidNotificationsEnabledRest(order.runnerUid)
          : Promise.resolve(true),
      ]);
    const customerEmailAllowed =
      !order.isTest ||
      isSandboxTester({ email: customerEmail, uid: order.customerId });
    const runnerEmailAllowed =
      !order.isTest ||
      isSandboxTester({ email: runnerEmail, uid: order.runnerUid });

    const jobs: Promise<void>[] = [];

    if (
      status === "accepted" &&
      runnerEmail &&
      runnerEmailAllowed &&
      runnerNotifsOn &&
      !runnerHasApp
    ) {
      jobs.push(
        sendRunnerPickupReminder({
          to: runnerEmail,
          runnerName: order.runnerName,
          orderId: order.id,
          customerName: order.customerName,
          deliveryLocation: order.deliveryLocation || "See the app",
          estimate: order.total || 0,
        }),
      );
    }

    if (
      isDeliveredStatus(status) &&
      customerEmail &&
      customerEmailAllowed &&
      customerNotifsOn &&
      !customerHasApp
    ) {
      jobs.push(
        sendCustomerPaymentReminder({
          to: customerEmail,
          customerName: order.customerName,
          total,
          paymentInfo,
        }),
      );
    }

    const statusRecipients = new Set<string>();
    if (
      customerEmail &&
      customerEmailAllowed &&
      customerNotifsOn &&
      !isDeliveredStatus(status) &&
      !customerHasApp
    ) {
      statusRecipients.add(customerEmail);
    }
    // Owner delivered-status emails disabled (ENABLE_OWNER_STATUS_EMAIL=1 to restore).
    // Never fan out owner emails for TF sandbox tickets.
    if (
      isDeliveredStatus(status) &&
      !order.isTest &&
      process.env.ENABLE_OWNER_STATUS_EMAIL === "1"
    ) {
      for (const email of ownerAlertEmails()) statusRecipients.add(email);
    }
    // Runner payout / status pings when the runner email is on the order.
    if (
      runnerEmail &&
      runnerEmailAllowed &&
      runnerNotifsOn &&
      !runnerHasApp &&
      (status === "runner_paid" || status === "paid" || status === "customer_paid")
    ) {
      statusRecipients.add(runnerEmail);
    }

    const store =
      order.orderChannel === "canteen"
        ? "the canteen"
        : supermarketForCampus(order.campus);
    for (const email of statusRecipients) {
      jobs.push(sendOrderStatusUpdate(email, order.id, status, store));
    }

    if (jobs.length === 0) {
      return NextResponse.json({ ok: true, skipped: true });
    }

    await Promise.all(jobs);
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof AdminAuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("status email failed", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not send email" },
      { status: 502 },
    );
  }
}
