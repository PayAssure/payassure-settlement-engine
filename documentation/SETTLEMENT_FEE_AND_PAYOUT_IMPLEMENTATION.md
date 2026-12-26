# Settlement Fee and Payout Implementation

This document describes only the implemented PayAssure settlement fee and recipient payout behavior. It is intended as a focused reference for engineers and operators.

## 1. Fee calculation

The fee configuration is hardcoded in the application. It is not read from an environment variable.

| Settlement total | Fee rule | Example |
| ---: | --- | ---: |
| Below 150 | Flat fee of 1.5 in the settlement currency | KES 100 sale → KES 1.50 fee |
| 150 or above | 0.8% of the settlement total | KES 200 sale → KES 1.60 fee |

The comparison is based on the numeric settlement total, so a sale of exactly 150 uses the 0.8% rule:

```text
fee = total < 150 ? 1.5 : roundMoney(total * 0.8 / 100)
```

The fee is calculated for settlements with supplier allocations. A direct-retailer-only settlement has no supplier allocation and currently receives no platform fee from this fee helper.

When both supplier and retailer allocations are present, PayAssure divides the fee between them, then deducts each share proportionally from the corresponding allocation. For a KES 100 sale split equally:

```text
Supplier amount before fee: KES 50.00
Retailer amount before fee:  KES 50.00
PayAssure fee:               KES 1.50
Supplier fee share:          KES 0.75
Retailer fee share:          KES 0.75
Supplier net allocation:     KES 49.25
Retailer net allocation:     KES 49.25
```

For a KES 400 sale with KES 200 allocated to the supplier and KES 200 to the retailer:

```text
Fee:                         KES 400 × 0.8% = KES 3.20
Supplier fee share:          KES 1.60
Retailer fee share:          KES 1.60
Supplier net allocation:     KES 198.40
Retailer net allocation:     KES 198.40
```

For sales at or above 150, resulting per-item net allocations are floored to whole units. Any fractional remainder is retained as part of the platform fee, so the final recorded fee can include this rounding remainder.

## 2. Payout flow

1. PayAssure collects and confirms the customer's payment.
2. The settlement is allocated to the supplier and retailer using their configured payout destinations. The customer's payment phone number is not used as a payout destination.
3. PayAssure checks each recipient's payout amount and currency.
4. For KES, the recipient-specific balance is updated and the eligible amount, if any, is reserved for dispatch.
5. PayAssure dispatches eligible payouts to the payment provider.
6. A successful provider callback marks the payout paid and clears the reserved balance. Failed payouts follow the existing retry process.

Settlement completion and payout completion are separate events. After successful customer collection, the settlement and its transactions can be marked completed even if a payout is still carried forward. The carried amount remains an outstanding payable; it must not be treated as a successful provider payout.

## 3. KES minimum and carried balances

The minimum payout is **KES 11**. This rule applies to both retailer and supplier payouts in KES. Balances are tracked separately for each recipient, party, and currency. Amounts owed to different recipients or parties are never combined.

- A balance below KES 11 is recorded and carried forward; no provider payout is dispatched for it.
- A balance of exactly KES 11 is eligible.
- When a later settlement brings the same recipient's available balance to KES 11 or more, PayAssure reserves and dispatches the whole-shilling portion.
- A fractional remainder is left in the recipient's balance.
- Currencies other than KES use the existing payout path and are not subject to this KES minimum.

### Example: accumulating two small payouts

```text
Settlement 1 owes supplier A:     KES 6.00
Provider payout:                   None
Supplier A carried balance:       KES 6.00

Settlement 2 owes supplier A:     KES 5.00
Available accumulated balance:    KES 11.00
Provider payout reserved:         KES 11.00
Balance remaining:                 KES 0.00
```

If Settlement 2 instead adds KES 3, supplier A's balance becomes KES 9 and remains unpaid until more eligible funds accrue.

### Example: fractional remainder

```text
Available balance:                KES 12.75
Whole-shilling payout reserved:   KES 12.00
Fraction retained for later:      KES 0.75
```

## 4. Persistence and idempotency

The balance mechanism stores:

- **Recipient balance:** outstanding and reserved amount for a recipient, party, and currency.
- **Accrual:** the amount contributed by a settlement. A unique key prevents the same settlement contribution from being added twice.
- **Payout batch:** the amount reserved for dispatch and its provider payout status.

Balance updates are serialized using a database row lock. This prevents concurrent settlements for the same recipient from independently spending the same available balance. The payout batch is reserved before dispatch; successful provider confirmation clears the reserved/outstanding amount. Retries reuse the existing payout workflow.

## 5. Deployment note

The Prisma schema and migration define the balance, accrual, and payout-batch tables. Apply the migration through the normal database deployment process before deploying code that reads or writes those tables. Generating the Prisma client or validating the schema does not apply the migration.

## 6. Implementation references

- Fee calculation: `src/settlement/operations/initiate/helpers/apply-canonical-platform-fees.ts`
- Fee normalization: `src/settlement/operations/initiate/helpers/normalize-canonical-settlement.ts`
- Payout balance accrual and reservation: `src/settlement/service-operations/payout-dispatch.base.ts`
- Allocation and deferral decisions: `src/settlement/service-operations/allocation.base.ts` and `src/settlement/service-operations/payment-confirmation.base.ts`
- Payout callback balance clearing: `src/settlement/service-operations/payout-callback.base.ts`
- Database models: `prisma/schema.prisma`
- Migration: `prisma/migrations/20261215103000_add_payout_balance_carry_forward/migration.sql`
