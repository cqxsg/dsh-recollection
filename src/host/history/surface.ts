import * as session from '@deepseek-ai/dsh-session';

type FoldSurface = (events: readonly session.SessionEvent[], projections?: readonly session.SessionMessageProjection[]) => session.SurfaceFoldResult;

const storePackage = '@deepseek-ai/dsh-session-store';
const provider: { foldSurface?: FoldSurface } = 'foldSurface' in session && typeof session.foldSurface === 'function'
  ? session
  : await import(storePackage);

if (typeof provider.foldSurface !== 'function') throw new Error(`DSH Recollection requires foldSurface from @deepseek-ai/dsh-session or ${storePackage}`);
export const foldSurface = provider.foldSurface;
