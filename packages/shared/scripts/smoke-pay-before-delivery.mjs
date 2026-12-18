/**
 * Invariant smoke for test/payment-before-delivery.
 * Imports the real shared gates (via tsx) so mirrors cannot drift.
 *
 * Run: npm run smoke:pay-before
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canCustomerCancelOrder,
  countsTowardCustomerOrderPlacementCap,
  isAbandonedUnpaidCheckout,
  isClaimableOrderStatus,
  isCustomerPaymentOpen,
  isPrimaryPaymentSettled,
  isVisibleOnRunnerBoard,
  needsCheckoutPayment,
  needsPaymentCaptureConfirm,
  runnerEarningsForOrder,
  runnerReimburseTotal,
  UNPAID_CHECKOUT_ABANDON_MS,
} from "../src/order-status.ts";
import {
  buildCreateOrderFirestorePayload,
  assertPrepaidDeliveryAllowed,
  composePrepaidPriceAdjustment,
  computeTillPriceAdjustment,
  describePrepaidRefundPending,
  prepaidAdjustedGrandTotal,
  prepaidCollegeDiscountRefundFields,
  prepaidHeavyBagAdjustmentFields,
  prepaidPriceApprovalFields,
  prepaidReceiptVarianceFields,
  prepaidTopUpOutstanding,
  canAdminReimburseRunner,
  refundAmountOnPrepaidCancel,
} from "../src/orders.ts";
import { assertPrepaidCheckoutIntegrity } from "../src/prepaid-checkout.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL", msg);
  } else {
    console.log("OK", msg);
  }
}

assert(!isClaimableOrderStatus("pending"), "unpaid pending not claimable");
assert(isClaimableOrderStatus("paid"), "paid is claimable");
assert(!isClaimableOrderStatus("accepted"), "accepted not claimable from board");

assert(
  needsCheckoutPayment({ status: "pending", paymentReceived: false }),
  "pending unpaid needs checkout payment",
);
assert(
  !needsCheckoutPayment({ status: "pending", paymentReceived: true }),
  "pending already paid does not need checkout payment",
);
assert(
  !needsCheckoutPayment({ status: "paid", paymentReceived: true }),
  "paid status does not need checkout payment",
);

assert(
  isPrimaryPaymentSettled({ status: "paid", paymentReceived: true }),
  "paid + paymentReceived is settled",
);
assert(
  !isPrimaryPaymentSettled({ status: "paid", paymentReceived: false }),
  "paid without paymentReceived is not settled",
);
assert(
  isPrimaryPaymentSettled({ status: "customer_paid", paymentReceived: false }),
  "legacy customer_paid is settled",
);
assert(
  needsPaymentCaptureConfirm({ status: "paid", paymentReceived: false }),
  "paid without stamp needs capture confirm",
);
assert(
  !needsPaymentCaptureConfirm({ status: "paid", paymentReceived: true }),
  "paid with stamp does not need capture confirm",
);
assert(
  !needsPaymentCaptureConfirm({ status: "pending", paymentReceived: false }),
  "unpaid pending uses checkout payment not capture confirm",
);

assert(
  !isCustomerPaymentOpen("delivered", { paymentReceived: true }),
  "pre-paid delivered skips primary post-delivery pay",
);
assert(
  !isCustomerPaymentOpen("delivered", {
    paymentReceived: true,
    amountPaidByRunner: 90,
  }),
  "pre-paid delivered with till total still skips post-delivery pay chase",
);
assert(
  isCustomerPaymentOpen("delivered", {
    paymentReceived: false,
    orderChannel: "canteen",
  }),
  "legacy unpaid canteen delivered still open",
);
assert(
  isCustomerPaymentOpen("delivered", {
    paymentReceived: false,
    amountPaidByRunner: 42,
  }),
  "legacy unpaid grocery with receipt still open",
);
assert(
  !isCustomerPaymentOpen("delivered", {
    paymentReceived: false,
    orderChannel: "grocery",
  }),
  "legacy unpaid grocery without receipt closed",
);

assert(
  isVisibleOnRunnerBoard({ status: "paid", paymentReceived: true }),
  "paid+captured visible on runner board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "paid", paymentReceived: false }),
  "paid without paymentReceived hidden from runner board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "pending" }),
  "pending hidden from runner board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "paid", paymentReceived: true, isTest: true }),
  "test paid hidden from runner board",
);

assert(
  canCustomerCancelOrder({ status: "paid" }),
  "paid-but-unclaimed can cancel (refund_pending)",
);
assert(
  canCustomerCancelOrder({ status: "pending" }),
  "unpaid pending can cancel",
);
assert(
  canCustomerCancelOrder({ status: "accepted" }),
  "accepted pre-purchase can cancel",
);
assert(
  !canCustomerCancelOrder({ status: "purchased" }),
  "purchased cannot cancel",
);
assert(
  !canCustomerCancelOrder({ status: "delivered" }),
  "delivered cannot cancel",
);
assert(
  !canCustomerCancelOrder({ status: "cancelled" }),
  "already cancelled cannot cancel",
);

// Runner local/push alerts must key off claimable status (paid), not unpaid pending.
assert(
  isClaimableOrderStatus("paid") && !isClaimableOrderStatus("pending"),
  "runner alert status gate matches claimable paid-only",
);

// Tracking UX: unpaid checkout reads as awaiting payment; claimable board is paid.
assert(
  needsCheckoutPayment({ status: "pending", paymentReceived: false }) &&
    !isVisibleOnRunnerBoard({ status: "pending", paymentReceived: false }),
    "unpaid checkout awaits payment and stays off runner board",
  );

// Unpaid pending still counts toward the 2-order placement cap (no spam holds).
assert(
  countsTowardCustomerOrderPlacementCap("pending") &&
    countsTowardCustomerOrderPlacementCap("paid") &&
    !countsTowardCustomerOrderPlacementCap("delivered"),
  "placement cap covers unpaid checkout + paid in-flight, not delivered",
);

// Stale unpaid checkout (no Airwallex) drops out of the placement cap.
{
  const staleCreated = new Date(Date.now() - UNPAID_CHECKOUT_ABANDON_MS - 60_000);
  assert(
    isAbandonedUnpaidCheckout({
      status: "pending",
      paymentReceived: false,
      createdAt: staleCreated,
    }),
    "unpaid checkout older than abandon window is abandoned",
  );
  assert(
    !countsTowardCustomerOrderPlacementCap(
      "pending",
      { paymentReceived: false, createdAt: staleCreated },
    ),
    "abandoned unpaid checkout does not burn placement cap",
  );
  assert(
    countsTowardCustomerOrderPlacementCap(
      "pending",
      { paymentReceived: false, createdAt: new Date() },
    ),
    "fresh unpaid checkout still counts toward placement cap",
  );
  assert(
    !isAbandonedUnpaidCheckout({
      status: "pending",
      paymentReceived: true,
      createdAt: staleCreated,
    }),
    "paid pending is never treated as abandoned unpaid checkout",
  );
  assert(
    !needsCheckoutPayment({
      status: "pending",
      paymentReceived: false,
      createdAt: staleCreated,
    }),
    "abandoned unpaid checkout does not need checkout payment chase",
  );
}

// Prepaid grocery till variance (estimate → actual).
{
  const under = computeTillPriceAdjustment({
    estimatedSubtotal: 100,
    actualSubtotal: 90,
    deliveryFee: 10,
    tip: 5,
    paymentReceived: true,
  });
  assert(
    under.priceAdjustmentStatus === "refund_pending" &&
      under.refundAmount === 10 &&
      under.total === 105,
    "prepaid till under → refund_pending for $10, new total 105",
  );

  const over = computeTillPriceAdjustment({
    estimatedSubtotal: 100,
    actualSubtotal: 112,
    deliveryFee: 10,
    tip: 5,
    paymentReceived: true,
  });
  assert(
    over.priceAdjustmentStatus === "pending_customer" &&
      over.priceDifference === 12 &&
      over.refundAmount == null &&
      over.total === 115,
    "prepaid till over → pending_customer, keep estimate total until approve",
  );

  const legacyUnder = computeTillPriceAdjustment({
    estimatedSubtotal: 100,
    actualSubtotal: 90,
    deliveryFee: 10,
    tip: 0,
    paymentReceived: false,
  });
  assert(
    legacyUnder.priceAdjustmentStatus === "none" &&
      legacyUnder.refundAmount == null &&
      legacyUnder.total === 100,
    "legacy unpaid till under rewrites totals without refund_pending",
  );

  const equal = computeTillPriceAdjustment({
    estimatedSubtotal: 50,
    actualSubtotal: 50,
    deliveryFee: 8,
    tip: 2,
    paymentReceived: true,
  });
  assert(
    equal.priceAdjustmentStatus === "none" &&
      equal.priceDifference === 0 &&
      equal.total === 60,
    "till match locks totals with no adjustment",
  );
}

// Cancel refund must use captured Airwallex amount if till already lowered total.
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 115,
    total: 105,
  }) === 115,
  "prepaid cancel after till-under refunds captured 115 not lowered total 105",
);
assert(
  refundAmountOnPrepaidCancel({ total: 88 }) === 88,
  "prepaid cancel without airwallexPaidAmount falls back to total",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 110,
    total: 100,
    priceAdjustmentStatus: "refunded",
    refundAmount: 10,
  }) === 100,
  "prepaid cancel after admin-paid college discount refunds remainder 100 not full 110",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 110,
    total: 100,
    priceAdjustmentStatus: "refund_pending",
    refundAmount: 10,
  }) === 110,
  "prepaid cancel with unrefunded refund_pending still uses full capture (single admin payout)",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 110,
    total: 110,
    priceAdjustmentStatus: "none",
    refundAmount: 10,
  }) === 110,
  "prepaid cancel ignores leftover refundAmount unless status is refunded",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 110,
    total: 110,
    priceAdjustmentStatus: "refunded",
    refundAmount: 0,
  }) === 0,
  "prepaid cancel after settled refund with wiped prior queues 0 (not full capture)",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 115,
    total: 115,
    topUpCollectedAmount: 20,
  }) === 135,
  "prepaid cancel refunds card capture plus collected top-up",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 115,
    total: 115,
    airwallexDuplicatePaidAmount: 115,
  }) === 230,
  "prepaid cancel covers legacy duplicate capture stamped beside first charge",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 230,
    total: 115,
    airwallexDuplicatePaidAmount: 115,
  }) === 230,
  "prepaid cancel does not double-count duplicate when capture already folded it",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 110,
    total: 100,
    priceAdjustmentStatus: "refunded",
    refundAmount: 10,
    topUpCollectedAmount: 15,
  }) === 115,
  "prepaid cancel after settled discount refunds remainder + collected top-up",
);

// Live runner receipt total → prepaid variance (submitTillPrices is unused by UI).
{
  const under = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 5,
      priceAdjustmentStatus: "none",
    },
    90,
  );
  assert(
    under != null &&
      under.priceAdjustmentStatus === "refund_pending" &&
      under.refundAmount === 10,
    "runner receipt under estimate queues prepaid refund_pending",
  );

  const over = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "accepted",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 5,
      priceAdjustmentStatus: "none",
    },
    112,
  );
  assert(
    over != null && over.priceAdjustmentStatus === "pending_customer",
    "runner receipt over estimate queues pending_customer top-up",
  );

  assert(
    prepaidReceiptVarianceFields(
      {
        paymentReceived: false,
        status: "purchased",
        subtotal: 100,
        deliveryFee: 10,
      },
      90,
    ) == null,
    "legacy unpaid receipt total does not invent prepaid variance",
  );

  assert(
    prepaidReceiptVarianceFields(
      {
        paymentReceived: true,
        orderChannel: "canteen",
        status: "purchased",
        subtotal: 40,
        deliveryFee: 5,
      },
      40,
    ) == null,
    "canteen prepaid skips grocery till variance",
  );

  // Receipt save must recompose any stamped heavy-bag surcharge (not erase it).
  const underWithBag = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      heavyBagSurcharge: 5,
      priceAdjustmentStatus: "pending_customer",
      priceDifference: 5,
    },
    90,
  );
  assert(
    underWithBag != null &&
      underWithBag.priceAdjustmentStatus === "refund_pending" &&
      underWithBag.refundAmount === 5 &&
      underWithBag.priceDifference === -5,
    "receipt under + existing heavy bag nets to smaller refund_pending",
  );

  const overWithBag = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "accepted",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      heavyBagSurcharge: 5,
      priceAdjustmentStatus: "pending_customer",
      priceDifference: 5,
    },
    112,
  );
  assert(
    overWithBag != null &&
      overWithBag.priceAdjustmentStatus === "pending_customer" &&
      overWithBag.priceDifference === 17,
    "receipt over + existing heavy bag composes top-up (12+5)",
  );

  const matchWithBag = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      heavyBagSurcharge: 5,
      priceAdjustmentStatus: "pending_customer",
      priceDifference: 5,
    },
    100,
  );
  assert(
    matchWithBag != null &&
      matchWithBag.priceAdjustmentStatus === "pending_customer" &&
      matchWithBag.priceDifference === 5,
    "receipt match keeps heavy-bag pending_customer top-up",
  );

  // College discount at accept must survive a later receipt save.
  const underWithDiscount = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      discountApplied: true,
      discountAmount: 10,
      priceAdjustmentStatus: "refund_pending",
      refundAmount: 10,
    },
    90,
  );
  assert(
    underWithDiscount != null &&
      underWithDiscount.priceAdjustmentStatus === "refund_pending" &&
      underWithDiscount.refundAmount === 20 &&
      underWithDiscount.priceDifference === -20,
    "receipt under + college discount refunds till+discount (10+10)",
  );

  const overWithDiscount = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "accepted",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      discountApplied: true,
      discountAmount: 10,
      heavyBagSurcharge: 5,
      priceAdjustmentStatus: "refund_pending",
      refundAmount: 10,
    },
    112,
  );
  assert(
    overWithDiscount != null &&
      overWithDiscount.priceAdjustmentStatus === "pending_customer" &&
      overWithDiscount.priceDifference === 7,
    "receipt over + discount + heavy nets to top-up (12+5-10)",
  );

  const composed = composePrepaidPriceAdjustment({
    estimatedSubtotal: 100,
    actualSubtotal: 100,
    deliveryFee: 10,
    discountApplied: true,
    discountAmount: 10,
  });
  assert(
    composed.priceAdjustmentStatus === "refund_pending" &&
      composed.refundAmount === 10,
    "composePrepaidPriceAdjustment keeps accept-time discount when till matches",
  );

  const copy = describePrepaidRefundPending({
    status: "purchased",
    refundAmount: 20,
    discountApplied: true,
    discountAmount: 10,
    heavyBagSurcharge: 0,
    priceDifference: -20,
  });
  assert(
    /till \$10 under estimate/.test(copy) &&
      /college discount −\$10/.test(copy) &&
      /refunded \$20/.test(copy),
    "refund pending copy lists till + college discount components",
  );

  assert(
    prepaidAdjustedGrandTotal({
      actualSubtotal: 112,
      subtotal: 100,
      deliveryFee: 10,
      tip: 5,
      heavyBagSurcharge: 5,
    }) === 132,
    "prepaidAdjustedGrandTotal includes till + delivery + tip + heavy bag",
  );

  {
    const approved = prepaidPriceApprovalFields({
      items: [{ itemId: "i1", name: "Milk", price: 20, quantity: 1 }],
      actualSubtotal: 112,
      deliveryFee: 10,
      tip: 5,
      heavyBagSurcharge: 5,
    });
    assert(
      approved.subtotal === 112 && approved.total === 132,
      "prepaidPriceApprovalFields rewrites grand total (till+delivery+tip+heavy) for customer+admin approve",
    );
  }

  // Re-saving the same till after approve must not reopen pending_customer.
  const keepApproved = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      priceAdjustmentStatus: "approved",
      priceDifference: 12,
    },
    112,
  );
  assert(
    keepApproved != null &&
      keepApproved.priceAdjustmentStatus === "approved" &&
      keepApproved.priceDifference === 12,
    "receipt re-save after approve keeps approved (does not reopen pending_customer)",
  );

  const afterCollectedHigher = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      priceAdjustmentStatus: "approved",
      priceDifference: 12,
      topUpCollectedAt: new Date(),
      topUpCollectedAmount: 12,
    },
    120,
  );
  assert(
    afterCollectedHigher != null &&
      afterCollectedHigher.priceAdjustmentStatus === "pending_customer" &&
      afterCollectedHigher.priceDifference === 20 &&
      afterCollectedHigher.topUpCollectedAt === null,
    "higher till after collected top-up reopens pending_customer with full net $20",
  );
  assert(
    prepaidTopUpOutstanding({
      priceDifference: 20,
      topUpCollectedAmount: 12,
    }) === 8,
    "outstanding top-up after partial collect is $8 (20−12)",
  );

  const afterCollectedSame = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      priceAdjustmentStatus: "approved",
      priceDifference: 12,
      topUpCollectedAt: new Date(),
      topUpCollectedAmount: 12,
    },
    112,
  );
  assert(
    afterCollectedSame != null &&
      afterCollectedSame.priceAdjustmentStatus === "approved" &&
      afterCollectedSame.priceDifference === 12 &&
      afterCollectedSame.topUpCollectedAt === undefined,
    "same till after collected top-up stays approved (does not clear collection stamp)",
  );

  const heavyAfterCollected = prepaidHeavyBagAdjustmentFields(
    {
      paymentReceived: true,
      priceAdjustmentStatus: "approved",
      priceDifference: 12,
      topUpCollectedAt: new Date(),
      topUpCollectedAmount: 12,
      heavyBagSurcharge: 0,
    },
    5,
  );
  assert(
    heavyAfterCollected.priceAdjustmentStatus === "pending_customer" &&
      heavyAfterCollected.priceDifference === 17 &&
      heavyAfterCollected.topUpCollectedAt === null,
    "heavy bag after collected top-up reopens pending_customer with full net $17",
  );
  assert(
    prepaidTopUpOutstanding({
      priceDifference: 17,
      topUpCollectedAmount: 12,
    }) === 5,
    "outstanding after heavy-on-collected is $5 (17−12)",
  );

  const matchAfterCollected = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      priceAdjustmentStatus: "approved",
      priceDifference: 12,
      topUpCollectedAt: new Date(),
      topUpCollectedAmount: 12,
    },
    100,
  );
  assert(
    matchAfterCollected != null &&
      matchAfterCollected.priceAdjustmentStatus === "none" &&
      matchAfterCollected.topUpCollectedAt === null &&
      matchAfterCollected.topUpCollectedAmount !== null,
    "till match after collected top-up clears At but keeps sticky collected amount",
  );
  assert(
    prepaidTopUpOutstanding({
      priceDifference: 20,
      topUpCollectedAmount: 12,
    }) === 8,
    "later till-over after sticky collect only asks for the delta (20−12)",
  );

  try {
    assertPrepaidDeliveryAllowed({
      paymentReceived: true,
      priceAdjustmentStatus: "pending_customer",
    });
    assert(false, "prepaid deliver blocked while pending_customer");
  } catch (err) {
    assert(
      err instanceof Error && /approve the higher total/i.test(err.message),
      "prepaid deliver blocked while pending_customer",
    );
  }
  try {
    assertPrepaidDeliveryAllowed({
      paymentReceived: true,
      priceAdjustmentStatus: "approved",
    });
    assert(true, "prepaid deliver allowed after customer approved top-up");
  } catch {
    assert(false, "prepaid deliver allowed after customer approved top-up");
  }
}

// Create payload always stamps estimatedSubtotal for later till variance.
{
  const payload = buildCreateOrderFirestorePayload({
    customerId: "c1",
    customerName: "Test",
    customerEmail: "t@example.com",
    items: [{ itemId: "i1", name: "Milk", price: 20, quantity: 1 }],
    status: "pending",
    college: "UC",
    hall: "Adam Smith",
    lobbyPoint: "Lobby",
    zone: 1,
    totalWeight: 1,
    customerNote: "None",
    subtotal: 20,
    deliveryFee: 10,
    total: 30,
    paymentReceived: false,
    awaitingOnlinePayment: true,
    fusionPaidByPlatform: false,
  });
  assert(
    payload.estimatedSubtotal === 20 &&
      payload.fusionPaidByPlatform === false &&
      payload.status === "pending",
    "createOrder payload stamps estimatedSubtotal and fusionPaidByPlatform false",
  );
}

// Prepaid college discount after Airwallex capture → refund_pending.
{
  const refund = prepaidCollegeDiscountRefundFields(
    {
      paymentReceived: true,
      total: 110,
      airwallexPaidAmount: 110,
      priceAdjustmentStatus: "none",
    },
    { discountApplied: true, discountAmount: 10, total: 100 },
  );
  assert(
    refund.priceAdjustmentStatus === "refund_pending" &&
      refund.refundAmount === 10,
    "prepaid college discount queues refund_pending for $10",
  );
  // Rounding-safe: refund follows discountAmount even if totals differ by a cent.
  const odd = prepaidCollegeDiscountRefundFields(
    {
      paymentReceived: true,
      total: 45.33,
      airwallexPaidAmount: 45.33,
    },
    { discountApplied: true, discountAmount: 3.33, total: 42.01 },
  );
  assert(
    odd.refundAmount === 3.33,
    "prepaid college discount refund uses discountAmount (not paid−total)",
  );
  assert(
    Object.keys(
      prepaidCollegeDiscountRefundFields(
        { paymentReceived: false, total: 110 },
        { discountApplied: true, discountAmount: 10, total: 100 },
      ),
    ).length === 0,
    "unpaid (legacy) college discount does not invent prepaid refund",
  );
}

// Prepaid heavy-bag surcharge nets into refund / top-up rails (not silent).
{
  const add = prepaidHeavyBagAdjustmentFields(
    {
      paymentReceived: true,
      priceAdjustmentStatus: "none",
      heavyBagSurcharge: 0,
    },
    5,
  );
  assert(
    add.heavyBagSurcharge === 5 &&
      add.priceAdjustmentStatus === "pending_customer" &&
      add.priceDifference === 5,
    "prepaid heavy bag queues pending_customer top-up for $5",
  );
  const netRefund = prepaidHeavyBagAdjustmentFields(
    {
      paymentReceived: true,
      priceAdjustmentStatus: "refund_pending",
      refundAmount: 10,
      priceDifference: -10,
      heavyBagSurcharge: 0,
    },
    5,
  );
  assert(
    netRefund.priceAdjustmentStatus === "refund_pending" &&
      netRefund.refundAmount === 5 &&
      netRefund.priceDifference === -5,
    "prepaid heavy bag nets against till-under refund_pending",
  );
  const flip = prepaidHeavyBagAdjustmentFields(
    {
      paymentReceived: true,
      priceAdjustmentStatus: "refund_pending",
      refundAmount: 3,
      priceDifference: -3,
      heavyBagSurcharge: 0,
    },
    5,
  );
  assert(
    flip.priceAdjustmentStatus === "pending_customer" &&
      flip.priceDifference === 2 &&
      flip.refundAmount == null,
    "prepaid heavy bag exceeding till-under refund flips to pending_customer",
  );
  const unpaid = prepaidHeavyBagAdjustmentFields(
    { paymentReceived: false, heavyBagSurcharge: 0 },
    5,
  );
  assert(
    unpaid.heavyBagSurcharge === 5 &&
      unpaid.priceAdjustmentStatus == null &&
      unpaid.priceDifference == null,
    "legacy unpaid heavy bag does not invent prepaid top-up",
  );
  const afterRefunded = prepaidHeavyBagAdjustmentFields(
    {
      paymentReceived: true,
      priceAdjustmentStatus: "refunded",
      refundAmount: 10,
      heavyBagSurcharge: 0,
    },
    5,
  );
  assert(
    afterRefunded.priceAdjustmentStatus === "pending_customer" &&
      afterRefunded.priceDifference === 5 &&
      afterRefunded.refundAmount == null,
    "prepaid heavy bag after settled refund still queues pending_customer top-up",
  );
}

// After admin settled a prepaid refund, till variance must not re-net that
// discount (would under-charge) and must not silently skip overages.
{
  const tillOverAfterRefund = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      discountApplied: true,
      discountAmount: 10,
      priceAdjustmentStatus: "refunded",
      refundAmount: 10,
      heavyBagSurcharge: 0,
    },
    112,
  );
  assert(
    tillOverAfterRefund != null &&
      tillOverAfterRefund.priceAdjustmentStatus === "pending_customer" &&
      tillOverAfterRefund.priceDifference === 12,
    "till over after settled refund queues full top-up (does not re-subtract paid discount)",
  );
  const tillUnderAfterRefund = prepaidReceiptVarianceFields(
    {
      paymentReceived: true,
      status: "purchased",
      estimatedSubtotal: 100,
      subtotal: 100,
      deliveryFee: 10,
      tip: 0,
      discountApplied: true,
      discountAmount: 10,
      priceAdjustmentStatus: "refunded",
      refundAmount: 10,
    },
    90,
  );
  assert(
    tillUnderAfterRefund != null &&
      tillUnderAfterRefund.priceAdjustmentStatus === "refund_pending" &&
      tillUnderAfterRefund.refundAmount === 10,
    "till under after settled refund queues a fresh refund_pending (not skipped)",
  );
}

// Admin runner payout: prepaid reimburses after delivery; claimable paid is too early.
assert(
  canAdminReimburseRunner({
    status: "delivered",
    paymentReceived: true,
  }),
  "prepaid delivered can be reimbursed by admin",
);
assert(
  !canAdminReimburseRunner({
    status: "paid",
    paymentReceived: true,
  }),
  "claimable paid (pre-delivery) cannot be reimbursed yet",
);
assert(
  canAdminReimburseRunner({ status: "customer_paid" }),
  "legacy customer_paid can be reimbursed",
);
assert(
  !canAdminReimburseRunner({
    status: "delivered",
    paymentReceived: false,
  }),
  "unpaid delivered cannot use prepaid reimbursed gate",
);

// Checkout tips pass through 100% to the runner (earn display + admin reimburse).
assert(
  runnerEarningsForOrder(20, 0, 5) ===
    runnerEarningsForOrder(20, 0, 0) + 5,
  "runner earnings include full checkout tip",
);
assert(
  runnerReimburseTotal({
    subtotal: 100,
    actualSubtotal: 100,
    deliveryFee: 15,
    tip: 5,
  }) === 120,
  "admin runner reimburse includes tip",
);
assert(
  runnerReimburseTotal({
    paymentReceived: true,
    subtotal: 100,
    actualSubtotal: 100,
    deliveryFee: 20,
    tip: 5,
  }) === 100 + runnerEarningsForOrder(20, 0, 5),
  "prepaid reimburse is grocery + 70% delivery cut + full tip",
);
assert(
  canAdminReimburseRunner({
    status: "delivered",
    paymentReceived: true,
    priceDifference: 12,
    topUpCollectedAmount: 0,
  }) === false,
  "prepaid reimburse blocked while top-up still outstanding",
);
assert(
  canAdminReimburseRunner({
    status: "delivered",
    paymentReceived: true,
    priceDifference: 12,
    topUpCollectedAmount: 12,
  }) === true,
  "prepaid reimburse allowed after top-up collected",
);

try {
  assertPrepaidCheckoutIntegrity({
    orderChannel: "canteen",
    canteenRestaurantId: "uc-canteen",
    canteenCollege: "Shaw",
    deliveryFee: 10,
    subtotal: 50,
    total: 60,
  });
  assert(false, "fake canteenCollege on uc-canteen must refuse checkout");
} catch (err) {
  assert(
    err instanceof Error && /Canteen college must be UC/i.test(err.message),
    "fake canteenCollege on uc-canteen must refuse checkout",
  );
}
try {
  assertPrepaidCheckoutIntegrity({
    orderChannel: "fusion",
    deliveryFee: 0,
    subtotal: 50,
    total: 50,
    college: "United College",
    totalWeight: 1,
  });
  assert(false, "zero fusion delivery fee must refuse checkout");
} catch (err) {
  assert(
    err instanceof Error && /Delivery fee must be at least/i.test(err.message),
    "zero fusion delivery fee must refuse checkout",
  );
}
assertPrepaidCheckoutIntegrity({
  orderChannel: "canteen",
  canteenRestaurantId: "uc-canteen",
  canteenCollege: "UC",
  deliveryFee: 10,
  subtotal: 50,
  total: 60,
});
assert(true, "honest uc-canteen checkout with UC college passes integrity");

// Runner signup permissions — hasOnly() on the full merged users doc must
// allow every field mobile writes, or becomeRunner fails after /runners create.
{
  const rules = readFileSync(join(root, "firestore.rules"), "utf8");
  assert(
    /'referralSource'/.test(rules) && /'authProvider'/.test(rules),
    "firestore.rules userKeysAllowed includes referralSource + authProvider",
  );
  assert(
    /runnerDocOwnedByCaller\('runners'/.test(rules) &&
      /runnerDocOwnedByCaller\('runners_test'/.test(rules),
    "firestore.rules ownsRunnerDoc accepts runners + runners_test",
  );
  const become = readFileSync(
    join(root, "apps/mobile/src/become-runner.ts"),
    "utf8",
  );
  assert(
    /addDoc\(collection\(getDb\(\), collectionName\("runners"\)\)/.test(
      become,
    ) &&
      /isRunner:\s*true/.test(become) &&
      /runnerId:\s*runnerRef\.id/.test(become),
    "becomeRunner creates runners doc then flips users.isRunner",
  );
  const mobileAuth = readFileSync(
    join(root, "apps/mobile/src/auth.tsx"),
    "utf8",
  );
  const appleAuth = readFileSync(
    join(root, "apps/mobile/src/apple-auth.ts"),
    "utf8",
  );
  assert(
    /referralSource:\s*profileInput\.referralSource/.test(mobileAuth),
    "mobile email signup still persists referralSource (rules must allow it)",
  );
  assert(
    /authProvider:\s*"apple"/.test(appleAuth),
    "Apple auth still persists authProvider (rules must allow it)",
  );
}

if (failed) {
  console.error(`smoke-pay-before-delivery: ${failed} failed`);
  process.exit(1);
}
console.log("smoke-pay-before-delivery: all passed");
