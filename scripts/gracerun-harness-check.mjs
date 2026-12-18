#!/usr/bin/env node
/**
 * GraceRun harness health check (safe / read-only).
 *
 * Rails: docs/GRACERUN_HARNESS.md
 * - Never deploys firestore.rules
 * - Never promotes pay-before to main
 * - Never starts Android builds
 *
 * Usage (repo root):
 *   node scripts/gracerun-harness-check.mjs
 *   npm run harness:check
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;

function section(title) {
  console.log(`\n== ${title} ==`);
}

function ok(msg) {
  console.log(`OK  ${msg}`);
}

function warn(msg) {
  console.warn(`WARN ${msg}`);
}

function fail(msg) {
  failed += 1;
  console.error(`FAIL ${msg}`);
}

function git(args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

section("Branch rails");
const branch = git(["branch", "--show-current"]);
ok(`cwd branch: ${branch}`);
if (branch !== "test/payment-before-delivery" && branch !== "main") {
  warn(`unexpected branch "${branch}" — harness usually runs on test/payment-before-delivery or main`);
}

const mainClaimable = git([
  "show",
  "origin/main:packages/shared/src/order-status.ts",
]);
if (/function isClaimableOrderStatus[\s\S]*?return status === "pending"/.test(mainClaimable)) {
  ok("origin/main claimable = pending (pay-after intact)");
} else {
  fail("origin/main claimable is NOT pending — pay-after may be broken or file moved");
}

if (branch === "test/payment-before-delivery") {
  const local = readFileSync(
    join(root, "packages/shared/src/order-status.ts"),
    "utf8",
  );
  if (/function isClaimableOrderStatus[\s\S]*?return status === "paid"/.test(local)) {
    ok("test branch claimable = paid (pay-before)");
  } else {
    fail("test branch claimable is NOT paid");
  }
  const dirty = git(["status", "--porcelain"]);
  if (dirty) {
    const lines = dirty.split(/\r?\n/).filter(Boolean);
    warn(
      `${lines.length} uncommitted change(s) on test branch — commit/push when Andrew asks (do not promote to main)`,
    );
  } else {
    ok("working tree clean on test branch");
  }

  // Ensure pay-before tip has not been merged into main.
  const merged = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", "HEAD", "origin/main"],
    { cwd: root },
  );
  if (merged.status === 0) {
    fail("HEAD is an ancestor of origin/main — pay-before may have been promoted");
  } else {
    ok("test tip not merged into origin/main");
  }

  try {
    const counts = git([
      "rev-list",
      "--left-right",
      "--count",
      "origin/test/payment-before-delivery...HEAD",
    ]);
    const [behind, ahead] = counts.split(/\s+/).map((n) => Number(n) || 0);
    if (ahead > 0) {
      warn(
        `local test branch ahead of origin by ${ahead} commit(s) — say push to publish (CI smoke waits on push)`,
      );
    } else if (behind > 0) {
      warn(`local test branch behind origin by ${behind} commit(s)`);
    } else {
      ok("local test branch matches origin/test/payment-before-delivery");
    }
  } catch {
    warn("could not compare to origin/test/payment-before-delivery");
  }
}

section("Smoke: pay-before invariants");
{
  // Prefer npm script so tsx loads real shared gates (no drift mirrors).
  const smoke = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["run", "smoke:pay-before", "--silent"],
    { cwd: root, encoding: "utf8", shell: true },
  );
  if (smoke.stdout) process.stdout.write(smoke.stdout);
  if (smoke.stderr) process.stderr.write(smoke.stderr);
  if (smoke.status === 0) {
    ok("smoke-pay-before-delivery passed");
  } else {
    const hint = String(smoke.stderr || smoke.stdout || "")
      .split("\n")
      .filter(Boolean)
      .slice(-3)
      .join(" | ");
    fail(
      `smoke-pay-before-delivery failed${hint ? ` (${hint})` : ""} — if modules missing locally, free disk + npm install; CI is source of truth when pushed`,
    );
  }
}

{
  const wf = readFileSync(
    join(root, ".github/workflows/harness-pay-before.yml"),
    "utf8",
  );
  if (/workflow_dispatch:/.test(wf) && /smoke:pay-before/.test(wf)) {
    ok("CI harness-pay-before supports workflow_dispatch + smoke");
  } else {
    fail("CI harness-pay-before missing workflow_dispatch and/or smoke step");
  }
}

section("Pay-before file rails (no deploy)");
if (branch === "test/payment-before-delivery") {
  const rules = readFileSync(join(root, "firestore.rules"), "utf8");
  // Claim gate must be paid-only on this branch (never pending).
  if (
    /\/\/ Claiming a paid order only[\s\S]*?resource\.data\.status == 'paid'/.test(
      rules,
    ) &&
    /isRunner\(\)[\s\S]*?status == 'paid'[\s\S]*?paymentReceived/.test(rules) &&
    /Require paymentReceived so status==paid alone cannot be claimed/.test(
      rules,
    ) &&
    /resource\.data\.get\('paymentReceived', false\) == true/.test(rules)
  ) {
    ok("firestore.rules claim/list = paid+paymentReceived (test branch)");
  } else {
    fail(
      "firestore.rules missing paid+paymentReceived claim/list gates on test branch",
    );
  }
  if (
    /Never allow client to set claimable `paid` after delivery/.test(rules) &&
    /request\.resource\.data\.status in \['customer_paid', 'completed'\]/.test(
      rules,
    ) &&
    /Prepaid checkout must not be re-marked customer_paid/.test(rules) &&
    /resource\.data\.get\('paymentReceived', false\) != true/.test(rules) &&
    /Customer FPS screenshot URL after delivery \(legacy unpaid only\)/.test(
      rules,
    )
  ) {
    ok("firestore.rules post-delivery mark/FPS exclude prepaid");
  } else {
    fail("firestore.rules still allow prepaid customer mark or FPS upload");
  }
  if (
    /Pay-before: refuse post-delivery PayMe\/FPS proof when checkout already captured/.test(
      rules,
    ) &&
    /order\(data\.orderId\)\.get\('paymentReceived', false\) != true/.test(rules)
  ) {
    ok("firestore.rules paymentSubmissions create excludes prepaid");
  } else {
    fail("firestore.rules paymentSubmissions still allow prepaid proof create");
  }
  if (
    /function prepaidRefundWithinCapture/.test(rules) &&
    /function prepaidCaptureAmount/.test(rules) &&
    /prepaidRefundWithinCapture\(resource\.data\)/.test(rules) &&
    /discountAmount \* 10/.test(rules)
  ) {
    ok("firestore.rules prepaid refundAmount capped at capture (+ claim ≤10%)");
  } else {
    fail("firestore.rules missing prepaid refundAmount capture cap");
  }
  if (
    /function paymentCreateTest/.test(rules) &&
    /orderTest\(data\.orderId\)\.get\('paymentReceived', false\) != true/.test(
      rules,
    )
  ) {
    ok("firestore.rules paymentSubmissions_test mirrors prepaid create gate");
  } else {
    fail("firestore.rules paymentSubmissions_test still open write for prepaid");
  }

  const storageRules = readFileSync(join(root, "storage.rules"), "utf8");
  if (
    /function canUploadPaymentProof/.test(storageRules) &&
    /paymentReceived', false\) != true/.test(storageRules) &&
    /canUploadPaymentProof\(orderId\)/.test(storageRules)
  ) {
    ok("storage.rules payment-submissions refuse prepaid uploads");
  } else {
    fail("storage.rules payment-submissions missing prepaid upload gate");
  }
  if (
    /isOrderRunner\(orderId\) \|\| isAdmin\(\)/.test(storageRules) &&
    /blocks strangers/.test(storageRules) &&
    /match \/receipts\/\{orderId\}/.test(storageRules)
  ) {
    ok("storage.rules receipt/proof writes gated to assigned runner or admin");
  } else {
    fail("storage.rules receipt/proof writes still open to any signed-in user");
  }

  const paymentSubs = readFileSync(
    join(root, "apps/web/src/lib/payment-submissions.ts"),
    "utf8",
  );
  if (
    /paymentReceived === true/.test(paymentSubs) &&
    /no post-delivery proof needed/.test(paymentSubs)
  ) {
    ok("web paymentSubmissions refuse prepaid post-delivery proof");
  } else {
    fail("web paymentSubmissions missing prepaid post-delivery proof gate");
  }
  if (
    /Prepaid college discount after Airwallex capture/.test(rules) &&
    /refundAmount\s*==\s*request\.resource\.data\.discountAmount/.test(rules) &&
    /discountAmount \* 10/.test(rules) &&
    /canteenCollege is string/.test(rules)
  ) {
    ok("firestore.rules claim hardens prepaid college-discount refund fields");
  } else {
    fail("firestore.rules claim missing hardened discount refundAmount == discountAmount");
  }
  if (
    /priceAdjustmentStatus == 'pending_customer'/.test(rules) &&
    /request\.resource\.data\.priceAdjustmentStatus == 'approved'/.test(rules)
  ) {
    ok("firestore.rules till-over approve requires pending_customer → approved");
  } else {
    fail("firestore.rules missing pending_customer gate on price approve");
  }
  if (
    /cannot mark delivered while a prepaid top-up/.test(rules) &&
    /request\.resource\.data\.status == 'delivered'/.test(rules) &&
    /paymentReceived', false\) == true/.test(rules)
  ) {
    ok("firestore.rules block prepaid deliver while pending_customer");
  } else {
    fail("firestore.rules missing prepaid deliver gate for pending_customer");
  }
  if (
    /function runnerMayAdvanceStatus/.test(rules) &&
    /runnerMayAdvanceStatus\(\)/.test(rules) &&
    /Blocks jumping to/.test(rules)
  ) {
    ok("firestore.rules lock runner status to accepted→purchased→delivered");
  } else {
    fail("firestore.rules missing runnerMayAdvanceStatus progression lock");
  }
  if (
    /'heavyBagSurcharge', 'topUpCollectedAt', 'topUpCollectedAmount'/.test(
      rules,
    ) &&
    /Collected amount is sticky for runners/.test(rules) &&
    /topUpCollectedAmount > 0/.test(rules) &&
    /!data\.keys\(\)\.has\('topUpCollectedAmount'\)/.test(rules)
  ) {
    ok(
      "firestore.rules ban create-time top-up stamp and keep collected amount sticky",
    );
  } else {
    fail(
      "firestore.rules missing sticky topUpCollectedAmount / create ban",
    );
  }
  if (
    /Create is unpaid checkout only/.test(rules) &&
    /get\('paymentReceived', false\) == false/.test(rules) &&
    /!request\.resource\.data\.keys\(\)\.has\('airwallexPaidAmount'\)/.test(
      rules,
    ) &&
    /!request\.resource\.data\.keys\(\)\.has\('refundAmount'\)/.test(rules)
  ) {
    ok("firestore.rules create blocks fake prepaid capture/refund stamps");
  } else {
    fail("firestore.rules create still allows capture/refund stamps");
  }
  if (
    /priceAdjustmentStatus != 'approved'/.test(rules) &&
    /heavyBagSurcharge in \[0, 5\]/.test(rules) &&
    /amountPaidByRunner\s*==\s*request\.resource\.data\.actualSubtotal/.test(
      rules,
    )
  ) {
    ok("firestore.rules runner cannot self-approve / inflate heavy or till paid");
  } else {
    fail("firestore.rules missing runner approve/heavy/amountPaidByRunner gates");
  }
  if (
    /function prepaidRunnerGroceryOk/.test(rules) &&
    /function prepaidRunnerAdjustmentOk/.test(rules) &&
    /function prepaidCancelRefundAmountOk/.test(rules) &&
    /function prepaidCustomerApproveTotalsOk/.test(rules) &&
    /function orderCreateFeesOk/.test(rules) &&
    /prepaidRunnerGroceryOk\(\)/.test(rules) &&
    /prepaidCustomerApproveTotalsOk\(\)/.test(rules) &&
    /prepaidCancelRefundAmountOk\(resource\.data\)/.test(rules) &&
    /orderCreateFeesOk\(\)/.test(rules) &&
    /priceDifference < 0/.test(rules) &&
    /priorSettled/.test(rules) &&
    /data\.subtotal > 0/.test(rules) &&
    /Freeze settled refundAmount/.test(rules) &&
    /prior > 0/.test(rules) &&
    /!data\.keys\(\)\.has\('amountPaidByRunner'\)/.test(rules) &&
    /!data\.keys\(\)\.has\('actualSubtotal'\)/.test(rules) &&
    /!data\.keys\(\)\.has\('finalTotal'\)/.test(rules) &&
    /!data\.keys\(\)\.has\('priceDifference'\)/.test(rules) &&
    /function prepaidRunnerTillComposeOk/.test(rules) &&
    /function prepaidCheckoutEstimate/.test(rules) &&
    /function prepaidCollegeDiscountOk/.test(rules) &&
    /prepaidCollegeDiscountOk\(\)/.test(rules) &&
    /prepaidRunnerTillComposeOk\(\)/.test(rules) &&
    /actual - est \+ heavy - disc/.test(rules) &&
    /tillTouched/.test(rules) &&
    /!data\.keys\(\)\.has\('topUpCollectedAmount'\)/.test(rules) &&
    /data\.keys\(\)\.has\('estimatedSubtotal'\)/.test(rules) &&
    /orderChannel', ''\) == 'canteen'/.test(rules) &&
    /function prepaidCancelRefundCeiling/.test(rules) &&
    /canteenRestaurantId/.test(rules) &&
    /freeze till\/money fields/.test(rules) &&
    /profileCollege/.test(rules) &&
    /request\.resource\.data\.runnerCollege == profileCollege/.test(rules) &&
    /Freeze college \/ CUHK identity once set/.test(rules) &&
    /!keys\.has\('cuhkVerifiedAt'\)/.test(rules) &&
    /airwallexDuplicatePaidAmount/.test(rules) &&
    /Canteen prepaid: no Fusion till invent/.test(rules) &&
    /request\.resource\.data\.canteenCollege == resource\.data\.canteenCollege/.test(
      rules,
    )
  ) {
    ok("firestore.rules prepaid grocery/top-up/cancel/approve amount gates");
  } else {
    fail("firestore.rules missing prepaid grocery/top-up/cancel/approve helpers");
  }

  const ordersSrcEarly = readFileSync(
    join(root, "packages/shared/src/orders.ts"),
    "utf8",
  );
  if (
    /Settled refund with wiped\/missing prior/.test(ordersSrcEarly) &&
    /do not re-queue full capture/.test(ordersSrcEarly)
  ) {
    ok("refundAmountOnPrepaidCancel returns 0 when settled prior wiped");
  } else {
    fail("refundAmountOnPrepaidCancel still re-queues full capture if prior wiped");
  }

  const orderStatusSrc = readFileSync(
    join(root, "packages/shared/src/order-status.ts"),
    "utf8",
  );
  if (
    /never fall back to checkout estimate for runner payout/.test(
      orderStatusSrc,
    ) &&
    /paymentReceived === true/.test(orderStatusSrc)
  ) {
    ok("groceryAmountDue skips subtotal fallback when prepaid");
  } else {
    fail("groceryAmountDue still falls back to subtotal for prepaid payouts");
  }

  const adminPayments = readFileSync(
    join(root, "apps/web/src/app/admin/payments/page.tsx"),
    "utf8",
  );
  if (
    /Order first — leave submission pending/.test(adminPayments) &&
    /confirmCustomerPayment\(row\.orderId\)[\s\S]*updatePaymentSubmissionStatus\(row\.id, "confirmed"\)/.test(
      adminPayments,
    )
  ) {
    ok("admin payments confirms order before marking submission confirmed");
  } else {
    fail("admin payments still marks submission confirmed before order update");
  }
  {
    const testOrdersBlock = /match \/orders_test\/\{orderId\} \{([\s\S]*?)\n    match \//.exec(
      rules,
    )?.[1];
    if (
      testOrdersBlock &&
      /isRunner\(\)[\s\S]*?status == 'paid'[\s\S]*?paymentReceived/.test(
        testOrdersBlock,
      ) &&
      /pending_customer/.test(testOrdersBlock) &&
      !/allow read, write: if signedIn\(\);/.test(testOrdersBlock)
    ) {
      ok("firestore.rules orders_test mirrors pay-before gates (not open write)");
    } else {
      fail(
        "firestore.rules orders_test still open write or missing pay-before mirror",
      );
    }
  }
  if (
    /customerApprovedPriceAt/.test(rules) &&
    /force-approve prepaid till/.test(rules) &&
    /'subtotal', 'total'/.test(rules)
  ) {
    ok(
      "firestore.rules admin may force-approve prepaid pending_customer (incl subtotal/total rewrite)",
    );
  } else {
    fail(
      "firestore.rules missing admin force-approve keys for pending_customer (need subtotal/total)",
    );
  }
  if (
    /awaitingOnlinePayment/.test(rules) &&
    /request\.resource\.data\.awaitingOnlinePayment == false/.test(rules)
  ) {
    ok("firestore.rules unpaid cancel may clear awaitingOnlinePayment");
  } else {
    fail("firestore.rules missing awaitingOnlinePayment clear on unpaid cancel");
  }
  if (
    /'priceAdjustmentStatus', 'refundAmount', 'refundedAt'/.test(rules) &&
    /!request\.resource\.data\.keys\(\)\.has\('refundedAt'\)/.test(rules)
  ) {
    ok("firestore.rules prepaid cancel may clear refundedAt after prior payout");
  } else {
    fail("firestore.rules missing refundedAt clear on prepaid cancel");
  }
  try {
    const mainRules = git(["show", "origin/main:firestore.rules"]);
    if (
      /resource\.data\.status in \['pending', 'paid'\]/.test(mainRules) ||
      /resource\.data\.status == 'pending'/.test(mainRules)
    ) {
      ok("origin/main firestore.rules still allow pending claim (do not deploy test rules)");
    } else {
      fail("origin/main firestore.rules no longer look pay-after — investigate before any rules deploy");
    }
    // Live runner signup hits deployed (main) rules. Missing mobile signup
    // keys make userKeysAllowed()/hasOnly() deny every profile update —
    // including become-runner flipping isRunner after /runners create.
    if (
      /'referralSource'/.test(mainRules) &&
      /'authProvider'/.test(mainRules)
    ) {
      ok("origin/main userKeysAllowed includes referralSource + authProvider");
    } else {
      warn(
        "origin/main firestore.rules missing referralSource/authProvider — run npm run harness:main-runner-rules for main-only hotfix steps (not pay-before rules)",
      );
    }
  } catch {
    warn("could not read origin/main firestore.rules");
  }

  // Runner signup: create /runners then flip users.isRunner. hasOnly() on the
  // full merged profile must allow every field mobile/web actually writes.
  if (
    /function userKeysAllowed/.test(rules) &&
    /'referralSource'/.test(rules) &&
    /'authProvider'/.test(rules) &&
    /function ownsRunnerDoc/.test(rules) &&
    /runnerDocOwnedByCaller\('runners'/.test(rules) &&
    /runnerDocOwnedByCaller\('runners_test'/.test(rules) &&
    /function runnerFlagsOk/.test(rules) &&
    /function phoneOkForRole/.test(rules) &&
    /ownsRunnerDoc\(request\.resource\.data\.runnerId\)/.test(rules)
  ) {
    ok(
      "firestore.rules runner signup: allowlist + ownsRunnerDoc(runners|runners_test)",
    );
  } else {
    fail(
      "firestore.rules missing runner-signup allowlist / ownsRunnerDoc staging twin",
    );
  }

  const becomeRunnerSrc = readFileSync(
    join(root, "apps/mobile/src/become-runner.ts"),
    "utf8",
  );
  const mobileAuthSrc = readFileSync(
    join(root, "apps/mobile/src/auth.tsx"),
    "utf8",
  );
  const appleAuthSrc = readFileSync(
    join(root, "apps/mobile/src/apple-auth.ts"),
    "utf8",
  );
  const webRegisterSrc = readFileSync(
    join(root, "apps/web/src/lib/runners.ts"),
    "utf8",
  );
  const webTermsSrc = readFileSync(
    join(root, "apps/web/src/app/runner/terms/page.tsx"),
    "utf8",
  );
  if (
    /export async function becomeRunner/.test(becomeRunnerSrc) &&
    /addDoc\(collection\(getDb\(\), collectionName\("runners"\)\)/.test(
      becomeRunnerSrc,
    ) &&
    /isRunner:\s*true/.test(becomeRunnerSrc) &&
    /runnerId:\s*runnerRef\.id/.test(becomeRunnerSrc) &&
    /referralSource:\s*profileInput\.referralSource/.test(mobileAuthSrc) &&
    /authProvider:\s*"apple"/.test(appleAuthSrc) &&
    /export async function registerRunner/.test(webRegisterSrc) &&
    /addDoc\(collection\(getDb\(\), RUNNERS_COLLECTION\)/.test(webRegisterSrc) &&
    /registerRunner\(/.test(webTermsSrc) &&
    /setRunnerRegistered\(/.test(webTermsSrc)
  ) {
    ok("become-runner + web registerRunner create runners then flag users");
  } else {
    fail("runner signup client paths drifted (becomeRunner / registerRunner)");
  }

  const paidLib = readFileSync(
    join(root, "apps/web/src/lib/airwallex-order-paid.ts"),
    "utf8",
  );
  if (
    (/Airwallex amount .+ is below order total/.test(paidLib) ||
      /below order total/.test(paidLib)) &&
    /airwallexDuplicateIntentId/.test(paidLib) &&
    /Capture after cancel/.test(paidLib) &&
    /alreadyQueuedDup/.test(paidLib) &&
    /currency \$\{currency\} is not HKD/.test(paidLib) &&
    /Fold duplicate into capture stamp/.test(paidLib) &&
    /assertPrepaidCheckoutIntegrity/.test(paidLib)
  ) {
    ok(
      "airwallex-order-paid refuses underpay/non-HKD + folds duplicate captures into paid amount",
    );
  } else {
    fail(
      "airwallex-order-paid missing underpay/HKD refuse or duplicate fold into capture",
    );
  }

  const intent = readFileSync(
    join(root, "apps/web/src/app/api/payments/create-intent/route.ts"),
    "utf8",
  );
  if (
    /Always charge the server-side order total/.test(intent) &&
    /Checkout amount mismatch/.test(intent) &&
    /isAbandonedUnpaidCheckout/.test(intent) &&
    /unpaid checkout expired/i.test(intent) &&
    /needsConfirm: true/.test(intent) &&
    /status==paid alone is not alreadyPaid/.test(intent) &&
    /retrievePaymentIntent/.test(intent) &&
    /gracerun-\$\{orderId\}-checkout/.test(intent) &&
    /refundQueued/.test(intent) &&
    /Currency must be HKD/.test(intent) &&
    /const currency = "HKD"/.test(intent) &&
    /assertPrepaidCheckoutIntegrity/.test(intent)
  ) {
    ok(
      "create-intent: server total + abandon refuse + reuse/idempotent + HKD-only",
    );
  } else {
    fail(
      "create-intent missing server-total / abandon / reuse / HKD gate",
    );
  }

  const prepaidCheckout = readFileSync(
    join(root, "packages/shared/src/prepaid-checkout.ts"),
    "utf8",
  );
  const acceptDiscount = readFileSync(
    join(root, "apps/web/src/lib/canteen-discount.ts"),
    "utf8",
  );
  if (
    /function assertPrepaidCheckoutIntegrity/.test(prepaidCheckout) &&
    /Canteen college must be/.test(prepaidCheckout) &&
    /CANTEEN_DELIVERY_FEE/.test(prepaidCheckout) &&
    /Always derive from restaurant map/.test(acceptDiscount)
  ) {
    ok("prepaid checkout integrity pins canteen college and delivery floors");
  } else {
    fail("missing prepaid checkout integrity / accept discount restaurant pin");
  }

  const ordersSrc = readFileSync(
    join(root, "packages/shared/src/orders.ts"),
    "utf8",
  );
  const paidQueries = (
    ordersSrc.match(/where\("status",\s*"==",\s*"paid"\)/g) || []
  ).length;
  const paidCapturedQueries = (
    ordersSrc.match(
      /where\("status",\s*"==",\s*"paid"\)[\s\S]*?where\("paymentReceived",\s*"==",\s*true\)/g,
    ) || []
  ).length;
  if (
    paidQueries >= 2 &&
    paidCapturedQueries >= 2 &&
    /isVisibleOnRunnerBoard/.test(ordersSrc) &&
    /capture must be stamped/.test(
      readFileSync(join(root, "packages/shared/src/order-status.ts"), "utf8"),
    ) &&
    /function isPrimaryPaymentSettled/.test(
      readFileSync(join(root, "packages/shared/src/order-status.ts"), "utf8"),
    ) &&
    /function needsPaymentCaptureConfirm/.test(
      readFileSync(join(root, "packages/shared/src/order-status.ts"), "utf8"),
    ) &&
    /status==paid alone is not enough/.test(
      readFileSync(join(root, "packages/shared/src/order-status.ts"), "utf8"),
    ) &&
    /function computeTillPriceAdjustment/.test(ordersSrc) &&
    /function prepaidReceiptVarianceFields/.test(ordersSrc) &&
    /function composePrepaidPriceAdjustment/.test(ordersSrc) &&
    /function describePrepaidRefundPending/.test(ordersSrc) &&
    /function prepaidAdjustedGrandTotal/.test(ordersSrc) &&
    /function prepaidPriceApprovalFields/.test(ordersSrc) &&
    /already settled a prepaid refund/.test(ordersSrc) &&
    /refundedAt: deleteField\(\)/.test(ordersSrc) &&
    /discountAlreadySettled/.test(ordersSrc) &&
    /adding heavy bag must still open/.test(ordersSrc) &&
    /Never keep approved solely because a prior top-up was collected/.test(
      ordersSrc,
    ) &&
    /function prepaidTopUpOutstanding/.test(ordersSrc) &&
    /topUpCollectedAmount/.test(ordersSrc) &&
    /function canAdminReimburseRunner/.test(ordersSrc) &&
    /claimable `paid` is pre-delivery/.test(ordersSrc) &&
    /fusionPaidByPlatform: data\.fusionPaidByPlatform === true/.test(
      ordersSrc,
    ) &&
    /Pay-before: missing field means customer-funded/.test(ordersSrc) &&
    /This order is not paid yet/.test(ordersSrc) &&
    /paymentReceived !== true/.test(ordersSrc) &&
    /paymentReceived: data\.paymentReceived === true/.test(ordersSrc) &&
    /Boolean\("false"\) would wrongly treat capture/.test(ordersSrc) &&
    /awaitingOnlinePayment === true/.test(ordersSrc) &&
    /Never stamp paymentReceived for claimable `paid` here/.test(ordersSrc) &&
    !/if \(status === "paid" \|\| status === "customer_paid"\)/.test(ordersSrc) &&
    /Checkout already paid — no post-delivery mark needed/.test(ordersSrc) &&
    /Checkout already paid — no post-delivery confirm needed/.test(ordersSrc) &&
    /Exclude claimable `paid` — payouts are post-delivery only/.test(ordersSrc) &&
    /claimable `paid` is pre-delivery — never a completed job/.test(ordersSrc) &&
    !/where\("status", "in", \["delivered", "runner_paid", "customer_paid", "paid", "completed"\]\)/.test(
      ordersSrc,
    ) &&
    /function assertPrepaidDeliveryAllowed/.test(ordersSrc) &&
    /assertPrepaidDeliveryAllowed\(\{/.test(ordersSrc) &&
    /function adminForceApprovePriceIncrease/.test(ordersSrc) &&
    /prepaidPriceApprovalFields\(order\)/.test(ordersSrc) &&
    /function fetchOrdersAwaitingCustomerPriceApproval/.test(ordersSrc) &&
    /function prepaidHeavyBagAdjustmentFields/.test(ordersSrc) &&
    /function prepaidCollegeDiscountRefundFields/.test(ordersSrc) &&
    /skipCustomerPayDeadline/.test(ordersSrc) &&
    /async function submitTillPrices/.test(ordersSrc) &&
    /composePrepaidPriceAdjustment\(\{[\s\S]*?heavyBagSurcharge: order\.heavyBagSurcharge/.test(
      ordersSrc,
    )
  ) {
    ok(
      `orders.ts board queries paid+paymentReceived (${paidCapturedQueries}x) + prepaid compose + deliver gate + admin force-approve`,
    );
  } else {
    fail(
      "orders.ts missing paid board query, prepaid compose/submitTillPrices/deliver gate/admin force-approve totals, and/or skipCustomerPayDeadline",
    );
  }

  const adminRefunds = readFileSync(
    join(root, "apps/web/src/app/admin/refunds/page.tsx"),
    "utf8",
  );
  if (
    /adminForceApprovePriceIncrease/.test(adminRefunds) &&
    /fetchOrdersAwaitingCustomerPriceApproval/.test(adminRefunds) &&
    /Force approve/.test(adminRefunds)
  ) {
    ok("admin refunds page can force-approve stuck pending_customer top-ups");
  } else {
    fail("admin refunds missing force-approve UI for pending_customer");
  }

  const adminPayouts = readFileSync(
    join(root, "apps/web/src/app/admin/payouts/page.tsx"),
    "utf8",
  );
  if (
    /canAdminReimburseRunner/.test(adminPayouts) &&
    /Prepaid at checkout/.test(adminPayouts)
  ) {
    ok("admin payouts reimburses prepaid delivered (not claimable paid)");
  } else {
    fail("admin payouts missing prepaid delivered reimburse gate");
  }

  const acceptModal = readFileSync(
    join(root, "apps/web/src/components/RunnerAcceptConfirmModal.tsx"),
    "utf8",
  );
  if (
    /paymentReceived \|\| !order\.fusionPaidByPlatform/.test(acceptModal) &&
    /Customer already paid the checkout estimate/.test(acceptModal)
  ) {
    ok("runner accept modal prefers prepaid copy when paymentReceived");
  } else {
    fail("runner accept modal still defaults to platform-float grocery copy");
  }

  const orderPlaced = readFileSync(
    join(root, "apps/web/src/app/api/email/order-placed/route.ts"),
    "utf8",
  );
  if (
    /awaiting_checkout_payment/.test(orderPlaced) &&
    /Require capture stamp/.test(orderPlaced) &&
    !/order\.status === "paid" \|\|/.test(orderPlaced)
  ) {
    ok("order-placed skips fan-out until paymentReceived (not status alone)");
  } else {
    fail("order-placed missing paymentReceived-only fan-out gate");
  }

  const confirmPaid = readFileSync(
    join(root, "apps/web/src/app/api/payments/confirm/route.ts"),
    "utf8",
  );
  if (
    /Require capture stamp/.test(confirmPaid) &&
    !/status === "paid" \|\|/.test(confirmPaid) &&
    /refundQueued/.test(confirmPaid) &&
    /Cancelled orders still confirm/.test(confirmPaid)
  ) {
    ok("confirm recovers stamp and queues refund on cancelled capture race");
  } else {
    fail("confirm missing stamp recovery or cancelled-capture refund path");
  }

  const markPaid = readFileSync(
    join(root, "apps/web/src/lib/airwallex-order-paid.ts"),
    "utf8",
  );
  if (
    /stampOnlyRecovery/.test(markPaid) &&
    /Capture stamp is the source of truth/.test(markPaid)
  ) {
    ok("markOrderPaid recovers paid-without-paymentReceived");
  } else {
    fail("markOrderPaid missing paid-without-stamp recovery");
  }

  const paymentReturn = readFileSync(
    join(root, "apps/web/src/app/checkout/payment-return/page.tsx"),
    "utf8",
  );
  if (
    /Do not treat status==paid alone as confirmed/.test(paymentReturn) &&
    !/order\.status === "paid" \|\|/.test(paymentReturn)
  ) {
    ok("payment-return waits for paymentReceived (not status alone)");
  } else {
    fail("payment-return still redirects on status==paid alone");
  }

  const expoPush = readFileSync(
    join(root, "apps/web/src/lib/expo-push.ts"),
    "utf8",
  );
  if (
    /order\.status !== "paid" \|\| order\.paymentReceived !== true/.test(
      expoPush,
    ) &&
    /Require both claimable status and capture stamp/.test(expoPush)
  ) {
    ok("expo-push created event requires paid AND paymentReceived");
  } else {
    fail("expo-push created event missing paid AND paymentReceived gate");
  }

  const mobilePush = readFileSync(
    join(root, "apps/mobile/src/notifications.ts"),
    "utf8",
  );
  if (
    /where\("status",\s*"==",\s*"paid"\)/.test(mobilePush) &&
    /where\("paymentReceived",\s*"==",\s*true\)/.test(mobilePush) &&
    /paymentReceived !== true/.test(mobilePush)
  ) {
    ok("mobile runner buzz queries paid + paymentReceived");
  } else {
    fail("mobile runner buzz missing paid/paymentReceived query gates");
  }

  const indexes = readFileSync(join(root, "firestore.indexes.json"), "utf8");
  if (
    /"paymentReceived"[\s\S]*?"createdAt"/.test(indexes) &&
    /"collectionGroup": "orders"/.test(indexes) &&
    /"collectionGroup": "orders_test"/.test(indexes)
  ) {
    ok("firestore indexes include status+paymentReceived+createdAt");
  } else {
    fail("firestore.indexes.json missing paid+paymentReceived composite");
  }

  const pendingCount = readFileSync(
    join(root, "apps/web/src/app/api/runner/pending-count/route.ts"),
    "utf8",
  );
  if (
    /fieldBool\(fields,\s*"paymentReceived"\)/.test(pendingCount) &&
    /status==paid alone is not claimable/.test(pendingCount) &&
    /fieldPath:\s*"paymentReceived"/.test(pendingCount) &&
    /booleanValue:\s*true/.test(pendingCount)
  ) {
    ok("pending-count API queries paid + paymentReceived");
  } else {
    fail("pending-count API missing paymentReceived query filter");
  }

  const unpaidBanner = readFileSync(
    join(root, "apps/mobile/src/UnpaidCheckoutBanner.tsx"),
    "utf8",
  );
  const mobileHome = readFileSync(
    join(root, "apps/mobile/app/(tabs)/index.tsx"),
    "utf8",
  );
  if (
    /cancelAbandonedUnpaidCheckouts/.test(unpaidBanner) &&
    /needsCheckoutPayment/.test(unpaidBanner) &&
    /needsPaymentCaptureConfirm/.test(unpaidBanner) &&
    /pay:\s*true/.test(unpaidBanner) &&
    /UnpaidCheckoutBanner/.test(mobileHome)
  ) {
    ok("mobile Shop unpaid/capture banner wired with abandon cleanup + auto-pay");
  } else {
    fail("mobile UnpaidCheckoutBanner missing or not mounted on Shop");
  }

  const webUnpaidBanner = readFileSync(
    join(root, "apps/web/src/components/UnpaidOrdersBanner.tsx"),
    "utf8",
  );
  if (
    /needsCheckoutPayment/.test(webUnpaidBanner) &&
    /needsPaymentCaptureConfirm/.test(webUnpaidBanner) &&
    /Confirm capture/.test(webUnpaidBanner)
  ) {
    ok("web UnpaidOrdersBanner chases unpaid checkout + capture confirm");
  } else {
    fail("web UnpaidOrdersBanner missing capture-confirm chase");
  }

  const webTrack = readFileSync(
    join(root, "apps/web/src/app/track/page.tsx"),
    "utf8",
  );
  const mobileTrack = readFileSync(
    join(root, "apps/mobile/app/track.tsx"),
    "utf8",
  );
  if (
    /cancelAbandonedUnpaidCheckouts/.test(webTrack) &&
    /cancelAbandonedUnpaidCheckouts/.test(mobileTrack)
  ) {
    ok("web + mobile Track sweep abandoned unpaid checkouts");
  } else {
    fail("Track missing cancelAbandonedUnpaidCheckouts (zombie pending after 2h)");
  }
  if (
    /canCustomerCancelOrder\(order\)/.test(webTrack) &&
    /canCustomerCancelOrder\(order\)/.test(mobileTrack) &&
    /cancel is no longer available after purchase/i.test(webTrack) &&
    /cancel is no longer available after purchase/i.test(mobileTrack)
  ) {
    ok("Track till-over cancel only offered while canCustomerCancelOrder");
  } else {
    fail("Track still offers dead-end cancel after purchased on till-over");
  }

  const orderStatus = readFileSync(
    join(root, "packages/shared/src/order-status.ts"),
    "utf8",
  );
  if (
    /tipAmount/.test(orderStatus) &&
    /checkout tips pass through 100%/.test(orderStatus) &&
    /Number\(order\.tip/.test(orderStatus)
  ) {
    ok("runner earnings/reimburse pass checkout tip through 100%");
  } else {
    fail("order-status tip pass-through missing from runnerEarnings/reimburse");
  }

  const airwallexPaid = readFileSync(
    join(root, "apps/web/src/lib/airwallex-order-paid.ts"),
    "utf8",
  );
  if (
    (/nextStatus = checkoutPay \? "paid" : "customer_paid"/.test(airwallexPaid) ||
      (/customer_paid/.test(airwallexPaid) &&
        /never regress a delivered job/.test(airwallexPaid))) &&
    /nextStatus,/.test(airwallexPaid)
  ) {
    ok("Airwallex post-delivery mark uses customer_paid and returns nextStatus");
  } else {
    fail("airwallex-order-paid may regress delivered → claimable paid");
  }

  const statusEmail = readFileSync(
    join(root, "apps/web/src/app/api/email/status/route.ts"),
    "utf8",
  );
  if (
    /sendCustomerPaymentReminder/.test(statusEmail) &&
    /paymentReceived !== true/.test(statusEmail) &&
    /status === "paid" && order\.paymentReceived === true/.test(statusEmail)
  ) {
    ok("status email skips prepaid chase + requires capture for paid runner ping");
  } else {
    fail("status email missing prepaid skip or paid+paymentReceived runner gate");
  }

  const payPage = readFileSync(
    join(root, "apps/web/src/app/pay/[orderId]/page.tsx"),
    "utf8",
  );
  if (
    /Pay-before: checkout already cleared/.test(payPage) &&
    /!prepaid/.test(payPage) &&
    /Checkout already paid — no post-delivery proof needed/.test(payPage)
  ) {
    ok("web /pay page refuses prepaid post-delivery proof upload");
  } else {
    fail("web /pay page missing prepaid post-delivery proof gate");
  }

  const fpsPay = readFileSync(
    join(root, "apps/mobile/src/fps-payment.ts"),
    "utf8",
  );
  if (
    /paymentReceived === true/.test(fpsPay) &&
    /no post-delivery FPS proof needed/.test(fpsPay)
  ) {
    ok("mobile FPS submit refuses prepaid post-delivery proof");
  } else {
    fail("mobile FPS submit missing prepaid post-delivery proof gate");
  }

  const placeOrder = readFileSync(
    join(root, "apps/web/src/lib/use-place-order.ts"),
    "utf8",
  );
  if (
    /needsConfirm/.test(placeOrder) &&
    /alreadyPaid \|\| intentData\.needsConfirm/.test(placeOrder)
  ) {
    ok("web place-order routes alreadyPaid/needsConfirm to Track pay=1");
  } else {
    fail("web place-order missing alreadyPaid/needsConfirm Track recovery");
  }

  const deadlineEmail = readFileSync(
    join(root, "apps/web/src/app/api/email/deadline/route.ts"),
    "utf8",
  );
  if (/prepaid_skips_customer_pay_deadline/.test(deadlineEmail)) {
    ok("deadline email skips customer pay chase for prepaid");
  } else {
    fail("deadline email missing prepaid customer-chase skip");
  }

  const warningsPage = readFileSync(
    join(root, "apps/web/src/app/admin/warnings/page.tsx"),
    "utf8",
  );
  if (
    /!order\.paymentReceived/.test(warningsPage) &&
    /customerOverdueAt/.test(warningsPage)
  ) {
    ok("admin warnings hides prepaid customer pay-overdue rows");
  } else {
    fail("admin warnings may list prepaid customers as overdue");
  }

  const runnerTerms = readFileSync(
    join(root, "apps/web/src/app/runner/terms/page.tsx"),
    "utf8",
  );
  if (
    /pay GraceRun at checkout/.test(runnerTerms) &&
    !/within 24 hours of delivery/.test(runnerTerms)
  ) {
    ok("runner terms describe checkout pay (not post-delivery 24h chase)");
  } else {
    fail("runner terms still describe pay-after 24h customer chase");
  }

  const emailLib = readFileSync(
    join(root, "apps/web/src/lib/email.ts"),
    "utf8",
  );
  if (
    /Payment received — finding a runner/.test(emailLib) &&
    /Checkout payment cleared/.test(emailLib)
  ) {
    ok("order confirmation email reflects prepaid checkout clearance");
  } else {
    fail("order confirmation email still reads as unpaid pending");
  }

  const guard = readFileSync(
    join(root, "scripts/guard-firestore-rules-deploy.mjs"),
    "utf8",
  );
  const pkg = readFileSync(join(root, "package.json"), "utf8");
  if (
    /ALLOW_PAY_BEFORE_RULES_DEPLOY/.test(guard) &&
    /deploy:firestore-rules/.test(pkg)
  ) {
    ok("firestore rules deploy guard script wired (npm run deploy:firestore-rules)");
  } else {
    fail("missing guard-firestore-rules-deploy / deploy:firestore-rules script");
  }

  // Dry-run: guard must refuse without ALLOW flag (do not invoke firebase).
  const refuse = spawnSync(process.execPath, [
    join(root, "scripts/guard-firestore-rules-deploy.mjs"),
  ], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ALLOW_PAY_BEFORE_RULES_DEPLOY: "" },
  });
  if (refuse.status !== 0 && /REFUSED/.test(refuse.stderr || refuse.stdout || "")) {
    ok("deploy guard refuses pay-before tip without ALLOW flag");
  } else {
    fail("deploy guard did not refuse experimental tip (status=" + refuse.status + ")");
  }
} else {
  warn("skip pay-before file rails (not on test/payment-before-delivery)");
}

section("Prod web");
{
  let prodOk = false;
  let lastErr = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch("https://www.gracerun.fit", {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) {
        ok(`www.gracerun.fit HEAD ${res.status}`);
        prodOk = true;
        break;
      }
      lastErr = `HEAD ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  // Transient network blips should not fail the whole pay-before harness.
  if (!prodOk) warn(`www.gracerun.fit unreachable after retry: ${lastErr}`);
}

section("EAS iOS (read-only)");
const mobileDir = join(root, "apps/mobile");
const easSpawnOpts = {
  cwd: mobileDir,
  encoding: "utf8",
  shell: true,
  // JSON build lists are large; default maxBuffer truncates and breaks parse.
  maxBuffer: 20 * 1024 * 1024,
  timeout: 120_000,
};
function easJsonPayload(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf("[");
  if (start < 0) throw new Error("no JSON array in eas stdout");
  return JSON.parse(text.slice(start));
}
// Windows needs shell so npx.cmd resolves; args are fixed literals (not user input).
const eas = spawnSync(
  "npx",
  ["eas-cli", "build:list", "--platform", "ios", "--limit", "3", "--non-interactive", "--json"],
  easSpawnOpts,
);
let latestBuildVersion = null;
let latestBuildId = null;
if (eas.error || (eas.status !== 0 && !(eas.stdout || "").includes("["))) {
  warn(
    `eas build:list failed: ${
      eas.error?.message || (eas.stderr || eas.stdout || "").slice(0, 240)
    }`,
  );
} else {
  try {
    const builds = easJsonPayload(eas.stdout);
    for (const b of builds.slice(0, 3)) {
      const st = String(b.status || "").toUpperCase();
      const line = `${b.appVersion} (${b.appBuildVersion}) ${st} — ${b.message || b.gitCommitMessage || ""}`;
      if (st === "ERRORED" || st === "FAILED") fail(line);
      else ok(line);
    }
    latestBuildVersion = builds[0]?.appVersion ?? null;
    if (builds[0]?.id) latestBuildId = String(builds[0].id);
  } catch (err) {
    warn(`could not parse eas json: ${err instanceof Error ? err.message : err}`);
  }
}

const submits = spawnSync(
  "npx",
  ["eas-cli", "submit:list", "--platform", "ios", "--limit", "8", "--non-interactive"],
  easSpawnOpts,
);
if (submits.error || submits.status !== 0) {
  warn(
    `eas submit:list failed: ${
      submits.error?.message || (submits.stderr || submits.stdout || "").slice(0, 240)
    }`,
  );
} else {
  const text = submits.stdout || "";
  const blocks = text.split(/———/).map((s) => s.trim()).filter(Boolean);
  const byVersion = new Map();
  for (const block of blocks.slice(0, 8)) {
    const status = (/Status\s+(\S+)/.exec(block)?.[1] ?? "?").toLowerCase();
    const ver = /App Version\s+(\S+)/.exec(block)?.[1] ?? "?";
    const build = /Build number\s+(\S+)/.exec(block)?.[1] ?? "?";
    if (!byVersion.has(ver)) byVersion.set(ver, []);
    byVersion.get(ver).push(status);
    const line = `ASC submit ${ver} (${build}) ${status}`;
    if (status === "errored") fail(line);
    else ok(line);
  }
  // If build:list failed, still triage ASC using the newest submit version.
  if (!latestBuildVersion) {
    latestBuildVersion = [...byVersion.keys()].find((v) => v !== "?") ?? null;
  }
  if (latestBuildVersion) {
    const statuses = byVersion.get(latestBuildVersion) || [];
    const hasFinished = statuses.includes("finished");
    const allCanceled =
      statuses.length > 0 &&
      statuses.every((s) => s === "canceled" || s === "cancelled");
    if (allCanceled && !hasFinished) {
      const idHint = latestBuildId ? latestBuildId : "<build-id>";
      warn(
        `latest EAS iOS ${latestBuildVersion} has only canceled ASC submits — IPA ready but not in App Store Connect train. Do not auto-resubmit; ask Andrew. When he asks: cd apps/mobile && npx eas-cli submit --platform ios --id ${idHint} --profile production (ascAppId 6819612841).`,
      );
    }
  }
}

section("Summary");
if (failed) {
  console.error(`harness-check: ${failed} failure(s)`);
  process.exit(1);
}
console.log("harness-check: all critical checks passed");
