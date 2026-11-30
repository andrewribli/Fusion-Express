import bfMenu from "../data/canteen/bf-menu.json";
import ucMenu from "../data/canteen/uc-menu.json";
import restaurantsJson from "../data/canteen/restaurants.json";
import {
  CANTEEN_ITEM_PREFIX,
  canteenItemId,
  type ShopKind,
} from "./shop-kind";
import type { MenuItem } from "./types";

import { BASE_DELIVERY_FEE, calculateDeliveryFee } from "./delivery";

/** Fallback / “from” fee before college is chosen — same base as Fusion Zone 1. */
export const CANTEEN_DELIVERY_FEE = BASE_DELIVERY_FEE;

export type CanteenMealZone = "breakfast" | "lunch" | "tea" | "dinner";

export interface CanteenRestaurant {
  id: string;
  name: string;
  shortName: string;
  blurb: string;
  hoursLabel: string;
  deliveryFee: number;
  collegeId: string | null;
  menuReady: boolean;
}

export interface CanteenMenuItem {
  id: string;
  name: string;
  nameZh?: string;
  description?: string;
  price: number;
  category: string;
  image?: string;
  timeZones?: CanteenMealZone[];
}

export const RESTAURANTS = restaurantsJson as CanteenRestaurant[];

export function getRestaurant(id: string): CanteenRestaurant | undefined {
  return RESTAURANTS.find((r) => r.id === id);
}

export function getCanteenMenu(restaurantId: string): CanteenMenuItem[] {
  if (restaurantId === "benjamin-franklin") {
    return bfMenu as CanteenMenuItem[];
  }
  if (restaurantId === "uc-canteen") {
    return ucMenu as CanteenMenuItem[];
  }
  return [];
}

export function toCartMenuItemFromCanteen(
  item: CanteenMenuItem,
  restaurantId: string,
): MenuItem {
  const name = item.nameZh ? `${item.name} (${item.nameZh})` : item.name;
  return {
    id: canteenItemId(restaurantId, item.id),
    name,
    category: "other",
    price: item.price,
    unit: "each",
    image: item.image,
    priceType: "fixed",
    runnerInputsPrice: false,
    inStock: true,
    sortOrder: 0,
    weightKg: 0.4,
    itemNote: item.description,
  };
}

/** Canteen and Fusion share distance-band fees (HK$15 / $18 / $20). */
export function resolveOrderDeliveryFee(
  shopKind: ShopKind,
  opts: {
    weightKg: number;
    college: string;
    calculateFusionFee: (input: {
      weightKg: number;
      college: string;
    }) => {
      baseFee: number;
      weightKg: number;
      extraKg: number;
      weightSurcharge: number;
      zone: 1 | 2 | 3;
      distanceSurcharge: number;
      deliveryFee: number;
    };
  },
) {
  if (shopKind === "canteen") {
    return calculateDeliveryFee({
      weightKg: opts.weightKg,
      college: opts.college,
    });
  }
  return opts.calculateFusionFee({
    weightKg: opts.weightKg,
    college: opts.college,
  });
}

export function cartHasCanteenItems(
  items: { item: { id: string } }[],
): boolean {
  return items.some((line) => line.item.id.startsWith(CANTEEN_ITEM_PREFIX));
}

export function cartHasFusionItems(
  items: { item: { id: string } }[],
): boolean {
  return items.some((line) => !line.item.id.startsWith(CANTEEN_ITEM_PREFIX));
}

export const UC_MEAL_ZONES: Record<
  CanteenMealZone,
  { label: string; start: string; end: string; startMin: number; endMin: number }
> = {
  breakfast: {
    label: "Breakfast",
    start: "9:00 AM",
    end: "11:00 AM",
    startMin: 540,
    endMin: 660,
  },
  lunch: {
    label: "Lunch",
    start: "11:00 AM",
    end: "2:30 PM",
    startMin: 660,
    endMin: 870,
  },
  tea: {
    label: "Tea Time",
    start: "2:30 PM",
    end: "5:00 PM",
    startMin: 870,
    endMin: 1020,
  },
  dinner: {
    label: "Dinner",
    start: "5:00 PM",
    end: "8:30 PM",
    startMin: 1020,
    endMin: 1230,
  },
};

export function currentUcMealZone(
  now = new Date(),
): CanteenMealZone | null {
  const mins = now.getHours() * 60 + now.getMinutes();
  for (const [id, zone] of Object.entries(UC_MEAL_ZONES) as [
    CanteenMealZone,
    (typeof UC_MEAL_ZONES)[CanteenMealZone],
  ][]) {
    if (mins >= zone.startMin && mins < zone.endMin) return id;
  }
  return null;
}
