import { env } from '../utils/env.js';

/**
 * IAP stubs for F3 — real App Store / Play verification lands in F5.
 * When IAP_ENABLED is false (default), every call is a no-op / hard reject.
 */

export function isIapEnabled() {
  return env.iapEnabled === true;
}

/**
 * @returns {{ ok: false, error: string, status: number }}
 */
export function rejectIapDisabled() {
  return {
    ok: false,
    error: 'iap_disabled',
    status: 503,
    message:
      'In-App Purchases are not enabled yet (IAP_ENABLED=false). Use Stripe Checkout on mobile.'
  };
}

/**
 * Placeholder for receipt / StoreKit 2 / Play Billing verification.
 * @param {{ userId: string, platform: string, productId: string, transactionId: string }} _payload
 */
export async function verifyAndRecordPurchase(_payload) {
  if (!isIapEnabled()) {
    return rejectIapDisabled();
  }
  return {
    ok: false,
    error: 'iap_not_implemented',
    status: 501,
    message: 'IAP verification is scheduled for F5.'
  };
}

/**
 * Placeholder for restore purchases.
 * @param {{ userId: string, platform: string }} _payload
 */
export async function restorePurchases(_payload) {
  if (!isIapEnabled()) {
    return rejectIapDisabled();
  }
  return {
    ok: false,
    error: 'iap_not_implemented',
    status: 501,
    message: 'IAP restore is scheduled for F5.'
  };
}
