import { NextResponse } from "next/server";
import { supermarketPickupLocation } from "@fusion-express/shared/campus";
import { isSandboxTester } from "@fusion-express/shared/sandbox-testers";
import {
  sendNonRunnerOrderNudge,
  sendOrderConfirmation,
  sendRunnerNotification,
} from "@/lib/email";
import {
  fetchOrderForEmailRest,
  isAdminUidRest,
  listUserAlertRecipientsRest,
  requireAuthRest,
  RestAuthError,
  uidHasAppPushRest,
  uidNotificationsEnabledRest,
} from "@/lib/firestore-rest";
import { notifyOwnerWhatsAppNewOrder } from "@/lib/whatsapp";

export const runtime = "nodejs";

async function mapPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const current = items[index++];
      try {
        await fn(current);
      } catch (err) {
        console.error("order alert email failed", err);
      }
    }
  }
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(items.length, 1)) },
    () => worker(),
  );
  await Promise.all(workers);
}

export async function POST(request: Request) {
  let auth;
  try {
    auth = await requireAuthRest(request);
  } catch (err) {
    if (err instanceof RestAuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    orderId?: string;
    skipRosterAlerts?: boolean;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const orderId = body.orderId?.trim();
  if (!orderId) {
    return NextResponse.json({ error: "orderId is required" }, { status: 400 });
  }

  try {
    const order = await fetchOrderForEmailRest(orderId);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    const isCustomer = order.customerId === auth.uid;
    const isAdminUser = !isCustomer ? await isAdminUidRest(auth.uid) : false;
    if (!isCustomer && !isAdminUser) {
      return NextResponse.json(
        { error: "Not allowed for this order." },
        { status: 403 },
      );
    }

    const items = order.items;
    const total = order.total || order.finalTotal || 0;
    const customerEmail = order.customerEmail;

    // Hard stop: no hello@ / admin ops buzz email on every order.
    // Owner still gets WhatsApp (below) + in-app / Expo admin push.
    // Re-enable only with ENABLE_ADMIN_ORDER_EMAIL=1 if needed for ops.

    // TF sandbox: WhatsApp owner only when the order is from an Andrew account.
    const sandboxOk =
      !order.isTest ||
      isSandboxTester({ email: order.customerEmail, uid: order.customerId });
    if (sandboxOk) {
      try {
        const wa = await notifyOwnerWhatsAppNewOrder({
          customerName: order.customerName,
          items,
          deliveryLocation: order.deliveryLocation,
          total,
          orderId: order.id,
        });
        if (!wa.sent && wa.skipped) {
          console.info("owner WhatsApp skipped:", wa.skipped);
        }
      } catch (err) {
        console.error("owner WhatsApp new-order failed", err);
      }
    }

    // App users get push — skip order confirmation email when they have a token.
    // Also skip when the customer disabled notifications in profile.
    // TF sandbox: only email Andrew accounts (and still skip if they have the app).
    const [customerHasApp, customerNotifsOn] = await Promise.all([
      order.customerId
        ? uidHasAppPushRest(order.customerId)
        : Promise.resolve(false),
      order.customerId
        ? uidNotificationsEnabledRest(order.customerId)
        : Promise.resolve(true),
    ]);
    const customerEmailAllowed =
      !order.isTest ||
      isSandboxTester({ email: customerEmail, uid: order.customerId });
    if (
      customerEmail &&
      customerEmailAllowed &&
      customerNotifsOn &&
      !customerHasApp
    ) {
      await sendOrderConfirmation(customerEmail, order.id, items, total);
    }

    let alerted = 0;
    if (!body.skipRosterAlerts) {
      const recipients = await listUserAlertRecipientsRest();
      const envRunners = (process.env.RUNNER_ALERT_EMAIL ?? "")
        .split(",")
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean);

      const byEmail = new Map<
        string,
        {
          email: string;
          isRunner: boolean;
          hasAppPush?: boolean;
          notificationsEnabled?: boolean;
          uid?: string;
        }
      >();
      for (const r of recipients) {
        if (customerEmail && r.email === customerEmail) continue;
        if (r.campus !== order.campus) continue;
        // Skip GraceRun notification emails for users who already have the app.
        if (r.hasAppPush) continue;
        // Profile opt-out.
        if (r.notificationsEnabled === false) continue;
        // TF sandbox: Andrew accounts only.
        if (
          order.isTest &&
          !isSandboxTester({ email: r.email, uid: r.uid })
        ) {
          continue;
        }
        byEmail.set(r.email, r);
      }
      for (const email of envRunners) {
        if (customerEmail && email === customerEmail) continue;
        if (order.isTest && !isSandboxTester({ email })) continue;
        const existing = byEmail.get(email);
        // Prefer skip when we already know this env address has an app token.
        if (existing?.hasAppPush) continue;
        // If they were filtered out of recipients solely for hasAppPush, skip too.
        const fromRoster = recipients.find((r) => r.email === email);
        if (fromRoster?.hasAppPush) continue;
        if (fromRoster?.notificationsEnabled === false) continue;
        byEmail.set(email, {
          email,
          isRunner: existing?.isRunner ?? fromRoster?.isRunner ?? true,
          hasAppPush: existing?.hasAppPush ?? fromRoster?.hasAppPush,
          notificationsEnabled:
            existing?.notificationsEnabled ?? fromRoster?.notificationsEnabled,
          uid: existing?.uid ?? fromRoster?.uid,
        });
      }

      const pickupLocation =
        order.orderChannel === "canteen"
          ? "Campus canteen (see the app for which one)"
          : supermarketPickupLocation(order.campus);
      await mapPool([...byEmail.values()], 5, async (person) => {
        if (person.hasAppPush) return;
        if (person.notificationsEnabled === false) return;
        if (
          order.isTest &&
          !isSandboxTester({ email: person.email, uid: person.uid })
        ) {
          return;
        }
        if (person.isRunner) {
          await sendRunnerNotification(person.email, order.id, pickupLocation);
        } else {
          await sendNonRunnerOrderNudge(
            person.email,
            order.id,
            pickupLocation,
            order.campus,
          );
        }
      });
      alerted = byEmail.size;
    }

    return NextResponse.json({
      ok: true,
      alerted,
      adminOrderEmail: false,
      customerEmailSkipped: Boolean(
        customerEmail &&
          (!customerEmailAllowed || !customerNotifsOn || customerHasApp),
      ),
      sandbox: order.isTest === true,
    });
  } catch (err) {
    if (err instanceof RestAuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("order-placed email failed", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not send email" },
      { status: 502 },
    );
  }
}
