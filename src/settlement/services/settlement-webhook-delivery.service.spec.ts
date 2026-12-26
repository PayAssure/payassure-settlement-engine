import { createHmac } from 'crypto';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { SettlementWebhookDeliveryService } from './settlement-webhook-delivery.service';

function createWebhookDeliveryStore() {
  const deliveries = new Map<string, any>();
  const attempts: any[] = [];
  const store: any = {
    settlementWebhookDelivery: {
      create: async ({ data }: any) => {
        const delivery = { id: `delivery-${deliveries.size + 1}`, attemptCount: 0, createdAt: new Date(), ...data };
        deliveries.set(delivery.id, delivery);
        return structuredClone(delivery);
      },
      findUnique: async ({ where }: any) => {
        const delivery = deliveries.get(where.id);
        return delivery ? structuredClone(delivery) : null;
      },
      findMany: async ({ where }: any) => Array.from(deliveries.values()).filter((delivery) => (
        where.OR.some((condition: any) => (
          delivery.status === condition.status
          && (!condition.nextAttemptAt?.lte || (delivery.nextAttemptAt && delivery.nextAttemptAt <= condition.nextAttemptAt.lte))
        ))
      )),
      findFirst: async ({ where }: any) => {
        const earlier = Array.from(deliveries.values()).find((delivery) => (
          delivery.id !== where.id.not
          && delivery.settlementId === where.settlementId
          && where.status.in.includes(delivery.status)
          && (
            delivery.createdAt < where.OR[0].createdAt.lt
            || (
              delivery.createdAt.getTime() === where.OR[1].createdAt.getTime()
              && delivery.id < where.OR[1].id.lt
            )
          )
        ));
        return earlier ? { id: earlier.id } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const delivery = deliveries.get(where.id);
        if (!delivery || (where.status?.in && !where.status.in.includes(delivery.status))) return { count: 0 };
        if (typeof where.status === 'string' && delivery.status !== where.status) return { count: 0 };
        const { attemptCount, ...fields } = data;
        Object.assign(delivery, fields);
        if (attemptCount?.increment) delivery.attemptCount += attemptCount.increment;
        else if (attemptCount !== undefined) delivery.attemptCount = attemptCount;
        return { count: 1 };
      },
    },
    settlementWebhookDeliveryAttempt: {
      create: async ({ data }: any) => {
        const attempt = { id: `attempt-${attempts.length + 1}`, ...data };
        attempts.push(attempt);
        return attempt;
      },
      updateMany: async ({ where, data }: any) => {
        const attempt = attempts.find((entry) => (
          entry.deliveryId === where.deliveryId && entry.attemptNumber === where.attemptNumber
        ));
        if (!attempt) return { count: 0 };
        Object.assign(attempt, data);
        return { count: 1 };
      },
    },
    $transaction: async (operation: (tx: any) => Promise<unknown>) => operation(store),
  };
  return { store, deliveries, attempts };
}

async function waitForImmediateDelivery(service: SettlementWebhookDeliveryService, delivery: any): Promise<void> {
  const queueKey = delivery.settlementId ?? delivery.id;
  const queued = (service as any).deliveryQueues.get(queueKey) as Promise<void> | undefined;
  if (queued) await queued;
}

test('settlement webhook delivery sends only to the retailer endpoint and signs the event', async () => {
  const secret = 'integration-secret';
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: String(init?.body),
    });
    return new Response('accepted', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'x-receiver': 'pos' },
    });
  }) as typeof fetch;

  const deliveryStore = createWebhookDeliveryStore();
  const deliveryLogs: Array<{ message: string; details: Record<string, any> }> = [];
  const parentSettlement = {
    id: 'settlement-parent',
    businessId: 'retailer-1',
    integrationId: 'retailer-integration',
    reference: 'PASTL-ORDER-1',
    merchantTransactionReference: 'MTXN-ORDER-1',
    amount: 1000,
    currency: 'KES',
    status: 'PROCESSING',
    metadata: {
      originalMerchantReference: 'ORDER-1',
      fundingPlan: { cashAmount: 100, mpesaAmount: 0 },
      escrowFunding: { cashAmount: 100, payoutSource: 'CENTRAL_ACCOUNT' },
    },
    paymentPayload: {
      merchantTransactionReference: 'ORDER-1',
      suppliers: [{ supplierMerchantId: 'supplier-merchant' }],
    },
    transactions: [],
  };
  const childSettlement = {
    ...parentSettlement,
    id: 'settlement-child',
    reference: 'ORDER-1-supplier-0',
    merchantTransactionReference: 'MTXN-ORDER-1-supplier-0',
    amount: 800,
    metadata: {
      originalMerchantReference: 'ORDER-1',
      parentSettlementId: parentSettlement.id,
    },
  };
  const prisma = {
    ...deliveryStore.store,
    settlement: {
      findUnique: async ({ where }: any) => (
        where.id === parentSettlement.id ? parentSettlement
          : where.id === childSettlement.id ? childSettlement
            : null
      ),
    },
    integration: {
      findUnique: async () => ({
        id: 'retailer-integration',
        merchantId: 'retailer-merchant',
        apiSecret: secret,
        webhookUrl: 'https://integration.example/events',
        participantId: 'retailer-1',
        participant: {
          id: 'retailer-1',
          participantType: 'RETAILER',
          webhookUrl: 'https://retailer.example/events?site=store-1',
        },
      }),
      findMany: async () => {
        throw new Error('Supplier integrations must not be queried for webhook delivery');
      },
    },
    onboardingParticipant: {
      findUnique: async () => null,
    },
    retailerEscrowFloat: {
      findUnique: async () => ({ id: 'float-1', currency: 'KES' }),
    },
    retailerEscrowFloatDeposit: {
      aggregate: async () => ({ _sum: { amount: 12500 } }),
    },
    retailerEscrowTransfer: {
      aggregate: async ({ where }: any) => ({
        _sum: { [where.status === 'SUCCEEDED' ? 'debitedAmount' : 'amount']: where.status === 'SUCCEEDED' ? 2000 : 1500 },
      }),
    },
    b2BPayoutAttempt: {
      findMany: async () => [
        { party: 'RETAILER', recipientMerchantId: 'retailer-merchant', amount: 100, status: 'COMPLETED', payoutReference: 'retailer-payout', updatedAt: new Date() },
        { party: 'SUPPLIER', recipientMerchantId: 'supplier-merchant', amount: 800, status: 'PENDING', payoutReference: 'supplier-payout', updatedAt: new Date() },
      ],
    },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    (service as any).logger = {
      log: (message: string, details: Record<string, any>) => deliveryLogs.push({ message, details }),
    };
    const delivery = await service.notify('settlement-child', 'payment.collection.succeeded', { status: 'PAID' });
    await waitForImmediateDelivery(service, delivery);

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url, 'https://retailer.example/events?site=store-1');
    const body = JSON.parse(call.body);
    const timestamp = call.headers.get('x-payassure-timestamp');
    const signature = call.headers.get('x-payassure-signature');
    assert.equal(call.headers.get('x-payassure-event'), 'payment.collection.succeeded');
    assert.equal(call.headers.get('x-payassure-event-id'), body.id);
    assert.equal(signature, `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${call.body}`).digest('hex')}`);
    assert.equal(body.data.settlement.id, parentSettlement.id);
    assert.equal(body.data.settlement.reference, parentSettlement.reference);
    assert.equal(body.data.settlement.amount, parentSettlement.amount);
    assert.equal(body.data.settlement.merchant_transaction_reference, 'ORDER-1');
    assert.equal(body.data.settlement.merchantTransactionReference, 'ORDER-1');
    assert.equal(body.data.details.status, 'PAID');
    assert.equal(body.data.recipient.merchant_id, 'retailer-merchant');
    assert.equal(body.data.recipient.participant_type, 'RETAILER');
    assert.deepEqual(body.data.cash_funding, {
      amount: 100,
      currency: 'KES',
      source: 'RETAILER_VIRTUAL_BALANCE',
    });
    assert.deepEqual(body.data.escrow_balance, {
      balance: 10500,
      available_balance: 9000,
      currency: 'KES',
    });
    assert.equal(body.data.payouts.length, 2);
    assert.deepEqual(deliveryLogs.map((entry) => entry.message), [
      '[SETTLEMENT_WEBHOOK_DELIVERY][REQUEST]',
      '[SETTLEMENT_WEBHOOK_DELIVERY][RESPONSE]',
    ]);
    assert.equal(deliveryLogs[0].details.url, call.url);
    assert.equal(deliveryLogs[0].details.method, 'POST');
    assert.equal(deliveryLogs[0].details.body, call.body);
    assert.equal(deliveryLogs[0].details.headers['x-payassure-signature'], signature);
    assert.equal(deliveryLogs[1].details.status, 200);
    assert.deepEqual(deliveryLogs[1].details.headers, {
      'content-type': 'text/plain',
      'x-receiver': 'pos',
    });
    assert.equal(deliveryLogs[1].details.body, 'accepted');
    assert.ok(delivery);
    assert.equal(delivery.settlementId, parentSettlement.id);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook notification returns before delivery and preserves initial event order', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const deliveryStore = createWebhookDeliveryStore();
  let releaseFirstResponse!: (response: Response) => void;
  let signalFirstRequest!: () => void;
  const firstRequestStarted = new Promise<void>((resolve) => {
    signalFirstRequest = resolve;
  });
  let requestCount = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    requestCount += 1;
    calls.push(new Headers(init?.headers).get('x-payassure-event') ?? '');
    if (requestCount === 1) {
      signalFirstRequest();
      return new Promise<Response>((resolve) => {
        releaseFirstResponse = resolve;
      });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const prisma = {
    ...deliveryStore.store,
    settlement: {
      findUnique: async () => ({
        id: 'settlement-ordered',
        businessId: 'retailer-ordered',
        integrationId: 'retailer-integration-ordered',
        reference: 'SET-ORDERED',
        merchantTransactionReference: 'ORDER-ORDERED',
        amount: 25,
        currency: 'KES',
        status: 'PROCESSING',
        metadata: {},
      }),
    },
    integration: {
      findUnique: async () => ({
        id: 'retailer-integration-ordered',
        merchantId: 'retailer-merchant-ordered',
        apiSecret: 'integration-secret',
        webhookUrl: 'https://retailer.example/events',
        participantId: 'retailer-ordered',
        participant: { id: 'retailer-ordered', participantType: 'RETAILER', webhookUrl: null },
      }),
    },
    onboardingParticipant: { findUnique: async () => null },
    b2BPayoutAttempt: { findMany: async () => [] },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    const first = await service.notify('settlement-ordered', 'payment.collection.succeeded');
    const second = await service.notify('settlement-ordered', 'payment.settlement.started');
    await firstRequestStarted;

    assert.ok(first);
    assert.ok(second);
    assert.equal(first.status, 'PENDING');
    assert.equal(second.status, 'PENDING');
    assert.equal(deliveryStore.deliveries.size, 2);
    assert.equal(requestCount, 1);
    assert.deepEqual(calls, ['payment.collection.succeeded']);

    releaseFirstResponse(new Response(null, { status: 204 }));
    await waitForImmediateDelivery(service, second);

    assert.deepEqual(calls, ['payment.collection.succeeded', 'payment.settlement.started']);
    assert.deepEqual(Array.from(deliveryStore.deliveries.values()).map((delivery) => delivery.status), [
      'DELIVERED',
      'DELIVERED',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pending webhook deliveries are recovered by the retry worker', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get('x-payassure-event-id') ?? '');
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const deliveryStore = createWebhookDeliveryStore();
  const delivery = await deliveryStore.store.settlementWebhookDelivery.create({
    data: {
      eventId: 'pending-after-restart',
      settlementId: 'settlement-pending-recovery',
      integrationId: 'retailer-integration-pending-recovery',
      merchantId: 'retailer-merchant-pending-recovery',
      eventType: 'payment.collection.succeeded',
      endpoint: 'https://retailer.example/events',
      payload: '{}',
      status: 'PENDING',
    },
  });
  const prisma = {
    ...deliveryStore.store,
    integration: {
      findUnique: async () => ({
        apiSecret: 'integration-secret',
        webhookUrl: 'https://retailer.example/events',
        participant: { webhookUrl: null },
      }),
    },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    assert.equal(await service.processPendingRetries(), 1);
    assert.deepEqual(calls, ['pending-after-restart']);
    assert.equal(deliveryStore.deliveries.get(delivery.id).status, 'DELIVERED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('successful retailer escrow deposits send a signed webhook to the retailer endpoint', async () => {
  const secret = 'retailer-integration-secret';
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: String(init?.body),
    });
    return new Response('accepted', { status: 200 });
  }) as typeof fetch;

  const deliveryStore = createWebhookDeliveryStore();
  const prisma = {
    ...deliveryStore.store,
    retailerEscrowFloatDeposit: {
      findUnique: async () => ({
        id: 'deposit-1',
        retailerMerchantId: 'retailer-merchant',
        amount: 500,
        payerPhone: '254700000000',
        status: 'SUCCEEDED',
        receiptNumber: 'MPESA-RECEIPT-1',
        completedAt: new Date('2026-11-14T08:00:00.000Z'),
        retailerEscrowFloat: { merchantId: 'retailer-merchant', currency: 'KES' },
      }),
    },
    integration: {
      findUnique: async () => ({
        id: 'retailer-integration',
        merchantId: 'retailer-merchant',
        apiSecret: secret,
        webhookUrl: 'https://integration.example/events',
        participantId: 'retailer-1',
        participant: {
          id: 'retailer-1',
          participantType: 'RETAILER',
          webhookUrl: 'https://retailer.example/events',
        },
      }),
    },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    const notification = await service.notifyRetailerDeposit('deposit-1');
    await waitForImmediateDelivery(service, notification);

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url, 'https://retailer.example/events');
    const event = JSON.parse(call.body);
    const timestamp = call.headers.get('x-payassure-timestamp');
    assert.equal(event.type, 'payment.escrow.deposit.succeeded');
    assert.equal(call.headers.get('x-payassure-event'), event.type);
    assert.equal(call.headers.get('x-payassure-event-id'), event.id);
    assert.equal(
      call.headers.get('x-payassure-signature'),
      `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${call.body}`).digest('hex')}`,
    );
    assert.deepEqual(event.data.deposit, {
      id: 'deposit-1',
      amount: 500,
      currency: 'KES',
      status: 'SUCCEEDED',
      payer_phone: '254700000000',
      receipt_number: 'MPESA-RECEIPT-1',
      completed_at: '2026-11-14T08:00:00.000Z',
    });
    assert.deepEqual(event.data.recipient, {
      merchant_id: 'retailer-merchant',
      participant_type: 'RETAILER',
    });
    const storedDelivery = Array.from(deliveryStore.deliveries.values())[0];
    assert.ok(storedDelivery);
    assert.equal(storedDelivery.settlementId, null);
    assert.equal(storedDelivery.eventType, 'payment.escrow.deposit.succeeded');
    assert.equal(storedDelivery.status, 'DELIVERED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook refuses a supplier as the settlement integration recipient', async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const prisma = {
    ...createWebhookDeliveryStore().store,
    settlement: {
      findUnique: async () => ({
        id: 'settlement-supplier-recipient',
        businessId: 'supplier-1',
        integrationId: 'supplier-integration',
        amount: 25,
        currency: 'KES',
        status: 'PROCESSING',
        metadata: {},
      }),
    },
    integration: {
      findUnique: async () => ({
        id: 'supplier-integration',
        merchantId: 'supplier-merchant',
        apiSecret: 'integration-secret',
        webhookUrl: 'https://supplier.example/events',
        participantId: 'supplier-1',
        participant: { id: 'supplier-1', participantType: 'SUPPLIER', webhookUrl: null },
      }),
    },
    onboardingParticipant: { findUnique: async () => null },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    await service.notify('settlement-supplier-recipient', 'payment.collection.succeeded');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook omits cash funding details before a mixed payment cash balance is reserved', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(init?.body));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const prisma = {
    ...createWebhookDeliveryStore().store,
    settlement: {
      findUnique: async () => ({
        id: 'settlement-3',
        businessId: 'retailer-3',
        integrationId: 'retailer-integration-3',
        reference: 'SET-3',
        merchantTransactionReference: 'ORDER-3',
        amount: 25,
        currency: 'KES',
        status: 'PROCESSING',
        metadata: {
          fundingPlan: { cashAmount: 10, mpesaAmount: 15, cashStatus: 'WAITING_FOR_MPESA' },
        },
        paymentPayload: { suppliers: [] },
        transactions: [],
      }),
    },
    integration: {
      findUnique: async () => ({
        id: 'retailer-integration-3',
        merchantId: 'retailer-merchant-3',
        apiSecret: 'integration-secret',
        webhookUrl: 'https://retailer.example/events',
        participantId: 'retailer-3',
        participant: { id: 'retailer-3', participantType: 'RETAILER', webhookUrl: null },
      }),
      findMany: async () => [],
    },
    onboardingParticipant: { findUnique: async () => null },
    b2BPayoutAttempt: { findMany: async () => [] },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    const delivery = await service.notify('settlement-3', 'payment.settlement.progress');
    await waitForImmediateDelivery(service, delivery);
    assert.equal(calls.length, 1);
    assert.equal('cash_funding' in JSON.parse(calls[0]).data, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook does not retry a receiver 405 response', async () => {
  let attempts = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    attempts += 1;
    return new Response(null, { status: 405 });
  }) as typeof fetch;
  const deliveryStore = createWebhookDeliveryStore();
  const prisma = {
    ...deliveryStore.store,
    settlement: {
      findUnique: async () => ({
        id: 'settlement-4',
        businessId: 'retailer-4',
        integrationId: 'retailer-integration-4',
        reference: 'SET-4',
        merchantTransactionReference: 'ORDER-4',
        amount: 25,
        currency: 'KES',
        status: 'PROCESSING',
        metadata: {},
        paymentPayload: { suppliers: [] },
        transactions: [],
      }),
    },
    integration: {
      findUnique: async () => ({
        id: 'retailer-integration-4',
        merchantId: 'retailer-merchant-4',
        apiSecret: 'integration-secret',
        webhookUrl: 'https://retailer.example/events?site=store-405',
        participantId: 'retailer-4',
        participant: { id: 'retailer-4', participantType: 'RETAILER', webhookUrl: null },
      }),
      findMany: async () => [],
    },
    onboardingParticipant: { findUnique: async () => null },
    b2BPayoutAttempt: { findMany: async () => [] },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    const notification = await service.notify('settlement-4', 'payment.settlement.progress');
    await waitForImmediateDelivery(service, notification);
    assert.equal(attempts, 1);
    const storedDelivery = Array.from(deliveryStore.deliveries.values())[0];
    assert.ok(storedDelivery);
    assert.equal(storedDelivery.status, 'FAILED');
    assert.equal(storedDelivery.lastResponseStatus, 405);
    assert.equal(storedDelivery.endpoint, 'https://retailer.example/events?site=store-405');
    assert.equal(deliveryStore.attempts.length, 1);
    assert.equal(deliveryStore.attempts[0].responseStatus, 405);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook retries transient failures and preserves the event ID across attempts', async () => {
  const eventIds: string[] = [];
  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    fetchCount += 1;
    eventIds.push(new Headers(init?.headers).get('x-payassure-event-id') ?? '');
    return new Response(null, { status: fetchCount === 1 ? 503 : 204 });
  }) as typeof fetch;
  const deliveryStore = createWebhookDeliveryStore();
  const prisma = {
    ...deliveryStore.store,
    settlement: {
      findUnique: async () => ({
        id: 'settlement-retry',
        businessId: 'retailer-retry',
        integrationId: 'retailer-integration-retry',
        reference: 'SET-RETRY',
        merchantTransactionReference: 'ORDER-RETRY',
        amount: 25,
        currency: 'KES',
        status: 'PROCESSING',
        metadata: {},
      }),
    },
    integration: {
      findUnique: async () => ({
        id: 'retailer-integration-retry',
        merchantId: 'retailer-merchant-retry',
        apiSecret: 'integration-secret',
        webhookUrl: 'https://retailer.example/events',
        participantId: 'retailer-retry',
        participant: { id: 'retailer-retry', participantType: 'RETAILER', webhookUrl: null },
      }),
      findMany: async () => [],
    },
    onboardingParticipant: { findUnique: async () => null },
    b2BPayoutAttempt: { findMany: async () => [] },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    const result = await service.notify('settlement-retry', 'payment.settlement.progress');
    await waitForImmediateDelivery(service, result);
    const [delivery] = Array.from(deliveryStore.deliveries.values());
    assert.equal(fetchCount, 2);
    assert.equal(eventIds[0], eventIds[1]);
    assert.equal(delivery.status, 'DELIVERED');
    assert.equal(delivery.attemptCount, 2);
    assert.equal(deliveryStore.attempts.length, 2);
    assert.equal(deliveryStore.attempts[0].responseStatus, 503);
    assert.equal(deliveryStore.attempts[1].responseStatus, 204);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook retries refresh the endpoint from the retailer participant webhook URL', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const deliveryStore = createWebhookDeliveryStore();
  const delivery = await deliveryStore.store.settlementWebhookDelivery.create({
    data: {
      eventId: 'event-retry-current-url',
      settlementId: 'settlement-retry-current-url',
      integrationId: 'retailer-integration-current-url',
      merchantId: 'retailer-merchant-current-url',
      eventType: 'payment.settlement.completed',
      endpoint: 'https://old-tunnel.example/webhook',
      payload: '{}',
      status: 'RETRYING',
      nextAttemptAt: new Date(Date.now() - 1000),
    },
  });
  const storedDelivery = deliveryStore.deliveries.get(delivery.id)!;
  storedDelivery.status = 'RETRYING';
  storedDelivery.nextAttemptAt = new Date(Date.now() - 1000);
  const prisma = {
    ...deliveryStore.store,
    integration: {
      findUnique: async () => ({
        apiSecret: 'integration-secret',
        webhookUrl: 'https://integration.example/webhook',
        participant: { webhookUrl: 'https://pos.example/webhook' },
      }),
    },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    await service.processPendingRetries();

    assert.deepEqual(calls, ['https://pos.example/webhook']);
    assert.equal(storedDelivery.endpoint, 'https://pos.example/webhook');
    assert.equal(storedDelivery.status, 'DELIVERED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settlement webhook delivery allows HTTP destinations for development', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const prisma = {
    ...createWebhookDeliveryStore().store,
    settlement: {
      findUnique: async () => ({
        id: 'settlement-2',
        businessId: 'retailer-2',
        integrationId: 'retailer-integration-2',
        reference: 'SET-2',
        merchantTransactionReference: 'ORDER-2',
        amount: 25,
        currency: 'KES',
        status: 'INITIATED',
        paymentPayload: { suppliers: [] },
        transactions: [],
      }),
    },
    integration: {
      findUnique: async () => ({
        merchantId: 'retailer-merchant-2',
        apiSecret: 'integration-secret',
        webhookUrl: 'http://localhost:3010/webhook',
        participantId: 'retailer-2',
        participant: { id: 'retailer-2', participantType: 'RETAILER', webhookUrl: null },
      }),
      findMany: async () => [],
    },
    onboardingParticipant: { findUnique: async () => null },
    b2BPayoutAttempt: { findMany: async () => [] },
  } as any;

  try {
    const service = new SettlementWebhookDeliveryService(prisma);
    const delivery = await service.notify('settlement-2', 'payment.collection.failed');
    await waitForImmediateDelivery(service, delivery);
    assert.deepEqual(calls, ['http://localhost:3010/webhook']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('webhook transport errors include nested network diagnostics', () => {
  const service = new SettlementWebhookDeliveryService({} as any);
  const networkError = Object.assign(new Error('getaddrinfo ENOTFOUND webhook.example'), {
    code: 'ENOTFOUND',
    syscall: 'getaddrinfo',
    hostname: 'webhook.example',
  });
  const fetchError = Object.assign(new TypeError('fetch failed'), { cause: networkError });

  assert.match((service as any).errorMessage(fetchError), /ENOTFOUND/);
  assert.match((service as any).errorMessage(fetchError), /webhook\.example/);
});

test('webhook retry processing skips when the delivery tables are not yet migrated', async () => {
  const service = new SettlementWebhookDeliveryService({
    settlementWebhookDelivery: {
      updateMany: async () => {
        throw Object.assign(new Error('The table `public.settlement_webhook_deliveries` does not exist in the current database.'), { code: 'P2021' });
      },
    },
  } as any);

  await assert.doesNotReject(async () => service.processPendingRetries(10));
  assert.equal(await service.processPendingRetries(10), 0);
});
