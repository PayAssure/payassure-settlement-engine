CREATE TABLE "settlement_payout_balances" (
  "id" TEXT NOT NULL,
  "recipientMerchantId" TEXT NOT NULL,
  "party" "ParticipantType" NOT NULL,
  "currency" TEXT NOT NULL,
  "balance" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "reservedAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "settlement_payout_balances_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "settlement_payout_balance_accruals" (
  "id" TEXT NOT NULL,
  "settlementId" TEXT NOT NULL,
  "recipientMerchantId" TEXT NOT NULL,
  "party" "ParticipantType" NOT NULL,
  "currency" TEXT NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "settlement_payout_balance_accruals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "settlement_payout_balance_accruals_settlementId_fkey"
    FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "settlement_payout_balance_batches" (
  "id" TEXT NOT NULL,
  "balanceId" TEXT NOT NULL,
  "settlementId" TEXT NOT NULL,
  "recipientMerchantId" TEXT NOT NULL,
  "party" "ParticipantType" NOT NULL,
  "currency" TEXT NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "payoutReference" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "paidAt" TIMESTAMP(3),

  CONSTRAINT "settlement_payout_balance_batches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "settlement_payout_balance_batches_balanceId_fkey"
    FOREIGN KEY ("balanceId") REFERENCES "settlement_payout_balances"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "settlement_payout_balance_batches_settlementId_fkey"
    FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "settlement_payout_balances_recipientMerchantId_party_currency_key"
ON "settlement_payout_balances"("recipientMerchantId", "party", "currency");

CREATE UNIQUE INDEX "settlement_payout_balance_accruals_settlementId_party_recipientMerchantId_currency_key"
ON "settlement_payout_balance_accruals"("settlementId", "party", "recipientMerchantId", "currency");
CREATE INDEX "settlement_payout_balance_accruals_recipientMerchantId_party_currency_createdAt_idx"
ON "settlement_payout_balance_accruals"("recipientMerchantId", "party", "currency", "createdAt");

CREATE UNIQUE INDEX "settlement_payout_balance_batches_settlementId_party_recipientMerchantId_currency_key"
ON "settlement_payout_balance_batches"("settlementId", "party", "recipientMerchantId", "currency");
CREATE INDEX "settlement_payout_balance_batches_balanceId_status_idx"
ON "settlement_payout_balance_batches"("balanceId", "status");
