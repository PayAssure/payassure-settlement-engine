import { AuthContextBase } from './auth-context.base';

export abstract class AuthProfileBase extends AuthContextBase {
  protected async getProfileStatus(email: string) {
    const onboarding = await this.repository.findOnboardedByEmail(email);
    const incompleteFields = this.getIncompleteProfileFields(onboarding);
    const profileComplete = incompleteFields.length === 0;

    return {
      profileComplete,
      incompleteFields,
      message: profileComplete
        ? 'Profile complete.'
        : `Your profile is incomplete. Missing required details: ${incompleteFields.join(', ')}.`,
    };
  }

  protected isProfileComplete(onboarding: any): boolean {
    return this.getIncompleteProfileFields(onboarding).length === 0;
  }

  protected getIncompleteProfileFields(onboarding: any): string[] {
    if (!onboarding) {
      return ['onboarding profile'];
    }

    const requiredFields: Array<[string, unknown]> = [
      ['participant type', onboarding.participantType],
      ['business name', onboarding.businessName],
      ['contact name', onboarding.contactName],
      ['email address', onboarding.email],
      ['phone number', onboarding.phoneNumber],
      ['settlement method', onboarding.settlementMethod],
      ['settlement account', onboarding.settlementAccount],
    ];

    return requiredFields
      .filter(([, value]) => value === null || value === undefined || (typeof value === 'string' && value.trim().length === 0))
      .map(([label]) => label);
  }
}
