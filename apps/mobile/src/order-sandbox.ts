import Constants from "expo-constants";

/**
 * Stamp `isTest` on orders from TestFlight / sandbox clients only.
 *
 * EAS profile `testflight` sets EXPO_PUBLIC_ORDER_SANDBOX=1.
 * App Store / production profile must leave it unset so live orders are not sandboxed.
 * Dev / Expo Go also stamp so local checkout stays quiet.
 */
export function shouldStampSandboxOrder(): boolean {
  if (__DEV__) return true;
  const envFlag = String(
    process.env.EXPO_PUBLIC_ORDER_SANDBOX ??
      (Constants.expoConfig?.extra as { orderSandbox?: string } | undefined)
        ?.orderSandbox ??
      "",
  )
    .trim()
    .toLowerCase();
  if (envFlag === "1" || envFlag === "true" || envFlag === "yes") return true;
  // Expo Go / dev-client installs are never App Store production.
  if (Constants.appOwnership === "expo") return true;
  return false;
}
