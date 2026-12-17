import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { MessageService } from 'primeng/api';
import { firstValueFrom } from 'rxjs';

import { AuthService } from '../services/auth.service';
import { SettingsService } from '../../features/admin/settings/settings.service';
import { MAPPING_SESSION_CLOSED_NOTICE } from '../constants/mapping-session.constants';

/**
 * projectEditSessionGuard — blocks the project edit form for non-admins while
 * the mapping session is closed (`system_settings.mapping_session_closed`).
 *
 * - admin: always allowed (admins keep editing project info).
 * - others: settings are fetched; if closed, warn and send the user back to the
 *   read-only project page.
 * - Fails open when the settings fetch errors: the backend returns 403
 *   MAPPING_SESSION_CLOSED on the PATCH and is the real authority.
 */
export const projectEditSessionGuard: CanActivateFn = async (route) => {
  const authService = inject(AuthService);
  const settingsService = inject(SettingsService);
  const messageService = inject(MessageService);
  const router = inject(Router);

  // Same race protection as authGuard: role is unknown until session recovery ends.
  await authService.initialized;

  if (authService.currentUser()?.role === 'admin') {
    return true;
  }

  try {
    const settings = await firstValueFrom(settingsService.getSettings());
    if (!settings.mappingSessionClosed) {
      return true;
    }
  } catch {
    return true;
  }

  messageService.add({
    severity: 'warn',
    summary: 'Mapping session concluded',
    detail: MAPPING_SESSION_CLOSED_NOTICE,
    life: 8000,
  });
  return router.createUrlTree(['/projects', route.paramMap.get('id')]);
};
