import { z } from 'dsh-recollection-zod';
import { bounds, numericKeys, numericSettings, type NumericSetting } from '../../shared/settings.js';

export const DEFAULT_CACHE_MIB = numericSettings.cacheMiB.default;
export const MAX_TIMER_MS = 2_147_483_647;
const timerMs = z.number().int().positive().max(MAX_TIMER_MS);

function numericOption(key: NumericSetting) {
  const { min, max } = bounds(key);
  return z.number().int().min(min).max(max).default(numericSettings[key].default);
}
const numbers = Object.fromEntries(numericKeys.map(key => [key, numericOption(key)])) as Record<NumericSetting, ReturnType<typeof numericOption>>;

export const recallConfig = z.strictObject({
  ...numbers, compatibilityMode: z.boolean().default(false),
  spillRatio: z.number().positive().max(0.8).default(0.8),
  prepareMs: timerMs.default(15000), businessMs: timerMs.default(55000),
  outerMs: timerMs.default(60000), workerPath: z.string().min(1).optional(), rgPath: z.string().optional(),
  hashAttempts: z.number().int().positive().default(2), hashActiveMs: z.number().int().positive().default(15000),
}).superRefine((c, ctx) => {
  if (c.rgPath !== undefined) ctx.addIssue({ code: 'custom', path: ['rgPath'], message: 'rgPath is obsolete: remove it to use the packaged worker, or set workerPath to the matching verified worker binary.' });
  if (c.prepareMs > c.businessMs || c.outerMs - c.businessMs < 5000) ctx.addIssue({ code: 'custom', message: 'prepareMs <= businessMs and at least 5000ms cleanup margin are required' });
});
type ResolvedConfig = Readonly<z.infer<typeof recallConfig>>;
export type RecallConfig = Omit<ResolvedConfig, 'compatibilityMode'> & { readonly compatibilityMode?: boolean };
export const loadRecallConfig = (raw: unknown = {}): ResolvedConfig => Object.freeze(recallConfig.parse(raw));
