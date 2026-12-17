import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { Request } from 'express';
import { SettingsService } from '../../modules/settings/settings.service';
import { UserRole } from '../../modules/users/enums/user-role.enum';
import {
  MAPPING_SESSION_CLOSED_CODE,
  MAPPING_SESSION_CLOSED_MESSAGE,
} from '../constants/mapping-session.constants';

/**
 * Freezes project-info edits (`PATCH /projects/:id/metadata`) once an admin
 * has concluded the annual mapping session
 * (`system_settings.mapping_session_closed`).
 *
 * Deliberately **admin-bypassing**: center reps and unit admins are stopped,
 * but the admin keeps editing project info after the round closes (data
 * clean-up on the concluded portfolio is an admin task). A caller with no
 * user or no role is NOT treated as a bypass — only an explicit `admin` role
 * skips the check.
 *
 * Kept separate from the role-blind `MappingSessionGuard` on purpose: that
 * guard freezes the negotiation surface for everyone (workflow_admin
 * included) and must stay role-blind, so the admin exception cannot be
 * folded into it. Also unrelated to `@MappingSessionExempt()` — that
 * decorator is read only by `MappingSessionGuard` and has no effect here.
 *
 * Applied per-handler, so it runs after the global `JwtAuthGuard`/
 * `RolesGuard`; unauthenticated or wrongly-roled callers still get the usual
 * 401/403 first. Reuses the same 403 payload (`MAPPING_SESSION_CLOSED` code +
 * approved message) so the web error interceptor renders it identically.
 */
@Injectable()
export class ProjectInfoSessionGuard implements CanActivate {
  private readonly logger = new Logger(ProjectInfoSessionGuard.name);

  constructor(private readonly settingsService: SettingsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: { role?: UserRole | null } }>();

    // Admin keeps editing project info regardless of the session state —
    // short-circuits before the settings lookup.
    if (request.user?.role === UserRole.ADMIN) return true;

    const closed = await this.settingsService.isMappingSessionClosed();
    if (!closed) return true;

    this.logger.warn(
      `Blocked ${request.method} ${request.originalUrl} for role "${request.user?.role ?? 'none'}" — mapping session is closed`,
    );

    throw new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      code: MAPPING_SESSION_CLOSED_CODE,
      message: MAPPING_SESSION_CLOSED_MESSAGE,
    });
  }
}
