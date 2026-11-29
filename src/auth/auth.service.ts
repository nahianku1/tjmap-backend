import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { hash, verify } from '@node-rs/argon2';
import { createHash, randomUUID } from 'crypto';
import { DatabaseService, QueryExecutor } from '../database/database.service';
import { guardDuplicate } from '../database/pg-errors';
import { config } from '../config';
import {
  ChangePasswordDto,
  CreateUserDto,
  LoginDto,
  ResetPasswordDto,
  UpdateProfileDto,
  UpdateUserDto,
} from './auth.dto';
import { AccessPayload, PublicUser, RefreshPayload, Role, UserRecord } from './auth.types';

const ARGON2_OPTIONS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};

const ACTIVE_USER_CACHE_TTL_MS = 10_000;
const ACTIVE_USER_CACHE_MAX = 5_000;

export interface ActiveUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class AuthService {
  private readonly activeUserCache = new Map<
    string,
    { user: ActiveUser; expiresAt: number }
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly jwt: JwtService,
  ) {}

  invalidateUserCache(userId: string): void {
    this.activeUserCache.delete(userId);
  }

  async getActiveUser(userId: string): Promise<ActiveUser> {
    const now = Date.now();
    const cached = this.activeUserCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.user;
    }

    const rows = await this.db.query<{
      id: string;
      email: string;
      name: string;
      role: Role;
      blocked_at: Date | null;
    }>('SELECT id, email, name, role, blocked_at FROM users WHERE id = $1', [userId]);

    const row = rows[0];
    if (!row || row.blocked_at) {
      this.activeUserCache.delete(userId);
      throw new UnauthorizedException('Account no longer available');
    }

    const user: ActiveUser = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
    };

    if (this.activeUserCache.size >= ACTIVE_USER_CACHE_MAX) {
      const oldest = this.activeUserCache.keys().next().value;
      if (oldest) this.activeUserCache.delete(oldest);
    }
    this.activeUserCache.set(userId, { user, expiresAt: now + ACTIVE_USER_CACHE_TTL_MS });
    return user;
  }

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<PublicUser> {
    const result = await this.db.transaction(async (tx) => {
      const rows = await tx.query<UserRecord>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [
        userId,
      ]);
      const user = rows[0];
      if (!user) {
        throw new UnauthorizedException('Account no longer available');
      }

      const name = dto.name?.trim() || user.name;
      const email = dto.email?.trim().toLowerCase() || user.email;
      const mobile = dto.mobile?.trim() || user.mobile;

      const updated = await guardDuplicate(
        tx.query<UserRecord>(
          'UPDATE users SET name = $2, email = $3, mobile = $4, updated_at = now() WHERE id = $1 RETURNING *',
          [userId, name, email, mobile],
        ),
        'An account with this email already exists',
      );
      return this.toPublicUser(updated[0]);
    });
    this.invalidateUserCache(userId);
    return result;
  }

  async changePassword(userId: string, dto: ChangePasswordDto): Promise<void> {
    await this.db.transaction(async (tx) => {
      const rows = await tx.query<UserRecord>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [
        userId,
      ]);
      const user = rows[0];
      if (!user) {
        throw new UnauthorizedException('Account no longer available');
      }
      const valid = await verify(user.password_hash, dto.currentPassword).catch(() => false);
      if (!valid) {
        throw new UnauthorizedException('Current password is incorrect');
      }

      const passwordHash = await hash(dto.newPassword, ARGON2_OPTIONS);
      await tx.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
        userId,
        passwordHash,
      ]);
      // A password change invalidates every session, including this one.
      await tx.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId],
      );
    });
    this.invalidateUserCache(userId);
  }

  async listUsers(): Promise<PublicUser[]> {
    const rows = await this.db.query<UserRecord>(
      'SELECT * FROM users ORDER BY created_at ASC',
    );
    return rows.map((row) => this.toPublicUser(row));
  }

  async createUser(dto: CreateUserDto): Promise<PublicUser> {
    const email = dto.email.trim().toLowerCase();
    const passwordHash = await hash(dto.password, ARGON2_OPTIONS);
    const rows = await guardDuplicate(
      this.db.query<UserRecord>(
        `INSERT INTO users (name, email, mobile, password_hash, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [dto.name.trim(), email, dto.mobile.trim(), passwordHash, dto.role],
      ),
      'An account with this email already exists',
    );
    return this.toPublicUser(rows[0]);
  }

  async updateUser(actorId: string, userId: string, dto: UpdateUserDto): Promise<PublicUser> {
    if (userId === actorId) {
      throw new ConflictException('You cannot change your own role or block your own account');
    }

    const result = await this.db.transaction(async (tx) => {
      const rows = await tx.query<UserRecord>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [
        userId,
      ]);
      const target = rows[0];
      if (!target) {
        throw new NotFoundException('Account no longer available');
      }

      const nextRole = dto.role ?? target.role;
      const nextBlocked = dto.blocked ?? Boolean(target.blocked_at);
      const nextName = dto.name?.trim() || target.name;
      const nextEmail = dto.email?.trim().toLowerCase() || target.email;
      const nextMobile = dto.mobile?.trim() || target.mobile;

      const wasActiveAdmin = target.role === 'admin' && !target.blocked_at;
      const willBeActiveAdmin = nextRole === 'admin' && !nextBlocked;

      if (wasActiveAdmin && !willBeActiveAdmin) {
        const admins = await tx.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM users
           WHERE role = 'admin' AND blocked_at IS NULL AND id <> $1`,
          [userId],
        );
        if (Number(admins[0]?.count ?? 0) === 0) {
          throw new ConflictException('At least one active admin account must remain');
        }
      }

      const updated = await guardDuplicate(
        tx.query<UserRecord>(
          `UPDATE users
           SET name = $2,
               email = $3,
               mobile = $4,
               role = $5,
               blocked_at = CASE WHEN $6 THEN COALESCE(blocked_at, now()) ELSE NULL END,
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [userId, nextName, nextEmail, nextMobile, nextRole, nextBlocked],
        ),
        'An account with this email already exists',
      );

      // Role, block and email changes take effect immediately: kill every session
      // so the next login issues a token with the new role (or none at all).
      await tx.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId],
      );

      return this.toPublicUser(updated[0]);
    });

    this.invalidateUserCache(userId);
    return result;
  }

  async resetUserPassword(actorId: string, userId: string, dto: ResetPasswordDto): Promise<void> {
    if (userId === actorId) {
      throw new ConflictException('Use the change-password form to update your own password');
    }
    const passwordHash = await hash(dto.newPassword, ARGON2_OPTIONS);
    await this.db.transaction(async (tx) => {
      const rows = await tx.query<UserRecord>(
        'UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1 RETURNING id',
        [userId, passwordHash],
      );
      if (rows.length === 0) {
        throw new NotFoundException('Account no longer available');
      }
      await tx.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId],
      );
    });
    this.invalidateUserCache(userId);
  }

  async deleteUser(actorId: string, userId: string): Promise<void> {
    if (userId === actorId) {
      throw new ConflictException('You cannot delete your own account');
    }

    await this.db.transaction(async (tx) => {
      const rows = await tx.query<UserRecord>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [
        userId,
      ]);
      const target = rows[0];
      if (!target) {
        throw new NotFoundException('Account no longer available');
      }

      if (target.role === 'admin' && !target.blocked_at) {
        const admins = await tx.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM users
           WHERE role = 'admin' AND blocked_at IS NULL AND id <> $1`,
          [userId],
        );
        if (Number(admins[0]?.count ?? 0) === 0) {
          throw new ConflictException('At least one active admin account must remain');
        }
      }

      await tx.query('DELETE FROM users WHERE id = $1', [userId]);
    });
    this.invalidateUserCache(userId);
  }

  async login(dto: LoginDto) {
    const rows = await this.db.query<UserRecord>(
      'SELECT * FROM users WHERE lower(email) = $1',
      [dto.email.trim().toLowerCase()],
    );
    const user = rows[0];
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.blocked_at) {
      throw new UnauthorizedException('This account has been blocked. Contact an administrator.');
    }
    const valid = await verify(user.password_hash, dto.password).catch(() => false);
    if (!valid) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.issueSession(this.db, user);
  }

  async rotateRefreshToken(token: string) {
    let payload: RefreshPayload;
    try {
      payload = await this.jwt.verifyAsync<RefreshPayload>(token, {
        secret: config.refreshSecret,
      });
    } catch {
      throw new UnauthorizedException('Session expired, please sign in again');
    }

    const tokenHash = sha256(token);

    return this.db.transaction(async (tx) => {
      // Atomically claim the active refresh token so concurrent refreshes cannot race.
      const claimed = await tx.query<{
        id: string;
        user_id: string;
        family_id: string;
      }>(
        `UPDATE refresh_tokens
            SET revoked_at = now()
          WHERE token_hash = $1
            AND revoked_at IS NULL
            AND expires_at >= now()
          RETURNING id, user_id, family_id`,
        [tokenHash],
      );

      const record = claimed[0];
      if (!record) {
        const existing = await tx.query<{
          id: string;
          family_id: string;
          revoked_at: Date | null;
          expires_at: Date;
        }>(
          'SELECT id, family_id, revoked_at, expires_at FROM refresh_tokens WHERE token_hash = $1',
          [tokenHash],
        );
        const found = existing[0];
        if (!found) {
          throw new UnauthorizedException('Session expired, please sign in again');
        }
        if (found.revoked_at) {
          // Token reuse: assume theft and burn the whole session family.
          await tx.query(
            'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
            [found.family_id],
          );
          throw new UnauthorizedException('Session revoked, please sign in again');
        }
        await tx.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [found.id]);
        throw new UnauthorizedException('Session expired, please sign in again');
      }

      const users = await tx.query<UserRecord>('SELECT * FROM users WHERE id = $1', [
        payload.sub,
      ]);
      if (users.length === 0 || users[0].blocked_at) {
        throw new UnauthorizedException('Account no longer available');
      }

      return this.issueSession(tx, users[0], record.family_id, record.id);
    });
  }

  async logout(token?: string): Promise<void> {
    if (!token) return;
    await this.db.query(
      'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [sha256(token)],
    );
  }

  async me(userId: string): Promise<PublicUser> {
    const rows = await this.db.query<UserRecord>('SELECT * FROM users WHERE id = $1', [userId]);
    if (rows.length === 0 || rows[0].blocked_at) {
      throw new UnauthorizedException('Account no longer available');
    }
    return this.toPublicUser(rows[0]);
  }

  async verifyAccessToken(token: string): Promise<AccessPayload> {
    try {
      return await this.jwt.verifyAsync<AccessPayload>(token, {
        secret: config.accessSecret,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }

  private async issueSession(
    db: QueryExecutor,
    user: UserRecord,
    familyId: string = randomUUID(),
    replacedId?: string,
  ) {
    const accessPayload: AccessPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      type: 'access',
    };
    const accessToken = await this.jwt.signAsync(accessPayload, {
      secret: config.accessSecret,
      expiresIn: config.accessTtlSeconds,
    });

    const jti = randomUUID();
    const refreshPayload: RefreshPayload = {
      sub: user.id,
      family: familyId,
      jti,
      type: 'refresh',
    };
    const refreshToken = await this.jwt.signAsync(refreshPayload, {
      secret: config.refreshSecret,
      expiresIn: `${config.refreshTtlDays}d`,
    });

    await db.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at, jti)
       VALUES ($1, $2, $3, now() + ($4 || ' days')::interval, $5)`,
      [user.id, sha256(refreshToken), familyId, String(config.refreshTtlDays), jti],
    );

    if (replacedId) {
      await db.query('UPDATE refresh_tokens SET replaced_by = $1 WHERE id = $2', [jti, replacedId]);
    }

    await db.query(
      "DELETE FROM refresh_tokens WHERE expires_at < now() - interval '7 days'",
    );

    return {
      accessToken,
      refreshToken,
      accessExpiresIn: config.accessTtlSeconds,
      user: this.toPublicUser(user),
    };
  }

  private toPublicUser(user: UserRecord): PublicUser {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      mobile: user.mobile,
      role: user.role,
      blocked: Boolean(user.blocked_at),
      createdAt: new Date(user.created_at).toISOString(),
    };
  }
}
