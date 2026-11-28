"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { AppShell } from "@/components/AppShell";
import { CampusPickerCards } from "@/components/CampusPickerCards";
import { CustomItemCard } from "@/components/CustomItemCard";
import { DeliveryAddressFields } from "@/components/DeliveryAddressFields";
import { ProductSearchPanel } from "@/components/ProductSearchPanel";
import { LakersWallpaper } from "@/components/LakersWallpaper";
import { LegalLink } from "@/components/LegalLink";
import { useCart } from "@/context/CartContext";
import { useCampus } from "@/context/CampusContext";
import { useUser } from "@/context/UserContext";
import { lineTotal } from "@/lib/pricing";
import {
  formatDeliveryAddress,
  getLobbyForHall,
} from "@/data/cuhk-locations";
import {
  ESTIMATED_DELIVERY_MINUTES,
  getEstimatedDeliveryTime,
  formatEta,
  TIP_PRESETS,
  isOverOrderLimit,
  DEFAULT_SPECIAL_INSTRUCTIONS,
} from "@/lib/constants";
import { OrderLimitNotice } from "@/components/OrderLimitNotice";
import { usePlaceOrder } from "@/lib/use-place-order";
import { resolveOrderDeliveryFee } from "@/lib/order-delivery";
import { DeliveryFeeBreakdown } from "@/components/DeliveryFeeBreakdown";
import { isCanteenCart } from "@/lib/canteen/cart";
import { campusConfig, type CampusId } from "@fusion-express/shared/campus";
import {
  fusionEstimatedChargeTotal,
  PRICE_BUFFER_CHECKOUT_LABEL,
  PRICE_BUFFER_CHECKOUT_SUBTEXT,
} from "@fusion-express/shared/price-buffer";
import { cartCampus, cartCampusError } from "@/lib/cart-campus";

export default function CheckoutPage() {
  const router = useRouter();
  const { user, isReady } = useUser();
  const { setCampus } = useCampus();
  const { items, subtotal } = useCart();
  const { placeOrder, loading, error: placeError } = usePlaceOrder();
  const signedIn = Boolean(user?.uid && !user.isGuest);

  /** Signed-in campus from signup — not a homepage picker. */
  const lockedCampus: CampusId | null =
    user?.campus === "cuhk" || user?.campus === "cityu" ? user.campus : null;
  /** Campus picker when account has no locked campus yet. */
  const [guestCampus, setGuestCampus] = useState<CampusId | null>(null);
  const [college, setCollege] = useState("");
  const [hall, setHall] = useState("");
  const [customerNote, setCustomerNote] = useState("");
  const [tip, setTip] = useState(0);
  const [customTip, setCustomTip] = useState("");

  useEffect(() => {
    if (lockedCampus) {
      setCampus(lockedCampus);
      setGuestCampus(null);
    }
  }, [lockedCampus, setCampus]);

  const itemsCampus = cartCampus(items);
  useEffect(() => {
    if (!lockedCampus && itemsCampus && !guestCampus) {
      setGuestCampus(itemsCampus);
      setCampus(itemsCampus);
    }
  }, [guestCampus, itemsCampus, lockedCampus, setCampus]);

  const campus = lockedCampus ?? guestCampus;
  const campusError = cartCampusError(items, campus);
  const estimatedDeliveryAt = useMemo(() => getEstimatedDeliveryTime(), []);
  const tipAmount = Math.max(0, customTip ? Number(customTip) || 0 : tip);
  const fee = useMemo(
    () => resolveOrderDeliveryFee(items, college, campus ?? "cuhk"),
    [items, college, campus],
  );
  const groceryCheckout = !isCanteenCart(items);
  const total = groceryCheckout
    ? fusionEstimatedChargeTotal({
        subtotal,
        deliveryFee: fee.deliveryFee,
        tip: tipAmount,
      })
    : subtotal + fee.deliveryFee + tipAmount;
  const overLimit = isOverOrderLimit(subtotal);
  const canSubmit = Boolean(
    signedIn && campus && college && hall && !overLimit && !campusError,
  );
  const shopHref = isCanteenCart(items)
    ? "/canteen"
    : campusConfig[campus ?? "cuhk"].groceryPath;
  const address =
    college && hall
      ? formatDeliveryAddress(college, hall)
      : null;
  const lobby = hall && campus ? getLobbyForHall(hall, campus) : "";

  function handleCampusChange(next: CampusId) {
    if (lockedCampus) return;
    setGuestCampus(next);
    setCampus(next);
    setCollege("");
    setHall("");
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!signedIn) {
      router.push("/login?next=/checkout");
      return;
    }
    if (!canSubmit || !campus) return;
    void placeOrder({
      campus,
      college,
      hall,
      customerNote: customerNote.trim() || DEFAULT_SPECIAL_INSTRUCTIONS,
      tip: tipAmount,
    });
  }

  if (isReady && !signedIn && items.length > 0) {
    return (
      <AppShell>
        <LakersWallpaper>
          <AppHeader showBack backHref="/cart" title="Fusion checkout" />
          <main className="mx-auto max-w-[480px] px-4 py-8">
            <div className="rounded-2xl border border-lakers-gold/40 bg-lakers-navy/80 px-5 py-6 text-center">
              <h1 className="text-lg font-bold text-lakers-gold">
                Sign in to place your order
              </h1>
              <p className="mt-2 text-sm text-white/80">
                Guest checkout is closed. Use your university email, Apple, or
                Google account to finish ordering.
              </p>
              <Link
                href="/login?next=/checkout"
                className="mt-5 inline-flex min-h-12 w-full items-center justify-center rounded-full bg-fusion-red px-4 py-3 text-base font-semibold text-white"
              >
                Sign in to continue
              </Link>
              <Link
                href="/login?mode=signup&next=/checkout"
                className="mt-3 inline-flex min-h-11 w-full items-center justify-center rounded-full border border-white/30 px-4 py-2.5 text-sm font-semibold text-white"
              >
                Create an account
              </Link>
              <p className="mt-4 text-xs text-white/60">
                Your cart is saved — come back here after signing in.
              </p>
            </div>
            <p className="mt-4 text-center">
              <Link href="/cart" className="text-lakers-gold underline">
                Back to cart
              </Link>
            </p>
          </main>
        </LakersWallpaper>
      </AppShell>
    );
  }

  if (items.length === 0) {
    return (
      <AppShell>
        <LakersWallpaper>
          <AppHeader showBack backHref="/cart" title="Checkout" />
          <main className="mx-auto max-w-[480px] px-4 py-8">
            <p className="text-center text-sm text-white/80">
              Nothing to checkout yet. Search below, add a custom item, or keep
              shopping.
            </p>
            <ProductSearchPanel
              className="mt-4"
              placeholder="Search to add an item…"
            />
            <CustomItemCard className="mt-4" />
            <p className="mt-4 text-center">
              <Link href={shopHref} className="text-lakers-gold underline">
                Keep shopping
              </Link>
            </p>
          </main>
        </LakersWallpaper>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <LakersWallpaper>
        <AppHeader showBack backHref="/cart" title="Checkout" />

        <main className="mx-auto max-w-[480px] px-4 py-4 pb-44 md:pb-8">
          {placeError && (
            <p className="mb-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
              {placeError}
            </p>
          )}
          {campusError && (
            <p className="mb-4 rounded-xl bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
              {campusError}
            </p>
          )}
          <div className="mb-4 rounded-xl bg-lakers-gold/20 px-4 py-3 text-sm font-medium text-lakers-gold">
            Est. delivery by {formatEta(estimatedDeliveryAt)} (~
            {ESTIMATED_DELIVERY_MINUTES} min after order)
          </div>

          <section className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-gray-900">Order Summary</h2>
            <ul className="mt-3 space-y-2">
              {items.map(({ item, quantity }) => (
                <li key={item.id} className="flex justify-between text-sm">
                  <span>
                    {quantity}× {item.name}
                  </span>
                  <span>${lineTotal(item, quantity)}</span>
                </li>
              ))}
            </ul>
            {address && (
              <div className="mt-3 rounded-xl bg-gray-50 px-3 py-2 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium">{address}</p>
                    <p className="text-xs text-gray-500">Lobby: {lobby}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      document
                        .getElementById("delivery-address-editor")
                        ?.scrollIntoView({ behavior: "smooth", block: "center" })
                    }
                    className="shrink-0 text-xs font-bold text-[#ED1C24] hover:underline"
                  >
                    Edit
                  </button>
                </div>
              </div>
            )}
            <div className="mt-4 space-y-1 border-t pt-3 text-sm">
              <div className="flex justify-between text-gray-600">
                <span>Subtotal</span>
                <span className={overLimit ? "font-bold text-[#ED1C24]" : undefined}>
                  ${subtotal}
                </span>
              </div>
              <DeliveryFeeBreakdown breakdown={fee} />
              {tipAmount > 0 && (
                <div className="flex justify-between text-gray-600">
                  <span>Tip</span>
                  <span>${tipAmount}</span>
                </div>
              )}
              {groceryCheckout ? (
                <div className="rounded-xl bg-amber-50 px-3 py-2">
                  <div className="flex justify-between font-semibold text-gray-900">
                    <span>{PRICE_BUFFER_CHECKOUT_LABEL}</span>
                  </div>
                  <p className="mt-1 text-xs text-gray-600">
                    {PRICE_BUFFER_CHECKOUT_SUBTEXT}
                  </p>
                </div>
              ) : null}
              <div
                className={`flex justify-between pt-1 text-base font-bold ${
                  overLimit ? "text-[#ED1C24]" : ""
                }`}
              >
                <span>{groceryCheckout ? "Pay now" : "Total"}</span>
                <span>HK${total.toFixed(2)}</span>
              </div>
            </div>
          </section>

          <ProductSearchPanel
            className="mt-4"
            placeholder="Search to add an item…"
          />

          <CustomItemCard className="mt-4" />

          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            <section
              id="delivery-address-editor"
              className="scroll-mt-28 rounded-2xl border border-gray-100 bg-white p-4 shadow-sm"
            >
              <h2 className="text-sm font-semibold">Delivery details</h2>
              <p className="mt-1 text-xs text-gray-500">
                {lockedCampus
                  ? lockedCampus === "cityu"
                    ? "Delivering to your CityU hall lobby. No phone number."
                    : "Delivering to your CUHK dorm lobby. No phone number."
                  : campus === "cityu"
                    ? "Campus, compound, hall, and lobby. No phone number."
                    : "Pick your university first, then dorm and lobby. No phone number."}
              </p>
              {lockedCampus ? (
                <p className="mt-3 rounded-xl bg-gray-50 px-3 py-2 text-sm font-semibold text-gray-800">
                  {lockedCampus === "cityu" ? "CityU" : "CUHK"}
                </p>
              ) : (
                <div className="mt-3">
                  <CampusPickerCards
                    value={guestCampus}
                    onChange={handleCampusChange}
                  />
                </div>
              )}
              {campus ? (
                <div className="mt-3">
                  <DeliveryAddressFields
                    campus={campus}
                    college={college}
                    hall={hall}
                    onCollegeChange={setCollege}
                    onHallChange={setHall}
                  />
                </div>
              ) : (
                <p className="mt-3 text-sm text-gray-500">
                  Choose your university to see dorm options.
                </p>
              )}
              {hall ? (
                <div className="mt-3 rounded-xl bg-gray-50 px-4 py-3 text-sm text-gray-700">
                  <span className="text-xs font-medium uppercase tracking-wide text-gray-500">
                    Lobby
                  </span>
                  <p className="mt-0.5 font-semibold">{lobby}</p>
                  <p className="text-xs text-gray-500">
                    Delivery is to your hall lobby — no room number needed.
                  </p>
                </div>
              ) : null}
              <div className="mt-3">
                <label className="block text-xs font-medium uppercase tracking-wide text-gray-600">
                  Special instructions
                </label>
                <textarea
                  value={customerNote}
                  onChange={(e) => setCustomerNote(e.target.value)}
                  placeholder={DEFAULT_SPECIAL_INSTRUCTIONS}
                  rows={3}
                  className="mt-1 w-full rounded-xl border border-gray-200 px-4 py-2.5 text-sm focus:border-fusion-red focus:outline-none focus:ring-2 focus:ring-fusion-red/20"
                />
              </div>
            </section>

            <section className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
              <h2 className="text-sm font-semibold">Add a tip (optional)</h2>
              <div className="mt-2 flex flex-wrap gap-2">
                {TIP_PRESETS.map((amount) => (
                  <button
                    key={amount}
                    type="button"
                    onClick={() => {
                      setTip(amount);
                      setCustomTip("");
                    }}
                    className={`rounded-full px-4 py-2 text-sm font-medium ${
                      tip === amount && !customTip
                        ? "bg-fusion-red text-white"
                        : "bg-gray-100 text-gray-700"
                    }`}
                  >
                    {amount === 0 ? "None" : `$${amount}`}
                  </button>
                ))}
              </div>
              <input
                type="number"
                min={0}
                value={customTip}
                onChange={(e) => {
                  setCustomTip(e.target.value);
                  setTip(0);
                }}
                placeholder="Custom tip ($)"
                className="mt-2 w-full rounded-xl border border-gray-200 px-4 py-2 text-sm"
              />
            </section>

            <p className="text-sm text-white/80">
              Completing an order agrees to our{" "}
              <LegalLink href="/terms">Terms &amp; Conditions</LegalLink>.
            </p>

            <div className="fixed inset-x-0 bottom-16 z-40 border-t border-gray-200 bg-white/95 px-4 py-3 shadow-[0_-8px_24px_rgba(0,0,0,0.12)] backdrop-blur md:static md:border-0 md:bg-transparent md:p-0 md:shadow-none">
              <div className="mx-auto max-w-[480px]">
                <OrderLimitNotice subtotal={subtotal} />
                <button
                  type="submit"
                  disabled={!canSubmit || loading}
                  className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-fusion-red py-4 text-base font-semibold text-white disabled:opacity-60"
                >
                  <span>
                    {loading
                      ? groceryCheckout
                        ? "Starting payment…"
                        : "Placing…"
                      : groceryCheckout
                        ? "Pay & place order"
                        : "Complete Order"}
                  </span>
                  <span className="text-sm font-normal">
                    · HK${total.toFixed(2)}
                  </span>
                </button>
                {campusError ? (
                  <p className="mt-1.5 text-center text-xs font-semibold text-[#ED1C24]">
                    {campusError}
                  </p>
                ) : !canSubmit ? (
                  <p className="mt-1.5 text-center text-xs text-gray-500 md:text-white/80">
                    Choose your {campus === "cityu" ? "compound" : "college"} and
                    hall to continue.
                  </p>
                ) : null}
              </div>
            </div>
          </form>
        </main>
      </LakersWallpaper>
    </AppShell>
  );
}
