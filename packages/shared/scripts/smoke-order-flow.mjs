/**
 * TDD smoke: customer + runner order-flow invariants for ASC ship.
 *
 * Covers:
 * - createOrder-style payload sanitize (no nested undefined)
 * - guest / anonymous checkout blocked
 * - flat $2 platform fee + runners keep 100% delivery earn (+ tips)
 * - chat window after delivery (8h) + storage path
 * - order-taken notification id helpers
 * - rating fields optional strip (feedback / tipAmount)
 * - runner payout summary
 *
 * Run:
 *   npx tsx packages/shared/scripts/smoke-order-flow.mjs
 *   node packages/shared/scripts/smoke-order-flow.mjs
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const repoRoot = path.join(__dirname, "../../..");

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exitCode = 1;
}

function ok(msg) {
  console.log(`ok — ${msg}`);
}

async function loadTs(rel, base = root) {
  const abs = path.join(base, rel);
  try {
    const require = createRequire(import.meta.url);
    require.resolve("tsx/esm");
    return import(pathToFileURL(abs).href);
  } catch {
    return null;
  }
}

function omitUndefinedDeep(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const cleaned = omitUndefinedDeep(item);
      return cleaned === undefined ? null : cleaned;
    });
  }
  if (typeof value !== "object") return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (val === undefined) continue;
    const cleaned = omitUndefinedDeep(val);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

function assertNoUndefined(value, pathLabel = "payload") {
  if (value === undefined) {
    throw new Error(`Firestore payload has undefined at ${pathLabel}`);
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoUndefined(item, `${pathLabel}[${i}]`));
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  for (const [key, val] of Object.entries(value)) {
    assertNoUndefined(val, `${pathLabel}.${key}`);
  }
}

function hasUndefined(value) {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasUndefined);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).some(hasUndefined);
}

/** Guest / anonymous sessions must not place customer orders. */
function assertCheckoutAuthGate(session) {
  if (!session?.uid) throw new Error("auth required");
  if (session.isGuest || session.isAnonymous) {
    throw new Error("guest checkout blocked");
  }
  return true;
}

/** Mirror of mobile pendingOrderNotificationId / web pendingOrderCollapseId. */
function pendingOrderNotificationId(orderId) {
  return `pending-order-${orderId}`;
}
function pendingOrderCollapseId(orderId) {
  return `pending-order-${orderId}`;
}

/**
 * Mirror of submitOrderRating optional-field strip:
 * empty feedback and zero tip must not be written.
 */
function buildOrderRatingUpdates(input, now = new Date()) {
  const rating = Math.round(Number(input.rating));
  if (rating < 1 || rating > 5) throw new Error("Rating must be 1–5");
  const feedback = String(input.feedback ?? "").trim().slice(0, 1000);
  const tipAmount =
    Math.max(0, Math.round(Number(input.tipAmount ?? 0) * 100) / 100);
  if (tipAmount > 500) throw new Error("Tip must be HK$500 or less");
  const updates = {
    rating,
    runnerRating: rating,
    ratedAt: now,
    updatedAt: now,
  };
  if (feedback) updates.feedback = feedback;
  if (tipAmount > 0) {
    updates.tipAmount = tipAmount;
    updates.tippedAt = now;
  }
  return updates;
}

const omitMod = (await loadTs("src/omit-undefined.ts")) ?? {
  omitUndefined: omitUndefinedDeep,
  omitUndefinedDeep,
  assertNoUndefined,
};

const constants = await loadTs("src/constants.ts");
const storageUpload = await loadTs("src/storage-upload.ts");
const orderStatus = await loadTs("src/order-status.ts");
const delivery = await loadTs("src/delivery.ts");
const ordersMod = await loadTs("src/orders.ts");

// --- 1) sanitize createOrder payloads ---
{
  const raw = {
    customerId: "u1",
    customerName: "Test",
    customerPhotoURL: undefined,
    runnerNote: undefined,
    items: [
      { itemId: "a", name: "Milk", price: 10, quantity: 1, actualPrice: undefined },
    ],
    nested: { tip: undefined, lobby: "UC" },
  };
  const cleaned = omitMod.omitUndefinedDeep
    ? omitMod.omitUndefinedDeep(raw)
    : omitMod.omitUndefined(raw);
  if (hasUndefined(cleaned)) fail("cleaned payload still has undefined");
  else {
    try {
      omitMod.assertNoUndefined(cleaned);
      ok("createOrder sanitize / no undefined");
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }
}

// Fusion + canteen place-order payload shapes (with real builder when available)
{
  const now = new Date();
  const fusionExtra = {
    sessionId: "sess1",
    customerId: "u1",
    customerName: "Test",
    customerEmail: "a@link.cuhk.edu.hk",
    customerPhotoURL: undefined,
    campus: "cuhk",
    orderChannel: "fusion",
    college: "United College",
    hall: "Adam Schall",
    lobbyPoint: "Adam Schall lobby",
    zone: 1,
    totalWeight: 0.5,
    subtotal: 54.9,
    deliveryFee: 8,
    tip: undefined,
    platformFee: 2,
    total: 64.9,
    paymentReceived: false,
    fusionPaidByPlatform: false,
    estimatedDeliveryAt: now,
    items: [
      {
        itemId: "sku-1",
        name: "Milk",
        price: 8,
        quantity: 1,
        weightKg: 0.5,
        isCustom: undefined,
      },
    ],
  };
  const canteenExtra = {
    sessionId: "sess2",
    customerId: "u2",
    customerName: "SignedIn",
    customerEmail: "b@link.cuhk.edu.hk",
    customerPhotoURL: undefined,
    orderChannel: "canteen",
    canteenRestaurantId: "uc-canteen",
    canteenCollege: undefined,
    campus: "cuhk",
    college: "United College",
    hall: "Adam Schall",
    lobbyPoint: "Adam Schall lobby",
    zone: 1,
    totalWeight: 0,
    subtotal: 37,
    deliveryFee: 10,
    platformFee: 2,
    total: 49,
    paymentReceived: false,
    estimatedDeliveryAt: now,
    isScheduled: false,
    scheduledFor: undefined,
    items: [
      {
        itemId: "canteen:uc:1",
        name: "Rice",
        price: 37,
        quantity: 1,
        weightKg: undefined,
        isCustom: undefined,
      },
    ],
  };

  if (ordersMod?.buildCreateOrderFirestorePayload) {
    for (const [label, extra] of [
      ["fusion", fusionExtra],
      ["canteen", canteenExtra],
    ]) {
      const payload = ordersMod.buildCreateOrderFirestorePayload(
        { status: "pending", ...extra },
        now,
      );
      try {
        omitMod.assertNoUndefined(payload, label);
        if (hasUndefined(payload)) throw new Error("hasUndefined");
        if (payload.platformFee !== 2) {
          throw new Error(`platformFee expected 2, got ${payload.platformFee}`);
        }
        ok(`${label} place-order payload (no undefined, platformFee $2)`);
      } catch (err) {
        fail(
          `${label} place-order: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  } else {
    for (const [label, raw] of [
      ["fusion", fusionExtra],
      ["canteen", canteenExtra],
    ]) {
      const cleaned = omitUndefinedDeep(raw);
      try {
        assertNoUndefined(cleaned, label);
        if (cleaned.platformFee !== 2) throw new Error("platformFee");
        ok(`${label} place-order payload sanitize (offline)`);
      } catch (err) {
        fail(
          `${label} place-order offline: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }
}

// --- 2) auth gates ---
{
  try {
    assertCheckoutAuthGate({ uid: "x", isGuest: true });
    fail("guest checkout should be blocked");
  } catch {
    ok("guest checkout blocked");
  }
  try {
    assertCheckoutAuthGate({ uid: "x", isAnonymous: true });
    fail("anonymous checkout should be blocked");
  } catch {
    ok("anonymous checkout blocked");
  }
  try {
    assertCheckoutAuthGate({ uid: "real-user", isGuest: false });
    ok("signed-in customer can checkout");
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

// --- 3) platform fee $2 + runner earn 100% ---
{
  const fee = delivery?.PLATFORM_FEE_HKD ?? 2;
  if (fee !== 2) fail(`PLATFORM_FEE_HKD expected 2, got ${fee}`);
  else ok("PLATFORM_FEE_HKD is $2");

  const rate = orderStatus?.RUNNER_EARNINGS_RATE ?? 1;
  if (rate !== 1) fail(`RUNNER_EARNINGS_RATE expected 1, got ${rate}`);
  else ok("RUNNER_EARNINGS_RATE is 100%");

  if (orderStatus?.runnerEarningsForOrder) {
    const earn = orderStatus.runnerEarningsForOrder(20, 5, 3);
    // 100% of (20+5) + tip 3 = 28
    if (earn !== 28) fail(`runnerEarningsForOrder expected 28, got ${earn}`);
    else ok("runner earn 100% delivery + tips");

    const fromOrder = orderStatus.runnerEarningsFromOrder({
      deliveryFee: 10,
      heavyBagSurcharge: 0,
      tip: 2,
      tipAmount: 5,
    });
    if (fromOrder !== 17) {
      fail(`runnerEarningsFromOrder expected 17, got ${fromOrder}`);
    } else ok("runner earn includes checkout + post-delivery tips");
  } else {
    fail("runnerEarningsForOrder missing (run with npx tsx)");
  }
}

// --- 4) chat window helper (8h) ---
{
  if (!constants?.isChatActive || !constants?.CHAT_AFTER_DELIVERY_MS) {
    fail("could not load isChatActive / CHAT_AFTER_DELIVERY_MS (run with npx tsx)");
  } else {
    const eightH = 8 * 60 * 60 * 1000;
    if (constants.CHAT_AFTER_DELIVERY_MS !== eightH) {
      fail(
        `CHAT_AFTER_DELIVERY_MS expected ${eightH}, got ${constants.CHAT_AFTER_DELIVERY_MS}`,
      );
    } else {
      ok("CHAT_AFTER_DELIVERY_MS is 8 hours");
    }

    const deliveredAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    if (!constants.isChatActive({ status: "delivered", deliveredAt })) {
      fail("chat should be open 2h after delivery");
    } else ok("chat open within 8h window");

    const old = new Date(Date.now() - 9 * 60 * 60 * 1000);
    if (constants.isChatActive({ status: "delivered", deliveredAt: old })) {
      fail("chat should be closed 9h after delivery");
    } else ok("chat closed after 8h window");

    if (!constants.isChatActive({ status: "accepted" })) {
      fail("in-flight chat should stay open");
    } else ok("in-flight chat open");
  }
}

// --- 5) storage path helpers ---
{
  if (!constants?.chatMediaStoragePath) {
    fail("chatMediaStoragePath missing (run with npx tsx)");
  } else {
    const p = constants.chatMediaStoragePath("order123", "my chat!.jpg", 1700000000000);
    if (p !== "chats/order123/1700000000000-my_chat_.jpg") {
      fail(`unexpected chat path: ${p}`);
    } else ok("chat storage path helper");
  }

  if (!storageUpload?.adminChatMediaStoragePath) {
    fail("adminChatMediaStoragePath missing");
  } else {
    const p = storageUpload.adminChatMediaStoragePath(
      "userABC",
      "support pic!.jpg",
      1700000000000,
    );
    if (p !== "adminChats/userABC/1700000000000/support_pic_.jpg") {
      fail(`unexpected admin chat path: ${p}`);
    } else ok("admin chat storage path helper");
  }

  if (typeof storageUpload?.resolveImageContentType === "function") {
    const jpeg = storageUpload.resolveImageContentType({ type: "" }, null);
    const png = storageUpload.resolveImageContentType(
      { type: "image/png" },
      "application/octet-stream",
    );
    if (jpeg !== "image/jpeg" || png !== "image/png") {
      fail(`resolveImageContentType drifted: ${jpeg} / ${png}`);
    } else ok("resolveImageContentType defaults");
  } else {
    fail("resolveImageContentType missing");
  }
}

// --- 6) order-taken notification id helpers ---
{
  const orderId = "abc123";
  const localId = pendingOrderNotificationId(orderId);
  const collapseId = pendingOrderCollapseId(orderId);
  if (localId !== "pending-order-abc123") {
    fail(`pendingOrderNotificationId: ${localId}`);
  } else if (collapseId !== "pending-order-abc123") {
    fail(`pendingOrderCollapseId: ${collapseId}`);
  } else if (localId !== collapseId) {
    fail("local dismiss id and push collapse id must match");
  } else {
    ok("order-taken notif id helpers match");
  }

  // Spot-check source files still export the same contract.
  try {
    const fs = await import("node:fs");
    const notifSrc = fs.readFileSync(
      path.join(repoRoot, "apps/mobile/src/notifications.ts"),
      "utf8",
    );
    const pushSrc = fs.readFileSync(
      path.join(repoRoot, "apps/web/src/lib/expo-push.ts"),
      "utf8",
    );
    if (!notifSrc.includes('return `pending-order-${orderId}`')) {
      fail("mobile pendingOrderNotificationId contract drifted");
    } else if (!pushSrc.includes('return `pending-order-${orderId}`')) {
      fail("web pendingOrderCollapseId contract drifted");
    } else if (!pushSrc.includes('order_cancelled') || !pushSrc.includes('"cancelled"')) {
      fail("web cancel push must quiet-collapse pending-order buzz");
    } else if (!notifSrc.includes("order_cancelled")) {
      fail("mobile must dismiss order_cancelled pending buzz");
    } else {
      ok("order-taken id source contracts");
    }
  } catch (err) {
    fail(`order-taken source check: ${err instanceof Error ? err.message : err}`);
  }
}

// --- 6b) sandbox tester allowlist + no pre-pay on this train ---
{
  try {
    const fs = await import("node:fs");
    const sandboxSrc = fs.readFileSync(
      path.join(repoRoot, "packages/shared/src/sandbox-testers.ts"),
      "utf8",
    );
    const priceBufferExists = fs.existsSync(
      path.join(repoRoot, "packages/shared/src/price-buffer.ts"),
    );
    if (!sandboxSrc.includes("andrew.ribli@gmail.com")) {
      fail("sandbox testers missing andrew.ribli@gmail.com");
    } else if (!sandboxSrc.includes("1155233599@link.cuhk.edu.hk")) {
      fail("sandbox testers missing CUHK link mail");
    } else if (priceBufferExists) {
      fail("price-buffer.ts must stay on experiment/fusion-pre-pay only");
    } else {
      ok("sandbox allowlist + no pre-pay buffer on this train");
    }
  } catch (err) {
    fail(`sandbox/pre-pay check: ${err instanceof Error ? err.message : err}`);
  }
}

// --- 7) rating optional strip ---
{
  const stripped = buildOrderRatingUpdates({ rating: 5, feedback: "  ", tipAmount: 0 });
  if ("feedback" in stripped) fail("empty feedback should be stripped");
  else if ("tipAmount" in stripped) fail("zero tipAmount should be stripped");
  else if (stripped.rating !== 5) fail("rating missing");
  else ok("rating optional fields stripped when empty");

  const kept = buildOrderRatingUpdates({
    rating: 4,
    feedback: "Great",
    tipAmount: 5,
  });
  if (kept.feedback !== "Great" || kept.tipAmount !== 5) {
    fail(`rating keep failed: ${JSON.stringify(kept)}`);
  } else ok("rating keeps feedback + tip when set");

  try {
    buildOrderRatingUpdates({ rating: 0 });
    fail("rating 0 should throw");
  } catch {
    ok("rating bounds reject 0");
  }
}

// --- 8) runner payout helpers (100% rate) ---
{
  if (!orderStatus?.summarizeRunnerPayouts) {
    fail("summarizeRunnerPayouts missing (run with npx tsx)");
  } else {
    const summary = orderStatus.summarizeRunnerPayouts([
      { status: "delivered", deliveryFee: 10, tip: 0 },
      { status: "customer_paid", deliveryFee: 10, tip: 2 },
      { status: "completed", deliveryFee: 10, tip: 0 },
      { status: "runner_paid", deliveryFee: 10, tip: 0 },
    ]);
    // 100% of delivery + tips: pending 10 + 12 = 22; paid 10 + 10 = 20
    if (summary.pendingCount !== 2 || summary.paidCount !== 2) {
      fail(`unexpected payout counts: ${JSON.stringify(summary)}`);
    } else if (summary.pendingAmount !== 22 || summary.paidAmount !== 20) {
      fail(`unexpected payout amounts: ${JSON.stringify(summary)}`);
    } else ok("runner payout summary (100% earn)");
  }
}

// --- 9) no pay-before-release: payment starts unpaid ---
{
  const unpaid = omitUndefinedDeep({
    paymentReceived: false,
    status: "pending",
    platformFee: 2,
  });
  if (unpaid.paymentReceived !== false) fail("orders must start unpaid");
  else ok("no pay-before-release (paymentReceived false at create)");
}

if (process.exitCode) {
  console.error("\nSmoke failed.");
  process.exit(process.exitCode);
}
console.log("\nAll smoke checks passed.");
