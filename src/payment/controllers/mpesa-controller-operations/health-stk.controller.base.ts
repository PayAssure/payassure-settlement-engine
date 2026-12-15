import { Body, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../auth/jwt-auth.guard';
import { SuperAdminGuard } from '../../../auth/super-admin.guard';
import { mpesaService } from '../../services/mpesa.service';
import { InitiateStkPushDto, QueryStkStatusDto } from '../../dto';

export abstract class MpesaHealthStkControllerBase {
  @Get('health')
  @ApiOperation({ summary: 'Payment service health check' })
  @ApiResponse({ status: 200, description: 'Payment service is healthy' })
  health() {
    return { status: 'ok', service: 'payassure-settlement-engine' };
  }

  @Post('mpesa/stk')
  @UseGuards(JwtAuthGuard, SuperAdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Initiate payment via M-Pesa STK push; requires super-admin authorization' })
  @ApiResponse({ status: 200, description: 'STK push initiated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid request payload' })
  @ApiResponse({ status: 401, description: 'Missing or invalid bearer token' })
  @ApiResponse({ status: 403, description: 'Only super admins can access this endpoint' })
  async initiateStk(@Body() body: InitiateStkPushDto) {
    return mpesaService.initiateStkPush(body);
  }

  @Post('mpesa/stk/query')
  @UseGuards(JwtAuthGuard, SuperAdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Query M-Pesa STK transaction status; requires super-admin authorization' })
  @ApiResponse({ status: 200, description: 'STK status queried successfully' })
  @ApiResponse({ status: 400, description: 'Invalid checkout request ID' })
  @ApiResponse({ status: 401, description: 'Missing or invalid bearer token' })
  @ApiResponse({ status: 403, description: 'Only super admins can access this endpoint' })
  async queryStk(@Body() body: QueryStkStatusDto) {
    return mpesaService.queryStkStatus(body.checkoutRequestId);
  }
}
