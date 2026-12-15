import { BadRequestException, NotFoundException } from '@nestjs/common';
import type PaymentConfirmationDto from '../dto/payment-confirmation.dto';
import { finalizeSettlementPayoutReservation } from '../../retailer/services/transfer/helpers/settlement-payout-reservation';
import { SettlementPayoutCallbackBase } from './payout-callback.base';

export abstract class SettlementPaymentConfirmationBase extends SettlementPayoutCallbackBase {
  async confirmSettlementPayment(data: PaymentConfirmationDto): Promise<any> {
    let settlement = await this.repository.findSettlementById(data.settlementId);
    if (!settlement) {
      const fallbackSettlement = await this.repository.findSettlementByReference?.(data.settlementId);
      settlement = fallbackSettlement ?? null;
    }
    if (!settlement) {
      this.logger.warn(`[CONFIRMATION][LOOKUP] failed: settlement ${data.settlementId} was not found`);
      throw new NotFoundException({ statusCode: 404, message: 'Settlement not found for the provided settlement identifier', error: 'SETTLEMENT_NOT_FOUND' });
    }
    if ((settlement.status as string) === 'PENDING_PROCESSING' || (settlement.status as string) === 'PROCESSING' || (settlement.status as string) === 'COMPLETED') {
      return {
        success: true,
        status: settlement.status,
        message: 'Payment confirmation was already processed for this settlement.',
        settlementId: settlement.id,
      };
    }
    if (data.status && data.status.toUpperCase() !== 'PAID') {
      this.logger.warn(`[CONFIRMATION][RESULT] unsupported status ${data.status} for settlement ${settlement.id}`);
      throw new BadRequestException({ statusCode: 400, message: 'Only PAID confirmations are accepted for settlement completion', error: 'INVALID_PAYMENT_STATUS' });
    }
    const paymentConfirmation = {
      paymentId: data.paymentId ?? null,
      settlementId: data.settlementId,
      status: data.status ?? 'PAID',
      provider: data.provider ?? null,
      paidAmount: data.paidAmount ?? Number(settlement.amount ?? 0),
      paidAt: data.paidAt ?? new Date().toISOString(),
      providerReference: data.providerReference ?? null,
      confirmedAt: new Date().toISOString(),
    };
    const existingMetadata = (settlement.metadata && typeof settlement.metadata === 'object') ? settlement.metadata as Record<string, any> : {};
    const allocationPayload = (settlement.paymentPayload && typeof settlement.paymentPayload === 'object' && !Array.isArray(settlement.paymentPayload))
      ? settlement.paymentPayload as Record<string, any>
      : {};
    const storedSettlementPlan = existingMetadata.settlementPlan && typeof existingMetadata.settlementPlan === 'object'
      ? existingMetadata.settlementPlan as Record<string, any>
      : null;
    const plannedAllocations = Array.isArray(storedSettlementPlan?.allocations)
      ? storedSettlementPlan.allocations
      : Array.isArray(allocationPayload.suppliers)
        ? allocationPayload.suppliers
        : [];
    const supplierGroups = new Map<string, number>();
    let retailerAmount = 0;
    let platformFee = 0;
    for (const supplier of plannedAllocations) {
      const supplierId = String(supplier.supplierMerchantId ?? '').trim();
      if (supplierId) {
        const supplierAmount = Array.isArray(supplier.items) && supplier.items.length > 0
          ? supplier.items.reduce((sum: number, item: any) => sum + Number(item.supplierAmount ?? 0), 0)
          : Number(supplier.supplierTotalAmount ?? 0);
        supplierGroups.set(supplierId, (supplierGroups.get(supplierId) ?? 0) + supplierAmount);
      }
      retailerAmount += Number(supplier.retailerTotalAmount ?? 0);
      platformFee += Number(supplier.platformFee ?? 0);
    }
    let remainingSupplierPayout = storedSettlementPlan
      ? Math.max(0, Number(storedSettlementPlan.supplierPayoutAmount ?? 0))
      : Number.POSITIVE_INFINITY;
    let remainingEscrowFunding = storedSettlementPlan
      ? Math.max(0, Number(storedSettlementPlan.escrowDebitAmount ?? 0))
      : 0;
    const plannedPayoutInstructions = Array.isArray(storedSettlementPlan?.payoutInstructions)
      ? storedSettlementPlan.payoutInstructions as Array<Record<string, any>>
      : null;
    const supplierAllocations: Array<{
      merchantId: string;
      amount: number;
      escrowFundedAmount: number;
      payoutBalanceBatchId?: string;
      balancePayoutAmount?: number;
      pendingBalance?: number;
      deferred?: boolean;
      alreadyPaid?: boolean;
    }> = plannedPayoutInstructions
      ? plannedPayoutInstructions
        .filter((instruction) => instruction.party === 'SUPPLIER' && Number(instruction.amount) > 0)
        .map((instruction) => ({
          merchantId: String(instruction.supplierMerchantId),
          amount: Number(instruction.amount),
          escrowFundedAmount: Number(instruction.escrowFundedAmount ?? 0),
        }))
      : Array.from(supplierGroups, ([merchantId, requestedAmount]) => {
        const amount = Math.min(requestedAmount, remainingSupplierPayout);
        const escrowFundedAmount = Math.min(amount, remainingEscrowFunding);
        remainingSupplierPayout -= amount;
        remainingEscrowFunding -= escrowFundedAmount;
        return { merchantId, amount, escrowFundedAmount };
      }).filter((supplier) => supplier.amount > 0);
    const supplierAmount = supplierAllocations.reduce((total, supplier) => total + supplier.amount, 0);
    const retailerPayoutAmount = storedSettlementPlan
      ? Math.max(0, Number(plannedPayoutInstructions?.find((instruction) => instruction.party === 'RETAILER')?.amount
        ?? storedSettlementPlan.retailerPayoutAmount ?? 0))
      : retailerAmount;
    const paymentMethod = (settlement.paymentPayload && typeof settlement.paymentPayload === 'object' && !Array.isArray(settlement.paymentPayload)
      ? (settlement.paymentPayload as Record<string, any>).paymentMethod
      : null) as Record<string, any> | null;
    const supplierMerchantId = supplierAllocations[0]?.merchantId ?? this.resolveSupplierMerchantId(settlement);
    const retailerMerchantId = await this.resolveRetailerMerchantId(settlement);
    const supplierRecipient = supplierMerchantId ? await this.resolveB2bRecipient(settlement, 'SUPPLIER', supplierMerchantId) : null;
    const retailerRecipient = retailerMerchantId ? await this.resolveB2bRecipient(settlement, 'RETAILER', retailerMerchantId) : null;
    for (const supplier of supplierAllocations) {
      const prepared = await this.preparePayoutBalance({
        settlementId: settlement.id,
        party: 'SUPPLIER',
        recipientMerchantId: supplier.merchantId,
        currency: String(settlement.currency ?? 'KES'),
        amount: supplier.amount,
      });
      Object.assign(supplier, {
        payoutBalanceBatchId: prepared.batchId,
        balancePayoutAmount: prepared.amount,
        pendingBalance: prepared.balanceAmount,
        deferred: prepared.deferred,
        alreadyPaid: prepared.alreadyPaid ?? false,
      });
    }
    if (retailerPayoutAmount > 0 && !retailerMerchantId) {
      throw new BadRequestException('A retailer merchant ID is required to track the KES payout balance');
    }
    const retailerPayout = retailerPayoutAmount > 0
      ? await this.preparePayoutBalance({
        settlementId: settlement.id,
        party: 'RETAILER',
        recipientMerchantId: retailerMerchantId ?? '',
        currency: String(settlement.currency ?? 'KES'),
        amount: retailerPayoutAmount,
      })
      : null;
    await this.repository.completeTransactionsForSettlement(settlement.id);
    const customerReceived = storedSettlementPlan
      ? Math.max(0, Number(storedSettlementPlan.mpesaAmount ?? 0))
      : String(paymentMethod?.type ?? '').toUpperCase() === 'CASH'
        ? 0
        : Number(data.paidAmount ?? settlement.amount ?? 0);
    const allocationPlan = {
      customerReceived,
      payoutInstructions: [
        ...supplierAllocations
          .filter((supplier) => !supplier.deferred && !supplier.alreadyPaid)
          .map((supplier) => ({
          party: 'SUPPLIER',
          supplierMerchantId: supplier.merchantId,
          amount: supplier.balancePayoutAmount ?? supplier.amount,
          payoutBalanceBatchId: supplier.payoutBalanceBatchId,
          escrowFundedAmount: supplier.escrowFundedAmount,
        })),
        ...(retailerPayoutAmount > 0 && !retailerPayout?.deferred && !retailerPayout?.alreadyPaid ? [{
          party: 'RETAILER',
          amount: retailerPayout?.amount ?? retailerPayoutAmount,
          payoutBalanceBatchId: retailerPayout?.batchId,
          escrowFundedAmount: 0,
        }] : []),
      ],
      ledgerEntries: [
        { account: 'Cash', direction: 'DEBIT', amount: customerReceived, description: 'Customer M-Pesa payment received' },
        { account: 'Customer Clearing', direction: 'CREDIT', amount: customerReceived, description: 'Customer M-Pesa funds parked pending allocation' },
      ],
      allocations: [
        ...supplierAllocations.map((supplier) => ({
          party: 'SUPPLIER',
          supplierMerchantId: supplier.merchantId,
          amount: supplier.deferred ? supplier.amount : supplier.balancePayoutAmount ?? supplier.amount,
          destination: supplier.deferred ? 'Carried payable' : 'B2B payout',
          status: supplier.deferred ? 'PENDING_BALANCE' : supplier.alreadyPaid ? 'ALREADY_PAID' : 'PENDING',
          ...(supplier.balancePayoutAmount !== undefined ? { originalAmount: supplier.amount } : {}),
          escrowFundedAmount: supplier.escrowFundedAmount,
          ...(supplier.deferred ? { pendingBalance: supplier.pendingBalance } : {}),
        })),
        {
          party: 'RETAILER',
          amount: retailerPayout?.deferred ? retailerPayoutAmount : retailerPayout?.amount ?? retailerPayoutAmount,
          destination: retailerPayout?.deferred ? 'Carried payable' : 'B2B payout',
          status: retailerPayoutAmount <= 0
            ? 'NOT_REQUIRED'
            : retailerPayout?.deferred
              ? 'PENDING_BALANCE'
              : retailerPayout?.alreadyPaid
                ? 'ALREADY_PAID'
                : 'PENDING',
          ...(retailerPayout?.amount !== undefined ? { originalAmount: retailerPayoutAmount } : {}),
          ...(retailerPayout?.deferred ? { pendingBalance: retailerPayout.balanceAmount } : {}),
        },
        { party: 'PLATFORM', amount: platformFee, destination: 'Retained fee', status: 'RETAINED' },
      ],
      paymentDetails: {
        supplier: {
          type: supplierRecipient?.type ?? paymentMethod?.type ?? 'MPESA',
          provider: supplierRecipient?.provider ?? paymentMethod?.provider ?? 'Safaricom',
          shortcode: supplierRecipient?.shortcode ?? null,
          accountName: supplierRecipient?.accountName ?? null,
          phoneNumber: supplierRecipient?.phoneNumber ?? supplierRecipient?.payerPhoneNumber ?? null,
          payerPhoneNumber: supplierRecipient?.payerPhoneNumber ?? supplierRecipient?.phoneNumber ?? null,
        },
        retailer: {
          type: retailerRecipient?.type ?? paymentMethod?.type ?? 'MPESA',
          provider: retailerRecipient?.provider ?? paymentMethod?.provider ?? 'Safaricom',
          shortcode: retailerRecipient?.shortcode ?? null,
          accountName: retailerRecipient?.accountName ?? null,
          phoneNumber: retailerRecipient?.phoneNumber ?? retailerRecipient?.payerPhoneNumber ?? null,
          payerPhoneNumber: retailerRecipient?.payerPhoneNumber ?? retailerRecipient?.phoneNumber ?? null,
        },
      },
    };
    await this.repository.updateSettlementStatus(settlement.id, 'PENDING_PROCESSING', {
      metadata: { ...existingMetadata, paymentConfirmation, allocationPlan },
    });
    await this.repository.notifyWebhookEvent?.(settlement.id, 'payment.collection.succeeded', {
      status: 'PAID',
      provider: paymentConfirmation.provider,
      provider_reference: paymentConfirmation.providerReference,
      amount: paymentConfirmation.paidAmount,
      currency: settlement.currency,
    });
    await this.repository.notifyWebhookEvent?.(settlement.id, 'payment.settlement.started');
    const dispatchResults: Array<any> = [];
    try {
      for (const supplier of supplierAllocations) {
        if (supplier.deferred || supplier.alreadyPaid) {
          dispatchResults.push({
            party: 'SUPPLIER',
            supplierMerchantId: supplier.merchantId,
            result: {
              success: true,
              status: supplier.alreadyPaid ? 'COMPLETED' : 'DEFERRED',
              deferred: supplier.deferred,
              pendingBalance: supplier.pendingBalance,
            },
          });
          continue;
        }
        try {
          const supplierDispatch = await this.dispatchB2bPayouts({
            merchantTransactionReference: settlement.merchantTransactionReference,
            party: 'SUPPLIER',
            amount: supplier.amount,
            supplierMerchantId: supplier.merchantId,
            balancePayoutAmount: supplier.balancePayoutAmount,
            payoutBalanceBatchId: supplier.payoutBalanceBatchId,
            escrowFundedAmount: supplier.escrowFundedAmount,
          });
          dispatchResults.push({ party: 'SUPPLIER', supplierMerchantId: supplier.merchantId, result: supplierDispatch });
        } catch (error) {
          this.logger.warn(`[CONFIRMATION][DISPATCH] supplier payout dispatch failed for settlement ${settlement.id}: ${error instanceof Error ? error.message : String(error)}`);
          dispatchResults.push({ party: 'SUPPLIER', supplierMerchantId: supplier.merchantId, error: error instanceof Error ? error.message : String(error) });
        }
      }
    } catch (error) {
      this.logger.error(`[CONFIRMATION][DISPATCH] supplier payout dispatch loop failed for settlement ${settlement.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      if (retailerPayoutAmount > 0 && retailerPayout?.deferred) {
        dispatchResults.push({
          party: 'RETAILER',
          result: { success: true, status: 'DEFERRED', deferred: true, pendingBalance: retailerPayout.balanceAmount },
        });
      } else if (retailerPayoutAmount > 0 && retailerPayout?.alreadyPaid) {
        dispatchResults.push({ party: 'RETAILER', result: { success: true, status: 'COMPLETED', skipped: true } });
      } else if (retailerPayoutAmount > 0) {
        const retailerDispatch = await this.dispatchB2bPayouts({
          merchantTransactionReference: settlement.merchantTransactionReference,
          party: 'RETAILER',
          amount: retailerPayoutAmount,
          balancePayoutAmount: retailerPayout?.amount,
          payoutBalanceBatchId: retailerPayout?.batchId,
        });
        dispatchResults.push({ party: 'RETAILER', result: retailerDispatch });
      }
    } catch (error) {
      this.logger.warn(`[CONFIRMATION][DISPATCH] retailer payout dispatch failed for settlement ${settlement.id}: ${error instanceof Error ? error.message : String(error)}`);
      dispatchResults.push({ party: 'RETAILER', error: error instanceof Error ? error.message : String(error) });
    }
    const activePayoutCount = allocationPlan.payoutInstructions.length;
    const hasDispatchErrors = dispatchResults.some((result) => result.error);
    if (activePayoutCount === 0 && !hasDispatchErrors) {
      if (existingMetadata.escrowFunding?.payoutSource === 'CENTRAL_ACCOUNT') {
        await finalizeSettlementPayoutReservation(settlement.id);
      }
      const deferredPayouts = allocationPlan.allocations.filter((allocation: any) => allocation.status === 'PENDING_BALANCE');
      const completedAt = new Date();
      await this.repository.updateSettlementStatus(settlement.id, 'COMPLETED', {
        completedAt,
        metadata: {
          ...existingMetadata,
          paymentConfirmation,
          allocationPlan,
          outstandingPayoutBalanceCount: deferredPayouts.length,
          outstandingPayoutBalances: deferredPayouts.map((allocation: any) => ({
            party: allocation.party,
            recipientMerchantId: allocation.supplierMerchantId ?? retailerMerchantId,
            amount: allocation.amount,
            balance: allocation.pendingBalance,
            currency: settlement.currency ?? 'KES',
          })),
        },
      });
      await this.repository.notifyWebhookEvent?.(settlement.id, 'payment.settlement.completed', {
        payoutBalanceDeferred: deferredPayouts.length > 0,
        deferredPayoutCount: deferredPayouts.length,
      });
      return {
        success: true,
        status: deferredPayouts.length > 0 ? 'COMPLETED_WITH_DEFERRED_PAYOUTS' : 'COMPLETED',
        message: 'Payment confirmation accepted. The settlement is complete; any sub-minimum payouts remain in the recipient payable balance.',
        settlementId: settlement.id,
        allocationPlan,
        dispatchResults,
      };
    }
    return {
      success: true,
      status: 'PENDING_PROCESSING',
      message: 'Payment confirmation accepted. The settlement is now processing B2B payout dispatch.',
      settlementId: settlement.id,
      nextStep: 'Wait for payout callbacks to complete the settlement.',
      allocationPlan,
      dispatchResults,
    };
  }
}
