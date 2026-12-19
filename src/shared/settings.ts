// Only these fields belong to the editable DSH preference layer.
export const numericSettings = {
  previewTokens: { min: 1, default: 300 },
  searchPageTokens: { min: 1, default: 2000 },
  readPageTokens: { min: 1, default: 2000 },
  contextBefore: { min: 0, default: 2 },
  contextAfter: { min: 0, default: 2 },
  searches: { min: 0, default: 6 },
  shared: { min: 0, default: 12 },
  freePages: { min: 0, default: 2 },
  paidPages: { min: 0, default: 2 },
  cacheMiB: { min: 1, max: 1024, default: 512 },
} as const;

export type NumericSetting = keyof typeof numericSettings;
export const numericKeys = Object.keys(numericSettings) as NumericSetting[];
export type RecallPreferences = Record<NumericSetting, number> & { compatibilityMode: boolean };
export interface Preferences { prewarm: boolean; recall: RecallPreferences; }

export function bounds(key: NumericSetting) {
  const field = numericSettings[key];
  return { min: field.min, max: 'max' in field ? field.max : Number.MAX_SAFE_INTEGER };
}
