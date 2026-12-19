import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import { fullyQualifiedWindowsPath } from './historical-path.js';

interface DirectoryPoint { seq: number; cwd: string | undefined; }
const timelines = new WeakMap<readonly SessionEvent[], readonly DirectoryPoint[]>();
const directory = (value: unknown): string | undefined => typeof value === 'string' && fullyQualifiedWindowsPath(value) ? value : undefined;

/** A bounded index owned by the immutable event array; never asks the live directory service. */
export function historicalDirectory(header: SessionHeader, events: readonly SessionEvent[], seq: number, inherited = 0): string | undefined {
  if (seq < inherited || events[seq]?.seq !== seq) return;
  let points = timelines.get(events);
  if (!points) {
    const built: DirectoryPoint[] = [];
    for (const [index, event] of events.entries()) {
      if (event.seq !== index) return; // A partial prefix cannot establish a directory.
      if ((event.type as string) === 'working-directory/change') built.push({ seq: event.seq, cwd: directory((event.data as { cwd?: unknown }).cwd) });
    }
    points = built; timelines.set(events, points);
  }
  let lo = 0, hi = points.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (points[mid]!.seq <= seq) lo = mid + 1; else hi = mid; }
  return lo ? points[lo - 1]!.cwd : directory(header.cwd);
}

/** Count all declarations, executions and original results for this key before
 * comparing arguments. A conflicting path must not hide a duplicate ID. */
export function toolPair(events: readonly SessionEvent[], turn: number, step: number, callId: string) {
  let declaration: SessionEvent<'assistant/message'> | undefined, blockIndex = -1;
  let call: SessionEvent<'tool/call'> | undefined, result: SessionEvent<'tool/result'> | undefined;
  for (const event of events) {
    if (event.type !== 'assistant/message' && event.type !== 'tool/call' && event.type !== 'tool/result') continue;
    if (event.data.turn !== turn || event.data.step !== step) continue;
    if (event.type === 'tool/call') {
      if (event.data.callId !== callId) continue;
      if (call) return;
      call = event;
    } else if (event.surfaceOp === 'append' && event.type === 'assistant/message') {
      for (const [index, block] of event.data.message.content.entries()) {
        if (block.type !== 'tool-call' || block.id !== callId) continue;
        if (declaration) return;
        declaration = event; blockIndex = index;
      }
    } else if (event.surfaceOp === 'append' && event.type === 'tool/result' && event.data.message.toolCallId === callId) {
      if (result) return;
      result = event;
    }
  }
  if (!declaration || !call || !result || declaration.seq >= call.seq || call.seq >= result.seq) return;
  const block = declaration.data.message.content[blockIndex], source = result.data.message.source;
  if (block?.type !== 'tool-call' || block.name !== call.data.name || block.arguments !== call.data.arguments
    || source?.kind !== 'tool' || source.callId !== callId || result.sourceEventSeqs?.filter(seq => seq === call.seq).length !== 1) return;
  return { declaration, blockIndex, result };
}

/** Relative tool paths are safe only once execution settled without an intervening directory transition. */
export function toolDirectory(header: SessionHeader, events: readonly SessionEvent[], declaration: SessionEvent, callId: string, inherited = 0): string | undefined {
  if (declaration.type !== 'assistant/message' || declaration.seq < inherited) return;
  const pair = toolPair(events, declaration.data.turn, declaration.data.step, callId);
  if (!pair || pair.declaration.seq !== declaration.seq) return;
  return pairedToolDirectory(header, events, pair, inherited);
}

export type ToolPair = NonNullable<ReturnType<typeof toolPair>>;
export function pairedToolDirectory(header: SessionHeader, events: readonly SessionEvent[], pair: ToolPair, inherited: number) {
  const { declaration } = pair;
  if (events.some(e => e.seq > declaration.seq && e.seq <= pair.result.seq && (e.type as string) === 'working-directory/change')) return;
  return historicalDirectory(header, events, declaration.seq, inherited);
}
