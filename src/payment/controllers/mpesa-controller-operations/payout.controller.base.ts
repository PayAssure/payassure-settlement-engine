import { Body, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../auth/jwt-auth.guard';
import { SuperAdminGuard } from '../../../auth/super-admin.guard';
import { mpesaService } from '../../services/mpesa.service';
import { b2pochiService } from '../../services/b2pochi.service';
import { b2cService } from '../../services/b2c.service';
import { b2TillService } from '../../services/b2till.service';
import { DispatchB2bPayoutDto, DispatchB2TillPayoutDto, DispatchB2PochiPayoutDto, DispatchB2CPayoutDto } from '../../dto';
import { MpesaBalanceControllerBase } from './balance.controller.base';

export abstract class MpesaPayoutControllerBase extends MpesaBalanceControllerBase {
  @Post('mpesa/b2b')
  @UseGuards(JwtAuthGuard, SuperAdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Dispatch a B2B payout request through M-Pesa; requires super-admin authorization' })
  @ApiResponse({ status: 200, description: 'B2B payout dispatched successfully' })
  @ApiResponse({ status: 400, description: 'Invalid payout request payload' })
  @ApiResponse({ status: 401, description: 'Missing or invalid bearer token' })
  @ApiResponse({ status: 403, description: 'Only super admins can access this endpoint' })
  async b2b(@Body() body: DispatchB2bPayoutDto) {
    return mpesaService.dispatchB2bPayout(body);
  }

  @Post('mpesa/b2till')
  @UseGuards(JwtAuthGuard, SuperAdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Send an M-Pesa Buy Goods payment to a till',
    description: 'Initiates a BusinessBuyGoods request. The API generates the security credential from the configured initiator password. Requires super-admin authorization.',
  })
  @ApiResponse({ status: 200, description: 'B2Till payment dispatched successfully' })
  @ApiResponse({ status: 400, description: 'Invalid B2Till payment request payload' })
  @ApiResponse({ status: 401, description: 'Missing or invalid bearer token' })
  @ApiResponse({ status: 403, description: 'Only super admins can access this endpoint' })
  async b2till(@Body() body: DispatchB2TillPayoutDto) {
    return b2TillService.initiateB2Till(body);
  }

  @Post('mpesa/b2pochi')
  @UseGuards(JwtAuthGuard, SuperAdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Dispatch a B2Pochi payment to a customer business wallet (pochi la biashara)' })
  @ApiResponse({ status: 200, description: 'B2Pochi payout request accepted by M-Pesa' })
  @ApiResponse({ status: 400, description: 'Invalid B2Pochi payout request payload' })
  @ApiResponse({ status: 401, description: 'Missing or invalid bearer token' })
  @ApiResponse({ status: 403, description: 'Only super admins can access this endpoint' })
  async b2pochi(@Body() body: DispatchB2PochiPayoutDto) {
    return b2pochiService.initiateB2Pochi(body as Record<string, any>);
  }

  @Post('mpesa/b2c')
  @UseGuards(JwtAuthGuard, SuperAdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Dispatch a B2C payment to an M-Pesa customer; requires super-admin authorization' })
  @ApiResponse({ status: 200, description: 'B2C payment request accepted by M-Pesa' })
  @ApiResponse({ status: 400, description: 'Invalid B2C payment request payload' })
  @ApiResponse({ status: 401, description: 'Missing or invalid bearer token' })
  @ApiResponse({ status: 403, description: 'Only super admins can access this endpoint' })
  async b2c(@Body() body: DispatchB2CPayoutDto) {
    return b2cService.initiateB2C(body as Record<string, any>);
  }
}
