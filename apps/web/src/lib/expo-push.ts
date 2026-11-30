import {
  formatRunnerNewOrderNotification,
  isChatActive,
} from "@fusion-express/shared";
import { isSandboxTester } from "@fusion-express/shared/sandbox-testers";
import { collectionName } from "@/lib/constants";
import {
  deliverablePushTokensFromUser,
  fetchOrderForEmailRest,
  getAdminDocumentRest,
  isAdminUidRest,
  listAdminPushTokensRest,
  listRunnerPushTokensRest,
  type OrderEmailFields,
  type RestAuthed,
} from "@/lib/firestore-rest";

type PushEvent = "created" | "accepted" | "chat" | "lobby" | "cancelled";

/** Shared collapse id so "order taken" / cancel replaces the pending-order buzz. */
export function pendingOrderCollapseId(orderId: string): string {
  return `pending-order-${orderId}`;
}

type ExpoMessage = {
  to: string;
  title: string;
  body: string;
  sound: "default" | null;
  channelId: "orders";
  collapseId?: string;
  data: Record<string, string>;
};

/** Deliverable Expo tokens for a uid (empty when notificationsEnabled is false). */
async function tokensForUid(uid: string): Promise<string[]> {
  if (!uid) return [];
  const doc = await getAdminDocumentRest(collectionName("users"), uid);
  return deliverablePushTokensFromUser(doc);
}

async function runnerTokenRowsExcept(
  skipUid: string,
): Promise<{ uid: string; email: string; tokens: string[] }[]> {
  const rows = await listRunnerPushTokensRest();
  return rows.filter((row) => row.uid !== skipUid);
}

/** TF sandbox orders only notify Andrew Ribli accounts. */
function filterSandboxRecipients<T extends { uid?: string; email?: string }>(
  order: Pick<OrderEmailFields, "isTest">,
  rows: T[],
): T[] {
  if (!order.isTest) return rows;
  return rows.filter((row) =>
    isSandboxTester({ email: row.email, uid: row.uid }),
  );
}

async function sendExpo(messages: ExpoMessage[]): Promise<number> {
  if (messages.length === 0) return 0;
  const res = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(messages),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Expo push failed (${res.status}): ${text.slice(0, 180)}`);
  }
  return messages.length;
}

export async function dispatchOrderPush(opts: {
  auth: RestAuthed;
  orderId: string;
  event: PushEvent;
  preview?: string;
}): Promise<number> {
  const order = await fetchOrderForEmailRest(opts.orderId);
  if (!order) throw new Error("Order not found");

  const preview = (opts.preview ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  let tokens: string[] = [];
  let title = "GraceRun";
  let body = "";
  let type = "order_created";

  if (opts.event === "created") {
    if (opts.auth.uid !== order.customerId) {
      throw new Error("Not allowed for this order.");
    }
    if (order.status !== "pending" && order.status !== "paid") {
      return 0;
    }
    // Never notify the customer who just placed the order (incl. runner-customers).
    const [runnerRows, customerTokens] = await Promise.all([
      runnerTokenRowsExcept(order.customerId),
      tokensForUid(order.customerId),
    ]);
    const customerTokenSet = new Set(customerTokens);
    const filteredRows = filterSandboxRecipients(order, runnerRows);
    tokens = filteredRows
      .flatMap((row) => row.tokens)
      .filter((t) => !customerTokenSet.has(t));
    const copy = formatRunnerNewOrderNotification(order);
    title = copy.title;
    body = copy.body;
    type = "order_created";
  } else if (opts.event === "accepted") {
    if (opts.auth.uid !== order.runnerUid) {
      throw new Error("Not allowed for this order.");
    }
    if (order.status !== "accepted" && order.status !== "assigned") return 0;

    const customerTokens = await tokensForUid(order.customerId);
    // Sandbox: only buzz Andrew devices for the customer accept ping too.
    const customerMessages: ExpoMessage[] = (
      order.isTest
        ? isSandboxTester({
            email: order.customerEmail,
            uid: order.customerId,
          })
          ? customerTokens
          : []
        : customerTokens
    )
      .slice(0, 40)
      .map((to) => ({
        to,
        title: "Runner accepted your order",
        body: order.runnerName
          ? `${order.runnerName} is picking up your GraceRun order.`
          : "A runner is picking up your GraceRun order.",
        sound: "default" as const,
        channelId: "orders" as const,
        data: { orderId: order.id, type: "order_accepted" },
      }));

    const skipUids = new Set(
      [order.runnerUid, order.customerId].filter(Boolean) as string[],
    );
    const rows = filterSandboxRecipients(order, await listRunnerPushTokensRest());
    const otherRunnerTokens: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (skipUids.has(row.uid)) continue;
      for (const token of row.tokens) {
        if (seen.has(token)) continue;
        seen.add(token);
        otherRunnerTokens.push(token);
      }
    }
    const collapseId = pendingOrderCollapseId(order.id);
    const takenMessages: ExpoMessage[] = otherRunnerTokens.slice(0, 40).map((to) => ({
      to,
      title: "Order taken",
      body: "Another runner accepted this GraceRun order.",
      sound: null,
      channelId: "orders" as const,
      collapseId,
      data: { orderId: order.id, type: "order_taken" },
    }));

    return sendExpo([...customerMessages, ...takenMessages]);
  } else if (opts.event === "lobby") {
    if (opts.auth.uid !== order.runnerUid) {
      throw new Error("Not allowed for this order.");
    }
    if (
      order.status !== "accepted" &&
      order.status !== "assigned" &&
      order.status !== "purchased"
    ) {
      return 0;
    }
    if (
      order.isTest &&
      !isSandboxTester({
        email: order.customerEmail,
        uid: order.customerId,
      })
    ) {
      return 0;
    }
    tokens = await tokensForUid(order.customerId);
    const lobby =
      (order.lobbyPoint || "the lobby").trim() || "the lobby";
    title = "Runner is at the lobby";
    body = order.runnerName
      ? `${order.runnerName} is at ${lobby} with your order.`
      : `Your runner is at ${lobby} with your order.`;
    type = "order_lobby";
  } else if (opts.event === "cancelled") {
    // Customer (or admin) cancel — quiet-collapse the pending-order buzz for runners.
    const isCustomer = opts.auth.uid === order.customerId;
    const isAdminUser = !isCustomer ? await isAdminUidRest(opts.auth.uid) : false;
    if (!isCustomer && !isAdminUser) {
      throw new Error("Not allowed for this order.");
    }

    const skipUids = new Set(
      [order.customerId, order.runnerUid].filter(Boolean) as string[],
    );
    const rows = filterSandboxRecipients(order, await listRunnerPushTokensRest());
    const runnerTokens: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (skipUids.has(row.uid)) continue;
      for (const token of row.tokens) {
        if (seen.has(token)) continue;
        seen.add(token);
        runnerTokens.push(token);
      }
    }
    const collapseId = pendingOrderCollapseId(order.id);
    const cancelMessages: ExpoMessage[] = runnerTokens.slice(0, 40).map((to) => ({
      to,
      title: "Order cancelled",
      body: "This GraceRun order was cancelled.",
      sound: null,
      channelId: "orders" as const,
      collapseId,
      data: { orderId: order.id, type: "order_cancelled" },
    }));
    return sendExpo(cancelMessages);
  } else {
    const isCustomer = opts.auth.uid === order.customerId;
    const isRunner = opts.auth.uid === order.runnerUid;
    if (!isCustomer && !isRunner) throw new Error("Not allowed for this order.");
    if (!isChatActive(order.status)) return 0;
    if (order.isTest) {
      const allowed =
        isSandboxTester({ email: order.customerEmail, uid: order.customerId }) ||
        isSandboxTester({ email: order.runnerEmail, uid: order.runnerUid });
      if (!allowed) return 0;
    }
    const target = isCustomer ? order.runnerUid : order.customerId;
    tokens = await tokensForUid(target);
    title = "New GraceRun message";
    body = preview || "Open the order to read the chat.";
    type = "chat";
  }

  const collapseId =
    opts.event === "created" ? pendingOrderCollapseId(order.id) : undefined;
  const messages: ExpoMessage[] = tokens.slice(0, 40).map((to) => ({
    to,
    title,
    body,
    sound: "default",
    channelId: "orders",
    ...(collapseId ? { collapseId } : {}),
    data: { orderId: order.id, type },
  }));
  return sendExpo(messages);
}

/**
 * Support inbox push:
 * - Customer message → all admin devices (except sender)
 * - Admin reply → that customer's devices
 */
export async function dispatchSupportPush(opts: {
  auth: RestAuthed;
  threadUserId: string;
  preview?: string;
}): Promise<number> {
  const threadUserId = opts.threadUserId.trim();
  if (!threadUserId || threadUserId.length > 128) {
    throw new Error("Missing support thread.");
  }

  const preview = (opts.preview ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const fromCustomer = opts.auth.uid === threadUserId;

  let tokens: string[] = [];
  let title = "GraceRun support";
  let body = preview || "New support message.";
  let type = "support";

  if (fromCustomer) {
    tokens = await listAdminPushTokensRest(opts.auth.uid);
    title = "New support message";
    body = preview || "A customer messaged support.";
    type = "support_admin";
  } else {
    const admin = await isAdminUidRest(opts.auth.uid);
    if (!admin) throw new Error("Not allowed for this support thread.");
    tokens = await tokensForUid(threadUserId);
    title = "GraceRun replied";
    body = preview || "Open Contact Support to read the reply.";
    type = "support_customer";
  }

  const messages: ExpoMessage[] = tokens.slice(0, 40).map((to) => ({
    to,
    title,
    body,
    sound: "default",
    channelId: "orders",
    data: { userId: threadUserId, type },
  }));
  return sendExpo(messages);
}

/** New signup → buzz every admin device (Andrew / James / Edris, etc.). */
export async function dispatchSignupPush(opts: {
  fullName: string;
  email: string;
  campus?: string;
  skipUid?: string;
}): Promise<number> {
  const tokens = await listAdminPushTokensRest(opts.skipUid);
  const name = opts.fullName.trim() || "New user";
  const campus = opts.campus?.trim();
  const body = campus
    ? `${name} · ${opts.email} · ${campus}`
    : `${name} · ${opts.email}`;
  const messages: ExpoMessage[] = tokens.slice(0, 40).map((to) => ({
    to,
    title: "New GraceRun signup",
    body: body.slice(0, 120),
    sound: "default",
    channelId: "orders",
    data: { type: "signup", email: opts.email },
  }));
  return sendExpo(messages);
}
