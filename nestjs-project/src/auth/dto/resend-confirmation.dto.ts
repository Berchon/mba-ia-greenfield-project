import { ApiProperty } from '@nestjs/swagger';
import { IsEmail } from 'class-validator';

export class ResendConfirmationDto {
  @ApiProperty({
    description: 'Unconfirmed user email address.',
    format: 'email',
    example: 'user@example.com',
  })
  @IsEmail()
  email: string;
}
