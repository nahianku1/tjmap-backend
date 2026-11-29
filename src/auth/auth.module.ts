import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard, RolesGuard } from './auth.guard';
import { RateLimitGuard } from './rate-limit.guard';
import { config } from '../config';

@Global()
@Module({
  imports: [
    JwtModule.register({
      secret: config.accessSecret,
      signOptions: { expiresIn: config.accessTtlSeconds },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtAuthGuard, RolesGuard, RateLimitGuard],
  exports: [AuthService, JwtAuthGuard, RolesGuard, RateLimitGuard, JwtModule],
})
export class AuthModule {}
