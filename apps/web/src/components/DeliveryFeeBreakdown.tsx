import type { DeliveryFeeBreakdown as Breakdown } from "@/lib/delivery";
import { ZONE_LABELS } from "@/lib/delivery";

export function DeliveryFeeBreakdown({
  breakdown,
}: {
  breakdown: Breakdown;
}) {
  const zoneLabel = ZONE_LABELS[breakdown.zone] ?? `Zone ${breakdown.zone}`;
  return (
    <div className="space-y-1 text-sm text-gray-600">
      <div className="flex justify-between">
        <span>Base delivery</span>
        <span>${breakdown.baseFee}</span>
      </div>
      <div className="flex justify-between">
        <span>Distance · {zoneLabel}</span>
        <span>
          {breakdown.distanceSurcharge > 0
            ? `+$${breakdown.distanceSurcharge}`
            : "$0"}
        </span>
      </div>
      <div className="flex justify-between font-medium text-gray-800">
        <span>Delivery fee (runner earns this)</span>
        <span>${breakdown.deliveryFee}</span>
      </div>
    </div>
  );
}
