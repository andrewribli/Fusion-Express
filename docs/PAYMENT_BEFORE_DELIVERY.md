# Payment before delivery (testing branch)

Branch: `test/payment-before-delivery`

This branch restores **pay at checkout** via Airwallex. Production `main` remains **pay after delivery**.

Do **not** merge to `main` or deploy production `www.gracerun.fit` unless Andrew asks.

Do **not** deploy this branch’s `firestore.rules` with raw `firebase deploy`. Use `npm run deploy:firestore-rules` — it refuses on this tip unless `ALLOW_PAY_BEFORE_RULES_DEPLOY=1` after an explicit promote.

## Flow

1. Customer places an order at web/mobile checkout.
2. Order is created as `pending` with `awaitingOnlinePayment: true`, `paymentReceived: false`.
3. Client creates an Airwallex PaymentIntent for the checkout total and opens hosted checkout (card / FPS / PayMe).
4. On success, webhook (`/api/airwallex-webhook`) or confirm (`/api/payments/confirm`) marks checkout orders **`paid`** (`paymentReceived: true`). Legacy unpaid **delivered** pays mark **`customer_paid`** (never regress back to board-claimable `paid`).
5. Runners are notified (email + push) **only after checkout paid** (`markOrderPaidFromAirwallex`). `/api/email/order-placed` no-ops until paid.
6. Runners only see/claim **`paid`** orders (not unpaid pending).
7. Status path: `pending` → `paid` → `accepted` → `purchased` → `delivered` → `runner_paid` → `completed`.

## Amounts charged

| Channel | Checkout charge |
| --- | --- |
| Canteen | Exact menu total (subtotal + delivery + tip) |
| Fusion / Taste groceries | **Estimated** total (subtotal + delivery + tip) |

`POST /api/payments/create-intent` always charges the **server** `order.total` for pending checkout (client amount must match or be omitted). Webhook/confirm refuse to mark paid if Airwallex captured less than that total.

**Grocery receipt variance** (till total ≠ estimate; `computeTillPriceAdjustment` / `prepaidReceiptVarianceFields`):
- Applied when the runner saves the Fusion **receipt total** (`finalTotal`) on the live path (web/mobile runner). Legacy `submitTillPrices` helper remains unused by UI but now uses the same `composePrepaidPriceAdjustment` netting if called.
- Till **lower** + prepaid → `refund_pending` (admin `/admin/refunds`)
- Till **higher** + prepaid → customer approves; admin collects top-up on `/admin/refunds` (Track shows remaining owed via `prepaidTopUpOutstanding` until settled). Auto Airwallex top-up is deferred on this branch. Runner **cannot mark delivered** while `pending_customer` (`assertPrepaidDeliveryAllowed` + `firestore.rules`). Re-saving the same receipt after approve keeps `approved` (does not reopen the gate). A **higher** till/heavy after a collected top-up reopens `pending_customer` with **full** `priceDifference` net; `topUpCollectedAmount` keeps prior collections so admin/Track only chase the outstanding delta (never keeps approved solely because a prior top-up was collected). Leaving the top-up rail (till match → `none`, or till-under → `refund_pending`) clears both collection stamps so a later overage starts fresh. Track only offers cancel on till-over while `canCustomerCancelOrder` is still true (pre-purchase); after `purchased` the UI is approve-only so it cannot promise a cancel that rules reject. Admin `/admin/refunds` can **force-approve** stuck `pending_customer` rows (`adminForceApprovePriceIncrease` / shared `prepaidPriceApprovalFields`) to unblock the runner — same `subtotal`/`total` rewrite as customer approve — then still collect the top-up.

**Heavy bag + college discount netting** (`composePrepaidPriceAdjustment` / `prepaidHeavyBagAdjustmentFields`):
- On every receipt save: `netCustomerOwes = tillDiff + heavyBag − collegeDiscount` (recomputed from stamped fields).
- Accept-time college-discount refunds and post-checkout heavy-bag toggles cannot be erased by a later till save.
- After admin marks a prepaid refund **settled** (`refunded`), later till/heavy adjustments start fresh (do not re-subtract the already-paid discount). Heavy bag after `refunded` still opens `pending_customer`.
- Legacy unpaid still stamps `heavyBagSurcharge` only.

After a pre-paid order is delivered, track does **not** require a second primary payment, and the 24h post-delivery pay deadline is **not** started (`skipCustomerPayDeadline`). Deliver status email skips `sendCustomerPaymentReminder` when `paymentReceived`, and deadline email skips customer chase kinds. Checkout **tips** pass through 100% to the runner (`runnerEarningsForOrder` / `runnerReimburseTotal`); till variance refunds/top-ups stay on `/admin/refunds`. Admin `/admin/payouts` reimburses prepaid jobs via `canAdminReimburseRunner` (`delivered` + `paymentReceived`) — not claimable `paid` (that is still pre-delivery). Firestore `runnerMayAdvanceStatus` locks assigned runners to accepted → purchased → delivered (cannot self-jump to `runner_paid` / `completed`). `fusionPaidByPlatform` defaults false when missing (customer-funded); runner accept copy prefers `paymentReceived` so runners are never told GraceRun floats the till on prepaid jobs. Claim requires `paymentReceived` (client `acceptOrder`, board visibility, and Firestore claim rules) — `status==paid` alone is not enough. Cancel after an admin-settled prepaid refund (`priceAdjustmentStatus === refunded`) uses `refundAmountOnPrepaidCancel` remainder (captured − prior refund) and clears `refundedAt` so the new cancel refund is unambiguously pending.

## How this differs from `main`

| | `main` (prod) | This branch |
| --- | --- | --- |
| When customer pays | After delivery (receipt total) | At checkout (estimate / menu total) |
| Claimable status | `pending` (unpaid OK) | `paid` **and** `paymentReceived` |
| Runner notify | On order create | After Airwallex paid |
| Checkout CTA | “Complete Order” / no charge now | “Pay & place order” → Airwallex |

## Safe testing (staging / `orders_test`)

Prefer staging so you do not write to production `orders`:

- Set `NEXT_PUBLIC_APP_ENV=staging` (or `EXPO_PUBLIC_APP_ENV=staging`).
- Shared `collectionName("orders")` resolves to **`orders_test`**.
- `firestore.rules` for `orders_test` mirrors pay-before claim/deliver/cancel gates (not open `signedIn` write).
- Staging host heuristic also treats `*staging*` hostnames as staging (see `packages/shared/src/app-env.ts`).
- Use Airwallex **demo** keys when `AIRWALLEX` env is demo.

## Cancel + refund (pre-purchase)

- Unpaid `pending`: cancel freely (no money taken).
- Paid `paid` / `accepted` (before purchase): cancel allowed; order becomes `cancelled` with `priceAdjustmentStatus: refund_pending` and `refundAmount` = Airwallex captured amount when present (else `total`) so till-under variance cannot under-refund.
- After `purchased`: no customer cancel (same as prod).
- Home/Orders banner chases unpaid checkout (`needsCheckoutPayment`) before post-delivery unpaid (web `UnpaidOrdersBanner`; mobile Shop `UnpaidCheckoutBanner` + Orders).
- Stale unpaid checkout (no Airwallex for `UNPAID_CHECKOUT_ABANDON_MS` = 2h) drops out of the 2-order placement cap / `needsCheckoutPayment`, and is auto-cancelled on `createOrder`, unpaid banner load, mobile Orders refresh, and web/mobile Track (so Track-only visits do not leave a zombie pending with no Pay CTA). `POST /api/payments/create-intent` also cancels + refuses abandoned unpaid checkouts so expired holds cannot restart Airwallex.
- Canteen college discount is applied on runner accept (after Airwallex capture). Prepaid orders queue `refund_pending` for the discount via `prepaidCollegeDiscountRefundFields`.

Invariant smoke (no network; loads real `@fusion-express/shared` gates via tsx):

```bash
npm run smoke:pay-before
```

Local web smoke (no prod deploy):

```bash
# from repo root, on this branch
pnpm --filter @fusion-express/web dev
```

1. Sign in → add cart → checkout → **Pay & place order**.
2. Complete Airwallex demo payment (or cancel and resume from Track).
3. Confirm order status becomes `paid` / `paymentReceived: true`.
4. As a runner on the same campus, confirm the job appears on the board only after paid.
5. Unpaid `pending` orders must **not** be claimable.

Mobile: point `webAssetOrigin()` at a staging/local web API that has Airwallex + webhook configured.

## Key files

- `packages/shared/src/order-status.ts` — claimable = `paid`; tracking steps; `needsCheckoutPayment`
- `packages/shared/src/orders.ts` — runner board queries `status == paid` **and** `paymentReceived == true`; parseOrder uses `=== true`; `updateOrderStatus` never stamps capture on claimable `paid`; post-delivery mark/confirm refuse when already prepaid; payout/delivered queries exclude claimable `paid`
- `firestore.rules` — runner list/get/claim require `paid` + `paymentReceived`; customer post-delivery mark/FPS/`paymentSubmissions` refuse when already prepaid; prepaid `refundAmount` capped at capture (claim discount ≤10% food + canteenCollege); create bans capture/refund stamps + fee/total consistency + grocery payout fields; runner cannot self-approve top-ups / inflate heavy bag or grocery payout fields (≤$400, equal actual); refund_pending must match −priceDifference; cancel remainder after settled refund; customer approve totals must match till actual
- `groceryAmountDue` — prepaid never falls back to estimate `subtotal` for runner payout
- `storage.rules` — `payment-submissions` writes require legacy unpaid delivered order (not prepaid)
- `apps/web/src/app/pay/[orderId]/page.tsx` — prepaid orders cannot submit post-delivery PayMe/FPS proof
- `apps/web/src/lib/payment-submissions.ts` — `submitPaymentProof` refuses when `paymentReceived`
- `apps/mobile/src/fps-payment.ts` — prepaid orders refuse FPS screenshot upload client-side
- `apps/web/src/lib/use-place-order.ts` — create → intent → redirect
- `apps/web/src/app/api/payments/create-intent/route.ts` — pending checkout amount
- `apps/web/src/lib/airwallex-order-paid.ts` — pending → paid + runner notify
- `apps/web/src/lib/expo-push.ts` — `created` push only when `paid` **and** `paymentReceived`
- `apps/mobile/src/notifications.ts` — runner buzz on `paid` and skips docs without `paymentReceived`
- `apps/web/src/app/api/runner/pending-count/route.ts` — public queue queries `paid` + `paymentReceived`
- `apps/web/src/app/api/email/order-placed/route.ts` — fan-out requires `paymentReceived` (not `status==paid` alone)
- `isPrimaryPaymentSettled` — Track “marked paid” / mobile paid UI ignore `status==paid` without capture
- `markOrderPaidFromAirwallex` / confirm / payment-return — recover or wait when `paid` lacks `paymentReceived`
- `create-intent` — `paid` without stamp returns `needsConfirm` (not `alreadyPaid`); Track resumes via confirm
- `needsPaymentCaptureConfirm` — Track CTA + home/orders banners when `paid` lacks capture stamp
- `apps/web/src/lib/use-place-order.ts` — `alreadyPaid` / `needsConfirm` → Track `pay=1`
- `apps/web/src/app/api/email/status/route.ts` — runner paid ping requires `paymentReceived`
- `apps/mobile/app/checkout.tsx`, `canteen-checkout.tsx`, `src/checkout-payment.ts`
