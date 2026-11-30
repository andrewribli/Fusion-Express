# Delivery fee & runner earn bands

Customer delivery fee = runner “you earn” = payout (100% of delivery earn).

## Distance bands (CUHK → Fusion at Benjamin Franklin)

| Zone | Distance | Colleges / residences (examples) | Delivery fee / runner earn |
|------|----------|----------------------------------|----------------------------|
| 1 · Nearby | ≤0.5 km | Chung Chi, S.H. Ho, Morningside, Campus Facilities | **HK$15** |
| 2 · Medium | 0.5–1.5 km | United, Shaw, Lee Woo Sing | **HK$18** |
| 3 · Far | 1.5–3 km | C.W. Chu, Wu Yee Sun, New Asia, I-House, PGH | **HK$20** |

Unknown college defaults to Zone 2 (**HK$18**).

CityU compounds use the same absolute fees (Kowloon Tong → Zone 1 / HK$15; Ma On Shan → Zone 3 / HK$20; else Zone 2 / HK$18).

## What is included

- **Canteen and Fusion** use the same zone bands (based on drop-off college).
- **Heavy bag** (+HK$5 when runner marks bag over 5 kg) is added on top for customer + runner.
- Cart weight no longer changes the base delivery fee.

## Source of truth

`packages/shared/src/delivery.ts` — `BASE_DELIVERY_FEE`, `ZONE_DISTANCE_SURCHARGE`, `ZONE_DELIVERY_FEE`, `calculateDeliveryFee`.

Runner payout share: `RUNNER_EARNINGS_RATE = 1` in `packages/shared/src/order-status.ts`.
