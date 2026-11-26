import { Body, Controller, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { EmailService } from './email.service';
import { TestEmailDto } from './dto/test-email.dto';

@ApiTags('Email')
@Controller('email')
export class EmailTestController {
  constructor(private readonly emailService: EmailService) {}

  @Post('test')
  @ApiOperation({
    summary: 'Send a test email',
    description: 'Public endpoint. Sends a simple email using the configured SMTP settings.',
  })
  @ApiResponse({ status: 201, schema: { example: { success: true, message: 'Test email sent successfully.' } } })
  @ApiResponse({ status: 500, description: 'SMTP settings are missing or the email could not be sent.' })
  async sendTestEmail(@Body() dto: TestEmailDto) {
    await this.emailService.sendTestEmail(dto.to, dto.message);
    return { success: true, message: 'Test email sent successfully.' };
  }
}
