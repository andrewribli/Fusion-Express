#!/usr/bin/env node
/**
 * Prod rails: runner signup must not regress (rules allowlist + mobile/web paths).
 * Run on main before deploying firestore.rules.
 *
 *   npm run smoke:runner-signup
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL", msg);
  } else {
    console.log("OK", msg);
  }
}

const rules = readFileSync(join(root, "firestore.rules"), "utf8");
assert(
  /'referralSource'/.test(rules) && /'authProvider'/.test(rules),
  "firestore.rules userKeysAllowed includes referralSource + authProvider",
);

const become = readFileSync(
  join(root, "apps/mobile/src/become-runner.ts"),
  "utf8",
);
assert(
  /addDoc\(collection\(getDb\(\), collectionName\("runners"\)\)/.test(become) &&
    /isRunner:\s*true/.test(become) &&
    /runnerId:\s*runnerRef\.id/.test(become),
  "becomeRunner creates runners doc then flips users.isRunner",
);

const mobileAuth = readFileSync(join(root, "apps/mobile/src/auth.tsx"), "utf8");
const appleAuth = readFileSync(
  join(root, "apps/mobile/src/apple-auth.ts"),
  "utf8",
);
assert(
  /referralSource:\s*profileInput\.referralSource/.test(mobileAuth),
  "mobile email signup persists referralSource (rules must allow it)",
);
assert(
  /authProvider:\s*"apple"/.test(appleAuth),
  "Apple auth persists authProvider (rules must allow it)",
);

const webRegister = readFileSync(join(root, "apps/web/src/lib/runners.ts"), "utf8");
assert(
  /export async function registerRunner/.test(webRegister) &&
    /addDoc\(collection\(getDb\(\), RUNNERS_COLLECTION\)/.test(webRegister),
  "web registerRunner creates runners collection doc",
);

if (failed) {
  console.error(`smoke-runner-signup: ${failed} failed`);
  process.exit(1);
}
console.log("smoke-runner-signup: all passed");