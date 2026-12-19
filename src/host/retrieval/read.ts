import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { HistorySnapshot } from '../history/history.js';
import { RecallError, type ReadRequest, type RecallResult, type ResultItem, type AttachmentResult } from '../protocol.js';
import { recordLocator, recordKey, referencePlaceholder } from '../state/reference-store.js';
import { cursorPlaceholder, type CursorTarget } from '../state/cursors.js';
import { argumentsHash, nativeCallChecks } from '../runtime/identity.js';
import { fingerprintHistory, indexHistoryRecords, isSessionSnapshot, HistoryRecordCache, type CanonicalRecord } from '../history/records.js';
import type { RecallConfig } from '../runtime/config.js';
import type { Reservation } from '../state/budget.js';
import type { CallTimeline } from '../runtime/deadline.js';
import { recordDocument } from './matcher.js';
import { PageReferences } from './items.js';
import { historyPrefix, verifyHistoryCut, sourceFailure } from '../history/sources.js';
import { effectiveSpill, pageBudget, candidateTokens, unicodeBoundary, verifyPageOutput } from './output.js';
import type { PageCandidate } from '../runtime/guidance.js';
import { resultGuidance, type BusinessPage } from '../runtime/control.js';
import { recordAttachments, type AttachmentSource } from '../attachments/attachments.js';
import { readAttachment } from '../attachments/attachment-read.js';
import { retainedBytes, type MemoryHolder } from '../runtime/memory.js';

const MAX_PAGE_BATCH_RECORDS = 8;

interface ReadState {
  readPageTokens: number; fullHistory: boolean;
  sessionId: string; anchor: string; cursor: number; fingerprint: string; scope: 'record' | 'context' | 'turn';
  before: number; after: number; ids: string[]; units: { start: number; end: number }[]; gaps: string[]; boundaries: string[];
  textChars: (number | null)[];
  target?: 'attachments' | 'both'; files?: { record: CanonicalRecord; source: AttachmentSource }[];
  fileGaps: Map<number, string>;
  memory?: MemoryHolder | undefined;
}
function readUnits(ordered: ReturnType<typeof indexHistoryRecords>['records']): ReadState['units'] {
  // Merge overlapping event/pair intervals rather than moving nonadjacent partners together.
  const groups = new Map<string, number[]>();
  for (const [at, record] of ordered.entries()) for (const group of [`event:${record.origin.seq}`, ...(record.tool ? [`pair:${record.tool.pairId}`] : [])]) {
    const positions = groups.get(group) ?? []; positions.push(at); groups.set(group, positions);
  }
  const intervals = [...groups.values()].map(positions => ({ start: positions[0]!, end: positions.at(-1)! + 1 })).sort((a, b) => a.start - b.start || a.end - b.end);
  const units: ReadState['units'] = [];
  for (const interval of intervals) { const previous = units.at(-1); if (previous && interval.start < previous.end) previous.end = Math.max(previous.end, interval.end); else units.push(interval); }
  return units;
}

/** Persisted cursor locations survive reload; continuation still requires the issued fixed range. */
export class RecallReadEngine {
  private readonly states = new Map<string, ReadState>();
  private readonly issued = new Map<string, string>();
  private readonly cursorMemory = new Map<string, MemoryHolder>();
  private readonly caches = new Map<string, HistoryRecordCache>();
  private readonly queues = new Map<string, Promise<unknown>>();
  constructor(private readonly ctx: Context, readonly config: RecallConfig) {}
  private drop(sessionId: string) {
    for (const [key, state] of this.states) if (state.sessionId === sessionId) {
      this.states.delete(key); delete state.files; state.ids.length = 0; state.textChars.length = 0; state.units.length = 0; state.fileGaps.clear(); state.memory?.dispose();
    }
    for (const [cursor, id] of this.issued) if (id === sessionId) this.issued.delete(cursor);
    this.cursorMemory.get(sessionId)?.dispose(); this.cursorMemory.delete(sessionId);
    this.caches.get(sessionId)?.dispose(); this.caches.delete(sessionId);
  }
  clear() {
    for (const id of new Set([...this.caches.keys(), ...this.cursorMemory.keys(), ...[...this.states.values()].map(s => s.sessionId)])) this.drop(id);
  }
  run(request: ReadRequest, exec: ToolExecution, reservation: Reservation, timeline: CallTimeline): Promise<BusinessPage> {
    const sessionId = exec.agent!.session.id;
    const task = (this.queues.get(sessionId) ?? Promise.resolve()).then(async () => {
      try { return await this.read(request, exec, reservation, timeline); }
      finally { this.caches.get(sessionId)?.releaseMetadata(); }
    }).catch(error => { timeline.check(); throw sourceFailure(error, request.action === 'read' ? request.ref : request.cursor); });
    const tail = task.then(() => undefined, () => undefined); this.queues.set(sessionId, tail);
    void tail.then(() => { if (this.queues.get(sessionId) === tail) this.queues.delete(sessionId); });
    return task;
  }
  private cache(id: string): HistoryRecordCache {
    let cache = this.caches.get(id);
    if (!cache) { cache = new HistoryRecordCache(this.ctx.get('recallMemory')?.budget.hold(id, 'read-records', () => this.drop(id))); this.caches.set(id, cache); }
    return cache;
  }
  private stateBytes(state: ReadState): number {
    const excluded = new Set<object>(state.files?.map(file => file.record) ?? []);
    if (state.memory) excluded.add(state.memory);
    return retainedBytes(state, excluded);
  }
  private key(state: ReadState) {
    const base = [state.sessionId, state.anchor, state.cursor, state.fingerprint, state.scope, state.before, state.after, state.readPageTokens, state.fullHistory];
    return argumentsHash(state.target ? [...base, state.target, state.files!.map(f => [recordKey(recordLocator(f.record)), f.source.selector])] : base);
  }
  private async read(request: ReadRequest, exec: ToolExecution, reservation: Reservation, timeline: CallTimeline): Promise<BusinessPage> {
    timeline.check();
    const sessionId = exec.agent!.session.id;
    // Resolve the anchor, load all batches and bind attachment paths against one
    // immutable lease. Publish only once, outside the retryable snapshot scope.
    const draft = await timeline.retry(() => this.ctx.recallHistory.withSnapshot(sessionId,
      (snapshot, signal) => this.draft(request, exec, reservation, timeline, snapshot, signal),
      timeline.signal, { waitForQuiescence: true }));
    return { result: await this.publish(draft, timeline), pageTokens: draft.state.readPageTokens };
  }
  private async draft(request: ReadRequest, exec: ToolExecution, reservation: Reservation, timeline: CallTimeline, snapshot: HistorySnapshot, signal: AbortSignal) {
    const sessionId = exec.agent!.session.id;
    let cut = snapshot;
    let anchorRecord: CanonicalRecord | undefined;
    let state: ReadState, index = 0, offset = 0, fileIndex = 0;
    if (request.action === 'next') {
      const cursor = this.ctx.recallCursors.resolve(request.cursor, sessionId, 'read');
      const anchor = cursor.locator.anchorRef, known = this.states.get(cursor.locator.readStateId);
      index = cursor.locator.index; offset = cursor.locator.charOffset; fileIndex = cursor.kind === 'files' ? cursor.locator.fileIndex : 0;
      if (!known || known.sessionId !== sessionId || known.anchor !== anchor || !!known.target !== (cursor.kind === 'files') || !this.issued.has(cursor.pageId)) {
        // A saved locator recovers its verified anchor, never an assumed fixed range.
        await this.reference(anchor, snapshot, signal);
        throw new RecallError('stale_reference', 'The cursor mapping is available, but its fixed read range is no longer available.', true, `The original source remains verified: ref=${anchor}.`, cursor.pageId);
      }
      state = known;
      cut = historyPrefix(snapshot, state.cursor);
      if (await fingerprintHistory(cut, signal) !== state.fingerprint) throw new RecallError('stale_reference', 'Fixed read source changed; no cursor was advanced.', true);
      const checks = nativeCallChecks(exec.agent!.session);
      if (this.ctx.recallBudget.state(reservation.interaction)?.calls.some(c => c.page === cursor.pageId && c.state === 'completed' && checks.delivered(c))) throw new RecallError('duplicate_page', 'This fixed read page was already returned successfully.', true, 'The submitted cursor identifies the already delivered page.', cursor.pageId);
    } else {
      const info = await this.reference(request.ref, snapshot, signal);
      anchorRecord = info.record;
      const scope = request.target === 'attachments' ? 'record' : request.scope;
      const { contextBefore: before, contextAfter: after, readPageTokens, compatibilityMode: fullHistory = false } = timeline.settingsFor(this.config);
      // Never expand a compatibility hit into an injected session snapshot.
      // An explicit, verified anchor from an earlier search remains readable.
      const records = fullHistory && scope !== 'record'
        ? info.index.records.filter(r => r.id === info.record.id || !isSessionSnapshot(r)) : info.index.records;
      const position = records.findIndex(r => r.id === info.record.id);
      const first = scope === 'context' ? Math.max(0, position - before) : position;
      const last = scope === 'context' ? Math.min(records.length, position + after + 1) : position + 1;
      const selected = scope === 'turn' && info.record.origin.turn !== null
        ? records.filter(r => r.origin.turn === info.record.origin.turn) : records.slice(first, last);
      const ids = new Set(selected.map(r => r.id)), gaps = [...info.index.gaps];
      if (scope === 'turn' && info.record.origin.turn === null) gaps.push('turn_identity_unavailable');
      for (const record of selected) if (record.tool && request.target !== 'attachments') {
        const pair = info.index.pairs.find(p => p.id === record.tool!.pairId);
        if (pair?.status !== 'paired' && pair?.status !== 'result_excluded') gaps.push(`${record.tool.pairId}:${pair?.status ?? 'pair_unavailable'}`);
        if (pair) for (const id of [...pair.callRecordIds, ...pair.resultRecordIds]) ids.add(id);
      }
      const ordered = request.target === 'attachments' ? [] : records.filter(r => ids.has(r.id));
      state = { sessionId, anchor: request.ref, cursor: info.cursor, fingerprint: info.fingerprint, scope,
        fileGaps: new Map(), before, after, readPageTokens, fullHistory,
        ids: ordered.map(r => r.id), units: request.target === 'attachments' ? [] : readUnits(ordered), gaps: [...new Set(gaps)],
        textChars: ordered.map(r => r.textChars),
        boundaries: scope === 'context' ? [...(first === 0 ? ['history_start'] : []), ...(last === records.length ? ['fixed_snapshot_end'] : [])] : [] };
      if (request.target !== 'text') {
        const parents = new Set<string>(), invalid: string[] = [];
        const selections: { ref: string; key: string; selector: string }[] = [];
        for (const ref of new Set(request.attachments)) {
          const separator = ref.indexOf(':');
          if (separator < 0) { invalid.push(ref); continue; }
          try {
            const parent = this.ctx.recallReferences.resolve(ref.slice(0, separator), sessionId);
            if (!ids.has(parent.recordId)) { invalid.push(ref); continue; }
            parents.add(parent.recordId);
            selections.push({ ref, key: parent.recordKey, selector: ref.slice(separator + 1) });
          } catch (error) {
            if (error instanceof RecallError && error.code === 'stale_reference') invalid.push(ref); else throw error;
          }
        }
        // Projection failures take precedence over invalid refs, even if no parent was selected.
        const records = await this.load([...parents], cut, signal, anchorRecord);
        // IDs only narrow the load. Authenticate each selection against the actual parent and selector.
        const available = new Map(records.map(record => [recordKey(recordLocator(record)),
          new Map(recordAttachments(record, this.ctx.get('recallAttachments')).map(source => [source.selector, { record, source }]))]));
        const files: NonNullable<ReadState['files']> = [];
        for (const { ref, key, selector } of selections) {
          const file = available.get(key)?.get(selector);
          if (file) files.push(file); else invalid.push(ref);
        }
        if (invalid.length) throw new RecallError('invalid_attachment', 'Selected attachment does not belong to the verified original read range.', true,
          'attachments selects refs from the target record; both selects refs within the chosen text range.', argumentsHash(invalid.sort()));
        state.target = request.target; state.files = files;
      }
      const key = this.key(state), memory = this.ctx.get('recallMemory')?.budget.hold(sessionId, 'read-range', () => this.drop(sessionId));
      try { memory?.add(this.stateBytes(state), state.files?.map(file => file.record) ?? []); }
      catch (error) { memory?.dispose(); throw error; }
      state.memory = memory; this.states.get(key)?.memory?.dispose(); this.states.set(key, state);
    }
    return this.page(state, index, offset, exec, reservation, timeline, cut, signal, fileIndex, anchorRecord);
  }
  private async reference(ref: string, snapshot: HistorySnapshot, signal: AbortSignal) {
    const locator = this.ctx.recallReferences.resolve(ref, snapshot.header.id);
    const { formatVersion: format, historyId, seq, recordId: id, fingerprint } = locator;
    if (snapshot.header.version !== format) throw new RecallError('stale_reference', 'Native format differs from the source ref.', true);
    const index = indexHistoryRecords(snapshot, this.ctx.sessions.messageProjections, signal);
    if (index.historyId !== historyId || !index.records.some(r => r.id === id && r.origin.seq === seq)) throw new RecallError('stale_reference', 'Ref does not identify an eligible original native record.', true);
    const proof = await fingerprintHistory(snapshot, signal);
    const [record] = await this.load([id], snapshot, signal);
    if (!record || record.fingerprint !== fingerprint || recordKey(recordLocator(record)) !== locator.recordKey) throw new RecallError('stale_reference', 'Original record content/provenance no longer matches the source ref.', true, 'The reference is bound to the original record content and provenance.', ref);
    return { index, cursor: snapshot.cursor, fingerprint: proof, record };
  }
  private async load(ids: string[], cut: HistorySnapshot, signal: AbortSignal, anchor?: CanonicalRecord): Promise<readonly CanonicalRecord[]> {
    if (anchor && (ids.length === 0 || (ids.length === 1 && ids[0] === anchor.id))) {
      signal.throwIfAborted();
      // A projection can fail on a later fold of the same immutable events.
      const projections = this.ctx.sessions.messageProjections;
      // Offloads still require a projection if its provider was just unregistered.
      const needsProjection = cut.events.some(event => (event.type as string) === 'image/offload' || projections.some(p => p.type === event.type));
      if (!needsProjection) return ids.length ? [anchor] : [];
    }
    const cache = this.cache(cut.header.id);
    while (true) {
      signal.throwIfAborted();
      const batch = await cache.prepareBatch(cut, this.ctx.sessions.messageProjections, { selection: { kind: 'records', recordIds: ids } }, signal);
      if (batch.status === 'complete') return cache.records(batch);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  private async page(state: ReadState, initialIndex: number, initialOffset: number, exec: ToolExecution, reservation: Reservation, timeline: CallTimeline, cut: HistorySnapshot, signal: AbortSignal, initialFile: number, anchor?: CanonicalRecord) {
    const references = new PageReferences(this.ctx.recallReferences, this.ctx.get('recallAttachments'));
    const files = state.files ?? [];
    if (initialIndex < 0 || initialIndex > state.ids.length || initialOffset < 0 || initialFile > files.length || initialFile < 0
      || initialIndex === state.ids.length && (initialOffset !== 0 || initialFile === files.length)) throw new RecallError('stale_reference', 'Read cursor is outside the fixed range.', true);
    const limit = pageBudget(timeline.config, 'read', effectiveSpill(this.ctx, exec), state.readPageTokens);
    const attachmentResults: AttachmentResult[] = []; let atFile = initialFile;
    const draft = (items: ResultItem[], index: number, results = attachmentResults, fileIndex = atFile): PageCandidate => ({
      status: 'ok', readComplete: index === state.ids.length, sourceComplete: !state.gaps.length && ![...state.fileGaps].some(([i]) => i < initialFile) && results.every(r => r.state === 'accessible'),
      range: `${state.scope}: ${state.ids.length} fixed canonical records in native order`,
      gaps: [...state.gaps, ...[...state.fileGaps].filter(([i]) => i < initialFile).map(([i, state]) => `attachment:${i}:${state}`), ...results.flatMap((r, i) => r.state === 'accessible' ? [] : [`attachment:${initialFile + i}:${r.state}`])], boundaries: state.boundaries,
      start: initialIndex, end: index, remaining: state.ids.length - index, items,
      ...(state.target ? { textRequested: state.target === 'both', attachmentResults: results, attachmentsComplete: fileIndex === files.length,
        attachmentStart: initialFile, attachmentEnd: fileIndex, attachmentsRemaining: files.length - fileIndex } : {}),
      ...(index < state.ids.length || fileIndex < files.length ? { nextCursor: cursorPlaceholder(state.target ? 'files' : 'read') } : {}),
    });
    const build = (items: ResultItem[], index: number) => resultGuidance({
      ...draft(items, index), ...this.ctx.recallBudget.previewCompletion(reservation),
    });
    for (; atFile < files.length; atFile++) {
      timeline.check(); const file = files[atFile]!;
      const result = references.attachment(file.record, await readAttachment(this.ctx, exec.agent!.ctx, cut, file.record, file.source, this.config, signal, referencePlaceholder));
      timeline.check();
      const candidate = draft([], initialIndex, [...attachmentResults, result], atFile + 1);
      if (candidateTokens(candidate) > limit) {
        if (!attachmentResults.length) throw new RecallError('output_budget_too_small', 'One complete attachment status and its source/cursor exceed the output budget.');
        break;
      }
      attachmentResults.push(result);
    }
    let index = initialIndex, offset = initialOffset;
    const items: ResultItem[] = [];
    let batch: readonly CanonicalRecord[] = [], batchStart = initialIndex, batchLimit = MAX_PAGE_BATCH_RECORDS;
    while (atFile === files.length && index < state.ids.length) {
      timeline.check();
      const unit = state.units.find(u => u.start <= index && index < u.end)!;
      const pending: ResultItem[] = [];
      let at = index, within = offset, overflow: { record: CanonicalRecord; text: string } | undefined;
      while (at < unit.end) {
        timeline.check();
        if (at >= batchStart + batch.length) {
          // Compare UTF-16 units with remaining tokens to estimate how far to prefetch.
          // The serialized result determines what fits on the page.
          const available = limit - candidateTokens(draft([...items, ...pending], at));
          let chars = state.textChars[at] ?? Infinity, end = at + 1;
          while (end < state.ids.length && end - at < batchLimit && chars + (state.textChars[end] ?? Infinity) <= available) {
            chars += state.textChars[end]!; end++;
          }
          try { batch = await this.load(state.ids.slice(at, end), cut, signal, anchor); }
          catch (error) {
            if (end === at + 1 || !(error instanceof RecallError) || error.code !== 'cache_resource_limit') throw error;
            batchLimit = 1;
            batch = await this.load([state.ids[at]!], cut, signal, anchor);
          }
          batchStart = at;
        }
        const record = batch[at - batchStart]!, text = recordDocument(record).body;
        if (within > text.length || unicodeBoundary(text, within) !== within) throw new RecallError('stale_reference', 'Read cursor is outside a Unicode-safe record position.', true);
        const item = references.item(record, text.slice(within), within, text.length, text.length);
        if (candidateTokens(draft([...items, ...pending, item], at + 1)) > limit) { overflow = { record, text }; break; }
        pending.push(item); at++; within = 0;
      }
      if (!overflow) { items.push(...pending); index = at; offset = 0; continue; }
      if (items.length || attachmentResults.length) break; // Keep the next whole event/interaction for a fresh page.
      if (pending.length) { items.push(...pending); index = at; offset = within; break; }
      const { record, text } = overflow;
      const candidate = (length: number) => {
        const end = unicodeBoundary(text, Math.min(text.length, within + length));
        return { end, item: references.item(record, text.slice(within, end), within, end, text.length) };
      };
      let low = 0, high = text.length - within;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2), c = candidate(middle);
        const endIndex = c.end === text.length ? at + 1 : at;
        if (candidateTokens(draft([c.item], endIndex)) <= limit) low = middle; else high = middle - 1;
      }
      let c = candidate(low);
      if (c.end < text.length) {
        const tail = c.item.content; const boundary = Math.max(tail.lastIndexOf('\n'), tail.lastIndexOf('。'), tail.lastIndexOf('. '));
        if (boundary >= Math.floor(tail.length / 2)) c = candidate(boundary + 1);
      }
      if (c.end === within && within < text.length) throw new RecallError('output_budget_too_small', 'Required source and read cursor leave no room for even one Unicode scalar.');
      index = c.end === text.length ? at + 1 : at; offset = c.end === text.length ? 0 : c.end;
      verifyPageOutput(build([c.item], index), limit); items.push(c.item); break;
    }
    const result = verifyPageOutput(build(items, index), limit);
    return { result, references, state, attachmentResults, initialFile, index, offset, atFile, limit };
  }
  private async publish(draft: Awaited<ReturnType<RecallReadEngine['draft']>>, timeline: CallTimeline): Promise<RecallResult> {
    const { result, references, state, attachmentResults, initialFile, index, offset, atFile, limit } = draft;
    await references.publish(result, state.sessionId, timeline.signal);
    const fileGaps = new Map(state.fileGaps);
    attachmentResults.forEach((file, i) => { if (file.state === 'accessible') fileGaps.delete(initialFile + i); else fileGaps.set(initialFile + i, file.state); });
    state.memory?.resize(this.stateBytes({ ...state, fileGaps })); state.fileGaps = fileGaps;
    if (result.nextCursor) {
      const locator = { anchorRef: state.anchor, readStateId: this.key(state), index, charOffset: offset };
      const target: CursorTarget = state.target ? { sessionId: state.sessionId, kind: 'files', locator: { ...locator, fileIndex: atFile } }
        : { sessionId: state.sessionId, kind: 'read', locator };
      const cursor = await this.ctx.recallCursors.issue(target, timeline.signal);
      timeline.check(); result.nextCursor = cursor.handle;
      verifyPageOutput(result, limit);
      if (!this.issued.has(cursor.pageId)) {
        let memory = this.cursorMemory.get(state.sessionId);
        if (!memory) {
          memory = this.ctx.get('recallMemory')?.budget.hold(state.sessionId, 'read-cursors', () => this.drop(state.sessionId));
          if (memory) this.cursorMemory.set(state.sessionId, memory);
        }
        memory?.add(48 + retainedBytes(cursor.pageId) + retainedBytes(state.sessionId)); this.issued.set(cursor.pageId, state.sessionId);
      }
    }
    await verifyHistoryCut(this.ctx, state.sessionId, state.cursor, state.fingerprint, timeline);
    return verifyPageOutput(result, limit);
  }
}
