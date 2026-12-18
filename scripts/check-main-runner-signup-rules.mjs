#!/usr/bin/env node
/**
 * Read-only: verify origin/main firestore.rules allow mobile runner signup.
 * Does not deploy. Safe on test/payment-before-delivery.
 *
 *   npm run harness:main-runner-rules
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const patchRel = "scripts/patches/main-runner-signup-user-keys.patch";

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

let mainRules;
try {
  mainRules = git(["show", "origin/main:firestore.rules"]);
} catch {
  console.error("FAIL could not read origin/main:firestore.rules (fetch origin/main?)");
  process.exit(1);
}

const hasReferral = /'referralSource'/.test(mainRules);
const hasAuth = /'authProvider'/.test(mainRules);

if (hasReferral && hasAuth) {
  console.log("OK  origin/main userKeysAllowed includes referralSource + authProvider");
  process.exit(0);
}

console.error(`
FAIL origin/main firestore.rules blocks live runner signup (userKeysAllowed hasOnly).

  missing: ${[!hasReferral && "referralSource", !hasAuth && "authProvider"].filter(Boolean).join(", ")}

  Mobile email signup and Apple auth write those keys; become-runner then fails on
  /users/{uid} with "Missing or insufficient permissions".

  Hotfix (pay-after safe — does NOT include pay-before order gates):

  1. git checkout main && git pull
  2. git apply ${patchRel}
     (or add the two keys after pushUpdatedAt in userKeysAllowed())
  3. npm run deploy:firestore-rules

  Do NOT deploy firestore.rules from test/payment-before-delivery to prod.
`);

try {
  readFileSync(join(root, patchRel), "utf8");
  console.error(`  Patch file: ${patchRel}`);
} catch {
  console.error(`  WARN patch file missing at ${patchRel}`);
}

process.exit(1);