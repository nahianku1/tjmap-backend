import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { AuthService } from './auth.service';
import { ROLES_KEY } from './roles.decorator';
import { Role } from './auth.types';
import { config } from '../config';

export interface AuthenticatedRequest extends Request {
  user?: { id: string; email: string; name: string; role: Role };
}

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization ?? '';
    const [scheme, bearer] = header.split(' ');
    const bearerToken = scheme === 'Bearer' && bearer ? bearer : null;
    const cookieToken =
      (request.cookies as Record<string, string> | undefined)?.[config.accessCookieName] ?? null;

    const token = bearerToken ?? cookieToken;
    if (!token) {
      throw new UnauthorizedException('Authentication required');
    }

    // Cookie-authenticated mutations must carry a custom header so cross-site
    // form POSTs cannot ride on SameSite=None session cookies.
    if (!bearerToken && MUTATING_METHODS.has(request.method.toUpperCase())) {
      const requestedWith = request.headers['x-requested-with'];
      if (!requestedWith) {
        throw new ForbiddenException('Missing request verification header');
      }
    }

    const payload = await this.auth.verifyAccessToken(token);
    const active = await this.auth.getActiveUser(payload.sub);
    request.user = active;
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const role = request.user?.role;
    if (!role || !required.includes(role)) {
      throw new ForbiddenException('Your account has read-only access');
    }
    return true;
  }
}
