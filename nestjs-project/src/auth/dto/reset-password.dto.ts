import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class ResetPasswordDto {
  @ApiProperty({
    description: 'Password reset token delivered by email.',
    example: 'reset-token-value',
  })
  @IsString()
  @IsNotEmpty()
  token: string;

  @ApiProperty({
    description: 'New account password.',
    minLength: 8,
    maxLength: 128,
    example: 'NewStrongPass123!',
  })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  new_password: string;
}
