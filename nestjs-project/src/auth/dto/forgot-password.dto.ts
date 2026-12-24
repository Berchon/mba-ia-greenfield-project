import { ApiProperty } from '@nestjs/swagger';
import { IsEmail } from 'class-validator';

export class ForgotPasswordDto {
  @ApiProperty({
    description: 'Email address associated with the account to recover.',
    format: 'email',
    example: 'user@example.com',
  })
  @IsEmail()
  email: string;
}
