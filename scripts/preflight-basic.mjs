/**
 * Pre-push preflight — basic GraceRun features must be green before an update.
 *
 * Covers:
 *   1. Repo structure (web/mobile screens, rules, indexes)
 *   2. Shared product logic (order flow, delivery, discount, auth email)
 *   3. Create-order payload sanitize
 *   4. Mobile static wiring (icons, camera, push)
 *   5. Pay-before invariants (on test/payment-before-delivery)
 *   6. Live public page probes (prod by default)
 *
 * Usage:
 *   npm run preflight
 *   BASE_URL=http://localhost:3000 npm run preflight
 *   npm run preflight -- --skip-live
 *   npm run preflight -- --with-build
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const args = new Set(process.argv.slice(2));
const skipLive = args.has("--skip-live");
const withBuild = args.has("--with-build");
const baseUrl = (process.env.BASE_URL || "https://www.gracerun.fit").replace(
  /\/$/,
  "",
);

let failed = 0;
function ok(msg) {
  console.log("OK ", msg);
}
function fail(msg) {
  failed += 1;
  console.error("FAIL", msg);
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

function run(label, command, cwd = root, env = process.env) {
  const result = spawnSync(command, {
    cwd,
    env,
    shell: true,
    encoding: "utf8",
  });
  if (result.status === 0) {
    ok(label);
    return true;
  }
  const tail = String(result.stdout || "")
    .split("\n")
    .concat(String(result.stderr || "").split("\n"))
    .filter(Boolean)
    .slice(-8)
    .join("\n");
  fail(`${label}${tail ? `\n${tail}` : ""}`);
  return false;
}

function gitBranch() {
  const r = spawnSync("git rev-parse --abbrev-ref HEAD", {
    cwd: root,
    shell: true,
    encoding: "utf8",
  });
  return (r.stdout || "").trim() || "unknown";
}

function mustExist(rel, label = rel) {
  if (existsSync(join(root, rel))) ok(`exists ${label}`);
  else fail(`missing ${label}`);
}

function mustContain(rel, pattern, label) {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    fail(`missing ${rel} (${label})`);
    return;
  }
  const text = readFileSync(abs, "utf8");
  if (pattern.test(text)) ok(label);
  else fail(label);
}

// —— 1. Structure ——
section("Structure");
const webPages = [
  "apps/web/src/app/page.tsx",
  "apps/web/src/app/cuhk/page.tsx",
  "apps/web/src/app/fusion/page.tsx",
  "apps/web/src/app/menu/page.tsx",
  "apps/web/src/app/cart/page.tsx",
  "apps/web/src/app/checkout/page.tsx",
  "apps/web/src/app/canteen/page.tsx",
  "apps/web/src/app/canteen/checkout/page.tsx",
  "apps/web/src/app/track/page.tsx",
  "apps/web/src/app/orders/page.tsx",
  "apps/web/src/app/login/page.tsx",
  "apps/web/src/app/signin/page.tsx",
  "apps/web/src/app/profile/page.tsx",
  "apps/web/src/app/runner/page.tsx",
  "apps/web/src/app/runner/dashboard/page.tsx",
  "apps/web/src/app/runner/deliveries/page.tsx",
  "apps/web/src/app/runner/earnings/page.tsx",
  "apps/web/src/app/chat/[orderId]/page.tsx",
  "apps/web/src/app/admin/page.tsx",
  "apps/web/src/app/admin/payouts/page.tsx",
  "apps/web/src/app/admin/refunds/page.tsx",
  "apps/web/src/app/admin/payments/page.tsx",
  "apps/web/src/app/terms/page.tsx",
  "apps/web/src/app/privacy/page.tsx",
];
for (const p of webPages) mustExist(p);

const mobileScreens = [
  "apps/mobile/app/(tabs)/index.tsx",
  "apps/mobile/app/(tabs)/orders.tsx",
  "apps/mobile/app/(tabs)/runner.tsx",
  "apps/mobile/app/(tabs)/profile.tsx",
  "apps/mobile/app/cart.tsx",
  "apps/mobile/app/checkout.tsx",
  "apps/mobile/app/canteen-checkout.tsx",
  "apps/mobile/app/menu.tsx",
  "apps/mobile/app/track.tsx",
  "apps/mobile/app/support.tsx",
];
for (const p of mobileScreens) mustExist(p);

mustExist("firestore.rules");
mustExist("storage.rules");
mustExist("firestore.indexes.json");
mustExist("packages/shared/src/order-status.ts");
mustExist("packages/shared/src/orders.ts");
mustExist("packages/shared/src/delivery.ts");

mustContain(
  "apps/web/src/lib/use-place-order.ts",
  /createOrder|create-intent|Airwallex|pay/i,
  "web place-order wires checkout payment",
);
mustContain(
  "apps/web/src/components/runner/RunnerWorkspace.tsx",
  /acceptOrder|deliver|receipt/i,
  "runner workspace has accept/deliver/receipt path",
);
mustContain(
  "apps/mobile/app/(tabs)/runner.tsx",
  /accept|deliver|receipt/i,
  "mobile runner tab has accept/deliver path",
);

// —— 2–5. Nested smokes ——
section("Logic smokes");
const branch = gitBranch();
ok(`cwd branch: ${branch}`);

run(
  "smoke:basic (order/delivery/discount/auth)",
  "npx tsx packages/shared/scripts/smoke-basic-features.mjs",
);
run(
  "smoke:create-order-sanitize",
  "node packages/shared/scripts/smoke-create-order-sanitize.mjs",
);
run(
  "mobile static smoke (icons/camera/push)",
  "node scripts/smoke-phase3.mjs",
  join(root, "apps/mobile"),
);

if (branch === "test/payment-before-delivery") {
  run("smoke:pay-before (checkout payment invariants)", "npm run smoke:pay-before");
} else {
  ok("skip smoke:pay-before (not on pay-before branch)");
}

// —— 6. Live public routes ——
section(`Live probes (${baseUrl})`);
if (skipLive) {
  ok("skipped live probes (--skip-live)");
} else {
  const routes = [
    "/",
    "/cuhk",
    "/fusion",
    "/menu",
    "/cart",
    "/checkout",
    "/canteen",
    "/login",
    "/signin",
    "/terms",
    "/privacy",
    "/runner",
    "/profile",
    "/orders",
    "/track",
  ];
  for (const path of routes) {
    const url = `${baseUrl}${path}`;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: ctrl.signal,
        headers: { "user-agent": "GraceRun-preflight/1.0" },
      });
      clearTimeout(t);
      if (res.status >= 200 && res.status < 400) {
        ok(`${path} → ${res.status}`);
      } else {
        fail(`${path} → HTTP ${res.status}`);
      }
    } catch (err) {
      fail(`${path} → ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// —— Optional web build ——
if (withBuild) {
  section("Web production build");
  run("npm run build:web", "npm run build:web");
} else {
  section("Web build");
  ok("skipped web build (pass --with-build to include)");
}

// —— Prod main rules (informational; does not block test-branch push) ——
section("Prod main runner rules (informational)");
{
  const r = spawnSync("node scripts/check-main-runner-signup-rules.mjs", {
    cwd: root,
    shell: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.status === 0) {
    ok("origin/main userKeysAllowed allows runner signup keys");
  } else {
    console.warn(
      "WARN prod runner signup still blocked on deployed main rules — npm run harness:main-runner-rules",
    );
    if (process.env.PREFLIGHT_VERBOSE === "1" && (r.stdout || r.stderr)) {
      console.warn(String(r.stdout || "") + String(r.stderr || ""));
    }
  }
}

section("Summary");
if (failed) {
  console.error(`preflight-basic: ${failed} failure(s) — do not push yet`);
  process.exit(1);
}
console.log("preflight-basic: all checks passed — safe to push from a feature standpoint");
