import { Module } from '@nestjs/common';
import { OnbordingsController } from './onbordings.controller';
import { OnbordingsService } from './onbordings.service';
import { OnbordingsRepository } from './onbordings.repository';
import { EmailService } from './email.service';
import { EmailTestController } from './email-test.controller';

@Module({
  controllers: [OnbordingsController, EmailTestController],
  providers: [OnbordingsService, OnbordingsRepository, EmailService],
})
export class OnbordingsModule {}
