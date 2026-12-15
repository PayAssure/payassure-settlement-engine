# Settlement Test Report

**Run date:** 2026-12-15  
**Test command:** `npm test`  
**Overall result:** Passed — 92 of 92 tests passed.

## Checklist

- [x] Full project test suite executed.
- [x] KES payout balance accumulation and eligibility at exactly KES 11 passed.
- [x] Sub-KES-11 payout is recorded without dispatch, and the collected settlement completes.
- [x] Payment confirmation completes a settlement with a deferred supplier payout.
- [x] Held supplier payouts are accounted for in escrow.
- [x] Successful payout callback clears the reserved recipient balance.
- [x] TypeScript validation passed (`npm run lint`).
- [x] Prisma schema validation passed (`npx prisma validate`).
- [x] Patch whitespace validation passed (`git diff --check`).
- [x] Full project test suite passes — 92 passed, 0 failed.
- [ ] Database migration applied and exercised against a deployed/test database.
- [ ] External payout provider behavior verified end-to-end.

## Resolved test failures

Two direct-settlement tests previously asserted pre-change fee values. Their expectations now match the configured flat KES 1.5 fee for settlements below KES 150, including the fractional supplier/retailer allocations:

1. Mixed supplier/direct CASH allocation verifies the flat fee and resulting allocations.
2. SPLIT CASH/MPESA plans verify the resulting supplier and retailer payout amounts.

## Operational risks and limits

- The carry-forward Prisma migration is present but has not been applied. Deploying code that uses the new balance, accrual, and batch tables before applying the migration can fail at runtime.
- Tests exercise unit and mocked flows. They do not establish that production database locking, real payout callbacks, or live provider behavior work end-to-end.
- KES amounts below 11 and the exact-KES-11 boundary are covered by passing tests. Other currencies follow the existing payout path and are not subject to this KES threshold.
