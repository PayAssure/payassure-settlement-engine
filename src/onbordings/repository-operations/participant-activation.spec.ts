import assert = require('node:assert/strict');
import test = require('node:test');
import { createHash } from 'node:crypto';
import { ParticipantStatus } from '@prisma/client';
import { OnbordingsRepository } from '../onbordings.repository';

function createCompleteParticipant(payment: Record<string, unknown>, integrations: any[] = []) {
  return {
    id: 'participant-1',
    participantType: 'RETAILER',
    businessName: 'Test Merchant',
    contactName: 'Jane Doe',
    email: 'jane@example.com',
    phoneNumber: '254700000000',
    settlementMethod: 'MPESA',
    settlementAccount: '254700000000',
    status: ParticipantStatus.DOCUMENTS_SUBMITTED,
    payment,
    integrations,
  };
}

function createRepository(participant: any) {
  const repository = Object.create(OnbordingsRepository.prototype) as OnbordingsRepository;
  const prisma = {
    onboardingParticipant: {
      findUnique: async () => participant,
      update: async ({ data }: any) => Object.assign(participant, data),
    },
    integration: {
      create: async ({ data }: any) => {
        const integration = { id: 'integration-1', ...data, createdAt: new Date() };
        participant.integrations = [integration];
        return integration;
      },
      update: async ({ where, data }: any) => {
        const integration = participant.integrations.find((item: any) => item.id === where.id);
        return Object.assign(integration, data);
      },
    },
  };
  Object.defineProperty(repository, 'prisma', { value: prisma });
  return repository;
}

test('activating a verified payment activates the participant when credentials already exist', async () => {
  const paymentActivationSecret = 'paysec_valid';
  const participant = createCompleteParticipant(
    {
      status: 'PENDING_VERIFICATION',
      paymentActivationSecretHash: createHash('sha256').update(paymentActivationSecret).digest('hex'),
      paymentActivationSecretExpiresAt: new Date(Date.now() + 10_000).toISOString(),
    },
    [{
      id: 'integration-1',
      apiKey: 'pk_live_test',
      apiSecret: 'sk_live_test',
      isActive: false,
    }],
  );
  const repository = createRepository(participant);

  const activated = await repository.activatePayment(participant.id, paymentActivationSecret);

  assert.ok(activated);
  assert.equal(activated.status, ParticipantStatus.ACTIVE);
  assert.equal((activated.payment as any).status, 'VERIFIED');
  assert.equal(activated.integrations[0].isActive, true);
});

test('activating payment verifies it even when the registered participant is still a draft', async () => {
  const paymentActivationSecret = 'paysec_valid';
  const participant = {
    ...createCompleteParticipant({
      status: 'PENDING_VERIFICATION',
      paymentActivationSecretHash: createHash('sha256').update(paymentActivationSecret).digest('hex'),
      paymentActivationSecretExpiresAt: new Date(Date.now() + 10_000).toISOString(),
    }),
    status: ParticipantStatus.DRAFT,
  };
  const repository = createRepository(participant);

  const activated = await repository.activatePayment(participant.id, paymentActivationSecret);

  assert.ok(activated);
  assert.equal(activated.status, ParticipantStatus.DRAFT);
  assert.equal((activated.payment as any).status, 'VERIFIED');
});

test('existing integration credentials activate the integration without verified payment', async () => {
  const participant = createCompleteParticipant({
    status: 'PENDING_VERIFICATION',
    isVerified: false,
  }, [{
    id: 'integration-1',
    apiKey: 'pk_live_test',
    apiSecret: 'sk_live_test',
    isActive: false,
  }]);
  const repository = createRepository(participant);

  await repository.activateParticipantIfReady(participant.id);

  assert.equal(participant.integrations[0].isActive, true);
  assert.equal(participant.status, ParticipantStatus.DOCUMENTS_SUBMITTED);
});

test('generating credentials activates the participant when payment was already verified', async () => {
  const participant = createCompleteParticipant({
    status: 'VERIFIED',
    isVerified: true,
  });
  const repository = createRepository(participant);

  await repository.createIntegrationForParticipant(participant.id, {});

  assert.equal(participant.status, ParticipantStatus.ACTIVE);
  assert.equal(participant.integrations[0].isActive, true);
});

test('generating credentials activates an incomplete profile when payment was already verified', async () => {
  const participant = {
    ...createCompleteParticipant({
      status: 'VERIFIED',
      isVerified: true,
    }),
    status: ParticipantStatus.DRAFT,
    phoneNumber: null,
    settlementMethod: null,
    settlementAccount: null,
  };
  const repository = createRepository(participant);

  await repository.createIntegrationForParticipant(participant.id, {});

  assert.equal(participant.status, ParticipantStatus.ACTIVE);
  assert.equal(participant.integrations[0].isActive, true);
});

test('generating credentials does not activate the participant before payment is verified', async () => {
  const participant = createCompleteParticipant({
    status: 'PENDING_VERIFICATION',
    isVerified: false,
  });
  const repository = createRepository(participant);

  await repository.createIntegrationForParticipant(participant.id, {});

  assert.equal(participant.status, ParticipantStatus.DOCUMENTS_SUBMITTED);
  assert.equal(participant.integrations[0].isActive, true);
});

test('regenerating credentials reactivates the integration without verified payment', async () => {
  const participant = createCompleteParticipant({
    status: 'PENDING_VERIFICATION',
    isVerified: false,
  }, [{
    id: 'integration-1',
    apiKey: 'pk_live_old',
    apiSecret: 'sk_live_old',
    isActive: false,
  }]);
  const repository = createRepository(participant);

  const integration = await repository.regenerateIntegrationCredentials('integration-1');

  assert.equal(integration.isActive, true);
  assert.notEqual(integration.apiKey, 'pk_live_old');
  assert.notEqual(integration.apiSecret, 'sk_live_old');
  assert.equal(participant.status, ParticipantStatus.DOCUMENTS_SUBMITTED);
});
