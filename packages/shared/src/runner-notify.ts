import { canteenNameForRestaurant } from "./canteen-college";
import { formatDeliveryAddress } from "./locations";
import { runnerEarningsForOrder } from "./order-status";

/** Fields needed to build runner new-order push / local buzz copy. */
export type RunnerNewOrderNotifyInput = {
  deliveryFee?: number | null;
  heavyBagSurcharge?: number | null;
  tip?: number | null;
  tipAmount?: number | null;
  orderChannel?: string | null;
  canteenRestaurantId?: string | null;
  college?: string | null;
  hall?: string | null;
  lobbyPoint?: string | null;
  deliveryLocation?: string | null;
};

/** Fusion vs canteen (restaurant short/full name) for runner alerts. */
export function runnerOrderChannelLabel(
  order: Pick<
    RunnerNewOrderNotifyInput,
    "orderChannel" | "canteenRestaurantId"
  >,
): string {
  const channel = String(order.orderChannel ?? "")
    .trim()
    .toLowerCase();
  if (channel === "canteen") {
    return canteenNameForRestaurant(order.canteenRestaurantId);
  }
  if (channel === "taste") return "Taste";
  return "Fusion";
}

/** College + hall / lobby address line for runner alerts. */
export function runnerOrderAddressLabel(
  order: Pick<
    RunnerNewOrderNotifyInput,
    "college" | "hall" | "lobbyPoint" | "deliveryLocation"
  >,
): string {
  const college = String(order.college ?? "").trim();
  const hall = String(order.hall ?? "").trim();
  if (college || hall) {
    const base = formatDeliveryAddress(college, hall);
    const lobby = String(order.lobbyPoint ?? "").trim();
    if (lobby && !base.toLowerCase().includes(lobby.toLowerCase())) {
      return `${base} · ${lobby}`;
    }
    return base || lobby || "Campus";
  }
  const loc = String(order.deliveryLocation ?? "").trim();
  return loc || "Campus";
}

/**
 * Title/body for runner new-order pushes and local buzz.
 *
 * Example:
 *   title: "Earn HK$18 · Fusion"
 *   body:  "United College → Adam Schall · Adam Schall lobby"
 */
export function formatRunnerNewOrderNotification(
  order: RunnerNewOrderNotifyInput,
): { title: string; body: string; earn: number; channel: string; address: string } {
  const tip =
    Math.max(0, Number(order.tip ?? 0)) +
    Math.max(0, Number(order.tipAmount ?? 0));
  const earn = runnerEarningsForOrder(
    Number(order.deliveryFee ?? 0),
    Number(order.heavyBagSurcharge ?? 0),
    tip,
  );
  const channel = runnerOrderChannelLabel(order);
  const address = runnerOrderAddressLabel(order);
  const earnLabel = Number.isInteger(earn) ? String(earn) : earn.toFixed(2);
  return {
    title: `Earn HK$${earnLabel} · ${channel}`,
    body: address,
    earn,
    channel,
    address,
  };
}
