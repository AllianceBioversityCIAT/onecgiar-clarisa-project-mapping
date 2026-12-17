/**
 * Unit tests for ProjectInfoSessionGuard.
 *
 * Pins the rules for project-info edits (`PATCH /projects/:id/metadata`)
 * under the annual mapping-session kill switch:
 *  1. Session open → every role passes.
 *  2. Session closed → center_rep and unit_admin get the same 403 payload
 *     as MappingSessionGuard (`MAPPING_SESSION_CLOSED` + approved notice).
 *  3. Session closed → admin passes, without the settings row being read.
 *  4. Session closed → a missing user / role is blocked, not bypassed.
 */
import { ExecutionContext, ForbiddenException } from '@nestjs/common';

import { ProjectInfoSessionGuard } from './project-info-session.guard';
import {
  MAPPING_SESSION_CLOSED_CODE,
  MAPPING_SESSION_CLOSED_MESSAGE,
} from '../constants/mapping-session.constants';
import { SettingsService } from '../../modules/settings/settings.service';
import { UserRole } from '../../modules/users/enums/user-role.enum';

/** Minimal ExecutionContext double exposing only what the guard reads. */
function makeContext(user: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        method: 'PATCH',
        originalUrl: '/projects/1/metadata',
        user,
      }),
    }),
  } as unknown as ExecutionContext;
}

const CLOSED_PAYLOAD = {
  response: {
    statusCode: 403,
    code: MAPPING_SESSION_CLOSED_CODE,
    message: MAPPING_SESSION_CLOSED_MESSAGE,
  },
};

describe('ProjectInfoSessionGuard', () => {
  let settings: { isMappingSessionClosed: jest.Mock };
  let guard: ProjectInfoSessionGuard;

  beforeEach(() => {
    settings = { isMappingSessionClosed: jest.fn().mockResolvedValue(false) };
    guard = new ProjectInfoSessionGuard(settings as unknown as SettingsService);
  });

  describe('when the session is open', () => {
    it.each([UserRole.ADMIN, UserRole.UNIT_ADMIN, UserRole.CENTER_REP])(
      'allows %s',
      async (role) => {
        await expect(guard.canActivate(makeContext({ role }))).resolves.toBe(
          true,
        );
      },
    );
  });

  describe('when the session is closed', () => {
    beforeEach(() => {
      settings.isMappingSessionClosed.mockResolvedValue(true);
    });

    it.each([UserRole.CENTER_REP, UserRole.UNIT_ADMIN])(
      'blocks %s with the approved notice',
      async (role) => {
        const ctx = makeContext({ role });
        await expect(guard.canActivate(ctx)).rejects.toThrow(
          ForbiddenException,
        );
        await expect(guard.canActivate(ctx)).rejects.toMatchObject(
          CLOSED_PAYLOAD,
        );
        // The literal the web error interceptor branches on.
        await expect(guard.canActivate(ctx)).rejects.toMatchObject({
          response: { code: 'MAPPING_SESSION_CLOSED' },
        });
      },
    );

    it('allows admin without consulting the settings row', async () => {
      await expect(
        guard.canActivate(makeContext({ role: UserRole.ADMIN })),
      ).resolves.toBe(true);
      expect(settings.isMappingSessionClosed).not.toHaveBeenCalled();
    });

    it.each([
      ['no user', undefined],
      ['a user with a null role', { role: null }],
      ['a user with no role key', {}],
    ])('blocks %s (not treated as a bypass)', async (_label, user) => {
      await expect(guard.canActivate(makeContext(user))).rejects.toMatchObject(
        CLOSED_PAYLOAD,
      );
    });
  });
});
