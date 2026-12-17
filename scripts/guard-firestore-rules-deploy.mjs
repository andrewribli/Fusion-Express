#!/usr/bin/env node
/**
 * Hard rail: refuse deploying firestore.rules from the pay-before test branch
 * (or any tip where claimable === paid while origin/main is still pending).
 *
 * Usage:
 *   npm run deploy:firestore-rules
 *   ALLOW_PAY_BEFORE_RULES_DEPLOY=1 npm run deploy:firestore-rules   # promote only
 *
 * Never called by harness:check.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

const branch = git(["branch", "--show-current"]);
const local = readFileSync(
  join(root, "packages/shared/src/order-status.ts"),
  "utf8",
);
const localPaid =
  /function isClaimableOrderStatus[\s\S]*?return status === "paid"/.test(local);

let mainPending = false;
try {
  const main = git(["show", "origin/main:packages/shared/src/order-status.ts"]);
  mainPending =
    /function isClaimableOrderStatus[\s\S]*?return status === "pending"/.test(
      main,
    );
} catch {
  mainPending = false;
}

const onTestBranch = branch === "test/payment-before-delivery";
const experimentalPayBefore = onTestBranch || (localPaid && mainPending);
const allowed =
  process.env.ALLOW_PAY_BEFORE_RULES_DEPLOY === "1" ||
  process.env.ALLOW_PAY_BEFORE_RULES_DEPLOY === "true";

if (experimentalPayBefore && !allowed) {
  console.error(`
REFUSED: firestore.rules deploy blocked on experimental pay-before tip.

  branch: ${branch}
  local claimable: ${localPaid ? "paid" : "other"}
  origin/main claimable: ${mainPending ? "pending (pay-after)" : "unknown/other"}

Deploying these rules would hide unpaid pending jobs from runners in production.

Promote path: merge/review first, then:
  ALLOW_PAY_BEFORE_RULES_DEPLOY=1 npm run deploy:firestore-rules
`);
  process.exit(1);
}

console.log(
  allowed && experimentalPayBefore
    ? "ALLOW_PAY_BEFORE_RULES_DEPLOY set — deploying experimental rules…"
    : `Deploying firestore.rules from ${branch}…`,
);

const r = spawnSync(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["firebase-tools", "deploy", "--only", "firestore:rules"],
  { cwd: root, stdio: "inherit", shell: true },
);
process.exit(r.status ?? 1);
