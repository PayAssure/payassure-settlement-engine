import { afterEach, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { SettlementService } from './settlement.service';
import { SettlementRecordRepository } from './repository/settlement/settlement.repository';
import { paymentRecordService } from '../payment/services/payment-record.service';
import { prisma } from '../common/database/prisma';
import { b2bService } from '../payment/services/b2b.service';
import { b2cService } from '../payment/services/b2c.service';
import { finalizeSettlementPayoutReservationInTransaction } from '../retailer/services/transfer/helpers/settlement-payout-reservation';

// Mock implementations for new services
const mockIdempotencyService = {
  createOrGetPayoutAttempt: async () => ({
    id: 'attempt-1',
    payoutReference: 'ref-1',
    idempotencyKey: 'key-1',
    status: 'PENDING',
    isNewAttempt: true,
    attemptCount: 1,
    lastAttemptAt: new Date(),
  }),
  updatePayoutAttemptStatus: async () => {},
  getSettlementPayouts: async () => [],
  getPendingRetries: async () => [],
  getPayoutAttempt: async () => null,
} as any;

const mockRetryService = {
  scheduleFailedPayoutForRetry: async () => null,
  getRetryStatistics: async () => ({}),
  getPayoutsDueForRetry: async () => [],
} as any;

const actualPreparePayoutBalance = (SettlementService.prototype as any).preparePayoutBalance;

beforeEach(() => {
  (SettlementService.prototype as any).preparePayoutBalance = async (input: { amount: number }) => ({
    deferred: false,
    amount: Math.round(input.amount),
    balanceAmount: input.amount,
  });
});

afterEach(() => {
  (SettlementService.prototype as any).preparePayoutBalance = actualPreparePayoutBalance;
});

test('KES payout balance combines cash and M-Pesa accruals for one recipient at KES 11', async () => {
  const balances: any[] = [];
  const accruals: any[] = [];
  const batches: any[] = [];
  const tx = {
    $queryRaw: async () => [],
    settlementPayoutBalance: {
      upsert: async ({ where, create }: any) => {
        const key = where.recipientMerchantId_party_currency;
        let balance = balances.find((entry) => (
          entry.recipientMerchantId === key.recipientMerchantId
          && entry.party === key.party
          && entry.currency === key.currency
        ));
        if (!balance) {
          balance = { id: `balance-${balances.length + 1}`, ...create, balance: 0, reservedAmount: 0 };
          balances.push(balance);
        }
        return balance;
      },
      update: async ({ where, data }: any) => {
        const balance = balances.find((entry) => entry.id === where.id);
        for (const field of ['balance', 'reservedAmount']) {
          const change = data[field];
          if (change?.increment !== undefined) balance[field] += change.increment;
          if (change?.decrement !== undefined) balance[field] -= change.decrement;
        }
        return balance;
      },
      findUniqueOrThrow: async ({ where }: any) => balances.find((entry) => entry.id === where.id),
    },
    settlementPayoutBalanceAccrual: {
      createMany: async ({ data }: any) => {
        const exists = accruals.some((entry) => (
          entry.settlementId === data[0].settlementId
          && entry.party === data[0].party
          && entry.recipientMerchantId === data[0].recipientMerchantId
          && entry.currency === data[0].currency
        ));
        if (!exists) accruals.push(data[0]);
        return { count: exists ? 0 : 1 };
      },
    },
    settlementPayoutBalanceBatch: {
      findUnique: async ({ where }: any) => batches.find((entry) => {
        const key = where.settlementId_party_recipientMerchantId_currency;
        return entry.settlementId === key.settlementId
          && entry.party === key.party
          && entry.recipientMerchantId === key.recipientMerchantId
          && entry.currency === key.currency;
      }) ?? null,
      create: async ({ data }: any) => {
        const batch = { id: `batch-${batches.length + 1}`, status: 'RESERVED', ...data };
        batches.push(batch);
        return batch;
      },
    },
  };
  const service = new SettlementService({} as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = { $transaction: (operation: (client: any) => Promise<any>) => operation(tx) };
  const prepare = actualPreparePayoutBalance.bind(service);

  const firstAccrual = await prepare({
    settlementId: 'cash-settlement-under-minimum',
    party: 'RETAILER',
    recipientMerchantId: 'retailer-1',
    currency: 'KES',
    amount: 6,
  });
  const duplicateAccrual = await prepare({
    settlementId: 'cash-settlement-under-minimum',
    party: 'RETAILER',
    recipientMerchantId: 'retailer-1',
    currency: 'KES',
    amount: 6,
  });
  const thresholdReached = await prepare({
    settlementId: 'mpesa-settlement-crossing-minimum',
    party: 'RETAILER',
    recipientMerchantId: 'retailer-1',
    currency: 'KES',
    amount: 5,
  });

  assert.equal(firstAccrual.deferred, true);
  assert.equal(firstAccrual.balanceAmount, 6);
  assert.equal(duplicateAccrual.balanceAmount, 6);
  assert.equal(thresholdReached.deferred, false);
  assert.equal(thresholdReached.amount, 11);
  assert.equal(thresholdReached.balanceAmount, 11);
  assert.equal(balances[0].reservedAmount, 11);
  assert.equal(accruals.length, 2);
  assert.equal(batches.length, 1);
});

test('DIRECT CASH payout dispatch skips both parties before idempotency and gateway calls', async () => {
  let payoutAttempts = 0;
  let b2bCalls = 0;
  let b2cCalls = 0;
  const service = new SettlementService({
    findSettlementByReference: async () => ({
      id: 'settlement-direct-cash',
      status: 'COMPLETED',
      merchantTransactionReference: 'TXN-DIRECT-CASH',
      metadata: {
        resolvedSettlementMode: 'DIRECT',
        settlementPlan: {
          settlementMode: 'DIRECT',
          paymentMethod: 'CASH',
          supplierPayoutAmount: 0,
          retailerPayoutAmount: 0,
        },
      },
      paymentPayload: {
        paymentMethod: { type: 'CASH' },
        suppliers: [{ supplierMerchantId: null }],
      },
    }),
  } as any, {
    ...mockIdempotencyService,
    createOrGetPayoutAttempt: async () => {
      payoutAttempts += 1;
      throw new Error('DIRECT CASH must not create a payout attempt');
    },
  } as any, mockRetryService);
  const originalB2B = b2bService.initiateB2B.bind(b2bService);
  const originalB2C = b2cService.initiateB2C.bind(b2cService);
  (service as any).logger = { warn: () => {}, log: () => {}, error: () => {} };
  (b2bService as any).initiateB2B = async () => { b2bCalls += 1; };
  (b2cService as any).initiateB2C = async () => { b2cCalls += 1; };

  try {
    const retailerResult = await service.dispatchB2bPayouts({
      merchantTransactionReference: 'TXN-DIRECT-CASH',
      party: 'RETAILER',
      amount: 10,
    });
    const supplierResult = await service.dispatchB2bPayouts({
      merchantTransactionReference: 'TXN-DIRECT-CASH',
      party: 'SUPPLIER',
      supplierMerchantId: 'pos_supplier_001',
      amount: 5,
    });

    assert.equal(retailerResult.skipped, true);
    assert.equal(supplierResult.skipped, true);
    assert.equal(payoutAttempts, 0);
    assert.equal(b2bCalls, 0);
    assert.equal(b2cCalls, 0);
  } finally {
    (b2bService as any).initiateB2B = originalB2B;
    (b2cService as any).initiateB2C = originalB2C;
  }
});

test('duplicate DIRECT CASH allocation callbacks skip escrow lookups and payout dispatch', async () => {
  let escrowLookups = 0;
  let payoutDispatches = 0;
  const service = new SettlementService({
    findSettlementByReference: async () => ({
      id: 'settlement-direct-cash-callback',
      status: 'COMPLETED',
      amount: 10,
      currency: 'KES',
      merchantTransactionReference: 'TXN-DIRECT-CASH-CALLBACK',
      metadata: {
        settlementPlan: {
          settlementMode: 'DIRECT',
          paymentMethod: 'CASH',
          supplierPayoutAmount: 0,
          retailerPayoutAmount: 0,
          settlementStatus: 'SETTLED',
        },
      },
      paymentPayload: { suppliers: [{ supplierMerchantId: null }] },
    }),
    updateSettlementStatus: async () => {
      throw new Error('Completed direct cash callback should not update settlement status again');
    },
  } as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { warn: () => {}, log: () => {}, error: () => {} };
  (service as any).prisma = {
    retailerEscrowTransfer: {
      findUnique: async () => {
        escrowLookups += 1;
        throw new Error('DIRECT CASH must not query escrow transfers');
      },
    },
  };
  (service as any).dispatchB2bPayouts = async () => {
    payoutDispatches += 1;
    throw new Error('DIRECT CASH must not dispatch payouts');
  };

  const callback = { merchantTransactionReference: 'TXN-DIRECT-CASH-CALLBACK' } as any;
  const first = await service.splitAndAllocateFunds(callback);
  const duplicate = await service.splitAndAllocateFunds(callback);
  assert.equal(first.status, 'SETTLED');
  assert.equal(duplicate.status, 'SETTLED');
  assert.equal(escrowLookups, 0);
  assert.equal(payoutDispatches, 0);
});

test('SettlementRecordRepository resolves callback identifiers stored under nested payout request metadata', async () => {
  const callbackIdentifier = '50e1f407-fd08-4640-930d-9718930dc29b';
  const repository = new SettlementRecordRepository({
    settlement: {
      findMany: async () => [{
        id: 'settlement-lookup-nested',
        metadata: {
          payoutDispatches: [{
            requestPayload: {
              metadata: {
                callbackIdentifier,
                callbackToken: callbackIdentifier,
              },
            },
          }],
        },
        transactions: [],
      }],
    },
  } as any);

  const settlement = await repository.findSettlementByPayoutCallbackIdentifier(callbackIdentifier);

  assert.equal(settlement?.id, 'settlement-lookup-nested');
});

test('resolveB2bRecipient resolves retailer payout details from the retailer merchant ID, not the settlement ID', async () => {
  const repository = {
    findIntegrationByMerchantId: async (merchantId: string) => {
      assert.equal(merchantId, 'pay_4bec11e5a382fe7c');
      return {
        participant: {
          payment: {
            type: 'BANK',
            provider: 'Safaricom',
            shortcode: '600000',
            accountName: 'John Doe',
          },
        },
      };
    },
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = {
    onboardingParticipant: {
      findUnique: async () => {
        throw new Error('should not look up retailer payment by settlement businessId when merchantId is present');
      },
    },
  };

  const recipient = await (service as any).resolveB2bRecipient({
    id: 'settlement-99',
    businessId: 'settlement-99',
    metadata: { retailerMerchantId: 'pay_4bec11e5a382fe7c' },
  }, 'RETAILER');

  assert.equal(recipient.type, 'BANK');
  assert.equal(recipient.shortcode, '600000');
  assert.equal(recipient.accountName, 'John Doe');
});

test('dispatchB2bPayouts routes a retailer MPESA payout through B2C based on the participant payment type', async () => {
  let b2cCalled = false;
  let b2bCalled = false;

  const originalB2C = b2cService.initiateB2C.bind(b2cService);
  const originalB2B = b2bService.initiateB2B.bind(b2bService);

  (b2cService as any).initiateB2C = async () => {
    b2cCalled = true;
    return { responseCode: '0', responseDescription: 'Accepted' };
  };
  (b2bService as any).initiateB2B = async () => {
    b2bCalled = true;
    return { responseCode: '0', responseDescription: 'Accepted' };
  };

  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-retailer-mpesa',
      status: 'PENDING_PROCESSING',
      businessId: 'retailer-1',
      metadata: {
        retailerMerchantId: 'pay_retailer_mpesa',
        paymentCallback: { status: 'SUCCESS', merchantTransactionReference: 'TXN-RETAILER-MPESA' },
      },
      paymentPayload: {
        merchantId: 'pay_retailer_mpesa',
      },
      merchantTransactionReference: 'TXN-RETAILER-MPESA',
      reference: 'REF-RETAILER-MPESA',
      currency: 'KES',
      amount: 1000,
    }),
    findIntegrationByMerchantId: async (merchantId: string) => {
      if (merchantId === 'pay_retailer_mpesa') {
        return {
          participant: {
            payment: {
              type: 'MPESA',
              provider: 'Safaricom',
              phoneNumber: '254712345678',
              payerPhoneNumber: '254712345678',
            },
          },
        };
      }
      return null;
    },
    updateSettlementStatus: async () => ({ id: 'settlement-retailer-mpesa' }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { log: () => {}, warn: () => {}, error: () => {} };

  try {
    const result = await service.dispatchB2bPayouts({
      merchantTransactionReference: 'TXN-RETAILER-MPESA',
      party: 'RETAILER',
      amount: 1000,
    } as any);

    assert.equal(result.success, true);
    assert.equal(b2cCalled, true);
    assert.equal(b2bCalled, false);
  } finally {
    (b2cService as any).initiateB2C = originalB2C;
    (b2bService as any).initiateB2B = originalB2B;
  }
});

test('dispatchB2bPayouts preserves the payout callback identifier path instead of appending /callbacks/mpesa', async () => {
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-callback-path-1',
      status: 'PENDING_PROCESSING',
      businessId: 'retailer-1',
      metadata: {},
      paymentPayload: {
        merchantId: 'pay_merchant_123',
      },
      merchantTransactionReference: 'TXN-CALLBACK-PATH',
      reference: 'REF-CALLBACK-PATH',
      currency: 'KES',
      amount: 1000,
    }),
    findIntegrationByMerchantId: async () => ({
      participant: {
        payment: {
          type: 'BANK',
          provider: 'Safaricom',
          shortcode: '600000',
          accountNumber: '0020186595955',
          accountName: 'Jane Retailer',
        },
      },
    }),
    updateSettlementStatus: async () => ({ id: 'settlement-callback-path-1' }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { log: () => {}, warn: () => {}, error: () => {} };

  const originalInitiateB2B = b2bService.initiateB2B.bind(b2bService);
  (b2bService as any).initiateB2B = async (request: any) => {
    assert.match(request.callbackUrl, /\/settlement\/payouts\/callback\/[a-f0-9-]+$/i);
    assert.doesNotMatch(request.callbackUrl, /\/callbacks\/mpesa$/);
    return {
      success: true,
      statusCode: 200,
      responseCode: '0',
      responseDescription: 'Accepted',
      response: { accepted: true },
    };
  };

  try {
    const result = await service.dispatchB2bPayouts({
      merchantTransactionReference: 'TXN-CALLBACK-PATH',
      party: 'RETAILER',
      amount: 100,
    });

    assert.equal(result.success, true);
  } finally {
    (b2bService as any).initiateB2B = originalInitiateB2B;
  }
});

test('dispatchB2bPayouts prefers the authenticated retailer integration over stale settlement metadata', async () => {
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-merchant-map-1',
      status: 'PENDING_PROCESSING',
      businessId: 'cmr0ejumw0001f3nqvdke729y',
      metadata: {
        retailerMerchantId: 'pay_stale_merchant',
      },
      paymentPayload: {
        merchantId: 'pay_stale_merchant',
      },
      merchantTransactionReference: 'TXN-MERCHANT-MAP',
      reference: 'REF-MERCHANT-MAP',
      currency: 'KES',
      amount: 1000,
    }),
    findIntegrationByParticipantId: async (participantId: string) => {
      assert.equal(participantId, 'cmr0ejumw0001f3nqvdke729y');
      return {
        merchantId: 'pay_authenticated_merchant',
      };
    },
    findIntegrationByMerchantId: async (merchantId: string) => {
      assert.equal(merchantId, 'pay_authenticated_merchant');
      return {
        participant: {
          payment: {
            type: 'BANK',
            provider: 'Safaricom',
            shortcode: '600000',
            accountNumber: '0020186595955',
            accountName: 'Jane Retailer',
          },
        },
      };
    },
    updateSettlementStatus: async (_id: string, _status: string, updates: any) => ({
      id: 'settlement-merchant-map-1',
      ...updates,
    }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { log: () => {}, warn: () => {}, error: () => {} };
  (service as any).prisma = {
    integration: {
      findFirst: async ({ where }: any) => {
        assert.equal(where.participantId, 'cmr0ejumw0001f3nqvdke729y');
        return {
          merchantId: 'pay_authenticated_merchant',
          participantId: 'cmr0ejumw0001f3nqvdke729y',
          participant: { participantType: 'RETAILER' },
        };
      },
    },
  };
  (service as any).sendB2bGatewayPayoutRequest = async (payload: any) => {
    assert.equal(payload.metadata.retailerMerchantId, 'pay_authenticated_merchant');
    assert.notEqual(payload.metadata.retailerMerchantId, 'pay_stale_merchant');
    return {
      success: true,
      statusCode: 200,
      responseCode: '0',
      responseDescription: 'Accepted',
      response: { accepted: true },
    };
  };

  const result = await service.dispatchB2bPayouts({
    merchantTransactionReference: 'TXN-MERCHANT-MAP',
    party: 'RETAILER',
    amount: 100,
  });

  assert.equal(result.success, true);
  assert.equal(result.dispatchRecord.requestPayload.metadata.retailerMerchantId, 'pay_authenticated_merchant');
});

test('dispatchB2bPayouts routes MPESA payouts through B2C and BANK payouts through B2B', async () => {
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-route-selection-1',
      status: 'PENDING_PROCESSING',
      businessId: 'retailer-1',
      metadata: {},
      paymentPayload: {
        merchantId: 'pay_merchant_456',
      },
      merchantTransactionReference: 'TXN-ROUTE-SELECTION',
      reference: 'REF-ROUTE-SELECTION',
      currency: 'KES',
      amount: 1000,
    }),
    findIntegrationByMerchantId: async (merchantId: string) => {
      if (merchantId === 'pay_merchant_456') {
        return {
          participant: {
            payment: {
              type: 'MPESA',
              provider: 'Safaricom',
              payerPhoneNumber: '+254700000123',
            },
          },
        };
      }
      return null;
    },
    updateSettlementStatus: async () => ({ id: 'settlement-route-selection-1' }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { log: () => {}, warn: () => {}, error: () => {} };

  const originalB2B = b2bService.initiateB2B.bind(b2bService);
  const originalB2C = b2cService.initiateB2C.bind(b2cService);

  let b2cCalled = false;
  let b2BCalled = false;

  (b2bService as any).initiateB2B = async () => {
    b2BCalled = true;
    return { success: true, statusCode: 200, responseCode: '0', responseDescription: 'Accepted', response: { accepted: true } };
  };
  (b2cService as any).initiateB2C = async (request: any) => {
    b2cCalled = true;
    assert.equal(request.CommandID, 'BusinessPayment');
    assert.equal(request.PartyB, '+254700000123');
    return { success: true, responseCode: '0', responseDescription: 'Accepted', originatorConversationId: 'oc-1', conversationId: 'c-1' };
  };

  try {
    const result = await service.dispatchB2bPayouts({
      merchantTransactionReference: 'TXN-ROUTE-SELECTION',
      party: 'RETAILER',
      amount: 100,
    });

    assert.equal(result.success, true);
    assert.equal(b2cCalled, true);
    assert.equal(b2BCalled, false);
  } finally {
    (b2bService as any).initiateB2B = originalB2B;
    (b2cService as any).initiateB2C = originalB2C;
  }
});

test('dispatchB2bPayouts ignores customer payer MPESA and uses supplier bank payout details when routing recipient funds', async () => {
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-route-selection-supplier-bank',
      status: 'PENDING_PROCESSING',
      businessId: 'retailer-1',
      metadata: {
        retailerMerchantId: 'pay_retailer_123',
      },
      paymentPayload: {
        merchantId: 'pay_retailer_123',
        paymentMethod: {
          type: 'MPESA',
          provider: 'Safaricom',
          payerPhoneNumber: '254700000111',
        },
      },
      merchantTransactionReference: 'TXN-SUPPLIER-BANK-ROUTE',
      reference: 'REF-SUPPLIER-BANK-ROUTE',
      currency: 'KES',
      amount: 1000,
    }),
    findIntegrationByMerchantId: async (merchantId: string) => {
      if (merchantId === 'pay_retailer_123') {
        return {
          participant: {
            payment: {
              type: 'BANK',
              provider: 'Safaricom',
              shortcode: '600000',
              accountNumber: '0020186595955',
              accountName: 'Retailer Merchant',
            },
          },
        };
      }
      if (merchantId === 'pay_supplier_456') {
        return {
          participant: {
            payment: {
              type: 'BANK',
              provider: 'Safaricom',
              shortcode: '600000',
              accountNumber: '0020186595955',
              accountName: 'Supplier Merchant',
            },
          },
        };
      }
      return null;
    },
    updateSettlementStatus: async () => ({ id: 'settlement-route-selection-supplier-bank' }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { log: () => {}, warn: () => {}, error: () => {} };

  const originalB2B = b2bService.initiateB2B.bind(b2bService);
  const originalB2C = b2cService.initiateB2C.bind(b2cService);

  let b2cCalled = false;
  let b2BCalled = false;

  (b2bService as any).initiateB2B = async (request: any) => {
    b2BCalled = true;
    assert.equal(request.recipientShortCode, '600000');
    assert.equal(request.accountReference, '0020186595955');
    return { success: true, statusCode: 200, responseCode: '0', responseDescription: 'Accepted', response: { accepted: true } };
  };
  (b2cService as any).initiateB2C = async () => {
    b2cCalled = true;
    throw new Error('B2C should not be used when the recipient payout destination is BANK');
  };

  try {
    const result = await service.dispatchB2bPayouts({
      merchantTransactionReference: 'TXN-SUPPLIER-BANK-ROUTE',
      party: 'RETAILER',
      amount: 100,
    });

    assert.equal(result.success, true);
    assert.equal(b2BCalled, true);
    assert.equal(b2cCalled, false);
  } finally {
    (b2bService as any).initiateB2B = originalB2B;
    (b2cService as any).initiateB2C = originalB2C;
  }
});

test('dispatchB2bPayouts prefers the child settlement when it already has a successful payment callback', async () => {
  const repository = {
    findSettlementByReference: async () => ({
      id: 'child-settlement-confirmed',
      status: 'INITIATED',
      businessId: 'retailer-1',
      merchantTransactionReference: 'MTXN-CHILD-CONFIRMED-pay_merchant_123',
      reference: 'REF-CHILD-CONFIRMED',
      currency: 'KES',
      amount: 100,
      metadata: {
        parentSettlementId: 'parent-settlement-confirmed',
        paymentCallback: { status: 'SUCCESS', provider: 'M-PESA', providerReference: 'RCP-123' },
      },
      paymentPayload: {
        merchantId: 'pay_merchant_123',
      },
    }),
    findSettlementById: async (id: string) => {
      if (id === 'parent-settlement-confirmed') {
        return {
          id: 'parent-settlement-confirmed',
          status: 'INITIATED',
          businessId: 'retailer-1',
          merchantTransactionReference: 'MTXN-PARENT-CONFIRMED',
          reference: 'REF-PARENT-CONFIRMED',
          currency: 'KES',
          amount: 100,
          metadata: {},
        };
      }
      return null;
    },
    findIntegrationByMerchantId: async () => ({
      participant: {
        payment: {
          type: 'BANK',
          provider: 'Safaricom',
          shortcode: '600000',
          accountNumber: '0020186595955',
          accountName: 'Retailer Merchant',
        },
      },
    }),
    updateSettlementStatus: async () => ({ id: 'child-settlement-confirmed' }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).logger = { log: () => {}, warn: () => {}, error: () => {} };
  (service as any).sendB2bGatewayPayoutRequest = async () => ({
    success: true,
    statusCode: 200,
    responseCode: '0',
    responseDescription: 'Accepted',
    response: { accepted: true },
  });

  const result = await service.dispatchB2bPayouts({
    merchantTransactionReference: 'MTXN-CHILD-CONFIRMED-pay_merchant_123',
    party: 'RETAILER',
    amount: 100,
  });

  assert.equal(result.success, true);
  assert.equal(result.status, 'SUBMITTED');
});

test('splitAndAllocateFunds persists payment callback metadata before B2B payout dispatch', async () => {
  let updatedMetadata: any = null;

  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-split-1',
      status: 'INITIATED',
      metadata: {},
      paymentSnapshot: { type: 'BANK', shortcode: '12345', accountNumber: '0020186595955', accountName: 'ACCT NAME' },
      processedAt: null,
      amount: '2',
      businessId: 'retailer-1',
      currency: 'KES',
      reference: 'REF-SPLIT-1',
      paymentPayload: {
        merchantTransactionReference: 'TXN-SPLIT-1',
        paymentMethod: {
          type: 'MPESA',
          provider: 'Safaricom',
          payerPhoneNumber: '+254700000003',
        },
        suppliers: [{ supplierMerchantId: 'SUP-3001', supplierTotalAmount: 1, retailerTotalAmount: 1, platformFee: 0 }],
      },
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedMetadata = updates.metadata;
      return { id: 'settlement-split-1', status, ...updates };
    },
    completeTransactionsForSettlement: async () => ({ count: 0 }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = { retailerEscrowTransfer: { findUnique: async () => null } };
  (service as any).resolveRetailerMerchantId = async () => 'retailer-1';
  let dispatchCalled = false;
  (service as any).dispatchB2bPayouts = async () => {
    dispatchCalled = true;
    if (!updatedMetadata?.paymentCallback?.status || updatedMetadata.paymentCallback.status !== 'SUCCESS') {
      throw new Error('payment callback metadata missing before B2B dispatch');
    }
    return { success: true, status: 'SUBMITTED', payoutReference: 'payout-3001' };
  };

  const response = await service.splitAndAllocateFunds({
    merchantTransactionReference: 'TXN-SPLIT-1',
    mpesaReceipt: 'RCP-3001',
    mpesaCheckoutRequestId: 'checkout-3001',
    mpesaMerchantRequestId: 'merchant-3001',
    resultCode: 0,
    resultDesc: 'The service request is processed successfully.',
  } as any);

  assert.equal(response.success, true);
  assert.equal(dispatchCalled, true);
  assert.equal(updatedMetadata.paymentCallback.status, 'SUCCESS');
  assert.equal(updatedMetadata.paymentCallback.providerReference, 'RCP-3001');
});

test('a sub-KES-11 payout is recorded and completes the collected settlement without dispatch', async () => {
  const settlement: any = {
    id: 'settlement-held-payout',
    status: 'INITIATED',
    amount: 6,
    currency: 'KES',
    businessId: 'retailer-1',
    reference: 'REF-HELD-PAYOUT',
    metadata: {
      settlementPlan: {
        settlementMode: 'SPLIT',
        paymentMethod: 'MPESA',
        supplierPayoutAmount: 6,
        retailerPayoutAmount: 0,
        escrowDebitAmount: 0,
        allocations: [{
          supplierMerchantId: 'supplier-1',
          supplierTotalAmount: 6,
          retailerTotalAmount: 0,
          platformFee: 0,
        }],
        payoutInstructions: [{
          party: 'SUPPLIER',
          supplierMerchantId: 'supplier-1',
          amount: 6,
          escrowFundedAmount: 0,
        }],
      },
    },
    paymentPayload: {
      suppliers: [{
        supplierMerchantId: 'supplier-1',
        supplierTotalAmount: 6,
        retailerTotalAmount: 0,
        platformFee: 0,
      }],
    },
  };
  let completedTransactionCount = 0;
  const repository = {
    findSettlementByReference: async () => settlement,
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      settlement.status = status;
      Object.assign(settlement, updates);
      return settlement;
    },
    completeTransactionsForSettlement: async () => {
      completedTransactionCount += 1;
      return { count: 1 };
    },
    resolveRetailerMerchantId: async () => 'retailer-1',
    notifyWebhookEvent: async () => {},
  };
  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = { retailerEscrowTransfer: { findUnique: async () => null } };
  (service as any).resolveRetailerMerchantId = async () => 'retailer-1';
  (service as any).preparePayoutBalance = async ({ amount }: { amount: number }) => ({
    deferred: true,
    amount: 0,
    balanceAmount: amount,
  });
  (service as any).dispatchB2bPayouts = async () => {
    throw new Error('A payout below KES 11 must not be dispatched');
  };

  const result = await service.splitAndAllocateFunds({
    merchantTransactionReference: 'TXN-HELD-PAYOUT',
    resultCode: 0,
  } as any);

  assert.equal(result.success, true);
  assert.equal(result.status, 'COMPLETED_WITH_DEFERRED_PAYOUTS');
  assert.equal(settlement.status, 'COMPLETED');
  assert.equal(result.splitRecord.expectedPayoutCount, 0);
  assert.equal(result.splitRecord.payoutBalances[0].balance, 6);
  assert.equal(settlement.metadata.outstandingPayoutBalances[0].amount, 6);
  assert.equal(completedTransactionCount, 1);
});

test('splitAndAllocateFunds waits for the customer MPESA callback in mixed cash funding', async () => {
  let dispatchCalled = false;
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-mixed-funding',
      status: 'PENDING_PROCESSING',
      metadata: {
        fundingPlan: {
          cashAmount: 40,
          mpesaAmount: 60,
          mpesaStatus: 'WAITING_FOR_CUSTOMER',
        },
      },
      amount: 100,
      businessId: 'retailer-1',
      currency: 'KES',
      reference: 'REF-MIXED-FUNDING',
      paymentPayload: {
        suppliers: [{ supplierMerchantId: 'SUP-3001', supplierTotalAmount: 80, retailerTotalAmount: 20, platformFee: 0 }],
      },
    }),
    updateSettlementStatus: async () => ({ id: 'settlement-mixed-funding' }),
  };
  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = { retailerEscrowTransfer: { findUnique: async () => null } };
  (service as any).resolveRetailerMerchantId = async () => 'retailer-1';
  (service as any).dispatchB2bPayouts = async () => {
    dispatchCalled = true;
    return { success: true };
  };

  const response = await service.splitAndAllocateFunds({
    merchantTransactionReference: 'TXN-MIXED-FUNDING',
    mpesaReceipt: 'RCP-MIXED-1',
    resultCode: 0,
  });

  assert.equal(response.status, 'PENDING_PROCESSING');
  assert.match(response.message, /waiting for the customer M-Pesa payment callback/i);
  assert.equal(dispatchCalled, false);
});

test('splitAndAllocateFunds dispatches central-account payouts for cash with a DB-verified reservation', async () => {
  const dispatchedParties: string[] = [];
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-cash-direct',
      status: 'PENDING_PROCESSING',
      metadata: {
        fundingPlan: { cashAmount: 2, mpesaAmount: 0, mpesaStatus: 'NOT_REQUIRED' },
        escrowFunding: { payoutSource: 'CENTRAL_ACCOUNT', transferId: 'cash-transfer-1' },
      },
      amount: 2,
      businessId: 'retailer-1',
      currency: 'KES',
      reference: 'REF-CASH-DIRECT',
      paymentPayload: {
        suppliers: [{ supplierMerchantId: 'SUP-3001', supplierTotalAmount: 1, retailerTotalAmount: 1, platformFee: 0 }],
      },
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => ({ id: 'settlement-cash-direct', status, ...updates }),
    completeTransactionsForSettlement: async () => ({ count: 0 }),
  };
  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = {
    retailerEscrowTransfer: {
      findUnique: async () => ({ status: 'BALANCE_VERIFIED', mpesaAmount: 0 }),
    },
  };
  (service as any).resolveRetailerMerchantId = async () => 'retailer-merchant';
  (service as any).dispatchB2bPayouts = async ({ party }: { party: string }) => {
    dispatchedParties.push(party);
    return { success: true, status: 'SUBMITTED' };
  };

  const response = await service.splitAndAllocateFunds({
    merchantTransactionReference: 'TXN-CASH-DIRECT',
    resultCode: 0,
  });

  assert.equal(response.success, true);
  assert.deepEqual(dispatchedParties, ['SUPPLIER', 'RETAILER']);
  assert.equal(response.splitRecord.expectedPayoutCount, 2);
});

test('cash reservation is debited only after all expected payout callbacks confirm success', async () => {
  const attempts = [
    {
      id: 'attempt-supplier',
      settlementId: 'settlement-cash-callback',
      payoutReference: 'payout-supplier',
      party: 'SUPPLIER',
      recipientMerchantId: 'supplier-1',
      amount: 40,
      status: 'SUBMITTED',
      metadata: { escrowFundedAmount: 40 },
      callbackIdentifier: 'callback-supplier',
    },
    {
      id: 'attempt-retailer',
      settlementId: 'settlement-cash-callback',
      payoutReference: 'payout-retailer',
      party: 'RETAILER',
      recipientMerchantId: 'retailer-1',
      amount: 60,
      status: 'SUBMITTED',
      metadata: { escrowFundedAmount: 0 },
      callbackIdentifier: 'callback-retailer',
    },
  ];
  const transfer: any = { id: 'cash-transfer-callback', settlementId: 'settlement-cash-callback', amount: 42, status: 'BALANCE_VERIFIED' };
  const settlement: any = {
    id: 'settlement-cash-callback',
    status: 'PROCESSING',
    metadata: {
      settlementPlan: { platformFeeAmount: 2 },
      escrowFunding: { payoutSource: 'CENTRAL_ACCOUNT', transferId: 'cash-transfer-callback' },
      splitRecords: [{ expectedPayoutCount: 2 }],
      allocationPlan: {
        allocations: [
          { party: 'SUPPLIER', supplierMerchantId: 'supplier-1', amount: 40, destination: 'B2B payout', status: 'PENDING' },
          { party: 'RETAILER', amount: 60, destination: 'B2B payout', status: 'PENDING' },
        ],
      },
    },
  };
  const tx: any = {
    b2BPayoutAttempt: {
      findUnique: async ({ where }: any) => attempts.find((attempt) => attempt.id === where.id) ?? null,
      updateMany: async ({ where, data }: any) => {
        const attempt = attempts.find((entry) => entry.id === where.id && entry.status === where.status);
        if (!attempt) return { count: 0 };
        Object.assign(attempt, data);
        return { count: 1 };
      },
      findMany: async () => attempts.map(({ status }) => ({ status })),
    },
    settlement: {
      findUnique: async () => settlement,
      update: async ({ data }: any) => {
        Object.assign(settlement, data);
        return settlement;
      },
    },
    retailerEscrowTransfer: {
      findUnique: async () => transfer,
      updateMany: async ({ where, data }: any) => {
        if (transfer.id !== where.id || transfer.status !== where.status) return { count: 0 };
        Object.assign(transfer, data);
        return { count: 1 };
      },
    },
  };
  const service = new SettlementService({
    findSettlementByReference: async () => ({
      id: 'settlement-cash-callback',
      reference: 'REF-CASH-CALLBACK',
      metadata: settlement.metadata,
    }),
    findSettlementById: async () => ({
      id: 'settlement-cash-callback',
      reference: 'REF-CASH-CALLBACK',
      metadata: settlement.metadata,
    }),
    updateSettlementStatus: async () => ({}),
  } as any, mockIdempotencyService, mockRetryService);
  (service as any).idempotencyService = {
    getPayoutAttemptByReference: async (reference: string) => attempts.find((attempt) => attempt.payoutReference === reference),
  };
  (service as any).prisma = { $transaction: async (operation: (client: any) => Promise<any>) => operation(tx) };

  await service.handleB2bPayoutCallback({ reference: 'payout-supplier', ResultCode: 0 });
  assert.equal(transfer.status, 'BALANCE_VERIFIED');
  assert.equal(Number(transfer.debitedAmount ?? 0), 0);

  await service.handleB2bPayoutCallback({ reference: 'payout-retailer', ResultCode: 0 });
  assert.equal(transfer.status, 'SUCCEEDED');
  assert.equal(Number(transfer.debitedAmount), 42);
  assert.equal(settlement.status, 'COMPLETED');
  assert.equal(settlement.metadata.allocationPlan.allocations[0].status, 'SUCCESSFUL');

  await service.handleB2bPayoutCallback({ reference: 'payout-supplier', ResultCode: 0 });
  assert.equal(Number(transfer.debitedAmount), 42);
});

test('failed supplier payout releases the parent escrow reservation without debiting the fee', async () => {
  const parentSettlement: any = {
    id: 'parent-settlement-failed-payout',
    merchantTransactionReference: 'TXN-PARENT-FAILED-PAYOUT',
    status: 'PROCESSING',
    metadata: {
      settlementPlan: { platformFeeAmount: 2 },
      escrowFunding: { payoutSource: 'CENTRAL_ACCOUNT', transferId: 'transfer-failed-payout' },
      splitRecords: [{ expectedPayoutCount: 1 }],
    },
  };
  const childSettlement: any = {
    id: 'child-settlement-failed-payout',
    metadata: { parentSettlementId: parentSettlement.id },
  };
  const transfer: any = {
    id: 'transfer-failed-payout',
    settlementId: parentSettlement.id,
    retailerMerchantId: 'retailer-failed-payout',
    amount: 7,
    status: 'BALANCE_VERIFIED',
  };
  const failedAttempt = {
    status: 'FAILED',
    metadata: { escrowFundedAmount: 5 },
  };
  const tx: any = {
    settlement: {
      findUnique: async ({ where }: any) => (
        where.id === parentSettlement.id ? parentSettlement : childSettlement
      ),
      update: async ({ where, data }: any) => {
        const settlement = where.id === parentSettlement.id ? parentSettlement : childSettlement;
        Object.assign(settlement, data);
        return settlement;
      },
    },
    b2BPayoutAttempt: {
      findMany: async ({ where }: any) => {
        assert.deepEqual(where, { merchantTransactionReference: parentSettlement.merchantTransactionReference });
        return [failedAttempt];
      },
    },
    retailerEscrowTransfer: {
      findUnique: async () => transfer,
      updateMany: async ({ where, data }: any) => {
        if (transfer.id !== where.id || transfer.status !== where.status) return { count: 0 };
        Object.assign(transfer, data);
        return { count: 1 };
      },
      aggregate: async ({ where }: any) => ({
        _sum: where.status === 'SUCCEEDED'
          ? { debitedAmount: 0 }
          : { amount: 0 },
      }),
    },
    retailerEscrowFloat: {
      findUnique: async () => ({ id: 'float-failed-payout', currency: 'KES' }),
    },
    retailerEscrowFloatDeposit: {
      aggregate: async () => ({ _sum: { amount: 100 } }),
    },
  };

  const result = await finalizeSettlementPayoutReservationInTransaction(
    tx,
    childSettlement.id,
  );

  assert.equal(result.finalized, true);
  assert.equal(result.status, 'FAILED');
  assert.equal(result.debitedAmount, 0);
  assert.equal(transfer.status, 'FAILED');
  assert.equal(Number(transfer.debitedAmount), 0);
  assert.equal(parentSettlement.metadata.escrowFunding.availableBalance, 100);
  assert.equal(parentSettlement.metadata.escrowFunding.debitedAmount, 0);
});

test('held supplier payouts debit the reserved escrow amount into the carried payable balance', async () => {
  const settlement: any = {
    id: 'settlement-held-escrow',
    status: 'PROCESSING',
    metadata: {
      settlementPlan: { platformFeeAmount: 1 },
      escrowFunding: { payoutSource: 'CENTRAL_ACCOUNT', transferId: 'transfer-held-escrow' },
      splitRecords: [{
        expectedPayoutCount: 0,
        allocations: {
          suppliers: [{
            merchantId: 'supplier-held',
            amount: 10,
            status: 'PENDING_BALANCE',
            escrowFundedAmount: 10,
          }],
        },
      }],
    },
  };
  const transfer: any = {
    id: 'transfer-held-escrow',
    settlementId: settlement.id,
    retailerMerchantId: 'retailer-held',
    retailerEscrowFloatId: 'float-held',
    amount: 11,
    status: 'BALANCE_VERIFIED',
  };
  const tx: any = {
    settlement: {
      findUnique: async () => settlement,
      update: async ({ data }: any) => {
        Object.assign(settlement, data);
        return settlement;
      },
    },
    b2BPayoutAttempt: { findMany: async () => [] },
    retailerEscrowTransfer: {
      findUnique: async () => transfer,
      updateMany: async ({ where, data }: any) => {
        if (transfer.id !== where.id || transfer.status !== where.status) return { count: 0 };
        Object.assign(transfer, data);
        return { count: 1 };
      },
      aggregate: async ({ where }: any) => ({
        _sum: where.status === 'SUCCEEDED' ? { debitedAmount: 0 } : { amount: 0 },
      }),
    },
    retailerEscrowFloat: { findUnique: async () => ({ id: 'float-held', currency: 'KES' }) },
    retailerEscrowFloatDeposit: { aggregate: async () => ({ _sum: { amount: 100 } }) },
  };

  const result = await finalizeSettlementPayoutReservationInTransaction(tx, settlement.id);

  assert.equal(result.finalized, true);
  assert.equal(result.status, 'SUCCEEDED');
  assert.equal(result.debitedAmount, 11);
  assert.equal(transfer.status, 'SUCCEEDED');
  assert.equal(Number(transfer.debitedAmount), 11);
  assert.equal(settlement.status, 'COMPLETED');
});

test('handlePaymentCallback transitions a settlement into pending processing using participant payout records instead of payer payload details', async () => {
  let updatedStatus: any = null;
  let updatedPayload: any = null;

  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-1',
      status: 'INITIATED',
      metadata: {
        retailerMerchantId: 'pay_merchant_456',
      },
      paymentSnapshot: null,
      processedAt: null,
      amount: 10000,
      paymentPayload: {
        merchantId: 'pay_merchant_456',
        paymentMethod: {
          type: 'MPESA',
          provider: 'Safaricom',
          payerPhoneNumber: '+254700000000',
        },
        suppliers: [{ supplierMerchantId: 'pay_supplier_789', supplierTotalAmount: 10000 }],
      },
    }),
    findIntegrationByMerchantId: async (merchantId: string) => {
      if (merchantId === 'pay_merchant_456') {
        return {
          participant: {
            payment: {
              type: 'BANK',
              provider: 'Safaricom',
              shortcode: '600000',
              accountName: 'Retailer Account',
            },
          },
        };
      }
      if (merchantId === 'pay_supplier_789') {
        return {
          participant: {
            payment: {
              type: 'MPESA',
              provider: 'Safaricom',
              phoneNumber: '254712345678',
            },
          },
        };
      }
      return null;
    },
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedStatus = status;
      updatedPayload = updates;
      return { id: 'settlement-1', status, ...updates };
    },
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  const response = await service.handlePaymentCallback({
    merchantTransactionReference: 'TXN-1001',
    status: 'SUCCESS',
    provider: 'M-PESA',
    providerReference: 'MPESA-123',
    amount: 16500,
    currency: 'KES',
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'PENDING_PROCESSING');
  assert.equal(updatedStatus, 'PENDING_PROCESSING');
  assert.equal(updatedPayload.metadata.paymentCallback.merchantTransactionReference, 'TXN-1001');
  assert.equal(response.allocationPlan.allocations[0].party, 'RETAILER');
  assert.equal(response.allocationPlan.paymentDetails.supplier.type, 'MPESA');
  assert.equal(response.allocationPlan.paymentDetails.supplier.phoneNumber, '254712345678');
  assert.equal(response.allocationPlan.paymentDetails.retailer.type, 'BANK');
  assert.equal(response.allocationPlan.paymentDetails.retailer.shortcode ?? response.allocationPlan.paymentDetails.retailer.phoneNumber, '600000');
});

test('handlePaymentCallback rejects failed customer payments before allocation', async () => {
  let updatedStatus: any = null;
  let updatedPayload: any = null;
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-payment-failed',
      status: 'INITIATED',
      metadata: { existing: true },
      amount: 10000,
      paymentPayload: { suppliers: [{ supplierMerchantId: 'supplier-1', supplierTotalAmount: 10000 }] },
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedStatus = status;
      updatedPayload = updates;
    },
  };
  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);

  const response = await service.handlePaymentCallback({
    merchantTransactionReference: 'TXN-PAYMENT-FAILED',
    status: 'FAILED',
    provider: 'M-PESA',
  } as any);

  assert.equal(response.success, false);
  assert.equal(response.status, 'FAILED');
  assert.equal(updatedStatus, 'FAILED');
  assert.equal(updatedPayload.metadata.existing, true);
  assert.equal(updatedPayload.metadata.paymentCallback.status, 'FAILED');
  assert.equal(updatedPayload.metadata.allocationPlan, undefined);
});

test('confirmSettlementPayment records a customer payment confirmation and marks the settlement as pending processing', async () => {
  let updatedStatus: any = null;
  let updatedPayload: any = null;

  const repository = {
    findSettlementById: async () => ({
      id: 'settlement-4',
      status: 'INITIATED',
      amount: 2000,
      metadata: {},
      paymentSnapshot: null,
      processedAt: null,
      paymentPayload: {
        paymentMethod: {
          type: 'MPESA',
          provider: 'Safaricom',
          payerPhoneNumber: '+254700000001',
        },
      },
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedStatus = status;
      updatedPayload = updates;
      return { id: 'settlement-4', status, ...updates };
    },
    completeTransactionsForSettlement: async () => ({ count: 0 }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  const response = await service.confirmSettlementPayment({
    settlementId: 'settlement-4',
    paymentId: 'pay-001',
    status: 'PAID',
    provider: 'MPESA',
    paidAmount: 2000,
    paidAt: '2026-07-24T10:00:00.000Z',
    providerReference: {
      checkoutRequestId: 'checkout-001',
      merchantRequestId: 'merchant-001',
      receiptNumber: 'RCPT-001',
    },
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'COMPLETED');
  assert.equal(updatedStatus, 'COMPLETED');
  assert.equal(updatedPayload.metadata.paymentConfirmation.status, 'PAID');
  assert.equal(updatedPayload.metadata.paymentConfirmation.providerReference.receiptNumber, 'RCPT-001');
  assert.equal(response.allocationPlan.allocations[0].party, 'RETAILER');
});

test('confirmSettlementPayment accepts a paid confirmation payload', async () => {
  const repository = {
    findSettlementById: async () => ({
      id: 'settlement-5',
      status: 'INITIATED',
      amount: 2000,
      metadata: {},
      paymentPayload: {
        paymentMethod: {
          type: 'MPESA',
          provider: 'Safaricom',
          payerPhoneNumber: '+254700000002',
        },
      },
    }),
    updateSettlementStatus: async () => ({ id: 'settlement-5' }),
    completeTransactionsForSettlement: async () => ({ count: 0 }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);

  const response = await service.confirmSettlementPayment({
    settlementId: 'settlement-5',
    paymentId: 'pay-002',
    status: 'PAID',
    provider: 'MPESA',
    paidAmount: 2000,
    paidAt: '2026-07-24T10:10:00.000Z',
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'COMPLETED');
});

test('payment confirmation completes settlement while carrying a supplier payout below KES 11', async () => {
  const settlement: any = {
    id: 'settlement-confirmation-held',
    status: 'INITIATED',
    amount: 6,
    currency: 'KES',
    merchantTransactionReference: 'TXN-CONFIRMATION-HELD',
    metadata: {},
    paymentPayload: {
      paymentMethod: { type: 'MPESA', provider: 'Safaricom' },
      suppliers: [{
        supplierMerchantId: 'supplier-confirmation-held',
        supplierTotalAmount: 6,
        retailerTotalAmount: 0,
      }],
    },
  };
  const repository = {
    findSettlementById: async () => settlement,
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      settlement.status = status;
      Object.assign(settlement, updates);
      return settlement;
    },
    completeTransactionsForSettlement: async () => ({ count: 1 }),
    notifyWebhookEvent: async () => {},
  };
  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).resolveRetailerMerchantId = async () => 'retailer-confirmation-held';
  (service as any).resolveB2bRecipient = async () => ({
    type: 'MPESA',
    provider: 'Safaricom',
    phoneNumber: '254700000000',
  });
  (service as any).preparePayoutBalance = async ({ amount }: { amount: number }) => ({
    deferred: true,
    amount: 0,
    balanceAmount: amount,
  });
  (service as any).dispatchB2bPayouts = async () => {
    throw new Error('A payout below KES 11 must not be dispatched');
  };

  const response = await service.confirmSettlementPayment({
    settlementId: settlement.id,
    status: 'PAID',
    provider: 'MPESA',
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'COMPLETED_WITH_DEFERRED_PAYOUTS');
  assert.equal(settlement.status, 'COMPLETED');
  assert.equal(response.allocationPlan.payoutInstructions.length, 0);
  assert.equal(response.allocationPlan.allocations[0].status, 'PENDING_BALANCE');
  assert.equal(settlement.metadata.outstandingPayoutBalances[0].amount, 6);
});

test('PaymentRecordService resolves the merchant reference from the saved callback lookup when the gateway payload is missing it', async () => {
  const originalFindFirst = prisma.mpesaTransaction.findFirst as any;
  const originalUpdate = prisma.mpesaTransaction.update as any;

  const callbackLookup = 'cb-lookup-123';
  let updatedRecord: any = null;

  (prisma.mpesaTransaction as any).findFirst = async () => ({
    id: 'txn-123',
    checkoutRequestId: 'ws_CO_123',
    merchantRequestId: 'merchant-123',
    callbackToken: callbackLookup,
    merchantTransactionReference: 'TXN-LOOKUP-REF',
    processingLogs: [],
  });

  (prisma.mpesaTransaction as any).update = async ({ where, data }: any) => {
    updatedRecord = { id: where.id, ...data };
    return updatedRecord;
  };

  try {
    const result = await paymentRecordService.upsertFromMpesaCallback({
      Body: {
        stkCallback: {
          MerchantRequestID: 'merchant-123',
          CheckoutRequestID: 'ws_CO_123',
          ResultCode: 0,
          ResultDesc: 'The service request is processed successfully.',
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: 200 },
              { Name: 'MpesaReceiptNumber', Value: 'RCPT-123' },
              { Name: 'TransactionDate', Value: 20260815154456 },
              { Name: 'PhoneNumber', Value: 254700000000 },
            ],
          },
        },
      },
    } as any, callbackLookup);

    assert.equal(result?.status, 'COMPLETED');
    assert.equal(updatedRecord.merchantTransactionReference, 'TXN-LOOKUP-REF');
    assert.equal(updatedRecord.processingLogs.at(-1), 'callback validated and transaction completed');
  } finally {
    (prisma.mpesaTransaction as any).findFirst = originalFindFirst;
    (prisma.mpesaTransaction as any).update = originalUpdate;
  }
});

test('sendB2bGatewayPayoutRequest treats Safaricom ResponseCode 1005 as a failed payout, not a dispatched payout', async () => {
  const originalInitiateB2B = b2bService.initiateB2B.bind(b2bService);
  b2bService.initiateB2B = async () => ({
    responseCode: '1005',
    responseDescription: 'The element SecurityCredential is invalid.',
    originatorConversationId: 'originator-1',
    conversationId: 'conversation-1',
    timestamp: '2026-08-16T21:08:10.320Z',
  });

  try {
    const service = new SettlementService({} as any, mockIdempotencyService, mockRetryService);
    const result = await (service as any).sendB2bGatewayPayoutRequest({
      recipientShortCode: '600000',
      amount: 1,
      accountReference: 'John Doe',
      description: 'Settlement payout for SUPPLIER',
    });

    assert.equal(result.success, false);
    assert.equal(result.responseCode, '1005');
    assert.equal(result.responseDescription, 'The element SecurityCredential is invalid.');
  } finally {
    b2bService.initiateB2B = originalInitiateB2B;
  }
});

test('dispatchB2bPayouts accepts a settled processing-state settlement without a second callback record', async () => {
  let updatedStatus: any = null;
  let updatedPayload: any = null;

  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-10',
      status: 'PROCESSING',
      merchantTransactionReference: 'TXN-DISPATCH-1',
      reference: 'REF-10',
      currency: 'KES',
      metadata: {
        paymentCallback: { status: 'SUCCESS', merchantTransactionReference: 'TXN-DISPATCH-1' },
        splitRecords: [{ totalAmount: 2000, merchantTransactionReference: 'TXN-DISPATCH-1', status: 'SUCCESS' }],
      },
      paymentSnapshot: { type: 'BANK', shortcode: '12345', accountNumber: '0020186595955', accountName: 'ACCT NAME' },
      amount: 2000,
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedStatus = status;
      updatedPayload = updates;
      return { id: 'settlement-10', status, ...updates };
    },
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).sendB2bGatewayPayoutRequest = async () => ({ success: true, statusCode: 200, response: { gatewayId: 'gw-1' } });

  const response = await service.dispatchB2bPayouts({
    merchantTransactionReference: 'TXN-DISPATCH-1',
    party: 'SUPPLIER',
    supplierMerchantId: 'SUP-1001',
    amount: 1000,
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'SUBMITTED');
  assert.equal(updatedStatus, 'PROCESSING');
  assert.equal(updatedPayload.metadata.payoutDispatches.length, 1);
});

test('dispatchB2bPayouts records a dispatch and updates settlement metadata', async () => {
  let updatedStatus: any = null;
  let updatedPayload: any = null;

  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-10',
      merchantTransactionReference: 'TXN-DISPATCH-1',
      reference: 'REF-10',
      currency: 'KES',
      metadata: {
        paymentCallback: { status: 'SUCCESS', merchantTransactionReference: 'TXN-DISPATCH-1' },
      },
      paymentSnapshot: { type: 'BANK', shortcode: '12345', accountNumber: '0020186595955', accountName: 'ACCT NAME' },
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedStatus = status;
      updatedPayload = updates;
      return { id: 'settlement-10', status, ...updates };
    },
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  // stub external gateway call to avoid network in unit test
  (service as any).sendB2bGatewayPayoutRequest = async () => ({ success: true, statusCode: 200, response: { gatewayId: 'gw-1' } });

  const response = await service.dispatchB2bPayouts({
    merchantTransactionReference: 'TXN-DISPATCH-1',
    party: 'SUPPLIER',
    supplierMerchantId: 'SUP-1001',
    amount: 1000,
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'SUBMITTED');
  assert.equal(updatedStatus, 'PROCESSING');
  assert.equal(updatedPayload.metadata.payoutDispatches.length, 1);
});

test('dispatchB2bPayouts validates payment confirmation against the parent settlement when the lookup resolves a child settlement', async () => {
  let updatedStatus: any = null;

  const repository = {
    findSettlementByReference: async () => ({
      id: 'child-settlement-1',
      status: 'INITIATED',
      merchantTransactionReference: 'MTXN-20260816220335-84A618453622-pay_d68f568ddc7d7b2a',
      reference: 'REF-CHILD-1',
      currency: 'KES',
      businessId: 'retailer-1',
      metadata: {
        parentSettlementId: 'parent-settlement-1',
        supplierMerchantId: 'pay_d68f568ddc7d7b2a',
      },
      paymentSnapshot: { type: 'BANK', shortcode: '12345', accountName: 'ACCT NAME' },
      paymentPayload: {
        merchants: [{ supplierMerchantId: 'pay_d68f568ddc7d7b2a' }],
      },
    }),
    findSettlementById: async (id: string) => {
      if (id !== 'parent-settlement-1') return null;
      return {
        id: 'parent-settlement-1',
        status: 'PENDING_PROCESSING',
        merchantTransactionReference: 'MTXN-20260816220335-84A618453622',
        reference: 'REF-PARENT-1',
        currency: 'KES',
        metadata: {
          paymentCallback: { status: 'SUCCESS', merchantTransactionReference: 'MTXN-20260816220335-84A618453622' },
          supplierMerchantId: 'pay_d68f568ddc7d7b2a',
        },
        paymentSnapshot: { type: 'BANK', shortcode: '12345', accountNumber: '0020186595955', accountName: 'ACCT NAME' },
      };
    },
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedStatus = status;
      return { id: 'child-settlement-1', status, ...updates };
    },
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).sendB2bGatewayPayoutRequest = async () => ({ success: true, statusCode: 200, response: { gatewayId: 'gw-3' } });

  const response = await service.dispatchB2bPayouts({
    merchantTransactionReference: 'MTXN-20260816220335-84A618453622-pay_d68f568ddc7d7b2a',
    party: 'SUPPLIER',
    supplierMerchantId: 'pay_d68f568ddc7d7b2a',
    amount: 1000,
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'SUBMITTED');
  assert.equal(updatedStatus, 'PROCESSING');
});

test('splitAndAllocateFunds returns failed status when both payout dispatches error', async () => {
  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-fail-1',
      status: 'INITIATED',
      amount: 2000,
      currency: 'KES',
      businessId: 'retailer-1',
      reference: 'REF-FAIL-1',
      merchantTransactionReference: 'TXN-FAIL-1',
      metadata: {},
      paymentPayload: {
        merchantTransactionReference: 'TXN-FAIL-1',
        paymentMethod: { type: 'MPESA', provider: 'Safaricom', payerPhoneNumber: '+254700000099' },
        suppliers: [{ supplierMerchantId: 'SUP-9001', supplierTotalAmount: 1000, retailerTotalAmount: 1000, platformFee: 0 }],
      },
    }),
    updateSettlementStatus: async () => ({ id: 'settlement-fail-1' }),
    completeTransactionsForSettlement: async () => ({ count: 0 }),
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = { retailerEscrowTransfer: { findUnique: async () => null } };
  (service as any).resolveRetailerMerchantId = async () => 'retailer-1';
  (service as any).dispatchB2bPayouts = async () => {
    throw new Error('B2B gateway unavailable');
  };

  const response = await service.splitAndAllocateFunds({
    merchantTransactionReference: 'TXN-FAIL-1',
    mpesaReceipt: 'RCP-FAIL-1',
    mpesaCheckoutRequestId: 'checkout-fail-1',
    mpesaMerchantRequestId: 'merchant-fail-1',
    resultCode: 0,
    resultDesc: 'The service request is processed successfully.',
  } as any);

  assert.equal(response.success, false);
  assert.equal(response.status, 'FAILED');
  assert.equal(response.errors.length, 2);
});

test('dispatchB2bPayouts falls back to supplier merchant ID from payment payload metadata', async () => {
  let updatedPayload: any = null;

  const repository = {
    findSettlementByReference: async () => ({
      id: 'settlement-12',
      merchantTransactionReference: 'TXN-DISPATCH-2',
      reference: 'REF-12',
      currency: 'KES',
      metadata: {
        paymentCallback: { status: 'SUCCESS', merchantTransactionReference: 'TXN-DISPATCH-2' },
      },
      paymentSnapshot: { type: 'BANK', shortcode: '12345', accountNumber: '0020186595955', accountName: 'ACCT NAME' },
      paymentPayload: {
        suppliers: [{ supplierMerchantId: 'SUP-2001' }],
      },
    }),
    updateSettlementStatus: async (_id: string, status: string, updates: any) => {
      updatedPayload = updates;
      return { id: 'settlement-12', status, ...updates };
    },
  };

  const service = new SettlementService(repository as any, mockIdempotencyService, mockRetryService);
  (service as any).sendB2bGatewayPayoutRequest = async () => ({ success: true, statusCode: 200, response: { gatewayId: 'gw-2' } });

  await service.dispatchB2bPayouts({
    merchantTransactionReference: 'TXN-DISPATCH-2',
    party: 'SUPPLIER',
    amount: 1000,
  } as any);

  assert.equal(updatedPayload.metadata.payoutDispatches[0].requestPayload.metadata.supplierMerchantId, 'SUP-2001');
});

test('handleB2bPayoutCallback updates allocation status and records callback', async () => {
  const attempt: any = {
    id: 'attempt-callback-1',
    settlementId: 'settlement-11',
    payoutReference: 'payout-abc',
    callbackIdentifier: 'callback-id-1',
    party: 'SUPPLIER',
    recipientMerchantId: 'supplier-1',
    amount: 18000,
    status: 'SUBMITTED',
    metadata: {},
  };
  const settlement: any = {
    id: 'settlement-11',
    status: 'PROCESSING',
    merchantTransactionReference: 'TXN-CALLBACK-1',
    reference: 'REF-11',
    metadata: {
      splitRecords: [{ expectedPayoutCount: 1 }],
      allocationPlan: {
        allocations: [
          { party: 'SUPPLIER', supplierMerchantId: 'supplier-1', amount: 18000, destination: 'B2B payout', status: 'PENDING' },
        ],
      },
    },
  };
  const tx: any = {
    b2BPayoutAttempt: {
      findUnique: async () => attempt,
      updateMany: async ({ where, data }: any) => {
        if (attempt.id !== where.id || attempt.status !== where.status) return { count: 0 };
        Object.assign(attempt, data);
        return { count: 1 };
      },
      findMany: async () => [{ status: attempt.status }],
    },
    settlement: {
      findUnique: async () => settlement,
      update: async ({ data }: any) => {
        Object.assign(settlement, data);
        return settlement;
      },
    },
  };
  const repository = {
    findSettlementByReference: async () => settlement,
  };

  const service = new SettlementService(repository as any, {
    ...mockIdempotencyService,
    getPayoutAttemptByReference: async () => attempt,
  } as any, mockRetryService);
  (service as any).prisma = { $transaction: async (operation: (client: any) => Promise<any>) => operation(tx) };
  const response = await service.handleB2bPayoutCallback({
    merchantTransactionReference: 'TXN-CALLBACK-1',
    reference: 'payout-abc',
    ResultCode: 0,
    ResultDesc: 'Success',
  } as any);

  assert.equal(response.success, true);
  assert.equal(response.status, 'SUCCESSFUL');
  assert.equal(settlement.status, 'COMPLETED');
  assert.equal(settlement.metadata.allocationPlan.allocations[0].status, 'SUCCESSFUL');
  assert.equal(settlement.metadata.payoutCallbacks.length, 1);
});

test('successful payout callback clears the reserved recipient balance', async () => {
  const attempt: any = {
    id: 'attempt-balance-1',
    settlementId: 'settlement-balance-1',
    payoutReference: 'payout-balance-1',
    party: 'RETAILER',
    recipientMerchantId: 'retailer-balance-1',
    amount: 11,
    status: 'SUBMITTED',
    metadata: { payoutBalanceBatchId: 'payout-balance-batch-1' },
  };
  const balance: any = { id: 'payout-balance-1', balance: 11, reservedAmount: 11 };
  const batch: any = { id: 'payout-balance-batch-1', balanceId: balance.id, amount: 11, status: 'RESERVED' };
  const settlement: any = {
    id: 'settlement-balance-1',
    status: 'PROCESSING',
    metadata: { splitRecords: [{ expectedPayoutCount: 1 }] },
  };
  const tx: any = {
    b2BPayoutAttempt: {
      findUnique: async () => attempt,
      updateMany: async ({ where, data }: any) => {
        if (attempt.status !== where.status) return { count: 0 };
        Object.assign(attempt, data);
        return { count: 1 };
      },
      findMany: async () => [{ status: attempt.status }],
    },
    settlementPayoutBalanceBatch: {
      findUnique: async () => batch,
      update: async ({ data }: any) => {
        Object.assign(batch, data);
        return batch;
      },
    },
    settlementPayoutBalance: {
      update: async ({ data }: any) => {
        balance.balance -= data.balance.decrement;
        balance.reservedAmount -= data.reservedAmount.decrement;
        return balance;
      },
    },
    settlement: {
      findUnique: async () => settlement,
      update: async ({ data }: any) => {
        Object.assign(settlement, data);
        return settlement;
      },
    },
  };
  const service = new SettlementService({} as any, {
    ...mockIdempotencyService,
    getPayoutAttemptByReference: async () => attempt,
  } as any, mockRetryService);
  (service as any).prisma = { $transaction: (operation: (client: any) => Promise<any>) => operation(tx) };

  const result = await service.handleB2bPayoutCallback({ reference: attempt.payoutReference, ResultCode: 0 });

  assert.equal(result.status, 'SUCCESSFUL');
  assert.equal(balance.balance, 0);
  assert.equal(balance.reservedAmount, 0);
  assert.equal(batch.status, 'PAID');
});

test('KES carry-forward uses separate balances for each payout recipient', async () => {
  const balances: any[] = [];
  const accruals: any[] = [];
  const tx = {
    $queryRaw: async () => [],
    settlementPayoutBalance: {
      upsert: async ({ where, create }: any) => {
        const key = where.recipientMerchantId_party_currency;
        let balance = balances.find((entry) => (
          entry.recipientMerchantId === key.recipientMerchantId
          && entry.party === key.party
          && entry.currency === key.currency
        ));
        if (!balance) {
          balance = { id: `balance-${balances.length + 1}`, ...create, balance: 0, reservedAmount: 0 };
          balances.push(balance);
        }
        return balance;
      },
      update: async ({ where, data }: any) => {
        const balance = balances.find((entry) => entry.id === where.id);
        if (data.balance?.increment !== undefined) balance.balance += data.balance.increment;
        if (data.reservedAmount?.increment !== undefined) balance.reservedAmount += data.reservedAmount.increment;
        return balance;
      },
      findUniqueOrThrow: async ({ where }: any) => balances.find((entry) => entry.id === where.id),
    },
    settlementPayoutBalanceAccrual: {
      createMany: async ({ data }: any) => {
        const duplicate = accruals.some((entry) => entry.settlementId === data[0].settlementId);
        if (duplicate) return { count: 0 };
        accruals.push(data[0]);
        return { count: 1 };
      },
    },
    settlementPayoutBalanceBatch: {
      findUnique: async () => null,
      create: async () => {
        throw new Error('No payout batch should be created below KES 11');
      },
    },
  };
  const service = new SettlementService({} as any, mockIdempotencyService, mockRetryService);
  (service as any).prisma = { $transaction: (operation: (client: any) => Promise<any>) => operation(tx) };
  const prepare = actualPreparePayoutBalance.bind(service);

  await prepare({
    settlementId: 'settlement-supplier-small',
    party: 'SUPPLIER',
    recipientMerchantId: 'supplier-1',
    currency: 'KES',
    amount: 6,
  });
  await prepare({
    settlementId: 'settlement-retailer-small',
    party: 'RETAILER',
    recipientMerchantId: 'retailer-1',
    currency: 'KES',
    amount: 6,
  });

  assert.equal(balances.length, 2);
  assert.equal(balances.find((balance) => balance.party === 'SUPPLIER').balance, 6);
  assert.equal(balances.find((balance) => balance.party === 'RETAILER').balance, 6);
});
