import {
  addMockOrder,
  getMockActiveOrders,
  getMockOrderById,
  getMockPendingOrders,
  getMockRunnerOrders,
} from "./mock-orders";
import { collectionName, isStagingApp, storagePath } from "./app-env";
import {
  isOverOrderLimit,
  ORDER_LIMIT_MESSAGE,
  resolveSpecialInstructions,
} from "./constants";
import type { Order, OrderItem, OrderStatus, PriceAdjustmentStatus } from "./types";
import type { CampusId } from "./campus";
import {
  ACTIVE_ORDER_LIMIT_MESSAGE,
  CUSTOMER_DEADLINE_REMINDER_MS,
  CUSTOMER_PAY_WINDOW_MS,
  customerDeadlineOf,
  countsTowardCustomerOrderPlacementCap,
  isAbandonedUnpaidCheckout,
  isActiveCustomerOrderStatus,
  canCustomerCancelOrder,
  isClaimableOrderStatus,
  isCustomerPaymentOpen,
  isRunnerDeliveryOpen,
  isVisibleOnRunnerBoard,
  MAX_ACTIVE_CUSTOMER_ORDERS,
  normalizeOrderStatus,
  RUNNER_DEADLINE_REMINDER_MS,
  RUNNER_DELIVERY_WINDOW_MS,
  runnerDeadlineOf,
} from "./order-status";
import { assertNoUndefined, omitUndefined } from "./omit-undefined";
import { assertSignedInCustomerForOrder } from "./auth";
import { getDb, getFirebaseStorage, isFirebaseConfigured } from "./firebase";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  updateDoc,
  where,
  Timestamp,
  deleteField,
  type DocumentData,
  type UpdateData,
} from "firebase/firestore";
import { ref, uploadBytes, getDownloadURL } from "firebase/storage";

const ORDERS_COLLECTION = collectionName("orders");

function orderPatch(data: Record<string, unknown>): UpdateData<DocumentData> {
  return omitUndefined(data) as UpdateData<DocumentData>;
}
const ORDER_HISTORY_KEY = isStagingApp()
  ? "fusion_order_history_test"
  : "fusion_order_history";
let memoryHistoryIds: string[] = [];

function readHistoryIds(): string[] {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(ORDER_HISTORY_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    }
  } catch {
    // use memory
  }
  return memoryHistoryIds;
}

function writeHistoryIds(ids: string[]): void {
  memoryHistoryIds = ids;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(ORDER_HISTORY_KEY, JSON.stringify(ids));
    }
  } catch {
    // memory only (React Native)
  }
}

export function saveOrderToHistory(orderId: string): void {
  const ids = readHistoryIds();
  if (!ids.includes(orderId)) {
    writeHistoryIds([orderId, ...ids].slice(0, 50));
  }
}

export function getOrderHistoryIds(): string[] {
  return readHistoryIds();
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (value && typeof value === "object" && "toDate" in value) {
    return (value as Timestamp).toDate();
  }
  return new Date(String(value));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseItems(raw: unknown): Order["items"] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const row = item as Record<string, unknown>;
    const itemId = String(row.itemId ?? "");
    const isCustom =
      row.isCustom === true ||
      itemId.startsWith("custom-") ||
      itemId.startsWith("custom:");
    return {
      itemId,
      name: String(row.name ?? ""),
      price: Number(row.price ?? 0),
      quantity: Number(row.quantity ?? 0),
      weightKg: row.weightKg != null ? Number(row.weightKg) : undefined,
      actualPrice: row.actualPrice != null ? Number(row.actualPrice) : undefined,
      isCustom: isCustom || undefined,
    };
  });
}

function parseOrder(id: string, data: Record<string, unknown>): Order {
  const loc = data.runnerLocation as Record<string, unknown> | undefined;
  const items = parseItems(data.items);
  const orderChannelRaw = String(data.orderChannel ?? "").trim().toLowerCase();
  const orderChannel =
    orderChannelRaw === "canteen" ||
    orderChannelRaw === "fusion" ||
    orderChannelRaw === "taste"
      ? (orderChannelRaw as Order["orderChannel"])
      : items.some((item) => item.itemId.startsWith("canteen:"))
        ? ("canteen" as const)
        : undefined;
  const campusRaw = String(data.campus ?? "").trim().toLowerCase();
  const campus =
    campusRaw === "cuhk" || campusRaw === "cityu"
      ? (campusRaw as Order["campus"])
      : undefined;
  return {
    id,
    sessionId: String(data.sessionId ?? ""),
    customerId: String(data.customerId ?? data.sessionId ?? ""),
    customerName: data.customerName ? String(data.customerName) : undefined,
    customerEmail: data.customerEmail ? String(data.customerEmail) : undefined,
    customerPhone: data.customerPhone ? String(data.customerPhone) : undefined,
    customerAvatarId: data.customerAvatarId
      ? String(data.customerAvatarId)
      : undefined,
    customerPhotoURL: data.customerPhotoURL
      ? String(data.customerPhotoURL)
      : data.customerPhotoUrl
        ? String(data.customerPhotoUrl)
        : undefined,
    campus,
    orderChannel,
    canteenRestaurantId: data.canteenRestaurantId
      ? String(data.canteenRestaurantId)
      : undefined,
    items,
    status: normalizeOrderStatus(String(data.status ?? "pending")),
    college: String(data.college ?? ""),
    hall: String(data.hall ?? ""),
    roomNumber: data.roomNumber ? String(data.roomNumber) : undefined,
    lobbyPoint: String(data.lobbyPoint ?? ""),
    zone: (() => {
      const z = Number(data.zone);
      return z === 1 || z === 2 || z === 3 ? z : undefined;
    })(),
    totalWeight: data.totalWeight != null ? Number(data.totalWeight) : undefined,
    customerNote: data.customerNote ? String(data.customerNote) : undefined,
    runnerNote: data.runnerNote ? String(data.runnerNote) : undefined,
    subtotal: Number(data.subtotal ?? 0),
    deliveryFee: Number(data.deliveryFee ?? 5),
    heavyBagSurcharge:
      data.heavyBagSurcharge != null
        ? Number(data.heavyBagSurcharge)
        : undefined,
    tip: data.tip != null ? Number(data.tip) : undefined,
    total: Number(data.total ?? 0),
    discountApplied:
      data.discountApplied != null ? Boolean(data.discountApplied) : undefined,
    discountAmount:
      data.discountAmount != null ? Number(data.discountAmount) : undefined,
    runnerCollege: data.runnerCollege ? String(data.runnerCollege) : undefined,
    canteenCollege: data.canteenCollege ? String(data.canteenCollege) : undefined,
    // Strict true only — Boolean("false") would wrongly treat capture as settled.
    paymentReceived: data.paymentReceived === true,
    paymentMethod: data.paymentMethod as Order["paymentMethod"],
    paymentProvider: data.paymentProvider
      ? String(data.paymentProvider)
      : undefined,
    awaitingOnlinePayment:
      data.awaitingOnlinePayment == null
        ? undefined
        : data.awaitingOnlinePayment === true,
    airwallexPaymentIntentId: data.airwallexPaymentIntentId
      ? String(data.airwallexPaymentIntentId)
      : undefined,
    airwallexPaidAmount:
      data.airwallexPaidAmount != null
        ? Number(data.airwallexPaidAmount)
        : undefined,
    airwallexPaidCurrency: data.airwallexPaidCurrency
      ? String(data.airwallexPaidCurrency)
      : undefined,
    finalTotal: data.finalTotal != null ? Number(data.finalTotal) : undefined,
    amountPaidByRunner:
      data.amountPaidByRunner != null
        ? Number(data.amountPaidByRunner)
        : data.finalTotal != null
          ? Number(data.finalTotal)
          : undefined,
    receiptUrl: data.receiptUrl ? String(data.receiptUrl) : undefined,
    fpsReceiptUrl: data.fpsReceiptUrl ? String(data.fpsReceiptUrl) : undefined,
    bankStatementUrl: data.bankStatementUrl
      ? String(data.bankStatementUrl)
      : undefined,
    customerNameOnReceipt: Boolean(data.customerNameOnReceipt),
    runnerVerified: Boolean(data.runnerVerified),
    adminVerified: Boolean(data.adminVerified),
    customerPaidAt: data.customerPaidAt ? toDate(data.customerPaidAt) : undefined,
    runnerPaidAt: data.runnerPaidAt ? toDate(data.runnerPaidAt) : undefined,
    runnerEmail: data.runnerEmail ? String(data.runnerEmail) : undefined,
    acceptedAt: data.acceptedAt ? toDate(data.acceptedAt) : undefined,
    purchasedAt: data.purchasedAt
      ? toDate(data.purchasedAt)
      : data.pickedUpAt
        ? toDate(data.pickedUpAt)
        : undefined,
    runnerPaymentMethod: data.runnerPaymentMethod as Order["runnerPaymentMethod"],
    runnerPaymentId: data.runnerPaymentId
      ? String(data.runnerPaymentId)
      : undefined,
    runnerId: data.runnerId ? String(data.runnerId) : undefined,
    runnerUid: data.runnerUid ? String(data.runnerUid) : undefined,
    runnerName: data.runnerName ? String(data.runnerName) : undefined,
    runnerStudentId: data.runnerStudentId
      ? String(data.runnerStudentId)
      : undefined,
    runnerAvatarId: data.runnerAvatarId
      ? String(data.runnerAvatarId)
      : undefined,
    runnerPhotoURL: data.runnerPhotoURL
      ? String(data.runnerPhotoURL)
      : data.runnerPhotoUrl
        ? String(data.runnerPhotoUrl)
        : undefined,
    runnerRating: data.runnerRating != null ? Number(data.runnerRating) : undefined,
    deliveryPhotoUrl: data.deliveryPhotoUrl
      ? String(data.deliveryPhotoUrl)
      : undefined,
    estimatedDeliveryAt: data.estimatedDeliveryAt
      ? toDate(data.estimatedDeliveryAt)
      : undefined,
    isScheduled: data.isScheduled === true,
    scheduledFor: data.scheduledFor ? toDate(data.scheduledFor) : undefined,
    isTest: data.isTest === true ? true : undefined,
    createdAt: toDate(data.createdAt),
    updatedAt: toDate(data.updatedAt),
    pickedUpAt: data.pickedUpAt ? toDate(data.pickedUpAt) : undefined,
    deliveredAt: data.deliveredAt ? toDate(data.deliveredAt) : undefined,
    runnerDeadline: data.runnerDeadline ? toDate(data.runnerDeadline) : undefined,
    customerDeadline: data.customerDeadline
      ? toDate(data.customerDeadline)
      : undefined,
    runnerWarningCount:
      data.runnerWarningCount != null ? Number(data.runnerWarningCount) : undefined,
    customerWarningCount:
      data.customerWarningCount != null
        ? Number(data.customerWarningCount)
        : undefined,
    runnerExpiredAt: data.runnerExpiredAt
      ? toDate(data.runnerExpiredAt)
      : undefined,
    customerOverdueAt: data.customerOverdueAt
      ? toDate(data.customerOverdueAt)
      : undefined,
    runnerReminderSentAt: data.runnerReminderSentAt
      ? toDate(data.runnerReminderSentAt)
      : undefined,
    customerReminderSentAt: data.customerReminderSentAt
      ? toDate(data.customerReminderSentAt)
      : undefined,
    adminMissedNotifiedAt: data.adminMissedNotifiedAt
      ? toDate(data.adminMissedNotifiedAt)
      : undefined,
    lastEscalatedAt: data.lastEscalatedAt
      ? toDate(data.lastEscalatedAt)
      : undefined,
    estimatedSubtotal:
      data.estimatedSubtotal != null ? Number(data.estimatedSubtotal) : undefined,
    actualSubtotal:
      data.actualSubtotal != null ? Number(data.actualSubtotal) : undefined,
    priceDifference:
      data.priceDifference != null ? Number(data.priceDifference) : undefined,
    priceAdjustmentStatus: data.priceAdjustmentStatus as
      | PriceAdjustmentStatus
      | undefined,
    refundAmount: data.refundAmount != null ? Number(data.refundAmount) : undefined,
    refundedAt: data.refundedAt ? toDate(data.refundedAt) : undefined,
    topUpCollectedAt: data.topUpCollectedAt
      ? toDate(data.topUpCollectedAt)
      : undefined,
    topUpCollectedAmount:
      data.topUpCollectedAmount != null
        ? Number(data.topUpCollectedAmount)
        : undefined,
    tillPricesSubmittedAt: data.tillPricesSubmittedAt
      ? toDate(data.tillPricesSubmittedAt)
      : undefined,
    customerApprovedPriceAt: data.customerApprovedPriceAt
      ? toDate(data.customerApprovedPriceAt)
      : undefined,
    // Pay-before: missing field means customer-funded checkout (not platform float).
    fusionPaidByPlatform: data.fusionPaidByPlatform === true,
    runnerLocation:
      loc && typeof loc.lat === "number" && typeof loc.lng === "number"
        ? {
            lat: Number(loc.lat),
            lng: Number(loc.lng),
            updatedAt: loc.updatedAt ? toDate(loc.updatedAt) : new Date(),
          }
        : undefined,
  };
}

export function orderActualSubtotal(items: OrderItem[]): number {
  return round2(
    items.reduce(
      (sum, item) => sum + (item.actualPrice ?? item.price) * item.quantity,
      0,
    ),
  );
}

export function orderGrandTotal(
  subtotal: number,
  deliveryFee: number,
  tip = 0,
): number {
  return round2(subtotal + deliveryFee + tip);
}

/**
 * Pay-before till variance (grocery): compare estimated vs actual subtotal.
 * - Under + prepaid → refund_pending for admin
 * - Over → pending_customer approval (then admin top-up)
 * - Equal → lock totals, no adjustment
 * Legacy unpaid under: rewrite totals quietly (customer pays receipt later).
 */
/**
 * Live runner path enters Fusion receipt total (`finalTotal` / amountPaidByRunner).
 * Map that onto prepaid till variance fields (or null when N/A).
 */
/**
 * Net prepaid money after checkout capture:
 *   netCustomerOwes = tillDiff + heavyBag − collegeDiscount
 * Recomputed from stamped fields on every receipt save so till variance cannot
 * erase an accept-time college-discount refund or a heavy-bag top-up.
 */
export function composePrepaidPriceAdjustment(opts: {
  estimatedSubtotal: number;
  actualSubtotal: number;
  deliveryFee: number;
  tip?: number;
  heavyBagSurcharge?: number;
  discountApplied?: boolean;
  discountAmount?: number;
  /** Prior adjustment — keep `approved` when the net top-up did not increase. */
  previousStatus?: PriceAdjustmentStatus;
  previousPriceDifference?: number;
  topUpCollectedAt?: Date | null;
  /** Sticky once > 0 — rules reject runner deletes of collected amount. */
  topUpCollectedAmount?: number;
}): {
  priceDifference: number;
  priceAdjustmentStatus: PriceAdjustmentStatus;
  refundAmount: number | undefined;
  subtotal: number;
  total: number;
  /** Cleared when reopening a top-up gate after admin already collected. */
  topUpCollectedAt?: null;
  /** Cleared only when no collected amount was stamped (rules keep amount sticky). */
  topUpCollectedAmount?: null;
} {
  const tip = opts.tip ?? 0;
  const tillDiff = round2(opts.actualSubtotal - opts.estimatedSubtotal);
  const heavy = Math.max(
    0,
    Math.round(Number(opts.heavyBagSurcharge ?? 0) || 0),
  );
  const discount =
    opts.discountApplied && Number(opts.discountAmount) > 0
      ? round2(Number(opts.discountAmount))
      : 0;
  const net = round2(tillDiff + heavy - discount);

  // Till-under rewrites locked totals; till-over keeps the estimate until approve.
  const subtotal = tillDiff > 0 ? opts.estimatedSubtotal : opts.actualSubtotal;
  const total = orderGrandTotal(subtotal, opts.deliveryFee, tip);

  if (net > 0) {
    const priorDiff = Number(opts.previousPriceDifference ?? 0);
    // Never keep approved solely because a prior top-up was collected — a
    // higher till/heavy net must reopen pending_customer. priceDifference is
    // always the full net; outstanding = net − topUpCollectedAmount.
    const keepApproved =
      opts.previousStatus === "approved" && priorDiff + 0.01 >= net;
    if (keepApproved) {
      return {
        priceDifference: net,
        priceAdjustmentStatus: "approved",
        refundAmount: undefined,
        subtotal,
        total,
      };
    }
    return {
      priceDifference: net,
      priceAdjustmentStatus: "pending_customer",
      refundAmount: undefined,
      subtotal,
      total,
      // Clear "fully collected" stamp so Track/admin show remaining owed after
      // re-approve; topUpCollectedAmount is preserved on the order doc.
      ...(opts.topUpCollectedAt != null ? { topUpCollectedAt: null } : {}),
    };
  }
  const collectedAmt = round2(
    Math.max(0, Number(opts.topUpCollectedAmount ?? 0)),
  );
  // Rules keep collected amount sticky once > 0 — only clear At / unused stamps.
  if (net < 0) {
    return {
      priceDifference: net,
      priceAdjustmentStatus: "refund_pending",
      refundAmount: round2(-net),
      subtotal,
      total,
      topUpCollectedAt: null,
      ...(collectedAmt > 0 ? {} : { topUpCollectedAmount: null }),
    };
  }
  return {
    priceDifference: 0,
    priceAdjustmentStatus: "none",
    refundAmount: undefined,
    subtotal,
    total,
    topUpCollectedAt: null,
    ...(collectedAmt > 0 ? {} : { topUpCollectedAmount: null }),
  };
}

/** Remaining prepaid top-up admin should collect (full net − already collected). */
export function prepaidTopUpOutstanding(order: {
  priceDifference?: number;
  topUpCollectedAmount?: number;
}): number {
  const owed = round2(Number(order.priceDifference ?? 0));
  if (!(owed > 0)) return 0;
  const paid = round2(Math.max(0, Number(order.topUpCollectedAmount ?? 0)));
  return round2(Math.max(0, owed - paid));
}

/** Display total after till/heavy adjustments (includes tip + heavy bag). */
export function prepaidAdjustedGrandTotal(order: {
  actualSubtotal?: number;
  estimatedSubtotal?: number;
  subtotal: number;
  deliveryFee: number;
  tip?: number;
  heavyBagSurcharge?: number;
}): number {
  const sub =
    order.actualSubtotal ?? order.estimatedSubtotal ?? order.subtotal;
  return round2(
    Number(sub) +
      Number(order.deliveryFee ?? 0) +
      Math.max(0, Number(order.tip ?? 0)) +
      Math.max(0, Math.round(Number(order.heavyBagSurcharge ?? 0) || 0)),
  );
}

/**
 * Customer/admin-facing explanation for prepaid refund_pending after
 * till / heavy-bag / college-discount netting.
 */
export function describePrepaidRefundPending(
  order: {
    status?: string;
    refundAmount?: number;
    total?: number;
    discountApplied?: boolean;
    discountAmount?: number;
    heavyBagSurcharge?: number;
    priceDifference?: number;
  },
  opts?: { payoutChannels?: boolean },
): string {
  const payout =
    opts?.payoutChannels === false
      ? "within 3–5 business days."
      : "within 3–5 business days via card, PayMe, or FPS.";
  const refund = round2(
    Number(
      order.refundAmount ??
        (order.status === "cancelled" ? order.total : 0) ??
        0,
    ),
  );
  if (order.status === "cancelled") {
    return `Order cancelled. You will be refunded $${refund} ${payout}`;
  }

  const discount =
    order.discountApplied && Number(order.discountAmount) > 0
      ? round2(Number(order.discountAmount))
      : 0;
  const heavy = Math.max(
    0,
    Math.round(Number(order.heavyBagSurcharge ?? 0) || 0),
  );
  // Reconstruct tillDiff from net: −refund = tillDiff + heavy − discount
  const tillDiff = round2(-refund - heavy + discount);
  const bits: string[] = [];
  if (discount > 0) bits.push(`college discount −$${discount}`);
  if (tillDiff < -0.001) bits.push(`till $${round2(-tillDiff)} under estimate`);
  if (tillDiff > 0.001) bits.push(`till +$${tillDiff} over estimate`);
  if (heavy > 0) bits.push(`heavy bag +$${heavy}`);

  if (bits.length === 0) {
    return `You will be refunded $${refund} ${payout}`;
  }
  if (bits.length === 1 && discount > 0 && Math.abs(refund - discount) < 0.02) {
    return `College discount (−$${discount}) applied after checkout. You will be refunded $${refund} ${payout}`;
  }
  return `Refund pending (${bits.join(", ")}). You will be refunded $${refund} ${payout}`;
}

export function prepaidReceiptVarianceFields(
  order: {
    paymentReceived?: boolean;
    orderChannel?: string;
    status: OrderStatus;
    estimatedSubtotal?: number;
    subtotal: number;
    deliveryFee: number;
    tip?: number;
    heavyBagSurcharge?: number;
    discountApplied?: boolean;
    discountAmount?: number;
    priceAdjustmentStatus?: PriceAdjustmentStatus;
    priceDifference?: number;
    topUpCollectedAt?: Date | null;
    topUpCollectedAmount?: number;
  },
  receiptSubtotal: number,
): null | {
  estimatedSubtotal: number;
  actualSubtotal: number;
  amountPaidByRunner: number;
  finalTotal: number;
  priceDifference: number;
  priceAdjustmentStatus: PriceAdjustmentStatus;
  refundAmount: number | undefined;
  subtotal: number;
  total: number;
  topUpCollectedAt?: null;
  topUpCollectedAmount?: null;
} {
  if (!order.paymentReceived) return null;
  if (order.orderChannel === "canteen") return null;
  // Cancelled orders must not be overwritten by till variance.
  if (order.status === "cancelled") return null;
  const estimatedSubtotal = order.estimatedSubtotal ?? order.subtotal;
  const actualSubtotal = round2(receiptSubtotal);
  if (!(actualSubtotal > 0)) return null;
  // After admin already paid a prepaid refund, do not re-net that discount into
  // a new till pass (would under-charge top-ups). Fresh till/heavy only.
  const discountAlreadySettled =
    order.priceAdjustmentStatus === "refunded";
  const adj = composePrepaidPriceAdjustment({
    estimatedSubtotal,
    actualSubtotal,
    deliveryFee: order.deliveryFee,
    tip: order.tip ?? 0,
    heavyBagSurcharge: order.heavyBagSurcharge,
    discountApplied: discountAlreadySettled ? false : order.discountApplied,
    discountAmount: discountAlreadySettled ? 0 : order.discountAmount,
    previousStatus: discountAlreadySettled
      ? "none"
      : order.priceAdjustmentStatus,
    previousPriceDifference: discountAlreadySettled
      ? 0
      : order.priceDifference,
    topUpCollectedAt: order.topUpCollectedAt,
    topUpCollectedAmount: order.topUpCollectedAmount,
  });
  return {
    estimatedSubtotal,
    actualSubtotal,
    amountPaidByRunner: actualSubtotal,
    finalTotal: actualSubtotal,
    ...adj,
  };
}

export function computeTillPriceAdjustment(opts: {
  estimatedSubtotal: number;
  actualSubtotal: number;
  deliveryFee: number;
  tip?: number;
  paymentReceived: boolean;
}): {
  priceDifference: number;
  priceAdjustmentStatus: PriceAdjustmentStatus;
  refundAmount: number | undefined;
  subtotal: number;
  total: number;
} {
  const tip = opts.tip ?? 0;
  const priceDifference = round2(opts.actualSubtotal - opts.estimatedSubtotal);
  if (priceDifference < 0) {
    const subtotal = opts.actualSubtotal;
    const total = orderGrandTotal(subtotal, opts.deliveryFee, tip);
    if (opts.paymentReceived) {
      return {
        priceDifference,
        priceAdjustmentStatus: "refund_pending",
        refundAmount: round2(-priceDifference),
        subtotal,
        total,
      };
    }
    return {
      priceDifference,
      priceAdjustmentStatus: "none",
      refundAmount: undefined,
      subtotal,
      total,
    };
  }
  if (priceDifference > 0) {
    return {
      priceDifference,
      priceAdjustmentStatus: "pending_customer",
      refundAmount: undefined,
      subtotal: opts.estimatedSubtotal,
      total: orderGrandTotal(opts.estimatedSubtotal, opts.deliveryFee, tip),
    };
  }
  const subtotal = opts.actualSubtotal;
  const total = orderGrandTotal(subtotal, opts.deliveryFee, tip);
  return {
    priceDifference: 0,
    priceAdjustmentStatus: "none",
    refundAmount: undefined,
    subtotal,
    total,
  };
}

function serializeOrderItemForFirestore(item: OrderItem): Record<string, unknown> {
  return omitUndefined({
    itemId: item.itemId,
    name: item.name,
    price: item.price,
    quantity: item.quantity,
    weightKg: item.weightKg,
    actualPrice: item.actualPrice,
    isCustom: item.isCustom === true ? true : undefined,
  } as Record<string, unknown>);
}

/**
 * Single Firestore create payload for orders. Strips every nested `undefined`
 * (callers may spread optional fields freely) and throws if any remain.
 */
export function buildCreateOrderFirestorePayload(
  order: Omit<Order, "id" | "createdAt" | "updatedAt">,
  now: Date = new Date(),
): Record<string, unknown> {
  const orderWithNotes = {
    ...order,
    customerNote: resolveSpecialInstructions(order.customerNote),
  };

  const payload = omitUndefined({
    ...orderWithNotes,
    items: (orderWithNotes.items ?? []).map(serializeOrderItemForFirestore),
    status: "pending",
    // Pay-before-delivery: customer funds checkout; platform does not float grocery.
    fusionPaidByPlatform: order.fusionPaidByPlatform === true,
    estimatedSubtotal: order.estimatedSubtotal ?? order.subtotal,
    createdAt: Timestamp.fromDate(now),
    updatedAt: Timestamp.fromDate(now),
    estimatedDeliveryAt: order.estimatedDeliveryAt
      ? Timestamp.fromDate(order.estimatedDeliveryAt)
      : undefined,
    scheduledFor: order.scheduledFor
      ? Timestamp.fromDate(order.scheduledFor)
      : undefined,
    isScheduled: order.isScheduled === true ? true : undefined,
    isTest: order.isTest === true ? true : undefined,
  } as Record<string, unknown>);

  assertNoUndefined(payload, "createOrder");
  return payload;
}

export async function createOrder(
  order: Omit<Order, "id" | "createdAt" | "updatedAt">,
): Promise<string> {
  if (isOverOrderLimit(order.subtotal)) {
    throw new Error(ORDER_LIMIT_MESSAGE);
  }
  assertSignedInCustomerForOrder({
    customerId: order.customerId,
    customerEmail: order.customerEmail,
  });
  if (order.customerId) {
    // Placement cap: in-flight delivery only (pending|paid|accepted|purchased).
    // Clear stale unpaid checkouts first so abandoned Airwallex attempts do not
    // permanently burn the 2-order cap. Delivered tickets never count.
    try {
      await cancelAbandonedUnpaidCheckouts(order.customerId);
      const inFlight = await fetchInFlightCustomerOrders(order.customerId);
      if (inFlight.length >= MAX_ACTIVE_CUSTOMER_ORDERS) {
        throw new Error(ACTIVE_ORDER_LIMIT_MESSAGE);
      }
    } catch (err) {
      if (err instanceof Error && err.message === ACTIVE_ORDER_LIMIT_MESSAGE) {
        throw err;
      }
      console.warn("createOrder: skipped in-flight order cap check", err);
    }
  }
  const now = new Date();
  const id = `FE-${Math.floor(1000 + Math.random() * 9000)}`;

  if (isFirebaseConfigured()) {
    try {
      const payload = buildCreateOrderFirestorePayload(order, now);
      const ref = await addDoc(collection(getDb(), ORDERS_COLLECTION), payload);
      return ref.id;
    } catch (err) {
      console.error("createOrder Firestore failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not save order. Try again.");
    }
  }

  const orderWithNotes = {
    ...order,
    customerNote: resolveSpecialInstructions(order.customerNote),
  };
  const fullOrder: Order = {
    ...orderWithNotes,
    id,
    status: "pending",
    fusionPaidByPlatform: order.fusionPaidByPlatform === true,
    estimatedSubtotal: order.estimatedSubtotal ?? order.subtotal,
    createdAt: now,
    updatedAt: now,
  };
  addMockOrder(fullOrder);
  saveOrderToHistory(id);
  return id;
}

export async function fetchOrder(orderId: string): Promise<Order | null> {
  if (isFirebaseConfigured()) {
    try {
      const snap = await getDoc(doc(getDb(), ORDERS_COLLECTION, orderId));
      if (snap.exists()) {
        return parseOrder(snap.id, snap.data() as Record<string, unknown>);
      }
    } catch {
      // fallback
    }
  }

  return getMockOrderById(orderId) ?? null;
}

/** Live single-order updates (payment webhooks, runner status, etc.). */
export function subscribeOrder(
  orderId: string,
  onOrder: (order: Order | null) => void,
  onError?: (err: Error) => void,
): () => void {
  if (!orderId) {
    onOrder(null);
    return () => undefined;
  }
  if (!isFirebaseConfigured()) {
    onOrder(getMockOrderById(orderId) ?? null);
    return () => undefined;
  }
  return onSnapshot(
    doc(getDb(), ORDERS_COLLECTION, orderId),
    (snap) => {
      if (!snap.exists()) {
        onOrder(null);
        return;
      }
      onOrder(parseOrder(snap.id, snap.data() as Record<string, unknown>));
    },
    (err) => {
      console.error("subscribeOrder Firestore failed", err);
      onError?.(err instanceof Error ? err : new Error(String(err)));
    },
  );
}

export class SelfPickupError extends Error {
  constructor() {
    super("You cannot pick up your own order.");
    this.name = "SelfPickupError";
  }
}

export class OrderAlreadyTakenError extends Error {
  constructor() {
    super("This order was already accepted by another runner.");
    this.name = "OrderAlreadyTakenError";
  }
}

function filterOwnOrders(orders: Order[], excludeCustomerId?: string): Order[] {
  if (!excludeCustomerId) return orders;
  return orders.filter((o) => o.customerId !== excludeCustomerId);
}

/** Orders placed before multi-campus have no `campus`; they are all CUHK. */
export function orderCampus(order: Pick<Order, "campus">): CampusId {
  return order.campus ?? "cuhk";
}

function filterCampusOrders(orders: Order[], campus?: CampusId): Order[] {
  if (!campus) return orders;
  return orders.filter((o) => orderCampus(o) === campus);
}

/**
 * Public runner job board / pending-count: claimable + non-test only.
 * Pay-before: claimable = paid (see isVisibleOnRunnerBoard).
 */
function filterRunnerBoardOrders(orders: Order[]): Order[] {
  return orders.filter((o) => isVisibleOnRunnerBoard(o));
}

const ORDER_PAGE_SIZE = 100;

function parseSnapshotDocs(
  docs: { id: string; data: () => unknown }[],
): Order[] {
  return docs.map((d) =>
    parseOrder(d.id, d.data() as Record<string, unknown>),
  );
}

function byNewestFirst(a: Order, b: Order): number {
  return b.createdAt.getTime() - a.createdAt.getTime();
}

/**
 * Security rules only allow queries they can prove are scoped, so every read
 * below filters on the field the matching `list` rule checks. Widening one of
 * these queries without updating firestore.rules will fail with
 * "Missing or insufficient permissions".
 */
export async function fetchPendingOrders(
  excludeCustomerId?: string,
  campus?: CampusId,
): Promise<Order[]> {
  return filterRunnerBoardOrders(
    filterCampusOrders(
      await fetchUnscopedPendingOrders(excludeCustomerId),
      campus,
    ),
  );
}

async function fetchUnscopedPendingOrders(
  excludeCustomerId?: string,
): Promise<Order[]> {
  if (isFirebaseConfigured()) {
    try {
      // Pay-before-delivery: paid + paymentReceived (rules require both).
      const snap = await getDocs(
        query(
          collection(getDb(), ORDERS_COLLECTION),
          where("status", "==", "paid"),
          where("paymentReceived", "==", true),
          orderBy("createdAt", "desc"),
          limit(ORDER_PAGE_SIZE),
        ),
      );
      return filterOwnOrders(
        parseSnapshotDocs(snap.docs).filter(
          (o) => !o.runnerId && isClaimableOrderStatus(o.status),
        ),
        excludeCustomerId,
      );
    } catch (err) {
      console.error("fetchPendingOrders Firestore failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not load available orders.");
    }
  }

  return filterOwnOrders(
    getMockPendingOrders().filter(
      (o) => !o.runnerId && isClaimableOrderStatus(o.status),
    ),
    excludeCustomerId,
  );
}

/**
 * Live job-board feed for runners. Matches `fetchPendingOrders`
 * (`status == paid` + `paymentReceived` for pay-before-delivery). Unassigned
 * orders are filtered client-side (`runnerId` null/missing).
 */
export function subscribePendingOrders(
  onOrders: (orders: Order[]) => void,
  options?: {
    excludeCustomerId?: string;
    /** Only show jobs on the runner's own campus. */
    campus?: CampusId;
    onError?: (err: Error) => void;
  },
): () => void {
  const emit = (orders: Order[]) => {
    onOrders(
      filterRunnerBoardOrders(
        filterCampusOrders(
          filterOwnOrders(
            orders.filter((o) => !o.runnerId),
            options?.excludeCustomerId,
          ),
          options?.campus,
        ),
      ),
    );
  };

  if (isFirebaseConfigured()) {
    try {
      const q = query(
        collection(getDb(), ORDERS_COLLECTION),
        where("status", "==", "paid"),
        where("paymentReceived", "==", true),
        orderBy("createdAt", "desc"),
        limit(ORDER_PAGE_SIZE),
      );
      return onSnapshot(
        q,
        (snap) => {
          emit(
            parseSnapshotDocs(snap.docs).filter((o) =>
              isClaimableOrderStatus(o.status),
            ),
          );
        },
        (err) => {
          console.error("subscribePendingOrders Firestore failed", err);
          options?.onError?.(
            err instanceof Error ? err : new Error(String(err)),
          );
          onOrders([]);
        },
      );
    } catch (err) {
      console.error("subscribePendingOrders setup failed", err);
      options?.onError?.(
        err instanceof Error ? err : new Error(String(err)),
      );
      onOrders([]);
      return () => undefined;
    }
  }

  emit(getMockPendingOrders());
  const interval = setInterval(() => {
    emit(getMockPendingOrders());
  }, 3000);
  return () => clearInterval(interval);
}

/** Order history for the signed-in customer, keyed on their auth uid. */
export async function fetchOrdersByCustomer(
  customerId: string,
): Promise<Order[]> {
  if (!customerId) return [];
  if (isFirebaseConfigured()) {
    try {
      const snap = await getDocs(
        query(
          collection(getDb(), ORDERS_COLLECTION),
          where("customerId", "==", customerId),
          orderBy("createdAt", "desc"),
          limit(ORDER_PAGE_SIZE),
        ),
      );
      return parseSnapshotDocs(snap.docs);
    } catch (err) {
      console.error("fetchOrdersByCustomer Firestore failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not load your orders.");
    }
  }

  return [];
}

export async function fetchActiveCustomerOrders(
  customerId: string,
): Promise<Order[]> {
  const orders = await fetchOrdersByCustomer(customerId);
  return orders.filter((order) => isActiveCustomerOrderStatus(order.status));
}

/** Orders that count toward MAX_ACTIVE_CUSTOMER_ORDERS on place. */
export async function fetchInFlightCustomerOrders(
  customerId: string,
): Promise<Order[]> {
  const orders = await fetchOrdersByCustomer(customerId);
  const now = Date.now();
  return orders.filter((order) =>
    countsTowardCustomerOrderPlacementCap(order.status, order, now),
  );
}

/**
 * Auto-cancel stale unpaid checkouts so Track/banners clear and the placement
 * cap is not permanently burned by abandoned Airwallex attempts.
 */
export async function cancelAbandonedUnpaidCheckouts(
  customerId: string,
  now = Date.now(),
): Promise<string[]> {
  const orders = await fetchOrdersByCustomer(customerId);
  const abandoned = orders.filter((order) =>
    isAbandonedUnpaidCheckout(order, now),
  );
  const cancelled: string[] = [];
  for (const order of abandoned) {
    try {
      await cancelOrder(order.id, customerId);
      cancelled.push(order.id);
    } catch (err) {
      console.warn("cancelAbandonedUnpaidCheckouts failed", order.id, err);
    }
  }
  return cancelled;
}

/** Live list of the signed-in runner's in-progress jobs. */
export function subscribeRunnerOrders(
  runnerUid: string,
  onOrders: (orders: Order[]) => void,
  onError?: (err: Error) => void,
): () => void {
  if (!runnerUid || !isFirebaseConfigured()) {
    onOrders([]);
    return () => undefined;
  }
  const q = query(
    collection(getDb(), ORDERS_COLLECTION),
    where("runnerUid", "==", runnerUid),
    where("status", "in", ["accepted", "purchased", "assigned", "picked"]),
  );
  return onSnapshot(
    q,
    (snap) => {
      onOrders(parseSnapshotDocs(snap.docs).sort(byNewestFirst));
    },
    (err) => {
      console.error("subscribeRunnerOrders Firestore failed", err);
      onError?.(err instanceof Error ? err : new Error(String(err)));
    },
  );
}

export async function fetchRunnerOrders(runnerUid: string): Promise<Order[]> {
  if (!runnerUid) return [];
  if (isFirebaseConfigured()) {
    try {
      const snap = await getDocs(
        query(
          collection(getDb(), ORDERS_COLLECTION),
          where("runnerUid", "==", runnerUid),
          where("status", "in", ["accepted", "purchased", "assigned", "picked"]),
        ),
      );
      return parseSnapshotDocs(snap.docs).sort(byNewestFirst);
    } catch (err) {
      console.error("fetchRunnerOrders Firestore failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not load your active orders.");
    }
  }

  return getMockRunnerOrders(runnerUid);
}

export async function fetchDeliveredOrdersByRunner(
  runnerUid: string,
): Promise<Order[]> {
  if (!runnerUid) return [];
  if (isFirebaseConfigured()) {
    try {
      const snap = await getDocs(
        query(
          collection(getDb(), ORDERS_COLLECTION),
          where("runnerUid", "==", runnerUid),
          // Pay-before: claimable `paid` is pre-delivery — never a completed job.
          where("status", "in", [
            "delivered",
            "runner_paid",
            "customer_paid",
            "completed",
          ]),
          limit(ORDER_PAGE_SIZE),
        ),
      );
      return parseSnapshotDocs(snap.docs).sort(byNewestFirst);
    } catch (err) {
      console.error("fetchDeliveredOrdersByRunner Firestore failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not load completed deliveries.");
    }
  }

  return getMockRunnerOrders(runnerUid, true);
}

/**
 * @param runnerId doc id in /runners
 * @param runnerUid auth uid of the runner; stored so security rules and the
 *   runner's own order queries can match on request.auth.uid
 * @param payment optional PayMe/FPS + email denormalized onto the order
 * @param discount optional same-college canteen discount applied at accept
 */
export async function acceptOrder(
  orderId: string,
  runnerId: string,
  runnerName: string,
  runnerUid: string,
  payment?: { method: "PayMe" | "FPS"; id: string; email?: string },
  discount?: {
    discountApplied: boolean;
    discountAmount: number;
    runnerCollege?: string;
    canteenCollege?: string;
    subtotal: number;
    total: number;
  },
  runnerCampus?: CampusId,
  runnerStudentId?: string,
): Promise<void> {
  const now = new Date();
  const paymentFields = omitUndefined({
    runnerPaymentMethod: payment?.method,
    runnerPaymentId: payment?.id,
    runnerEmail: payment?.email,
  });
  if (isFirebaseConfigured()) {
    const db = getDb();
    const orderRef = doc(db, ORDERS_COLLECTION, orderId);
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists()) throw new Error("Order not found");
      const order = parseOrder(snap.id, snap.data() as Record<string, unknown>);
      if (order.customerId === runnerUid) {
        throw new SelfPickupError();
      }
      if (runnerCampus && orderCampus(order) !== runnerCampus) {
        throw new Error("This order is on a different campus.");
      }
      if (!isClaimableOrderStatus(order.status)) {
        if (order.runnerUid === runnerUid || order.runnerId === runnerId) return;
        throw new OrderAlreadyTakenError();
      }
      if (order.paymentReceived !== true) {
        throw new Error("This order is not paid yet.");
      }
      const discountFields = discount
        ? omitUndefined({
            discountApplied: discount.discountApplied,
            discountAmount: discount.discountAmount,
            runnerCollege: discount.runnerCollege,
            canteenCollege: discount.canteenCollege,
            subtotal: discount.subtotal,
            total: discount.total,
            ...prepaidCollegeDiscountRefundFields(order, discount),
          })
        : {};
      let studentId = runnerStudentId?.trim() || "";
      if (!studentId && runnerId) {
        const runnerSnap = await tx.get(
          doc(db, collectionName("runners"), runnerId),
        );
        if (runnerSnap.exists()) {
          const data = runnerSnap.data() as Record<string, unknown>;
          studentId = data.studentId ? String(data.studentId).trim() : "";
        }
      }
      let runnerAvatarId = "";
      let runnerPhotoURL = "";
      {
        const userSnap = await tx.get(doc(db, collectionName("users"), runnerUid));
        if (userSnap.exists()) {
          const data = userSnap.data() as Record<string, unknown>;
          if (!studentId) {
            studentId = data.studentId
              ? String(data.studentId).trim()
              : data.cuhkEmail
                ? String(data.cuhkEmail).split("@")[0].trim()
                : data.email
                  ? String(data.email).split("@")[0].trim()
                  : "";
          }
          runnerAvatarId = data.avatarId ? String(data.avatarId).trim() : "";
          runnerPhotoURL = data.photoURL
            ? String(data.photoURL).trim()
            : data.photoUrl
              ? String(data.photoUrl).trim()
              : "";
        }
      }
      tx.update(orderRef, {
        status: "accepted",
        runnerId,
        runnerUid,
        runnerName,
        ...(studentId ? { runnerStudentId: studentId } : {}),
        ...(runnerAvatarId ? { runnerAvatarId } : {}),
        ...(runnerPhotoURL ? { runnerPhotoURL } : {}),
        acceptedAt: Timestamp.fromDate(now),
        runnerDeadline: Timestamp.fromDate(
          new Date(now.getTime() + RUNNER_DELIVERY_WINDOW_MS),
        ),
        updatedAt: Timestamp.fromDate(now),
        ...paymentFields,
        ...discountFields,
      });
    });
    return;
  }

  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (order.customerId === runnerUid) {
    throw new SelfPickupError();
  }
  if (!isClaimableOrderStatus(order.status)) {
    if (order.runnerUid === runnerUid || order.runnerId === runnerId) return;
    throw new OrderAlreadyTakenError();
  }
  if (order.paymentReceived !== true) {
    throw new Error("This order is not paid yet.");
  }
  const mockDiscountExtras = discount
    ? {
        discountApplied: discount.discountApplied,
        discountAmount: discount.discountAmount,
        runnerCollege: discount.runnerCollege,
        canteenCollege: discount.canteenCollege,
        subtotal: discount.subtotal,
        total: discount.total,
        ...prepaidCollegeDiscountRefundFields(order, discount),
      }
    : {};
  await updateOrderStatus(orderId, "accepted", {
    runnerId,
    runnerUid,
    runnerName,
    ...(runnerStudentId?.trim()
      ? { runnerStudentId: runnerStudentId.trim() }
      : {}),
    runnerPaymentMethod: payment?.method,
    runnerPaymentId: payment?.id,
    runnerEmail: payment?.email,
    ...mockDiscountExtras,
  });
}

export async function updateOrderStatus(
  orderId: string,
  status: OrderStatus,
  extras?: Partial<
    Pick<
      Order,
      | "runnerName"
      | "runnerId"
      | "runnerUid"
      | "runnerStudentId"
      | "runnerAvatarId"
      | "runnerPhotoURL"
      | "deliveryPhotoUrl"
      | "receiptUrl"
      | "bankStatementUrl"
      | "finalTotal"
      | "amountPaidByRunner"
      | "runnerVerified"
      | "runnerPaymentMethod"
      | "runnerPaymentId"
      | "runnerEmail"
      | "discountApplied"
      | "discountAmount"
      | "runnerCollege"
      | "canteenCollege"
      | "subtotal"
      | "total"
      | "estimatedSubtotal"
      | "actualSubtotal"
      | "priceDifference"
      | "priceAdjustmentStatus"
    >
  > & {
    refundAmount?: number | null;
    skipCustomerPayDeadline?: boolean;
    topUpCollectedAt?: null;
    topUpCollectedAmount?: null;
  },
): Promise<void> {
  const now = new Date();

  if (isFirebaseConfigured()) {
    try {
      let skipPayDeadline = Boolean(extras?.skipCustomerPayDeadline);
      if (status === "delivered") {
        // Single read: prepaid deadline skip + pending_customer deliver gate.
        try {
          const snap = await getDoc(doc(getDb(), ORDERS_COLLECTION, orderId));
          if (snap.exists()) {
            const data = snap.data() ?? {};
            const prepaid = data.paymentReceived === true;
            if (prepaid) skipPayDeadline = true;
            assertPrepaidDeliveryAllowed({
              paymentReceived: prepaid,
              priceAdjustmentStatus:
                (extras?.priceAdjustmentStatus as
                  | PriceAdjustmentStatus
                  | undefined) ??
                (data.priceAdjustmentStatus as
                  | PriceAdjustmentStatus
                  | undefined),
            });
          }
        } catch (err) {
          if (
            err instanceof Error &&
            /approve the higher total/i.test(err.message)
          ) {
            throw err;
          }
          // Fall through on read errors; prefer setting deadline only when unsure.
        }
      }
      const updates: Record<string, unknown> = {
        status,
        updatedAt: Timestamp.fromDate(now),
      };
      if (status === "accepted") {
        updates.acceptedAt = Timestamp.fromDate(now);
        updates.runnerDeadline = Timestamp.fromDate(
          new Date(now.getTime() + RUNNER_DELIVERY_WINDOW_MS),
        );
      }
      if (status === "purchased") {
        updates.purchasedAt = Timestamp.fromDate(now);
        updates.pickedUpAt = Timestamp.fromDate(now);
      }
      if (status === "delivered") {
        updates.deliveredAt = Timestamp.fromDate(now);
        // Pay-before: checkout already paid — do not start 24h post-delivery chase.
        if (!skipPayDeadline) {
          updates.customerDeadline = Timestamp.fromDate(
            new Date(now.getTime() + CUSTOMER_PAY_WINDOW_MS),
          );
        }
      }
      // Never stamp paymentReceived for claimable `paid` here — only
      // markOrderPaidFromAirwallex (or equivalent) may create board-ready paid.
      if (status === "customer_paid") {
        updates.customerPaidAt = Timestamp.fromDate(now);
        updates.paymentReceived = true;
        updates.awaitingOnlinePayment = false;
      }
      if (status === "runner_paid") {
        updates.runnerPaidAt = Timestamp.fromDate(now);
      }
      if (status === "completed") {
        updates.runnerPaidAt = updates.runnerPaidAt ?? Timestamp.fromDate(now);
        updates.paymentReceived = true;
      }
      if (extras?.runnerName) updates.runnerName = extras.runnerName;
      if (extras?.runnerId) updates.runnerId = extras.runnerId;
      if (extras?.runnerUid) updates.runnerUid = extras.runnerUid;
      if (extras?.runnerStudentId) {
        updates.runnerStudentId = extras.runnerStudentId;
      }
      if (extras?.runnerAvatarId) {
        updates.runnerAvatarId = extras.runnerAvatarId;
      }
      if (extras?.runnerPhotoURL) {
        updates.runnerPhotoURL = extras.runnerPhotoURL;
      }
      if (extras?.deliveryPhotoUrl) {
        updates.deliveryPhotoUrl = extras.deliveryPhotoUrl;
      }
      if (extras?.receiptUrl) updates.receiptUrl = extras.receiptUrl;
      if (extras?.bankStatementUrl) updates.bankStatementUrl = extras.bankStatementUrl;
      if (extras?.finalTotal != null) updates.finalTotal = extras.finalTotal;
      if (extras?.amountPaidByRunner != null) {
        updates.amountPaidByRunner = extras.amountPaidByRunner;
      }
      if (extras?.runnerVerified != null) updates.runnerVerified = extras.runnerVerified;
      if (extras?.runnerEmail) updates.runnerEmail = extras.runnerEmail;
      if (extras?.runnerPaymentMethod) {
        updates.runnerPaymentMethod = extras.runnerPaymentMethod;
      }
      if (extras?.runnerPaymentId) {
        updates.runnerPaymentId = extras.runnerPaymentId;
      }
      if (extras?.discountApplied != null) {
        updates.discountApplied = extras.discountApplied;
      }
      if (extras?.discountAmount != null) {
        updates.discountAmount = extras.discountAmount;
      }
      if (extras?.runnerCollege) updates.runnerCollege = extras.runnerCollege;
      if (extras?.canteenCollege) updates.canteenCollege = extras.canteenCollege;
      if (extras?.subtotal != null) updates.subtotal = extras.subtotal;
      if (extras?.total != null) updates.total = extras.total;
      if (extras?.estimatedSubtotal != null) {
        updates.estimatedSubtotal = extras.estimatedSubtotal;
      }
      if (extras?.actualSubtotal != null) {
        updates.actualSubtotal = extras.actualSubtotal;
      }
      if (extras?.priceDifference != null) {
        updates.priceDifference = extras.priceDifference;
      }
      if (extras?.priceAdjustmentStatus != null) {
        updates.priceAdjustmentStatus = extras.priceAdjustmentStatus;
      }
      if (extras && "refundAmount" in extras) {
        updates.refundAmount = extras.refundAmount ?? null;
      }
      if (extras && "topUpCollectedAt" in extras && extras.topUpCollectedAt === null) {
        updates.topUpCollectedAt = deleteField();
      }
      if (
        extras &&
        "topUpCollectedAmount" in extras &&
        extras.topUpCollectedAmount === null
      ) {
        updates.topUpCollectedAmount = deleteField();
      }
      await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), orderPatch(updates));
      return;
    } catch (err) {
      console.error("updateOrderStatus Firestore failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not update the order. Try again.");
    }
  }

  const order = getMockOrderById(orderId);
  if (order) {
    if (status === "delivered") {
      assertPrepaidDeliveryAllowed({
        paymentReceived: order.paymentReceived,
        priceAdjustmentStatus:
          extras?.priceAdjustmentStatus ?? order.priceAdjustmentStatus,
      });
    }
    order.status = status;
    order.updatedAt = now;
    if (status === "accepted") order.acceptedAt = now;
    if (status === "purchased") {
      order.purchasedAt = now;
      order.pickedUpAt = now;
    }
    if (status === "delivered") {
      order.deliveredAt = now;
      const skipPayDeadline =
        Boolean(extras?.skipCustomerPayDeadline) ||
        Boolean(order.paymentReceived);
      if (!skipPayDeadline) {
        order.customerDeadline = new Date(
          now.getTime() + CUSTOMER_PAY_WINDOW_MS,
        );
      }
    }
    // Never stamp paymentReceived for claimable `paid` on the mock path either.
    if (status === "customer_paid") {
      order.customerPaidAt = now;
      order.paymentReceived = true;
      order.awaitingOnlinePayment = false;
    }
    if (status === "runner_paid") order.runnerPaidAt = now;
    if (status === "completed") {
      order.runnerPaidAt = order.runnerPaidAt ?? now;
      order.paymentReceived = true;
    }
    if (extras?.runnerName) order.runnerName = extras.runnerName;
    if (extras?.runnerId) order.runnerId = extras.runnerId;
    if (extras?.runnerUid) order.runnerUid = extras.runnerUid;
    if (extras?.runnerStudentId) order.runnerStudentId = extras.runnerStudentId;
    if (extras?.runnerAvatarId) order.runnerAvatarId = extras.runnerAvatarId;
    if (extras?.runnerPhotoURL) order.runnerPhotoURL = extras.runnerPhotoURL;
    if (extras?.deliveryPhotoUrl) order.deliveryPhotoUrl = extras.deliveryPhotoUrl;
    if (extras?.receiptUrl) order.receiptUrl = extras.receiptUrl;
    if (extras?.bankStatementUrl) order.bankStatementUrl = extras.bankStatementUrl;
    if (extras?.finalTotal != null) order.finalTotal = extras.finalTotal;
    if (extras?.amountPaidByRunner != null) {
      order.amountPaidByRunner = extras.amountPaidByRunner;
    }
    if (extras?.runnerVerified != null) order.runnerVerified = extras.runnerVerified;
    if (extras?.runnerEmail) order.runnerEmail = extras.runnerEmail;
    if (extras?.runnerPaymentMethod) {
      order.runnerPaymentMethod = extras.runnerPaymentMethod;
    }
    if (extras?.runnerPaymentId) order.runnerPaymentId = extras.runnerPaymentId;
    if (extras?.discountApplied != null) {
      order.discountApplied = extras.discountApplied;
    }
    if (extras?.discountAmount != null) {
      order.discountAmount = extras.discountAmount;
    }
    if (extras?.runnerCollege) order.runnerCollege = extras.runnerCollege;
    if (extras?.canteenCollege) order.canteenCollege = extras.canteenCollege;
    if (extras?.subtotal != null) order.subtotal = extras.subtotal;
    if (extras?.total != null) order.total = extras.total;
    if (extras?.estimatedSubtotal != null) {
      order.estimatedSubtotal = extras.estimatedSubtotal;
    }
    if (extras?.actualSubtotal != null) {
      order.actualSubtotal = extras.actualSubtotal;
    }
    if (extras?.priceDifference != null) {
      order.priceDifference = extras.priceDifference;
    }
    if (extras?.priceAdjustmentStatus != null) {
      order.priceAdjustmentStatus = extras.priceAdjustmentStatus;
    }
    if (extras && "refundAmount" in extras) {
      order.refundAmount =
        extras.refundAmount == null ? undefined : extras.refundAmount;
    }
    if (extras && "topUpCollectedAt" in extras && extras.topUpCollectedAt === null) {
      order.topUpCollectedAt = undefined;
    }
    if (
      extras &&
      "topUpCollectedAmount" in extras &&
      extras.topUpCollectedAmount === null
    ) {
      order.topUpCollectedAmount = undefined;
    }
  }
}

export async function uploadDeliveryPhoto(
  orderId: string,
  file: Blob,
  filename = "proof.jpg",
): Promise<string> {
  const name =
    "name" in file && typeof (file as { name?: string }).name === "string"
      ? (file as { name: string }).name
      : filename;
  if (!isFirebaseConfigured()) {
    return `mock://delivery/${orderId}/${name}`;
  }
  try {
    const storageRef = ref(
      getFirebaseStorage(),
      storagePath(`delivery-proofs/${orderId}/${Date.now()}-${name}`),
    );
    await uploadBytes(storageRef, file);
    return await getDownloadURL(storageRef);
  } catch (err) {
    console.error("uploadDeliveryPhoto failed", err);
    throw new Error("Lobby photo upload failed. Please try again.");
  }
}

export async function fetchOrdersByIds(ids: string[]): Promise<Order[]> {
  const orders = await Promise.all(ids.map((id) => fetchOrder(id)));
  return orders.filter((o): o is Order => o !== null);
}

/** @deprecated use fetchRunnerOrders */
export async function fetchActiveOrders(): Promise<Order[]> {
  return getMockActiveOrders();
}

/**
 * Full refund owed when a prepaid order is cancelled pre-purchase.
 * Prefer Airwallex captured amount — `total` may already be lowered by till
 * variance (`refund_pending` partial) and would under-refund the customer.
 *
 * If admin already settled a prepaid refund (`priceAdjustmentStatus ===
 * "refunded"`), subtract that `refundAmount` so cancel cannot double-pay.
 * Unsettled `refund_pending` still uses the full capture (one admin payout).
 */
export function refundAmountOnPrepaidCancel(order: {
  airwallexPaidAmount?: number;
  airwallexDuplicatePaidAmount?: number;
  total?: number;
  priceAdjustmentStatus?: PriceAdjustmentStatus;
  refundAmount?: number;
  topUpCollectedAmount?: number;
}): number {
  const captured = Number(order.airwallexPaidAmount);
  const dup = round2(
    Math.max(0, Number(order.airwallexDuplicatePaidAmount ?? 0)),
  );
  const total = Number(order.total);
  // Capture stamp usually already includes folded duplicates. For legacy docs
  // that only stamped airwallexDuplicatePaidAmount while capture ≈ total, add dup.
  const baseRaw =
    Number.isFinite(captured) && captured > 0
      ? round2(captured)
      : Number.isFinite(total) && total > 0
        ? round2(total)
        : 0;
  const base =
    dup > 0 &&
    Number.isFinite(captured) &&
    captured > 0 &&
    Number.isFinite(total) &&
    total > 0 &&
    captured <= total + 0.02
      ? round2(captured + dup)
      : baseRaw;
  const topUp = round2(Math.max(0, Number(order.topUpCollectedAmount ?? 0)));
  if (base <= 0 && topUp <= 0) return 0;

  if (order.priceAdjustmentStatus !== "refunded") {
    return round2(base + topUp);
  }

  const prior = round2(Number(order.refundAmount ?? 0));
  // Settled refund with wiped/missing prior — do not re-queue full capture.
  if (!(prior > 0)) return round2(topUp);
  return round2(Math.max(0, base - prior) + topUp);
}

/**
 * Pay-before: heavy-bag surcharge is toggled after Airwallex capture.
 * Net it into the same refund / top-up rails as till variance so the runner
 * cannot silently add $5 the customer never approved.
 */
export function prepaidHeavyBagAdjustmentFields(
  order: {
    paymentReceived?: boolean;
    priceAdjustmentStatus?: PriceAdjustmentStatus;
    priceDifference?: number;
    refundAmount?: number;
    heavyBagSurcharge?: number;
    topUpCollectedAt?: Date | null;
    topUpCollectedAmount?: number;
  },
  nextHeavyBagSurcharge: number,
): {
  heavyBagSurcharge: number;
  priceAdjustmentStatus?: PriceAdjustmentStatus;
  priceDifference?: number;
  refundAmount?: number | null;
  topUpCollectedAt?: null;
  topUpCollectedAmount?: null;
} {
  const next = Math.max(0, Math.round(Number(nextHeavyBagSurcharge) || 0));
  const prev = Math.max(0, Math.round(Number(order.heavyBagSurcharge ?? 0) || 0));
  const delta = round2(next - prev);

  if (!order.paymentReceived || delta === 0) {
    return { heavyBagSurcharge: next };
  }

  const status = order.priceAdjustmentStatus ?? "none";
  // After admin settled a prepaid refund, adding heavy bag must still open a
  // customer top-up — do not silently stamp the surcharge.
  if (status === "refunded") {
    if (delta > 0) {
      return {
        heavyBagSurcharge: next,
        priceDifference: delta,
        priceAdjustmentStatus: "pending_customer",
        refundAmount: null,
      };
    }
    return { heavyBagSurcharge: next };
  }

  if (delta > 0) {
    if (status === "refund_pending") {
      const refund = round2(Number(order.refundAmount ?? 0));
      const tillDiff = round2(Number(order.priceDifference ?? 0));
      if (delta < refund) {
        return {
          heavyBagSurcharge: next,
          refundAmount: round2(refund - delta),
          priceDifference: round2(tillDiff + delta),
          priceAdjustmentStatus: "refund_pending",
        };
      }
      if (delta === refund) {
        const collected = round2(
          Math.max(0, Number(order.topUpCollectedAmount ?? 0)),
        );
        return {
          heavyBagSurcharge: next,
          refundAmount: null,
          priceDifference: 0,
          priceAdjustmentStatus: "none",
          topUpCollectedAt: null,
          ...(collected > 0 ? {} : { topUpCollectedAmount: null }),
        };
      }
      return {
        heavyBagSurcharge: next,
        refundAmount: null,
        priceDifference: round2(delta - refund),
        priceAdjustmentStatus: "pending_customer",
      };
    }

    const baseDiff = round2(Number(order.priceDifference ?? 0));
    return {
      heavyBagSurcharge: next,
      // Always full net; outstanding uses topUpCollectedAmount.
      priceDifference: round2(baseDiff + delta),
      priceAdjustmentStatus: "pending_customer",
      refundAmount: null,
      ...(order.topUpCollectedAt != null ? { topUpCollectedAt: null } : {}),
    };
  }

  // Removing / reducing surcharge — unwind from top-up or grow a pending refund.
  const reduce = round2(-delta);
  if (status === "pending_customer" || status === "approved") {
    const baseDiff = round2(Number(order.priceDifference ?? 0));
    const newDiff = round2(baseDiff - reduce);
    if (newDiff > 0) {
      return {
        heavyBagSurcharge: next,
        priceDifference: newDiff,
        priceAdjustmentStatus:
          status === "approved" ? "approved" : "pending_customer",
      };
    }
    const collected = round2(
      Math.max(0, Number(order.topUpCollectedAmount ?? 0)),
    );
    return {
      heavyBagSurcharge: next,
      priceDifference: 0,
      priceAdjustmentStatus: "none",
      refundAmount: null,
      topUpCollectedAt: null,
      ...(collected > 0 ? {} : { topUpCollectedAmount: null }),
    };
  }
  if (status === "refund_pending") {
    const refund = round2(Number(order.refundAmount ?? 0));
    const tillDiff = round2(Number(order.priceDifference ?? 0));
    return {
      heavyBagSurcharge: next,
      refundAmount: round2(refund + reduce),
      priceDifference: round2(tillDiff - reduce),
      priceAdjustmentStatus: "refund_pending",
    };
  }
  return { heavyBagSurcharge: next };
}

/**
 * College discount is applied when a matching runner accepts — after checkout
 * Airwallex capture. Queue the difference as refund_pending for admin.
 */
export function prepaidCollegeDiscountRefundFields(
  order: {
    paymentReceived?: boolean;
    total?: number;
    airwallexPaidAmount?: number;
    priceAdjustmentStatus?: PriceAdjustmentStatus;
  },
  discount: {
    discountApplied: boolean;
    discountAmount: number;
    total: number;
  },
): {
  priceAdjustmentStatus?: "refund_pending";
  refundAmount?: number;
} {
  if (!order.paymentReceived) return {};
  if (!discount.discountApplied || !(Number(discount.discountAmount) > 0)) {
    return {};
  }
  if (
    order.priceAdjustmentStatus === "refund_pending" ||
    order.priceAdjustmentStatus === "refunded"
  ) {
    return {};
  }
  // Use the applied discountAmount (not paid-nextTotal) so claim rules and
  // floating cent rounding cannot reject a legitimate accept.
  const refund = round2(Number(discount.discountAmount));
  if (!(refund > 0)) return {};
  return {
    priceAdjustmentStatus: "refund_pending",
    refundAmount: refund,
  };
}

export async function cancelOrder(orderId: string, customerId: string): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (order.customerId !== customerId) throw new Error("Not authorized");
  // Allowed while pending/paid/accepted (before purchased / out for delivery).
  if (!canCustomerCancelOrder(order)) {
    throw new Error("Order can only be cancelled before the runner picks up");
  }
  // Pay-before: money may already be captured — flag admin refund.
  // Unpaid cancel also clears awaitingOnlinePayment so Track stops prompting Pay.
  if (isFirebaseConfigured()) {
    const now = new Date();
    if (order.paymentReceived) {
      await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), {
        status: "cancelled",
        awaitingOnlinePayment: false,
        priceAdjustmentStatus: "refund_pending",
        refundAmount: refundAmountOnPrepaidCancel(order),
        // Clear prior payout stamp so the new cancel refund is unambiguously pending.
        refundedAt: deleteField(),
        updatedAt: Timestamp.fromDate(now),
      });
      return;
    }
    // Unpaid: clear awaitingOnlinePayment so Track/banners stop prompting Pay.
    await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), {
      status: "cancelled",
      awaitingOnlinePayment: false,
      updatedAt: Timestamp.fromDate(now),
    });
    return;
  }
  const mock = getMockOrderById(orderId);
  if (mock) {
    mock.status = "cancelled";
    mock.awaitingOnlinePayment = false;
    mock.updatedAt = new Date();
    if (order.paymentReceived) {
      mock.priceAdjustmentStatus = "refund_pending";
      mock.refundAmount = refundAmountOnPrepaidCancel(order);
      mock.refundedAt = undefined;
    }
  }
}

export async function updateOrderRating(
  orderId: string,
  rating: number,
): Promise<void> {
  if (isFirebaseConfigured()) {
    try {
      await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), {
        runnerRating: rating,
        updatedAt: Timestamp.fromDate(new Date()),
      });
      return;
    } catch {
      // fallback
    }
  }
  const order = getMockOrderById(orderId);
  if (order) order.runnerRating = rating;
}

export async function updateRunnerNote(
  orderId: string,
  runnerNote: string,
): Promise<void> {
  const now = new Date();
  if (isFirebaseConfigured()) {
    try {
      await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), {
        runnerNote,
        updatedAt: Timestamp.fromDate(now),
      });
      return;
    } catch {
      // fallback
    }
  }
  const order = getMockOrderById(orderId);
  if (order) {
    order.runnerNote = runnerNote;
    order.updatedAt = now;
  }
}

export async function countRunnerActiveOrders(
  runnerUid: string,
): Promise<number> {
  const orders = await fetchRunnerOrders(runnerUid);
  return orders.length;
}

async function patchOrder(
  orderId: string,
  updates: Record<string, unknown>,
  applyMock: (order: Order) => void,
): Promise<void> {
  const now = new Date();
  const withTime = {
    ...updates,
    updatedAt: Timestamp.fromDate(now),
  };
  if (isFirebaseConfigured()) {
    try {
      await updateDoc(
        doc(getDb(), ORDERS_COLLECTION, orderId),
        orderPatch(withTime),
      );
      return;
    } catch {
      // fallback
    }
  }
  const order = getMockOrderById(orderId);
  if (order) {
    applyMock(order);
    order.updatedAt = now;
  }
}

export async function submitTillPrices(
  orderId: string,
  actualUnitPrices: Record<string, number>,
): Promise<Order | null> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (order.status !== "accepted") {
    throw new Error("Till prices can only be submitted before purchase");
  }

  const items = order.items.map((item) => {
    const actual = actualUnitPrices[item.itemId];
    if (actual == null || Number.isNaN(actual) || actual < 0) {
      throw new Error(`Enter the Fusion till price for ${item.name}`);
    }
    return { ...item, actualPrice: round2(actual) };
  });

  const estimatedSubtotal = order.estimatedSubtotal ?? order.subtotal;
  const actualSubtotal = orderActualSubtotal(items);
  const tip = order.tip ?? 0;
  const now = new Date();
  // Same netting as live receipt path — do not use till-only computeTillPriceAdjustment
  // here or a legacy caller can erase college-discount / heavy-bag rails.
  const adj = order.paymentReceived
    ? composePrepaidPriceAdjustment({
        estimatedSubtotal,
        actualSubtotal,
        deliveryFee: order.deliveryFee,
        tip,
        heavyBagSurcharge: order.heavyBagSurcharge,
        discountApplied: order.discountApplied,
        discountAmount: order.discountAmount,
        previousStatus: order.priceAdjustmentStatus,
        previousPriceDifference: order.priceDifference,
        topUpCollectedAt: order.topUpCollectedAt,
      })
    : computeTillPriceAdjustment({
        estimatedSubtotal,
        actualSubtotal,
        deliveryFee: order.deliveryFee,
        tip,
        paymentReceived: false,
      });
  const {
    priceDifference,
    priceAdjustmentStatus,
    refundAmount,
    subtotal,
    total,
  } = adj;
  const clearTopUpAt =
    "topUpCollectedAt" in adj &&
    (adj as { topUpCollectedAt?: null }).topUpCollectedAt === null;
  const clearTopUpAmount =
    "topUpCollectedAmount" in adj &&
    (adj as { topUpCollectedAmount?: null }).topUpCollectedAmount === null;
  const status = order.status;

  const firestoreUpdates: Record<string, unknown> = {
    items,
    estimatedSubtotal,
    actualSubtotal,
    priceDifference,
    priceAdjustmentStatus,
    refundAmount,
    subtotal,
    total,
    tillPricesSubmittedAt: Timestamp.fromDate(now),
    status,
    ...(clearTopUpAt ? { topUpCollectedAt: deleteField() } : {}),
    ...(clearTopUpAmount ? { topUpCollectedAmount: deleteField() } : {}),
  };

  await patchOrder(orderId, firestoreUpdates, (mock) => {
    mock.items = items;
    mock.estimatedSubtotal = estimatedSubtotal;
    mock.actualSubtotal = actualSubtotal;
    mock.priceDifference = priceDifference;
    mock.priceAdjustmentStatus = priceAdjustmentStatus;
    mock.refundAmount = refundAmount;
    mock.subtotal = subtotal;
    mock.total = total;
    mock.tillPricesSubmittedAt = now;
    if (clearTopUpAt) mock.topUpCollectedAt = undefined;
    if (clearTopUpAmount) mock.topUpCollectedAmount = undefined;
  });

  return fetchOrder(orderId);
}

/**
 * Shared approve/force-approve totals so admin escape hatch cannot leave
 * order.total stuck on the pre-till estimate while priceDifference still
 * expects a top-up against the adjusted grand total.
 */
export function prepaidPriceApprovalFields(order: {
  items: OrderItem[];
  actualSubtotal?: number;
  deliveryFee: number;
  tip?: number;
  heavyBagSurcharge?: number;
}): { subtotal: number; total: number } {
  const actualSubtotal =
    order.actualSubtotal ?? orderActualSubtotal(order.items);
  return {
    subtotal: actualSubtotal,
    total: prepaidAdjustedGrandTotal({
      actualSubtotal,
      subtotal: actualSubtotal,
      deliveryFee: order.deliveryFee,
      tip: order.tip,
      heavyBagSurcharge: order.heavyBagSurcharge,
    }),
  };
}

export async function approvePriceIncrease(
  orderId: string,
  customerId: string,
): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (order.customerId !== customerId) throw new Error("Not authorized");
  if (order.priceAdjustmentStatus !== "pending_customer") {
    throw new Error("This order is not waiting for a price approval");
  }
  const { subtotal, total } = prepaidPriceApprovalFields(order);
  const now = new Date();
  await patchOrder(
    orderId,
    {
      subtotal,
      total,
      priceAdjustmentStatus: "approved",
      customerApprovedPriceAt: Timestamp.fromDate(now),
    },
    (mock) => {
      mock.subtotal = subtotal;
      mock.total = total;
      mock.priceAdjustmentStatus = "approved";
      mock.customerApprovedPriceAt = now;
    },
  );
}

/**
 * Admin escape hatch: prepaid till/heavy top-up stuck on pending_customer
 * (customer unreachable) — flip to approved so the runner can deliver.
 * Rewrites subtotal/total the same way as customer approve so ledger +
 * top-up collection stay consistent. Top-up still collected on /admin/refunds.
 */
export async function adminForceApprovePriceIncrease(
  orderId: string,
): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (order.priceAdjustmentStatus !== "pending_customer") {
    throw new Error("This order is not waiting for a price approval");
  }
  const { subtotal, total } = prepaidPriceApprovalFields(order);
  const now = new Date();
  await patchOrder(
    orderId,
    {
      subtotal,
      total,
      priceAdjustmentStatus: "approved",
      customerApprovedPriceAt: Timestamp.fromDate(now),
    },
    (mock) => {
      mock.subtotal = subtotal;
      mock.total = total;
      mock.priceAdjustmentStatus = "approved";
      mock.customerApprovedPriceAt = now;
    },
  );
}

export async function updateRunnerLocation(
  orderId: string,
  lat: number,
  lng: number,
): Promise<void> {
  const now = new Date();
  await patchOrder(
    orderId,
    {
      runnerLocation: {
        lat,
        lng,
        updatedAt: Timestamp.fromDate(now),
      },
    },
    (mock) => {
      mock.runnerLocation = { lat, lng, updatedAt: now };
    },
  );
}

export async function markRefundComplete(orderId: string): Promise<void> {
  const now = new Date();
  await patchOrder(
    orderId,
    {
      priceAdjustmentStatus: "refunded",
      refundedAt: Timestamp.fromDate(now),
    },
    (mock) => {
      mock.priceAdjustmentStatus = "refunded";
      mock.refundedAt = now;
    },
  );
}

/** Admin-only: security rules reject this query for everyone else. */
export async function fetchOrdersNeedingRefund(): Promise<Order[]> {
  if (isFirebaseConfigured()) {
    const snap = await getDocs(
      query(
        collection(getDb(), ORDERS_COLLECTION),
        where("priceAdjustmentStatus", "==", "refund_pending"),
        limit(ORDER_PAGE_SIZE),
      ),
    );
    return parseSnapshotDocs(snap.docs).sort(
      (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
    );
  }

  return [
    ...getMockPendingOrders(),
    ...getMockActiveOrders(),
    ...getMockRunnerOrders("demo-runner", true),
  ]
    .filter((o) => o.priceAdjustmentStatus === "refund_pending")
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

/**
 * Prepaid orders waiting on customer till/heavy-bag approval (blocks deliver).
 * Admin-only query — security rules reject this for everyone else.
 */
export async function fetchOrdersAwaitingCustomerPriceApproval(): Promise<
  Order[]
> {
  if (isFirebaseConfigured()) {
    const snap = await getDocs(
      query(
        collection(getDb(), ORDERS_COLLECTION),
        where("priceAdjustmentStatus", "==", "pending_customer"),
        limit(ORDER_PAGE_SIZE),
      ),
    );
    return parseSnapshotDocs(snap.docs)
      .filter((o) => o.paymentReceived === true)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }

  return [
    ...getMockPendingOrders(),
    ...getMockActiveOrders(),
    ...getMockRunnerOrders("demo-runner", true),
  ]
    .filter(
      (o) =>
        o.priceAdjustmentStatus === "pending_customer" &&
        o.paymentReceived === true,
    )
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

/**
 * Pay-before: prepaid checkout where till ran higher and customer approved.
 * Admin collects the delta manually, then markTopUpCollected.
 */
export async function fetchOrdersNeedingTopUp(): Promise<Order[]> {
  if (isFirebaseConfigured()) {
    const snap = await getDocs(
      query(
        collection(getDb(), ORDERS_COLLECTION),
        where("priceAdjustmentStatus", "==", "approved"),
        limit(ORDER_PAGE_SIZE),
      ),
    );
    return parseSnapshotDocs(snap.docs)
      .filter(
        (o) =>
          o.paymentReceived === true && prepaidTopUpOutstanding(o) > 0.01,
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }

  return [
    ...getMockPendingOrders(),
    ...getMockActiveOrders(),
    ...getMockRunnerOrders("demo-runner", true),
  ]
    .filter(
      (o) =>
        o.priceAdjustmentStatus === "approved" &&
        o.paymentReceived === true &&
        prepaidTopUpOutstanding(o) > 0.01,
    )
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

export async function markTopUpCollected(orderId: string): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  const collected = round2(
    Math.max(
      Number(order.priceDifference ?? 0),
      Number(order.topUpCollectedAmount ?? 0),
    ),
  );
  const now = new Date();
  await patchOrder(
    orderId,
    {
      topUpCollectedAt: Timestamp.fromDate(now),
      topUpCollectedAmount: collected,
    },
    (mock) => {
      mock.topUpCollectedAt = now;
      mock.topUpCollectedAmount = collected;
    },
  );
}

export function tillPricesReady(order: Order): boolean {
  return Boolean(order.tillPricesSubmittedAt);
}

export function awaitingCustomerPriceApproval(order: Order): boolean {
  return order.priceAdjustmentStatus === "pending_customer";
}

export function canMarkPickedUp(order: Order): boolean {
  return order.status === "accepted";
}

export async function uploadReceiptPhoto(
  orderId: string,
  file: Blob,
  filename = "receipt.jpg",
): Promise<string> {
  const name =
    "name" in file && typeof (file as { name?: string }).name === "string"
      ? (file as { name: string }).name
      : filename;
  if (!isFirebaseConfigured()) {
    return `mock://receipt/${orderId}/${name}`;
  }
  try {
    const storageRef = ref(
      getFirebaseStorage(),
      storagePath(`receipts/${orderId}/${Date.now()}-${name}`),
    );
    await uploadBytes(storageRef, file);
    return await getDownloadURL(storageRef);
  } catch (err) {
    console.error("uploadReceiptPhoto failed", err);
    throw new Error("Receipt upload failed. Please try again.");
  }
}

export async function markPurchased(
  orderId: string,
  opts: { receiptUrl: string; bankStatementUrl?: string },
): Promise<void> {
  await updateOrderStatus(orderId, "purchased", {
    receiptUrl: opts.receiptUrl,
    bankStatementUrl: opts.bankStatementUrl,
  });
}

/** Canteen pickup: no Fusion receipt — just mark purchased / picked up. */
export async function markCanteenPickedUp(orderId: string): Promise<void> {
  await updateOrderStatus(orderId, "purchased");
}

/** Prepaid top-up still needs customer approve before the runner can deliver. */
export function assertPrepaidDeliveryAllowed(order: {
  paymentReceived?: boolean;
  priceAdjustmentStatus?: PriceAdjustmentStatus;
}): void {
  if (
    order.paymentReceived &&
    order.priceAdjustmentStatus === "pending_customer"
  ) {
    throw new Error(
      "Customer must approve the higher total (till/heavy bag) in Track before you mark delivered.",
    );
  }
}

/** Canteen deliver: fixed menu total (already discounted) + optional lobby photo. */
export async function markCanteenDelivered(
  orderId: string,
  opts: { finalTotal: number; deliveryPhotoUrl?: string },
): Promise<void> {
  if (!(opts.finalTotal > 0)) {
    throw new Error("Enter the canteen order total.");
  }
  const amount = round2(opts.finalTotal);
  const existing = await fetchOrder(orderId);
  if (!existing) throw new Error("Order not found");
  assertPrepaidDeliveryAllowed(existing);
  await updateOrderStatus(orderId, "delivered", {
    finalTotal: amount,
    amountPaidByRunner: amount,
    deliveryPhotoUrl: opts.deliveryPhotoUrl,
    runnerVerified: true,
    skipCustomerPayDeadline: Boolean(existing.paymentReceived),
  });
}

export async function uploadBankStatementPhoto(
  orderId: string,
  file: Blob,
  filename = "bank.jpg",
): Promise<string> {
  const name =
    "name" in file && typeof (file as { name?: string }).name === "string"
      ? (file as { name: string }).name
      : filename;
  if (!isFirebaseConfigured()) {
    return `mock://bank/${orderId}/${name}`;
  }
  try {
    const storageRef = ref(
      getFirebaseStorage(),
      storagePath(`bank-statements/${orderId}/${Date.now()}-${name}`),
    );
    await uploadBytes(storageRef, file);
    return await getDownloadURL(storageRef);
  } catch (err) {
    console.error("uploadBankStatementPhoto failed", err);
    throw new Error("Bank statement upload failed. Please try again.");
  }
}

/** Persist runner proof fields without changing order status (survives refresh). */
export async function saveRunnerDeliveryProgress(
  orderId: string,
  progress: {
    receiptUrl?: string;
    bankStatementUrl?: string;
    deliveryPhotoUrl?: string;
    finalTotal?: number;
    runnerVerified?: boolean;
    heavyBagSurcharge?: number;
  },
): Promise<void> {
  const existing = await fetchOrder(orderId);
  if (!existing) throw new Error("Order not found");

  const updates: Record<string, unknown> = {};
  if (progress.receiptUrl) updates.receiptUrl = progress.receiptUrl;
  if (progress.bankStatementUrl) {
    updates.bankStatementUrl = progress.bankStatementUrl;
  }
  if (progress.deliveryPhotoUrl) {
    updates.deliveryPhotoUrl = progress.deliveryPhotoUrl;
  }
  if (progress.finalTotal != null) {
    if (!(progress.finalTotal > 0)) {
      throw new Error("Enter the Fusion receipt total.");
    }
    const amount = round2(progress.finalTotal);
    updates.finalTotal = amount;
    updates.amountPaidByRunner = amount;
    const variance = prepaidReceiptVarianceFields(existing, amount);
    if (variance) {
      updates.estimatedSubtotal = variance.estimatedSubtotal;
      updates.actualSubtotal = variance.actualSubtotal;
      updates.priceDifference = variance.priceDifference;
      updates.priceAdjustmentStatus = variance.priceAdjustmentStatus;
      // null clears a prior under-estimate refund if the runner corrects the total.
      updates.refundAmount = variance.refundAmount ?? null;
      updates.subtotal = variance.subtotal;
      updates.total = variance.total;
      if (variance.topUpCollectedAt === null) {
        updates.topUpCollectedAt = deleteField();
      }
      if (variance.topUpCollectedAmount === null) {
        updates.topUpCollectedAmount = deleteField();
      }
    }
  }
  if (progress.runnerVerified != null) {
    updates.runnerVerified = progress.runnerVerified;
  }
  if (progress.heavyBagSurcharge != null) {
    const heavyAdj = prepaidHeavyBagAdjustmentFields(
      existing,
      progress.heavyBagSurcharge,
    );
    updates.heavyBagSurcharge = heavyAdj.heavyBagSurcharge;
    if (heavyAdj.priceAdjustmentStatus != null) {
      updates.priceAdjustmentStatus = heavyAdj.priceAdjustmentStatus;
    }
    if (heavyAdj.priceDifference != null) {
      updates.priceDifference = heavyAdj.priceDifference;
    }
    if (heavyAdj.refundAmount !== undefined) {
      updates.refundAmount = heavyAdj.refundAmount;
    }
    if (heavyAdj.topUpCollectedAt === null) {
      updates.topUpCollectedAt = deleteField();
    }
    if (heavyAdj.topUpCollectedAmount === null) {
      updates.topUpCollectedAmount = deleteField();
    }
  }
  if (Object.keys(updates).length === 0) return;

  const now = new Date();
  if (isFirebaseConfigured()) {
    try {
      await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), orderPatch({
        ...updates,
        updatedAt: Timestamp.fromDate(now),
      }));
      return;
    } catch (err) {
      console.error("saveRunnerDeliveryProgress failed", err);
      throw err instanceof Error
        ? err
        : new Error("Could not save progress. Please try again.");
    }
  }

  const order = getMockOrderById(orderId);
  if (!order) throw new Error("Order not found");
  if (progress.receiptUrl) order.receiptUrl = progress.receiptUrl;
  if (progress.bankStatementUrl) {
    order.bankStatementUrl = progress.bankStatementUrl;
  }
  if (progress.deliveryPhotoUrl) {
    order.deliveryPhotoUrl = progress.deliveryPhotoUrl;
  }
  if (progress.finalTotal != null) {
    const amount = round2(progress.finalTotal);
    order.finalTotal = amount;
    order.amountPaidByRunner = amount;
    const variance = prepaidReceiptVarianceFields(order, amount);
    if (variance) {
      order.estimatedSubtotal = variance.estimatedSubtotal;
      order.actualSubtotal = variance.actualSubtotal;
      order.priceDifference = variance.priceDifference;
      order.priceAdjustmentStatus = variance.priceAdjustmentStatus;
      order.refundAmount = variance.refundAmount;
      order.subtotal = variance.subtotal;
      order.total = variance.total;
      if (variance.topUpCollectedAt === null) {
        order.topUpCollectedAt = undefined;
      }
      if (variance.topUpCollectedAmount === null) {
        order.topUpCollectedAmount = undefined;
      }
    }
  }
  if (progress.runnerVerified != null) {
    order.runnerVerified = progress.runnerVerified;
  }
  if (progress.heavyBagSurcharge != null) {
    const heavyAdj = prepaidHeavyBagAdjustmentFields(
      order,
      progress.heavyBagSurcharge,
    );
    order.heavyBagSurcharge = heavyAdj.heavyBagSurcharge;
    if (heavyAdj.priceAdjustmentStatus != null) {
      order.priceAdjustmentStatus = heavyAdj.priceAdjustmentStatus;
    }
    if (heavyAdj.priceDifference != null) {
      order.priceDifference = heavyAdj.priceDifference;
    }
    if (heavyAdj.refundAmount !== undefined) {
      order.refundAmount =
        heavyAdj.refundAmount == null ? undefined : heavyAdj.refundAmount;
    }
    if (heavyAdj.topUpCollectedAt === null) {
      order.topUpCollectedAt = undefined;
    }
    if (heavyAdj.topUpCollectedAmount === null) {
      order.topUpCollectedAmount = undefined;
    }
  }
  order.updatedAt = now;
}

export async function markDeliveredWithTotal(
  orderId: string,
  opts: {
    finalTotal: number;
    deliveryPhotoUrl?: string;
    receiptUrl?: string;
    bankStatementUrl?: string;
    runnerVerified: boolean;
  },
): Promise<void> {
  if (!(opts.finalTotal > 0)) {
    throw new Error("Enter the Fusion receipt total.");
  }
  if (!opts.runnerVerified) {
    throw new Error("Confirm you wrote the customer's full name on the receipt.");
  }
  const amount = round2(opts.finalTotal);
  const existing = await fetchOrder(orderId);
  if (!existing) throw new Error("Order not found");
  const variance = prepaidReceiptVarianceFields(existing, amount);
  // Block deliver when this receipt would leave (or keep) a prepaid top-up
  // waiting on the customer — including first-time till-over at deliver.
  assertPrepaidDeliveryAllowed({
    paymentReceived: existing.paymentReceived,
    priceAdjustmentStatus:
      variance?.priceAdjustmentStatus ?? existing.priceAdjustmentStatus,
  });
  await updateOrderStatus(orderId, "delivered", {
    finalTotal: amount,
    amountPaidByRunner: amount,
    deliveryPhotoUrl: opts.deliveryPhotoUrl,
    receiptUrl: opts.receiptUrl,
    bankStatementUrl: opts.bankStatementUrl,
    runnerVerified: true,
    skipCustomerPayDeadline: Boolean(existing.paymentReceived),
    ...(variance
      ? {
          estimatedSubtotal: variance.estimatedSubtotal,
          actualSubtotal: variance.actualSubtotal,
          priceDifference: variance.priceDifference,
          priceAdjustmentStatus: variance.priceAdjustmentStatus,
          refundAmount: variance.refundAmount ?? null,
          subtotal: variance.subtotal,
          total: variance.total,
          ...(variance.topUpCollectedAt === null
            ? { topUpCollectedAt: null }
            : {}),
          ...(variance.topUpCollectedAmount === null
            ? { topUpCollectedAmount: null }
            : {}),
        }
      : {}),
  });
}

export async function markCustomerPaid(
  orderId: string,
  customerId: string,
): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (order.customerId !== customerId) throw new Error("Not authorized");
  // Pay-before: primary total already cleared at checkout.
  if (order.paymentReceived === true) {
    throw new Error("Checkout already paid — no post-delivery mark needed.");
  }
  if (order.status !== "delivered" && order.status !== "runner_paid") {
    throw new Error("You can mark paid after delivery.");
  }
  await updateOrderStatus(orderId, "customer_paid");
}

export async function confirmCustomerPayment(orderId: string): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  // Pay-before: admin FPS confirm must not regress a prepaid delivery.
  if (order.paymentReceived === true) {
    throw new Error("Checkout already paid — no post-delivery confirm needed.");
  }
  if (order.status !== "delivered" && order.status !== "runner_paid") {
    throw new Error("Payment can be confirmed after delivery.");
  }
  await updateOrderStatus(orderId, "customer_paid");
}

export async function verifyAdminDelivery(
  orderId: string,
  opts: { customerNameOnReceipt: boolean },
): Promise<void> {
  await patchOrder(
    orderId,
    {
      adminVerified: true,
      customerNameOnReceipt: opts.customerNameOnReceipt,
    },
    (mock) => {
      mock.adminVerified = true;
      mock.customerNameOnReceipt = opts.customerNameOnReceipt;
    },
  );
}

/** Admin may reimburse after delivery when checkout is prepaid, or after legacy customer_paid. */
export function canAdminReimburseRunner(order: {
  status: OrderStatus;
  paymentReceived?: boolean;
  priceDifference?: number;
  topUpCollectedAmount?: number;
}): boolean {
  if (order.status === "customer_paid") return true;
  // Pay-before: claimable `paid` is pre-delivery — only reimburse once delivered.
  // Also wait until any prepaid top-up is collected so grocery float matches till.
  if (!(order.status === "delivered" && order.paymentReceived === true)) {
    return false;
  }
  return prepaidTopUpOutstanding(order) <= 0.01;
}

export async function markRunnerPayout(orderId: string): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  if (!canAdminReimburseRunner(order)) {
    throw new Error(
      order.status === "paid" && order.paymentReceived
        ? "Reimburse the runner after delivery."
        : "Reimburse the runner after delivery (prepaid) or after the customer has paid.",
    );
  }
  await updateOrderStatus(orderId, "runner_paid");
  await updateOrderStatus(orderId, "completed");
}

export async function fetchOrdersAwaitingPayout(): Promise<Order[]> {
  return fetchAdminReviewOrders();
}

export async function fetchAdminReviewOrders(): Promise<Order[]> {
  if (isFirebaseConfigured()) {
    const snap = await getDocs(
      query(
        collection(getDb(), ORDERS_COLLECTION),
        // Exclude claimable `paid` — payouts are post-delivery only.
        where("status", "in", [
          "delivered",
          "runner_paid",
          "customer_paid",
          "completed",
        ]),
        limit(ORDER_PAGE_SIZE),
      ),
    );
    return parseSnapshotDocs(snap.docs).sort(
      (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
    );
  }

  return [
    ...getMockPendingOrders(),
    ...getMockActiveOrders(),
    ...getMockRunnerOrders("demo-runner", true),
  ]
    .filter((order) =>
      ["delivered", "runner_paid", "customer_paid"].includes(order.status),
    )
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

export type DeadlineSyncResult = {
  order: Order;
  runnerExpired: boolean;
  customerOverdue: boolean;
  runnerReminderDue: boolean;
  customerReminderDue: boolean;
  adminMissedDue: boolean;
};

export async function syncOrderDeadlines(order: Order): Promise<DeadlineSyncResult> {
  const now = new Date();
  const updates: Record<string, unknown> = {};
  const runnerDue = runnerDeadlineOf(order);
  const customerDue = customerDeadlineOf(order);
  let runnerExpired = Boolean(order.runnerExpiredAt);
  let customerOverdue = Boolean(order.customerOverdueAt);
  let runnerReminderDue = false;
  let customerReminderDue = false;
  let adminMissedDue = false;

  if (isRunnerDeliveryOpen(order.status) && runnerDue) {
    if (!order.runnerDeadline) updates.runnerDeadline = Timestamp.fromDate(runnerDue);
    if (now.getTime() >= runnerDue.getTime() && !order.runnerExpiredAt) {
      updates.runnerExpiredAt = Timestamp.fromDate(now);
      updates.runnerWarningCount = (order.runnerWarningCount ?? 0) + 1;
      runnerExpired = true;
    }
    if (
      !order.runnerReminderSentAt &&
      now.getTime() >= runnerDue.getTime() - RUNNER_DEADLINE_REMINDER_MS &&
      now.getTime() < runnerDue.getTime()
    ) {
      updates.runnerReminderSentAt = Timestamp.fromDate(now);
      runnerReminderDue = true;
    }
  }

  if (isCustomerPaymentOpen(order.status, order) && customerDue) {
    if (!order.customerDeadline) {
      updates.customerDeadline = Timestamp.fromDate(customerDue);
    }
    if (now.getTime() >= customerDue.getTime() && !order.customerOverdueAt) {
      updates.customerOverdueAt = Timestamp.fromDate(now);
      updates.customerWarningCount = (order.customerWarningCount ?? 0) + 1;
      customerOverdue = true;
    }
    if (
      !order.customerReminderSentAt &&
      now.getTime() >= customerDue.getTime() - CUSTOMER_DEADLINE_REMINDER_MS &&
      now.getTime() < customerDue.getTime()
    ) {
      updates.customerReminderSentAt = Timestamp.fromDate(now);
      customerReminderDue = true;
    }
  }

  if (
    !order.adminMissedNotifiedAt &&
    (updates.runnerExpiredAt || updates.customerOverdueAt)
  ) {
    updates.adminMissedNotifiedAt = Timestamp.fromDate(now);
    adminMissedDue = true;
  }

  if (Object.keys(updates).length > 0 && isFirebaseConfigured()) {
    updates.updatedAt = Timestamp.fromDate(now);
    try {
      await updateDoc(
        doc(getDb(), ORDERS_COLLECTION, order.id),
        orderPatch(updates),
      );
    } catch (err) {
      console.error("syncOrderDeadlines failed", err);
    }
  }

  return {
    order,
    runnerExpired,
    customerOverdue,
    runnerReminderDue,
    customerReminderDue,
    adminMissedDue,
  };
}

export async function fetchDeadlineWatchOrders(): Promise<Order[]> {
  if (!isFirebaseConfigured()) return [];
  const snap = await getDocs(
    query(
      collection(getDb(), ORDERS_COLLECTION),
      where("status", "in", [
        "accepted",
        "purchased",
        "assigned",
        "picked",
        "delivered",
        "runner_paid",
      ]),
      limit(ORDER_PAGE_SIZE),
    ),
  );
  return parseSnapshotDocs(snap.docs);
}

export async function escalateDeadlineWarning(
  orderId: string,
  party: "runner" | "customer",
): Promise<void> {
  const order = await fetchOrder(orderId);
  if (!order) throw new Error("Order not found");
  // Prepaid checkout: customer already paid — never escalate customer pay warnings.
  if (party === "customer" && order.paymentReceived) {
    throw new Error("Prepaid orders do not use customer pay warnings.");
  }
  const now = new Date();
  const field = party === "runner" ? "runnerWarningCount" : "customerWarningCount";
  const next =
    ((party === "runner" ? order.runnerWarningCount : order.customerWarningCount) ??
      0) + 1;
  if (isFirebaseConfigured()) {
    await updateDoc(doc(getDb(), ORDERS_COLLECTION, orderId), {
      [field]: next,
      lastEscalatedAt: Timestamp.fromDate(now),
      updatedAt: Timestamp.fromDate(now),
    });
  }
}
