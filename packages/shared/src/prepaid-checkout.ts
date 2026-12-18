import { CANTEEN_DELIVERY_FEE, getCanteenMenu } from "./canteen";
import {
  canteenCollegeForRestaurant,
  normalizeCollegeId,
  restaurantIdFromOrderItems,
} from "./canteen-college";
import { BASE_DELIVERY_FEE, calculateDeliveryFee } from "./delivery";
import type { CampusId } from "./campus";
import { parseCanteenItemId } from "./shop-kind";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type PrepaidCheckoutOrder = {
  orderChannel?: string;
  canteenRestaurantId?: string;
  canteenCollege?: string;
  deliveryFee?: number;
  subtotal?: number;
  total?: number;
  tip?: number;
  heavyBagSurcharge?: number;
  college?: string;
  campus?: string;
  totalWeight?: number;
  items?: { itemId?: string; price?: number; quantity?: number }[];
};

/**
 * Server-side prepaid checkout integrity before Airwallex capture.
 * Pins canteen college to the restaurant map and refuses underpriced fees/totals.
 */
export function assertPrepaidCheckoutIntegrity(
  order: PrepaidCheckoutOrder,
): void {
  const channel = String(order.orderChannel ?? "")
    .trim()
    .toLowerCase();
  const deliveryFee = Number(order.deliveryFee ?? 0);
  const subtotal = Number(order.subtotal ?? 0);
  const tip = Math.max(0, Number(order.tip ?? 0));
  const heavy = Math.max(0, Math.round(Number(order.heavyBagSurcharge ?? 0) || 0));
  const total = Number(order.total ?? 0);

  if (!(subtotal > 0) || !(total > 0)) {
    throw new Error("Checkout totals are invalid.");
  }

  if (channel === "canteen") {
    const restaurantId =
      order.canteenRestaurantId ||
      restaurantIdFromOrderItems(
        (order.items ?? []).map((i) => ({ itemId: String(i.itemId ?? "") })),
      );
    if (!restaurantId) {
      throw new Error("Canteen checkout is missing restaurant id.");
    }
    const expectedCollege = canteenCollegeForRestaurant(restaurantId);
    const stamped = normalizeCollegeId(order.canteenCollege);
    if (expectedCollege) {
      if (stamped !== expectedCollege) {
        throw new Error(
          `Canteen college must be ${expectedCollege} for ${restaurantId}.`,
        );
      }
    } else if (stamped) {
      throw new Error(
        `Canteen restaurant ${restaurantId} does not offer a college discount.`,
      );
    }

    if (Math.abs(deliveryFee - CANTEEN_DELIVERY_FEE) > 0.01) {
      throw new Error(
        `Canteen delivery fee must be $${CANTEEN_DELIVERY_FEE} (got ${deliveryFee}).`,
      );
    }

    const menu = getCanteenMenu(restaurantId);
    if (menu.length > 0 && Array.isArray(order.items) && order.items.length > 0) {
      const byId = new Map(menu.map((m) => [m.id, m.price]));
      let food = 0;
      for (const line of order.items) {
        const itemId = String(line.itemId ?? "");
        const parsed = parseCanteenItemId(itemId);
        const localId = parsed?.menuItemId ?? itemId;
        const catalog = byId.get(localId);
        if (catalog == null) {
          throw new Error(`Unknown canteen item ${itemId}.`);
        }
        const qty = Math.max(0, Number(line.quantity ?? 0));
        food = round2(food + catalog * qty);
        const stampedPrice = Number(line.price ?? 0);
        if (Math.abs(stampedPrice - catalog) > 0.01) {
          throw new Error(`Canteen item price mismatch for ${itemId}.`);
        }
      }
      if (Math.abs(food - subtotal) > 0.02) {
        throw new Error(
          `Canteen subtotal mismatch. Expected ${food}, got ${subtotal}.`,
        );
      }
    }

    const expectedTotal = round2(subtotal + CANTEEN_DELIVERY_FEE + tip + heavy);
    if (Math.abs(total - expectedTotal) > 0.02) {
      throw new Error(
        `Canteen total mismatch. Expected ${expectedTotal}, got ${total}.`,
      );
    }
    return;
  }

  // Fusion / Taste: refuse zero/underpriced delivery vs zone schedule when we can.
  if (!(deliveryFee >= BASE_DELIVERY_FEE - 0.01)) {
    throw new Error(
      `Delivery fee must be at least $${BASE_DELIVERY_FEE} (got ${deliveryFee}).`,
    );
  }
  const college = String(order.college ?? "").trim();
  const weightKg = Number(order.totalWeight ?? 0);
  if (college && weightKg >= 0) {
    const campus =
      order.campus === "cityu" ? ("cityu" as CampusId) : ("cuhk" as CampusId);
    const expected = calculateDeliveryFee({
      weightKg,
      college,
      campus,
    }).deliveryFee;
    if (deliveryFee + 0.01 < expected) {
      throw new Error(
        `Delivery fee below schedule. Expected at least $${expected}, got ${deliveryFee}.`,
      );
    }
  }

  const expectedTotal = round2(subtotal + deliveryFee + tip + heavy);
  if (Math.abs(total - expectedTotal) > 0.02) {
    throw new Error(
      `Checkout total mismatch. Expected ${expectedTotal}, got ${total}.`,
    );
  }
}
