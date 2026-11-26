import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class TestEmailDto {
  @ApiProperty({ example: 'you@example.com', description: 'Email address to receive the test email.' })
  @IsEmail()
  to!: string;

  @ApiPropertyOptional({ example: 'Checking that SMTP delivery works.', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  message?: string;
}
