import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isIapEnabled,
  rejectIapDisabled,
  restorePurchases,
  verifyAndRecordPurchase
} from '../src/services/iap.service.js';

describe('iap.service (F3 stubs)', () => {
  it('IAP_ENABLED defaults to false', () => {
    assert.equal(isIapEnabled(), false);
  });

  it('rejectIapDisabled returns 503 iap_disabled', () => {
    const result = rejectIapDisabled();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'iap_disabled');
    assert.equal(result.status, 503);
  });

  it('verifyAndRecordPurchase is disabled without IAP_ENABLED', async () => {
    const result = await verifyAndRecordPurchase({
      userId: 'u1',
      platform: 'apple',
      productId: 'coparentes_monthly',
      transactionId: 'tx1'
    });
    assert.equal(result.error, 'iap_disabled');
  });

  it('restorePurchases is disabled without IAP_ENABLED', async () => {
    const result = await restorePurchases({ userId: 'u1', platform: 'apple' });
    assert.equal(result.error, 'iap_disabled');
  });
});
