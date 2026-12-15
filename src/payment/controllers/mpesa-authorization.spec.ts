import assert = require('node:assert/strict');
import test = require('node:test');
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { SuperAdminGuard } from '../../auth/super-admin.guard';
import { MpesaBalanceControllerBase } from './mpesa-controller-operations/balance.controller.base';
import { MpesaHealthStkControllerBase } from './mpesa-controller-operations/health-stk.controller.base';
import { MpesaPayoutControllerBase } from './mpesa-controller-operations/payout.controller.base';

function guardsFor(controller: Function, methodName: string): Function[] | undefined {
  return Reflect.getMetadata(GUARDS_METADATA, controller.prototype[methodName]);
}

test('M-Pesa actions require JWT and super-admin authorization except retailer escrow balance', () => {
  const protectedEndpoints: Array<[Function, string]> = [
    [MpesaHealthStkControllerBase, 'initiateStk'],
    [MpesaHealthStkControllerBase, 'queryStk'],
    [MpesaBalanceControllerBase, 'queryAccountBalance'],
    [MpesaPayoutControllerBase, 'b2b'],
    [MpesaPayoutControllerBase, 'b2till'],
    [MpesaPayoutControllerBase, 'b2pochi'],
    [MpesaPayoutControllerBase, 'b2c'],
  ];

  for (const [controller, method] of protectedEndpoints) {
    assert.deepEqual(guardsFor(controller, method), [JwtAuthGuard, SuperAdminGuard], `${method} must require super-admin authorization`);
  }

  assert.deepEqual(guardsFor(MpesaBalanceControllerBase, 'getEscrowBalance'), [JwtAuthGuard]);
  assert.equal(guardsFor(MpesaHealthStkControllerBase, 'health'), undefined);
});
