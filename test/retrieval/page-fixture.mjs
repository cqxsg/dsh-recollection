import { CallTimeline, HistoryRecordCache, RecallError, cursorPageId, cursorPlaceholder, fingerprintHistory, loadRecallConfig, parseRequest, recordKey, recordLocator } from '../../lib/index.js';
import { sessionCut } from '../../support/fixtures/range.mjs';

// Exercise the engines with real canonical records and deterministic in-memory handles.
export async function pageFixture(session, { projections = [], memory, config = {} } = {}) {
  const cut = sessionCut(session), cache = new HistoryRecordCache();
  const selection = { kind: 'events', eventSeqs: cut.events.map(e => e.seq) };
  let batch;
  do { batch = await cache.prepareBatch(cut, projections, { selection }); } while (batch.status !== 'complete');
  const records = cache.records(batch);
  cache.dispose();
  const refs = new Map(), cursors = new Map();
  const ctx = {
    tools: {}, registry: new Map(), sessions: { messageProjections: projections },
    get: key => key === 'recallMemory' && memory ? { budget: memory } : undefined,
    recallHistory: { withSnapshot: (_id, run, signal) => run(sessionCut(session), signal) },
    recallReferences: {
      issue(locator) {
        const key = recordKey(locator), handle = 'rr2_' + key.slice(0, 22);
        const ref = { ...locator, recordKey: key, handle };
        refs.set(handle, ref); return ref;
      },
      resolve(handle) {
        if (!refs.has(handle)) throw new RecallError('stale_reference', 'Unknown test reference');
        return refs.get(handle);
      },
    },
    recallCursors: {
      issue(target) {
        const pageId = cursorPageId(target), handle = cursorPlaceholder(target.kind).slice(0, 4) + pageId.slice(0, 22);
        const cursor = { ...target, pageId, handle };
        cursors.set(handle, cursor); return cursor;
      },
      resolve: handle => cursors.get(handle),
    },
    recallBudget: {
      state: () => undefined,
      previewCompletion: () => ({ budget: { revision: 2, search_remaining: 5, shared_remaining: 11,
        query_pages_remaining: 0, paid_pages_remaining: 2, actual_calls: 1, closed: false }, allowed_actions: ['read'] }),
    },
  };
  const handles = records.map(record => ctx.recallReferences.issue(recordLocator(record)).handle);
  const run = async (engine, request, signal = new AbortController().signal) => {
    const timeline = new CallTimeline(engine.config, signal);
    try {
      const input = parseRequest(engine.matcher ? 'search' : 'read', request);
      return (await engine.run(input, { agent: { session, ctx } }, { interaction: { sessionId: session.id } }, timeline)).result;
    } finally { timeline.dispose(); }
  };
  return { ctx, config: loadRecallConfig(config), records, handles, cursors, run };
}

export async function searchFixture(session, options) {
  const fixture = await pageFixture(session, options);
  const { ctx, records } = fixture, cut = sessionCut(session);
  const fingerprint = await fingerprintHistory(cut, new AbortController().signal);
  ctx.recallPreparation = {
    wait: () => ({ cursor: cut.cursor, fingerprint, batch: { range: {}, historyId: records[0].origin.historyId } }),
    records: () => records,
  };
  ctx.recallBudget.associate = () => {};
  return fixture;
}
