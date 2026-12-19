import { argumentsHash } from '../runtime/identity.js';
import type { SearchTerms } from '../protocol.js';

// An OR list is unordered. Preserve each pattern verbatim, including whitespace
// and the order of alternatives inside a single regex.
export function canonicalPatterns(patterns: string[]): string[] {
  // A search reuses the same sorted list across records and metadata fields.
  for (let i = 1; i < patterns.length; i++) {
    if (patterns[i - 1]! >= patterns[i]!) return [...new Set(patterns)].sort();
  }
  return patterns;
}

export function queryTermsId(terms: SearchTerms): string {
  return argumentsHash({ mode: terms.mode, patterns: canonicalPatterns(terms.patterns), case_sensitive: terms.mode === 'literal' && terms.case_sensitive,
    roles: [...new Set(terms.roles ?? ['user', 'assistant', 'tool'])].sort(), kinds: [...new Set(terms.kinds ?? ['message', 'tool_call', 'tool_result'])].sort() });
}
export const logicalQueryId = (terms: SearchTerms, rangeIdentity: unknown) => argumentsHash([queryTermsId(terms), rangeIdentity]);
