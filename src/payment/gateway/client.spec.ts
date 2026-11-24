import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { makeMpesaRequest } from './client';
import { MpesaService } from '../services/mpesa.service';
import type { PaymentRequestLog } from '../services/mpesa-operations/types';

class TestMpesaService extends MpesaService {
  protected override async logRequest(_entry: PaymentRequestLog): Promise<void> {}
}

test('shares cached OAuth tokens between the gateway helper and M-Pesa service', async () => {
  const originalFetch = globalThis.fetch;
  let oauthRequestCount = 0;
  globalThis.fetch = async (input) => {
    if (String(input).includes('/oauth/v1/generate')) {
      oauthRequestCount += 1;
      return new Response(JSON.stringify({
        access_token: 'shared-helper-token',
        expires_in: 3600,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ResponseCode: '0' }), { status: 200 });
  };

  try {
    const env = {
      MPESA_ENVIRONMENT: 'production',
      MPESA_CONSUMER_KEY: 'shared-cache-consumer-key',
      MPESA_CONSUMER_SECRET: 'shared-cache-consumer-secret',
      MPESA_SHORTCODE: '123456',
      MPESA_PASSKEY: 'test-passkey',
    };
    const payload = { CommandID: 'CustomerPayBillOnline' };
    await makeMpesaRequest(env, 'stk_push', payload);
    await new TestMpesaService().makeRequest('stk_push', payload, {
      environment: 'production',
      consumerKey: env.MPESA_CONSUMER_KEY,
      consumerSecret: env.MPESA_CONSUMER_SECRET,
    });

    assert.equal(oauthRequestCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
