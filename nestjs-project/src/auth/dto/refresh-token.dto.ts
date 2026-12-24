import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class RefreshTokenDto {
  @ApiProperty({
    description: 'Opaque refresh token previously issued by login or refresh.',
    example: 'a1b2c3d4e5f6',
  })
  @IsString()
  @IsNotEmpty()
  refresh_token: string;
}
