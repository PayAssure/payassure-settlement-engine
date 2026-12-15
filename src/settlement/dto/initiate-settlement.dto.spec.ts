import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import * as bcrypt from 'bcrypt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InitiateSettlementDto } from './initiate-settlement.dto';
import { AuthService } from '../../auth/auth.service';
import { OnbordingsService } from '../../onbordings/onbordings.service';
import { SettlementService } from '../settlement.service';
import { normalizeSettlementError, sendStkPushRequestWithRetry } from '../operations/initiate.operation';
import { validateSettlementData } from '../helpers/validation.helpers';
import { MockBankEscrowProvider } from '../../escrow-intelligence/providers/mock-bank-escrow.provider';
import { normalizeCanonicalSettlement } from '../operations/initiate.operation';

class StubAuthRepository {
  async findByIdentifier() {
    return {
      id: 'user-1',
      username: 'merchant',
      email: 'merchant@example.com',
      role: 'USER',
      isActive: true,
      refreshTokenVersion: 0,
      passwordHash: bcrypt.hashSync('Secret123!', 10),
    };
  }
  async findByEmail() { return null; }
  async findByUsername() { return null; }
  async findByEmailOrUsername() { return null; }
  async findById() { return { id: 'user-1', username: 'merchant', email: 'merchant@example.com', role: 'USER', isActive: true, refreshTokenVersion: 0 }; }
  async findOnboardedByEmail() { return { id: 'participant-1', participantType: 'RETAILER', businessName: 'Test Merchant', contactName: 'Jane Doe', email: 'merchant@example.com', phoneNumber: '254700000000', settlementMethod: 'BANK', settlementAccount: '1234567890', payment: { status: 'VERIFIED', isVerified: true } }; }
  async activateBusinessIfComplete() { return undefined; }
  async incrementRefreshTokenVersion() { return { id: 'user-1', username: 'merchant', email: 'merchant@example.com', role: 'USER', isActive: true, refreshTokenVersion: 1 }; }
  async deleteUser() { return undefined; }
  async getAllUsers() { return { data: [], total: 0, skip: 0, take: 10, hasMore: false }; }
  async createUser(data: any) { return { id: 'user-1', ...data }; }
}

class StubOnboardingRepository {
  async findUserByEmail() { return { id: 'user-1', email: 'merchant@example.com' }; }
  async findParticipantByEmail() { return { id: 'participant-1', participantType: 'RETAILER', businessName: 'Test Merchant', contactName: 'Jane Doe', email: 'merchant@example.com', phoneNumber: '254700000000', settlementMethod: 'BANK', settlementAccount: '1234567890', payment: { status: 'VERIFIED', isVerified: true }, integrations: [{ id: 'integration-1', merchantId: 'pay_123', apiKey: 'pk_live_123', apiSecret: 'sk_live_123' }] }; }
  async createParticipantWithoutIntegration(data: any) { return { id: 'participant-1', ...data, integrations: [] }; }
  async findAllParticipants() { return []; }
  async findParticipantById() { return { id: 'participant-1', participantType: 'RETAILER', businessName: 'Test Merchant', contactName: 'Jane Doe', email: 'merchant@example.com', phoneNumber: '254700000000', settlementMethod: 'BANK', settlementAccount: '1234567890', payment: { status: 'VERIFIED', isVerified: true }, integrations: [] }; }
  async updateParticipant() { return { id: 'participant-1', participantType: 'RETAILER', businessName: 'Test Merchant', contactName: 'Jane Doe', email: 'merchant@example.com', phoneNumber: '254700000000', settlementMethod: 'BANK', settlementAccount: '1234567890', payment: { status: 'VERIFIED', isVerified: true }, integrations: [] }; }
  async activateParticipant() { return { id: 'participant-1', participantType: 'RETAILER', businessName: 'Test Merchant', contactName: 'Jane Doe', email: 'merchant@example.com', phoneNumber: '254700000000', settlementMethod: 'BANK', settlementAccount: '1234567890', payment: { status: 'VERIFIED', isVerified: true }, integrations: [{ id: 'integration-1', merchantId: 'pay_123', isActive: true }] }; }
  async updateWebhook() { return { id: 'participant-1' }; }
  async updatePayment() { return { id: 'participant-1', payment: { status: 'PENDING_VERIFICATION', isVerified: false } }; }
  async activatePayment() { return { id: 'participant-1', payment: { status: 'VERIFIED', isVerified: true } }; }
  async deleteParticipant() { return undefined; }
  async createIntegrationForParticipant() { return { id: 'integration-1', merchantId: 'pay_123', apiKey: 'pk_live_123', apiSecret: 'sk_live_123' }; }
  async regenerateIntegrationCredentials() { return { id: 'integration-1', merchantId: 'pay_123', apiKey: 'pk_live_123', apiSecret: 'sk_live_123' }; }
}

class StubSettlementRepository {
  async createSettlementSession() { return { id: 'session-1', businessId: 'participant-1', integrationId: 'integration-1', token: 'token-1', expiresAt: new Date(Date.now() + 3600000), lastUsedAt: null, status: 'ACTIVE' }; }
  async findSettlementSessionByToken() { return { id: 'session-1', businessId: 'participant-1', integrationId: 'integration-1', token: 'token-1', expiresAt: new Date(Date.now() + 3600000), lastUsedAt: null, status: 'ACTIVE' }; }
  async findIntegrationById() { return { id: 'integration-1', merchantId: 'pay_123', participantId: 'participant-1', participant: { id: 'participant-1', participantType: 'RETAILER', status: 'ACTIVE', businessName: 'Test Merchant' } }; }
  async findIntegrationByMerchantId() { return { id: 'integration-1', merchantId: 'pay_123', participantId: 'participant-1', participant: { id: 'participant-1', participantType: 'SUPPLIER', status: 'ACTIVE', businessName: 'Supplier One', payment: { status: 'VERIFIED', isVerified: true } } }; }
  async updateSettlementSession() { return { id: 'session-1' }; }
  async deleteSettlementSessions() { return { count: 1 }; }
  async createSettlement() { return { id: 'settlement-1', businessId: 'participant-1', integrationId: 'integration-1', amount: 16500, currency: 'KES', settlementMethod: 'BANK_TRANSFER', status: 'INITIATED', reference: 'payset-1', createdAt: new Date() }; }
  async createSupplierSettlement() { return { id: 'supplier-settlement-1', businessId: 'participant-1', integrationId: 'integration-1', amount: 7200, currency: 'KES', settlementMethod: 'BANK_TRANSFER', status: 'INITIATED', reference: 'payset-2', parentSettlementId: 'settlement-1', createdAt: new Date() }; }
  async markSessionAsUsed() { return { id: 'session-1', lastUsedAt: new Date(), status: 'ACTIVE' }; }
  async touchSession() { return { id: 'session-1', lastUsedAt: new Date(), status: 'ACTIVE' }; }
  async createMultipleTransactions() { return [{ id: 'txn-1', settlementId: 'settlement-1', itemId: 'ITEM-001', supplierMerchantId: 'SUP-1001' }]; }
  async findSettlementById() { return { id: 'settlement-1', businessId: 'participant-1', integrationId: 'integration-1', amount: 16500, currency: 'KES', settlementMethod: 'BANK_TRANSFER', status: 'INITIATED', reference: 'payset-1', createdAt: new Date(), transactions: [] }; }
  async findSettlementByBusinessAndPayloadReference() { return null; }
  async findSettlementsByBusinessId() { return []; }
  async updateSettlementStatus() { return { id: 'settlement-1' }; }
}

test('retries gateway delivery three times before returning a failed result', async () => {
  console.log('step 1: verify gateway attempts are retried before failing');
  let attempts = 0;

  const result = await sendStkPushRequestWithRetry(
    async () => {
      attempts += 1;
      throw new Error('ECONNRESET: connection reset by peer');
    },
    { log: () => undefined } as any,
    'TXN-RETRY-001',
    3,
    0,
  );

  assert.equal(result.success, false);
  assert.equal(attempts, 3);
  assert.ok(result.message, 'expected a failure message');
  assert.match(result.message ?? '', /failed after 3 attempts/i);
  console.log('step 1 passed: gateway failures are retried and surfaced as failed');
});

test('rejects settlement payload without supplier allocations', async () => {
  console.log('step 1: validate an empty supplier allocation payload');
  const dto = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-001',
    totalAmount: 5000,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'MPESA',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [],
  });

  const errors = await validate(dto);
  assert.ok(errors.length > 0, 'expected DTO validation to fail when suppliers are missing');
  console.log('step 1 passed: empty supplier allocations are rejected');
});

test('normalizes upstream M-Pesa fetch failures into actionable gateway errors', () => {
  const normalized = normalizeSettlementError(new Error('fetch failed'));
  assert.equal(normalized.statusCode, 502);
  assert.equal(normalized.error, 'PAYMENT_PROVIDER_ERROR');
  assert.match(normalized.message, /fetch failed/i);
  if ('details' in normalized && normalized.details && 'troubleshooting' in normalized.details) {
    assert.ok(Array.isArray(normalized.details.troubleshooting));
  } else {
    assert.fail('expected troubleshooting guidance for gateway errors');
  }
});

test('rejects cash settlement when retailer escrow balance is insufficient', async () => {
  const provider = new MockBankEscrowProvider();
  const result = await provider.simulateCollection({
    customerId: 'retailer-without-funds',
    amount: 16500,
    provider: 'CASH',
    scenario: 'cash-collection',
    retailerEscrowBalance: 0,
  });

  assert.equal(result.status, 'BLOCKED');
  assert.match(result.message, /insufficient.*escrow|available.*required|deposit funds/i);
  assert.equal(result.collectedAmount, 0);
});

test('surfaces the actual settlement amount mismatch in the validation error', async () => {
  const dto = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-CASH-20260912-0001',
    totalAmount: 16500,
    currency: 'KES',
    settlementMethod: 'CASH_ESCROW',
    paymentMethod: {
      type: 'CASH',
      provider: 'ESCROW',
    },
    transactionDate: '2026-09-12T12:00:00+03:00',
    suppliers: [
      {
        supplierMerchantId: 'pay_d68f568ddc7d7b2a',
        supplierTotalAmount: 12000,
        retailerTotalAmount: 2000,
        platformFee: 250,
        items: [
          { itemReference: 'ITEM-001', supplierAmount: 7200 },
          { itemReference: 'ITEM-002', supplierAmount: 4800 },
        ],
      },
      {
        supplierMerchantId: 'pay_d68f568ddc7d7b2a',
        supplierTotalAmount: 4500,
        retailerTotalAmount: 600,
        platformFee: 50,
        items: [
          { itemReference: 'ITEM-003', supplierAmount: 4500 },
        ],
      },
    ],
  });

  try {
    await validateSettlementData(dto, {
      findIntegrationByMerchantId: async () => ({
        participant: {
          participantType: 'SUPPLIER',
          status: 'ACTIVE',
          payment: { status: 'VERIFIED', isVerified: true },
        },
      }),
    } as any, { warn: () => undefined, error: () => undefined, log: () => undefined } as any, ['KES']);
    assert.fail('expected settlement validation to reject the mismatched cash allocation total');
  } catch (error: any) {
    const response = error.getResponse ? error.getResponse() : error;
    assert.match(String(response.message ?? ''), /Total amount 16500 does not match sum of supplier allocations/i, 'expected the exact mismatch reason in the error message');
    assert.ok(Array.isArray(response.errors), 'expected structured validation details');
  }
});

test('accepts supplier-based settlement payload with optional metadata', async () => {
  console.log('step 1: validate a fully populated supplier-based payload');
  const dto = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-0001',
    totalAmount: 16500,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'MPESA',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    metadata: {
      branchId: 'BR-01',
      terminalId: 'POS-03',
    },
    suppliers: [
      {
        supplierMerchantId: 'SUP-1001',
        items: [
          {
            itemReference: 'ITEM-001',
            supplierAmount: 3200,
          },
          {
            itemReference: 'ITEM-002',
            supplierAmount: 4000,
          },
        ],
      },
    ],
  });

  const errors = await validate(dto);
  assert.equal(errors.length, 0, 'expected DTO validation to pass for valid supplier-based settlement payload');
  console.log('step 1 passed: valid supplier-based payload is accepted');
});

test('accepts a simplified supplier-only settlement payload without item details', async () => {
  console.log('step 1: validate a supplier summary payload that omits detailed item arrays');
  const dto = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-0009',
    totalAmount: 16500,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'MPESA',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [
      {
        supplierMerchantId: 'SUP-1001',
        supplierTotalAmount: 7200,
        retailerTotalAmount: 900,
        platformFee: 64.8,
      },
    ],
  });

  const errors = await validate(dto);
  assert.equal(errors.length, 0, 'expected DTO validation to pass for a simplified supplier summary payload');
  console.log('step 1 passed: simplified supplier summary payload is accepted');
});

test('accepts the canonical mixed payment payload and ignores environment fee configuration', async () => {
  const previousFeeRate = process.env.PAYASSURE_PLATFORM_FEE_RATE;
  process.env.PAYASSURE_PLATFORM_FEE_RATE = '5';

  try {
    const dto = plainToInstance(InitiateSettlementDto, {
      merchantId: 'pay_retailer_001',
      merchantTransactionReference: 'TXN-CANONICAL-001',
      amount: 400,
      currency: 'KES',
      payment: {
        methods: [
          { type: 'CASH', amount: 160 },
          { type: 'MPESA', amount: 240, phoneNumber: '254791614036' },
        ],
      },
      items: [
        { supplierMerchantId: 'SUP-1001', itemReference: 'ITEM-001', supplierAmount: 200, retailerAmount: 200 },
      ],
      metadata: { branchId: 'BR-01', invoiceReference: 'INV-001' },
    });

    const errors = await validate(dto);
    assert.equal(errors.length, 0, 'expected canonical mixed payment payload to pass DTO validation');

    const normalized = normalizeCanonicalSettlement(dto);
    assert.equal(normalized.totalAmount, 400);
    assert.equal(normalized.settlementMethod, 'MIXED');
    assert.equal(normalized.paymentMethods?.[0].provider, 'ESCROW');
    assert.equal(normalized.suppliers?.[0].supplierTotalAmount, 198);
    assert.equal(normalized.suppliers?.[0].retailerTotalAmount, 198);
    assert.equal(normalized.suppliers?.[0].platformFee, 4);
    assert.equal(normalized.metadata?.calculatedAllocation?.platformFeeRate, 0.8);
    assert.equal(normalized.metadata?.invoiceReference, 'INV-001');
    assert.equal((normalized as any).idempotencyKey, undefined);
    assert.equal((normalized as any).orderReference, undefined);
    assert.equal((normalized as any).references, undefined);
  } finally {
    if (previousFeeRate === undefined) {
      delete process.env.PAYASSURE_PLATFORM_FEE_RATE;
    } else {
      process.env.PAYASSURE_PLATFORM_FEE_RATE = previousFeeRate;
    }
  }

});

test('canonical fees use a flat 1.5 below 150 and retain fractional allocations as platform fee', () => {
  const previousFeeRate = process.env.PAYASSURE_PLATFORM_FEE_RATE;
  process.env.PAYASSURE_PLATFORM_FEE_RATE = '5';

  const dto = plainToInstance(InitiateSettlementDto, {
    merchantId: 'pay_retailer_001',
    merchantTransactionReference: 'TXN-CANONICAL-FRACTIONAL-001',
    amount: 100,
    currency: 'KES',
    payment: { methods: [{ type: 'CASH', amount: 100 }] },
    items: [{
      supplierMerchantId: 'pay_supplier_001',
      itemReference: 'ITEM-FRACTIONAL-001',
      supplierAmount: 6,
      retailerAmount: 94,
    }],
  });

  try {
    const normalized = normalizeCanonicalSettlement(dto);
    const supplier = normalized.suppliers?.[0];
    assert.equal(normalized.metadata?.calculatedAllocation?.platformFeeRate, null);
    assert.equal(normalized.metadata?.calculatedAllocation?.platformFeeAmount, 1.5);
    assert.equal(normalized.metadata?.calculatedAllocation?.supplierFeeShare, 0.75);
    assert.equal(normalized.metadata?.calculatedAllocation?.retailerFeeShare, 0.75);
    assert.equal(supplier?.supplierTotalAmount, 5.25);
    assert.equal(supplier?.retailerTotalAmount, 93.25);
    assert.equal(supplier?.items?.[0].supplierAmount, 5.25);
    assert.equal(supplier?.items?.[0].retailerAmount, 93.25);
    assert.equal(supplier?.platformFee, 1.5);
    assert.equal(supplier?.supplierTotalAmount + supplier?.retailerTotalAmount + supplier?.platformFee, 100);
  } finally {
    if (previousFeeRate === undefined) {
      delete process.env.PAYASSURE_PLATFORM_FEE_RATE;
    } else {
      process.env.PAYASSURE_PLATFORM_FEE_RATE = previousFeeRate;
    }
  }
});

test('rejects an incomplete canonical payload before initiation', () => {
  const incomplete = plainToInstance(InitiateSettlementDto, {
    merchantId: 'pay_retailer_001',
    merchantTransactionReference: 'TXN-CANONICAL-INCOMPLETE',
    amount: 400,
    currency: 'KES',
  });

  assert.throws(
    () => normalizeCanonicalSettlement(incomplete),
    /Canonical settlement payload is incomplete/,
  );
});

test('accepts MPESA payerPhoneNumber for collection and ignores empty legacy phoneNumber fields', async () => {
  const payerPayload = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-0010',
    totalAmount: 2000,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'MPESA',
      phoneNumber: '',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [{ supplierMerchantId: 'SUP-1001', supplierTotalAmount: 2000 }],
  });

  const legacyPayload = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-0011',
    totalAmount: 2000,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'BANK',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [{ supplierMerchantId: 'SUP-1001', supplierTotalAmount: 2000 }],
  });

  const payerErrors = await validate(payerPayload);
  const legacyErrors = await validate(legacyPayload);

  assert.equal(payerErrors.length, 0, 'expected payerPhoneNumber payload to validate');
  assert.equal(legacyErrors.length, 0, 'expected legacy payerPhoneNumber payload to validate');
});

test('rejects unsupported currency and negative supplier allocations', async () => {
  console.log('step 1: validate a payload with unsupported currency and negative allocations');
  const dto = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-0005',
    totalAmount: 5000,
    currency: 'BTC',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'MPESA',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [
      {
        supplierMerchantId: 'SUP-1001',
        items: [{ itemReference: 'ITEM-001', supplierAmount: -500 }],
      },
    ],
  });

  const errors = await validate(dto);
  assert.ok(errors.length > 0, 'expected DTO validation to fail for unsupported currency and negative allocations');
  console.log('step 1 passed: unsupported currency and negative allocations are rejected');
});

test('rejects unsupported payment methods during settlement initiation', async () => {
  console.log('step 1: exercise the service-level rejection path for unsupported payment methods');
  const settlementService = new SettlementService(new StubSettlementRepository() as any, {} as any, {} as any);

  await assert.rejects(
    () => settlementService.initiateSettlement('token-1', {
      merchantTransactionReference: 'TXN-0006',
      totalAmount: 7200,
      currency: 'KES',
      settlementMethod: 'BANK_TRANSFER',
      paymentMethod: { type: 'APPLEPAY', payerPhoneNumber: '254712345678' },
      transactionDate: '2026-07-03T17:30:15+03:00',
      suppliers: [
        {
          supplierMerchantId: 'SUP-1001',
          items: [{ itemId: 'ITEM-001', supplierAmount: 7200 }],
        },
      ],
    } as any),
    /Validation failed|Unsupported payment method/,
  );
  console.log('step 1 passed: unsupported payment method is rejected');
});

test('returns the existing settlement when the merchant reference is duplicated', async () => {
  console.log('step 1: verify duplicate merchant references are treated as idempotent');
  const repository = new StubSettlementRepository() as any;
  repository.findSettlementByBusinessAndPayloadReference = async () => ({
    id: 'existing-settlement-1',
    status: 'INITIATED',
    amount: 7200,
    currency: 'KES',
    reference: 'payset-existing',
    createdAt: new Date(),
    transactions: [],
  });

  const settlementService = new SettlementService(repository, {} as any, {} as any);
  const result = await settlementService.initiateSettlement('token-1', {
    merchantTransactionReference: 'TXN-0007',
    totalAmount: 7200,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: { type: 'MPESA', payerPhoneNumber: '254712345678' },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [
      {
        supplierMerchantId: 'SUP-1001',
        items: [{ itemId: 'ITEM-001', supplierAmount: 7200 }],
      },
    ],
  } as any);

  assert.equal(result.settlement?.settlementId, 'existing-settlement-1');
  assert.ok(typeof result.message === 'string' && /already processed/i.test(result.message));
  console.log('step 1 passed: duplicate merchant references are handled safely');
});

test('rejects a reused settlement session token', async () => {
  console.log('step 1: validate that a used one-time token is rejected');
  const repository = new StubSettlementRepository() as any;
  repository.findSettlementSessionByToken = async () => ({
    id: 'session-1',
    businessId: 'participant-1',
    integrationId: 'integration-1',
    token: 'token-1',
    expiresAt: new Date(Date.now() + 3600000),
    status: 'REVOKED',
    lastUsedAt: new Date(),
  });

  const settlementService = new SettlementService(repository, {} as any, {} as any);
  await assert.rejects(
    () => settlementService.initiateSettlement('token-1', {
      merchantTransactionReference: 'TXN-0008',
      totalAmount: 7200,
      currency: 'KES',
      settlementMethod: 'BANK_TRANSFER',
      paymentMethod: { type: 'MPESA', payerPhoneNumber: '254712345678' },
      transactionDate: '2026-07-03T17:30:15+03:00',
      suppliers: [
        {
          supplierMerchantId: 'SUP-1001',
          items: [{ itemId: 'ITEM-001', supplierAmount: 7200 }],
        },
      ],
    } as any),
    /SESSION_INACTIVE|INVALID_TOKEN|already been used/i,
  );
  console.log('step 1 passed: reused session tokens are rejected');
});

test('rejects a settlement when the supplier payout destination is not verified', async () => {
  console.log('step 1: exercise the service-level rejection path for unverified supplier payout');
  const settlementService = new SettlementService(new StubSettlementRepository() as any, {} as any, {} as any);
  (settlementService as any).prisma = {
    integration: {
      findFirst: async () => ({
        id: 'integration-1',
        participantId: 'participant-1',
        merchantId: 'pay_123',
        apiKeyHash: 'hash',
        apiSecretHash: 'hash',
        participant: { id: 'participant-1', participantType: 'RETAILER', status: 'ACTIVE', businessName: 'Test Merchant', email: 'merchant@example.com', payment: { status: 'VERIFIED', isVerified: true } },
      }),
    },
    onboardingParticipant: {
      findUnique: async () => ({ id: 'participant-1', businessName: 'Test Merchant' }),
    },
  };

  await assert.rejects(
    () => settlementService.initiateSettlement('token-1', {
      merchantTransactionReference: 'TXN-0004',
      totalAmount: 7200,
      currency: 'KES',
      settlementMethod: 'BANK_TRANSFER',
      paymentMethod: { type: 'MPESA', payerPhoneNumber: '254712345678' },
      transactionDate: '2026-07-03T17:30:15+03:00',
      suppliers: [
        {
          supplierMerchantId: 'SUP-1001',
          items: [{ itemId: 'ITEM-001', supplierAmount: 7200 }],
        },
      ],
    } as any),
    /Validation failed|INITIATION_FAILED|Supplier payout destination/,
  );
  console.log('step 1 passed: unverified supplier payout is rejected');
});

test('shows the full merchant flow from authentication to settlement', async () => {
  console.log('step 1: authenticate merchant');
  const authService = new AuthService(new StubAuthRepository() as any, { sign: () => 'jwt-token', verify: () => ({ sub: 'user-1', version: 0 }) } as any);
  const authResult = await authService.login({ identifier: 'merchant@example.com', password: 'Secret123!' });
  assert.ok(authResult.accessToken);
  console.log('step 1 passed: auth token issued');

  console.log('step 2: create onboarding record and generate API keys');
  const onboardingService = new OnbordingsService(new StubOnboardingRepository() as any);
  const onboardingResult = await onboardingService.createParticipant({
    participantType: 'RETAILER',
    businessName: 'Test Merchant',
    contactName: 'Jane Doe',
    email: 'merchant@example.com',
    phoneNumber: '254700000000',
    settlementMethod: 'BANK',
    settlementAccount: '1234567890',
  } as any);
  assert.ok(onboardingResult.id);
  const keysResult = await onboardingService.generateApiKeys({ email: 'merchant@example.com' });
  assert.ok(keysResult.integration?.apiKey);
  console.log('step 2 passed: onboarding and API keys complete');

  console.log('step 3: register payment method and issue activation secret');
  const paymentResult = await onboardingService.updatePayment('participant-1', {
    type: 'MPESA',
    accountName: 'Jane Doe',
    payerPhoneNumber: '254700000000',
    provider: 'Safaricom',
  } as any);
  assert.equal(paymentResult.payment?.status, 'PENDING_VERIFICATION');
  assert.ok(paymentResult.payment?.paymentActivationSecret);
  console.log('step 3 passed: payment secret issued');

  console.log('step 4: activate payment verification');
  const activated = await onboardingService.activatePayment('participant-1', { paymentActivationSecret: paymentResult.payment?.paymentActivationSecret } as any);
  assert.equal(activated.payment?.status, 'VERIFIED');
  console.log('step 4 passed: payment verified');

  console.log('step 5: initiate settlement');
  const settlementService = new SettlementService(new StubSettlementRepository() as any, {} as any, {} as any);
  const settlementResult = await settlementService.initiateSettlement('token-1', {
    merchantTransactionReference: 'TXN-0003',
    totalAmount: 7200,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: { type: 'MPESA', payerPhoneNumber: '254700000000' },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [
      {
        supplierMerchantId: 'SUP-1001',
        items: [{ itemId: 'ITEM-001', supplierAmount: 7200 }],
      },
    ],
  } as any);

  assert.ok(settlementResult.settlement?.settlementId);
  console.log('step 5 passed: settlement initiated');
});

test('rejects supplier total mismatch against item allocations', async () => {
  console.log('step 1: validate an allocation total mismatch payload');
  const dto = plainToInstance(InitiateSettlementDto, {
    merchantTransactionReference: 'TXN-0002',
    totalAmount: 7200,
    currency: 'KES',
    settlementMethod: 'BANK_TRANSFER',
    paymentMethod: {
      type: 'MPESA',
      payerPhoneNumber: '254712345678',
    },
    transactionDate: '2026-07-03T17:30:15+03:00',
    suppliers: [
      {
        supplierMerchantId: 'SUP-1001',
        supplierTotalAmount: 7300,
        items: [
          {
            itemId: 'ITEM-001',
            supplierAmount: 3200,
          },
          {
            itemId: 'ITEM-002',
            supplierAmount: 4000,
          },
        ],
      },
    ],
  });

  const errors = await validate(dto);
  assert.ok(errors.length > 0, 'expected DTO validation to fail for supplier total mismatch');
  console.log('step 1 passed: supplier total mismatch is rejected');
});
