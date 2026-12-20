import { Router } from 'express';
import { z } from 'zod';
import { MOMENT_SIGNIFICANCE_KINDS } from '../../types/decision-moment.js';
import type { PreferenceStore } from '../../preferences.js';
import { displayPathOf } from '../../utils/iris-home.js';
import { validationErrorBody } from '../../utils/validation-errors.js';

/* PATCH body schema. Every field optional + strict (rejects unknown keys
 * to catch typos at the API boundary). Inner schemas mirror preferences.ts. */
const MomentFiltersPatchSchema = z
  .object({
    agentName: z.string().max(200).optional(),
    verdict: z.enum(['pass', 'fail', 'partial', 'unevaluated']).optional(),
    significanceKind: z.enum(MOMENT_SIGNIFICANCE_KINDS).optional(),
  })
  .strict();

const PatchSchema = z
  .object({
    autoLaunch: z.boolean().optional(),
    dismissedBanners: z.array(z.string().max(80)).optional(),
    theme: z.enum(['dark', 'light', 'system']).optional(),
    momentFilters: MomentFiltersPatchSchema.optional(),
    dismissedTours: z.array(z.string().max(80)).optional(),
    archivedMoments: z.array(z.string().max(200)).optional(),
    density: z.enum(['compact', 'comfortable']).optional(),
    sidebarCollapsed: z.boolean().optional(),
    notificationsLastSeen: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export function registerPreferencesRoutes(
  router: Router,
  store: PreferenceStore,
): void {
  /*
   * Responses deliberately omit store.path: the absolute path embeds the
   * OS username (install-path disclosure, CWE-209 — same class as PR
   * #286) and the frontend never read it. `displayPath` is the
   * username-free form (see displayPathOf).
   */
  router.get('/preferences', (_req, res) => {
    res.json({ preferences: store.read(), displayPath: displayPathOf(store.path) });
  });

  router.patch('/preferences', (req, res) => {
    try {
      const patch = PatchSchema.parse(req.body);
      const updated = store.patch(patch);
      res.json({ preferences: updated, displayPath: displayPathOf(store.path) });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json(validationErrorBody('Invalid preferences patch', err.issues));
        return;
      }
      throw err;
    }
  });
}
