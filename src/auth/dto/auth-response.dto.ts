import { ApiProperty } from '@nestjs/swagger';

export class AuthResponseDto {
  @ApiProperty({
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
    description: 'JWT access token used to authenticate protected API requests.',
  })
  accessToken!: string;

  @ApiProperty({
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
    description: 'JWT refresh token used to obtain a new access token when the current one expires.',
  })
  refreshToken!: string;

  @ApiProperty({
    example: true,
    description: 'Indicates whether the user profile is complete and onboarding is finished.',
  })
  profileComplete!: boolean;

  @ApiProperty({
    example: ['phone number', 'settlement account'],
    description: 'Required onboarding details that are missing or blank.',
    type: [String],
  })
  incompleteFields!: string[];

  @ApiProperty({
    example: 'Your profile is incomplete. Missing required details: phone number, settlement account.',
    description: 'Guidance identifying the required onboarding details that are missing.',
  })
  message!: string;

  @ApiProperty({
    description: 'Authenticated user profile returned with the token pair.',
  })
  user!: {
    id: string;
    username: string;
    email: string;
    role: string;
  };
}
