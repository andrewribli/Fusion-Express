import * as WebBrowser from "expo-web-browser";
import { webAssetOrigin } from "@fusion-express/shared/products";

/**
 * After createOrder (pending + awaitingOnlinePayment), start Airwallex HPP.
 * Runners are notified only after webhook/confirm marks the order paid.
 */
export async function startCheckoutAirwallex(opts: {
  orderId: string;
  amount: number;
  getIdToken: () => Promise<string>;
}): Promise<{
  alreadyPaid?: boolean;
  needsConfirm?: boolean;
  opened: boolean;
}> {
  const token = await opts.getIdToken();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(`${webAssetOrigin()}/api/payments/create-intent`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        orderId: opts.orderId,
        amount: opts.amount,
        currency: "HKD",
      }),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      alreadyPaid?: boolean;
      needsConfirm?: boolean;
      checkoutUrl?: string;
      url?: string;
      intentId?: string;
      clientSecret?: string;
      currency?: string;
      env?: string;
    };
    if (data.alreadyPaid) return { alreadyPaid: true, opened: false };
    // status==paid without capture — Track confirm finishes the stamp.
    if (data.needsConfirm) return { needsConfirm: true, opened: false };
    if (!res.ok) {
      throw new Error(data.error || `Could not start payment (${res.status}).`);
    }
    const checkoutUrl =
      data.checkoutUrl ||
      data.url ||
      (data.intentId && data.clientSecret
        ? `${
            data.env === "demo"
              ? "https://checkout-demo.airwallex.com"
              : "https://checkout.airwallex.com"
          }/#/standalone/checkout?${new URLSearchParams({
            intent_id: data.intentId,
            client_secret: data.clientSecret,
            currency: data.currency || "HKD",
            country_code: "HK",
            mode: "payment",
          }).toString()}`
        : "");
    if (!checkoutUrl.startsWith("https://checkout")) {
      throw new Error("No checkout URL returned from server.");
    }
    await WebBrowser.openBrowserAsync(checkoutUrl, {
      presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
      controlsColor: "#ED1C24",
    });
    return { opened: true };
  } finally {
    clearTimeout(timeout);
  }
}
