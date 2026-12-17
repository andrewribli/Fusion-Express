/**
 * Basic product-logic smoke — run before shipping an update.
 * Covers order flow helpers, delivery math, college discount, and payload hygiene.
 *
 * Run: npm run smoke:basic
 */
import {
  canCustomerCancelOrder,
  countsTowardCustomerOrderPlacementCap,
  getStepIndex,
  groceryAmountDue,
  isAbandonedUnpaidCheckout,
  isActiveCustomerOrderStatus,
  isActiveRunnerStatus,
  isClaimableOrderStatus,
  isCustomerPaymentOpen,
  isPrimaryPaymentSettled,
  isVisibleOnRunnerBoard,
  needsCheckoutPayment,
  needsPaymentCaptureConfirm,
  normalizeOrderStatus,
  runnerEarningsForOrder,
  runnerReimburseTotal,
  UNPAID_CHECKOUT_ABANDON_MS,
} from "../src/order-status.ts";
import {
  BASE_DELIVERY_FEE,
  HEAVY_BAG_SURCHARGE,
  getDeliveryZone,
  zoneSurchargeForCollege,
} from "../src/delivery.ts";
import { computeCollegeDiscount } from "../src/canteen-college.ts";
import { isCuhkStudentEmail } from "../src/cuhk-email.ts";
import {
  buildCreateOrderFirestorePayload,
  orderGrandTotal,
  refundAmountOnPrepaidCancel,
} from "../src/orders.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL", msg);
  } else {
    console.log("OK", msg);
  }
}

// —— Status / tracking ——
assert(normalizeOrderStatus("assigned") === "accepted", "normalize assigned→accepted");
assert(normalizeOrderStatus("picked_up") === "purchased", "normalize picked_up→purchased");
assert(getStepIndex("pending") === 0, "tracking step pending = 0");
assert(getStepIndex("delivered") >= 3, "tracking step delivered after purchase");
assert(isActiveRunnerStatus("accepted"), "accepted is active runner status");
assert(isActiveRunnerStatus("purchased"), "purchased is active runner status");
assert(!isActiveRunnerStatus("delivered"), "delivered is not active runner status");
assert(isActiveCustomerOrderStatus("paid"), "paid is active customer order");
assert(!isActiveCustomerOrderStatus("completed"), "completed is not active customer order");

// —— Claim / board (pay-before tip: claimable = paid + capture) ——
assert(isClaimableOrderStatus("paid"), "paid is claimable status");
assert(!isClaimableOrderStatus("pending"), "pending is not claimable on this tip");
assert(
  isVisibleOnRunnerBoard({ status: "paid", paymentReceived: true }),
  "paid+captured visible on board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "paid", paymentReceived: false }),
  "paid without capture hidden from board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "paid", paymentReceived: true, isTest: true }),
  "test orders hidden from board",
);

// —— Checkout payment gates ——
assert(
  needsCheckoutPayment({ status: "pending", paymentReceived: false }),
  "unpaid pending needs checkout payment",
);
assert(
  !needsCheckoutPayment({ status: "pending", paymentReceived: true }),
  "pending already paid does not need checkout",
);
assert(
  needsPaymentCaptureConfirm({ status: "paid", paymentReceived: false }),
  "paid without stamp needs capture confirm",
);
assert(
  isPrimaryPaymentSettled({ status: "paid", paymentReceived: true }),
  "paid+captured is settled",
);
assert(
  !isCustomerPaymentOpen("delivered", { paymentReceived: true }),
  "prepaid delivered skips post-delivery pay chase",
);
assert(
  isCustomerPaymentOpen("delivered", {
    paymentReceived: false,
    actualSubtotal: 100,
  }),
  "legacy unpaid delivered with receipt still needs pay",
);

// —— Cancel / placement / abandon ——
assert(canCustomerCancelOrder({ status: "pending" }), "can cancel pending");
assert(canCustomerCancelOrder({ status: "paid" }), "can cancel paid (pre-accept)");
assert(canCustomerCancelOrder({ status: "accepted" }), "can cancel accepted");
assert(!canCustomerCancelOrder({ status: "purchased" }), "cannot cancel after purchase");
assert(
  countsTowardCustomerOrderPlacementCap("pending", {
    paymentReceived: false,
    createdAt: new Date(),
  }),
  "fresh unpaid checkout counts toward placement cap",
);
{
  const old = new Date(Date.now() - UNPAID_CHECKOUT_ABANDON_MS - 1000);
  assert(
    isAbandonedUnpaidCheckout({
      status: "pending",
      paymentReceived: false,
      createdAt: old,
    }),
    "stale unpaid checkout is abandoned",
  );
  assert(
    !countsTowardCustomerOrderPlacementCap("pending", {
      paymentReceived: false,
      createdAt: old,
    }),
    "abandoned unpaid does not burn placement cap",
  );
}

// —— Money math ——
assert(BASE_DELIVERY_FEE === 5, "base delivery fee is $5");
assert(HEAVY_BAG_SURCHARGE === 5, "heavy bag surcharge is $5");
assert(getDeliveryZone("Chung Chi College") === 1, "Chung Chi is zone 1");
assert(zoneSurchargeForCollege("New Asia College") === 4, "New Asia zone surcharge $4");
assert(orderGrandTotal(100, 15, 5) === 120, "grand total = food+delivery+tip");
assert(
  runnerEarningsForOrder(20, 0, 5) === runnerEarningsForOrder(20, 0, 0) + 5,
  "runner earnings include tip",
);
assert(
  groceryAmountDue({
    subtotal: 100,
    actualSubtotal: 95,
    paymentReceived: true,
  }) === 95,
  "grocery due prefers actualSubtotal",
);
assert(
  groceryAmountDue({ subtotal: 100, paymentReceived: true }) === 0,
  "prepaid grocery due is 0 without receipt fields",
);
assert(
  runnerReimburseTotal({
    subtotal: 100,
    actualSubtotal: 100,
    deliveryFee: 15,
    tip: 5,
  }) === 120,
  "runner reimburse includes tip",
);
assert(
  refundAmountOnPrepaidCancel({
    airwallexPaidAmount: 115,
    total: 105,
  }) === 115,
  "prepaid cancel refunds captured amount",
);

// —— College discount ——
{
  const hit = computeCollegeDiscount(100, "UC", "UC");
  assert(hit.discountApplied === true, "same-college discount applies");
  assert(hit.discountAmount === 10, "college discount is 10%");
  const miss = computeCollegeDiscount(100, "UC", "NA");
  assert(miss.discountApplied === false, "cross-college discount does not apply");
}

// —— Auth email gate ——
assert(isCuhkStudentEmail("felix@link.cuhk.edu.hk"), "CUHK link email accepted");
assert(isCuhkStudentEmail("felix@cuhk.edu.hk"), "CUHK staff email accepted");
assert(!isCuhkStudentEmail("felix@gmail.com"), "gmail rejected for CUHK gate");

// —— Create payload hygiene ——
{
  const payload = buildCreateOrderFirestorePayload(
    {
      customerId: "u1",
      customerEmail: "felix@link.cuhk.edu.hk",
      customerName: "Felix",
      college: "United College",
      hall: "Adam Schall",
      items: [{ id: "p1", name: "Milk", price: 20, quantity: 1 }],
      subtotal: 20,
      deliveryFee: 8,
      tip: 0,
      total: 28,
      status: "pending",
      paymentReceived: false,
      fusionPaidByPlatform: false,
      campus: "cuhk",
      shopKind: "fusion",
    },
    new Date("2026-01-01T00:00:00Z"),
  );
  assert(payload.status === "pending", "create payload status pending");
  assert(payload.paymentReceived === false, "create payload unpaid");
  assert(payload.estimatedSubtotal === 20, "create stamps estimatedSubtotal");
  assert(payload.fusionPaidByPlatform === false, "create defaults platform-float false");
  assert(!("amountPaidByRunner" in payload), "create omits grocery payout stamps");
  assert(!("actualSubtotal" in payload), "create omits actualSubtotal");
}

if (failed) {
  console.error(`smoke-basic-features: ${failed} failed`);
  process.exit(1);
}
console.log("smoke-basic-features: all passed");
