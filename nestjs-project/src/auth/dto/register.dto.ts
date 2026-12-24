import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

export class RegisterDto {
  @ApiProperty({
    description: 'User email address.',
    format: 'email',
    example: 'user@example.com',
  })
  @IsEmail()
  email: string;

  @ApiProperty({
    description: 'Account password.',
    minLength: 8,
    maxLength: 128,
    example: 'StrongPass123!',
  })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;
}
