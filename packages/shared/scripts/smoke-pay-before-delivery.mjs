/**
 * Invariant smoke for test/payment-before-delivery.
 * Run: node packages/shared/scripts/smoke-pay-before-delivery.mjs
 *
 * Mirrors packages/shared/src/order-status.ts gates without a TS loader.
 */
function isClaimableOrderStatus(status) {
  return status === "paid";
}

function needsCheckoutPayment(order) {
  return order.status === "pending" && !order.paymentReceived;
}

function hasConfirmedGroceryTotal(order) {
  const n = (v) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  return n(order.amountPaidByRunner) > 0 || n(order.finalTotal) > 0 || n(order.actualSubtotal) > 0;
}

function isCustomerPaymentOpen(status, order) {
  if (order?.paymentReceived) return false;
  if (status === "paid" || status === "completed" || status === "customer_paid") {
    return false;
  }
  if (status !== "delivered" && status !== "runner_paid") return false;
  if (!order) return true;
  if (order.orderChannel === "canteen") return true;
  return hasConfirmedGroceryTotal(order);
}

function isVisibleOnRunnerBoard(order) {
  return order?.isTest !== true && isClaimableOrderStatus(order.status);
}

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
  !isCustomerPaymentOpen("delivered", { paymentReceived: true }),
  "pre-paid delivered skips primary post-delivery pay",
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
  isVisibleOnRunnerBoard({ status: "paid" }),
  "paid visible on runner board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "pending" }),
  "pending hidden from runner board",
);
assert(
  !isVisibleOnRunnerBoard({ status: "paid", isTest: true }),
  "test paid hidden from runner board",
);

if (failed) {
  console.error(`smoke-pay-before-delivery: ${failed} failed`);
  process.exit(1);
}
console.log("smoke-pay-before-delivery: all passed");
