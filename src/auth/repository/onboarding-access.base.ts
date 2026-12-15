import { ParticipantStatus } from '@prisma/client';
import { AuthUserManagementBase } from './user-management.base';

export abstract class AuthOnboardingAccessBase extends AuthUserManagementBase {
  async findOnboardedByEmail(email: string) {
    return this.prisma.onboardingParticipant.findFirst({
      where: { email },
    });
  }

  async linkParticipantToUser(email: string, userId: string) {
    return this.prisma.onboardingParticipant.updateMany({
      where: { email: { equals: email, mode: 'insensitive' }, userId: null },
      data: { userId },
    });
  }

  async activateBusinessIfComplete(email: string) {
    const participant = await this.prisma.onboardingParticipant.findFirst({
      where: { email },
      include: { integrations: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });

    if (!participant) {
      return;
    }

    const payment = participant.payment as any;
    const paymentVerified = payment?.status === 'VERIFIED' || payment?.isVerified === true;
    const integration = participant.integrations?.[0];
    const credentialsGenerated = Boolean(integration?.apiKey && integration?.apiSecret);
    if (
      integration
      && integration.isActive !== credentialsGenerated
    ) {
      await this.prisma.integration.update({
        where: { id: integration.id },
        data: { isActive: credentialsGenerated },
      });
    }

    if (
      paymentVerified
      && credentialsGenerated
      && participant.status !== ParticipantStatus.REJECTED
      && participant.status !== ParticipantStatus.LIVE
      && participant.status !== ParticipantStatus.ACTIVE
    ) {
      await this.prisma.onboardingParticipant.update({
        where: { id: participant.id },
        data: { status: ParticipantStatus.ACTIVE },
      });
    }
  }
}
