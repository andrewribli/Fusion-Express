# GraceRun always-on harness

Operating notes for the agent that keeps GraceRun shipping without wrecking prod.

## Hard rails

| Rail | Rule |
| --- | --- |
| Production payments | `main` / `www.gracerun.fit` = **pay after delivery** until Andrew says otherwise |
| Pay-before experiment | Branch `test/payment-before-delivery` only — see `PAYMENT_BEFORE_DELIVERY.md` |
| Firestore rules | Never deploy this branch’s `firestore.rules` to the live project without an explicit promote ask. Use `npm run deploy:firestore-rules` (blocked on this tip unless `ALLOW_PAY_BEFORE_RULES_DEPLOY=1`) |
| App Store | Never reuse closed version trains; bump before submit |
| Android | Only build when Andrew asks |

## Pre-push basic features

Before pushing an update, run:

```bash
npm run preflight
```

This checks web/mobile screen presence, shared order/delivery/discount/auth logic, create-order sanitize, mobile static wiring, pay-before invariants (on `test/payment-before-delivery`), and live public page probes against `www.gracerun.fit` (override with `BASE_URL=…`; skip with `--skip-live`; include Next build with `--with-build`).

Logic-only: `npm run smoke:basic`.

When preflight warns on prod main runner rules, run `npm run harness:main-runner-rules` for the full hotfix steps. Use `PREFLIGHT_VERBOSE=1 npm run preflight` to inline that output.

## Recurring health checks

Run from repo root (read-only; never deploys):

```bash
npm run harness:check
```

Manual checklist if the script cannot reach a service:

1. **Checkout / orders** — web place-order + track still work on prod (pay-after). `origin/main` claimable must stay `pending`.
2. **ASC** — any Waiting/In Review / stuck submission for GraceRun (`6819612841`). Note: EAS shows **1.0.25 (164) submits canceled**; last finished upload was **1.0.24**. Do not auto-resubmit unless Andrew asks.
3. **EAS** — failed iOS builds; ignore stray Android unless requested. Run `eas` from `apps/mobile`.
4. **Vercel / prod** — `https://www.gracerun.fit` returns 200.
5. **Firebase** — Auth/Firestore incidents; do not redeploy experimental rules from the test branch.
6. **Test branch** — `test/payment-before-delivery`; `npm run smoke:pay-before`.
7. **Prod runner signup** — `npm run harness:main-runner-rules` (main-only hotfix rail; preflight surfaces WARN).

## 24/7 coverage

GraceRun harness = always-on ops agent that keeps shipping **without** promoting pay-before or touching live payments.

| Layer | What it does |
| --- | --- |
| **Chat Goal** | Long-running objective in this session (rails above). |
| **Cursor Automation** | Scheduled cloud agent (recommended: hourly) that checks ASC/EAS/Vercel, runs `npm run smoke:pay-before` on `test/payment-before-delivery`, and reports blockers. Never merges to `main` or deploys pay-before rules unless Andrew asks in the run notes. |
| **This repo docs** | `PAYMENT_BEFORE_DELIVERY.md` + this file are the rails every run must re-read. |

### Suggested Automation (create in Agents Window → Automations)

- **Name:** GraceRun ops harness
- **Trigger:** every hour (`0 * * * *`)
- **Tools:** repo + shell + `gh` / EAS / Vercel as available
- **Instructions (paste):** Follow `docs/GRACERUN_HARNESS.md`. Stay on `test/payment-before-delivery` for experimental payment work. Do not deploy `firestore.rules` from that branch to prod. Do not ship Android unless asked. Run `npm run harness:check` (includes smoke + main pay-after rail + EAS/ASC + prod HEAD) and `npm run harness:main-runner-rules` (prod hotfix rail). Summarize only actionable blockers. Never auto-submit to ASC or merge to main.

Open Automations from the **Agents Window** to save the schedule — chat alone cannot arm the cloud timer.

## Current blockers (update when cleared)

| Item | Status | Action |
| --- | --- | --- |
| Pay-before branch tip | published at `9d096e8` (prepaid checkout integrity); local runner-signup tests **uncommitted** | Do not merge to `main` / deploy test `firestore.rules` until promote ask |
| ASC 1.0.25 (build 164) | EAS submits **canceled**; IPA finished (no prepay — safe for prod pay-after) | Andrew: `cd apps/mobile && npx eas-cli submit --platform ios --id 857d4981-4fab-4919-b584-ba870c180649 --profile production` (ascAppId `6819612841`). Harness prints latest build id on warn. Do not auto-submit. |
| Cloud Automation timer | Not armed from chat | Create hourly Automation in Agents Window (draft above); also run `npm run preflight` before pushes |
| GitHub Actions smoke | `harness-pay-before` green on published tip `9d096e8` (CI missing uncommitted runner-signup gates until push) | Keep green on push; `workflow_dispatch` available |
| Prod pay-after | Intact (`origin/main` claimable = `pending`; main rules still allow pending claim) | Never deploy this branch’s `firestore.rules` |
| **Live runner signup** | `origin/main` `userKeysAllowed()` omits mobile `referralSource` / `authProvider` → `hasOnly()` denies become-runner user update (“Missing or insufficient permissions”) | `npm run harness:main-runner-rules` → apply `scripts/patches/main-runner-signup-user-keys.patch` on **`main`**, then `npm run deploy:firestore-rules` — **not** the pay-before rules bundle |
| Runner signup regression tests | Local tip: smoke + harness assert allowlist + `becomeRunner` path; **uncommitted** | Commit/push when Andrew asks; CI `harness-pay-before` picks up after push |
| Local node_modules | May be incomplete after disk-full installs | If `npm run smoke:pay-before` fails locally with missing modules, free disk + `npm install` |

## Promote pay-before (only on ask)

1. PR `test/payment-before-delivery` → `main` with review.
2. Deploy web + `firestore.rules` + `firestore.indexes.json` together (board queries need `status`+`paymentReceived`+`createdAt`).
3. Ship iOS/Android with What’s New about checkout payment.
4. Monitor first paid orders + runner board.
