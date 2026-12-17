# GraceRun always-on harness

Operating notes for the agent that keeps GraceRun shipping without wrecking prod.

## Hard rails

| Rail | Rule |
| --- | --- |
| Production payments | `main` / `www.gracerun.fit` = **pay after delivery** until Andrew says otherwise |
| Pay-before experiment | Branch `test/payment-before-delivery` only — see `PAYMENT_BEFORE_DELIVERY.md` |
| Firestore rules | Never deploy this branch’s `firestore.rules` to the live project without an explicit promote ask |
| App Store | Never reuse closed version trains; bump before submit |
| Android | Only build when Andrew asks |

## Recurring health checks

1. **Checkout / orders** — web place-order + track still work on prod (pay-after).
2. **ASC** — any Waiting/In Review / stuck submission for GraceRun (`6819612841`).
3. **EAS** — failed iOS builds; ignore stray Android unless requested.
4. **Vercel** — latest prod deploy green for `servecart` / gracerun.fit.
5. **Firebase** — Auth/Firestore incidents; do not redeploy experimental rules.
6. **Test branch** — `test/payment-before-delivery` builds; smoke on `orders_test` + Airwallex demo.

## 24/7 coverage

- **This chat Goal** — long-running ops objective in-session.
- **Cursor Automations** (when Andrew enables) — scheduled agent on a timer to triage EAS/ASC/Vercel/Firebase and keep the test branch green **without** prod deploys.

## Promote pay-before (only on ask)

1. PR `test/payment-before-delivery` → `main` with review.
2. Deploy web + firestore.rules together.
3. Ship iOS/Android with What’s New about checkout payment.
4. Monitor first paid orders + runner board.
