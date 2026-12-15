import { InternalServerErrorException } from '@nestjs/common';
import { ParticipantStatus } from '@prisma/client';
import { CreateOnboardingDto } from '../dto/create-onboarding.dto';
import { OnbordingsRepositoryContextBase } from './repository-context.base';

export abstract class OnbordingsProfileStatusBase extends OnbordingsRepositoryContextBase {
  async activateParticipantIfReady(id: string) {
    const participant = await this.prisma.onboardingParticipant.findUnique({
      where: { id },
      include: { integrations: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (!participant) return participant;

    const payment = participant.payment as { status?: string; isVerified?: boolean } | null;
    const integration = participant.integrations?.[0];
    const paymentVerified = payment?.status === 'VERIFIED' || payment?.isVerified === true;
    const credentialsGenerated = Boolean(integration?.apiKey && integration?.apiSecret);

    if (integration && integration.isActive !== credentialsGenerated) {
      await this.prisma.integration.update({
        where: { id: integration.id },
        data: { isActive: credentialsGenerated },
      });
    }

    if (participant.status !== ParticipantStatus.REJECTED && paymentVerified && credentialsGenerated) {
      if (participant.status !== ParticipantStatus.ACTIVE && participant.status !== ParticipantStatus.LIVE) {
        await this.prisma.onboardingParticipant.update({
          where: { id },
          data: { status: ParticipantStatus.ACTIVE },
        });
      }
    } else if (participant.status === ParticipantStatus.ACTIVE) {
      await this.prisma.onboardingParticipant.update({
        where: { id },
        data: {
          status: this.getStatusForProfile({
            participantType: participant.participantType,
            businessName: participant.businessName,
            contactName: participant.contactName ?? undefined,
            email: participant.email ?? undefined,
            phoneNumber: participant.phoneNumber ?? undefined,
            settlementMethod: participant.settlementMethod ?? undefined,
            settlementAccount: participant.settlementAccount ?? undefined,
          }),
        },
      });
    }

    return this.prisma.onboardingParticipant.findUnique({
      where: { id },
      include: { integrations: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
  }

  protected validateCredentials(merchantId: string, apiKey: string, apiSecret: string) {
    if (!merchantId || !apiKey || !apiSecret) {
      throw new InternalServerErrorException('Invalid API credential data generated. No partial credentials were persisted.');
    }
  }

  protected getStatusForProfile(data: Partial<CreateOnboardingDto>): ParticipantStatus {
    const requiredFields = ['participantType', 'businessName', 'contactName', 'email', 'phoneNumber', 'settlementMethod', 'settlementAccount'] as const;
    const isComplete = requiredFields.every((field) => {
      const value = data[field];
      return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
    });
    return isComplete ? ParticipantStatus.DOCUMENTS_SUBMITTED : ParticipantStatus.DRAFT;
  }
}
