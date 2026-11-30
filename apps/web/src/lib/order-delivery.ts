import type { CartItem } from "@/lib/types";
import {
  calculateDeliveryFee,
  cartTotalWeightKg,
  type DeliveryFeeBreakdown,
} from "@/lib/delivery";
import type { CampusId } from "@fusion-express/shared/campus";

/**
 * Grocery and canteen both use the same distance-band delivery fee
 * (HK$15 / $18 / $20). Heavy-bag surcharge is runner-added later.
 */
export function resolveOrderDeliveryFee(
  items: CartItem[],
  college: string,
  campus: CampusId = "cuhk",
): DeliveryFeeBreakdown {
  const weightKg = cartTotalWeightKg(items);
  return calculateDeliveryFee({ weightKg, college, campus });
}
