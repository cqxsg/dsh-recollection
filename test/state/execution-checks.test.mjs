import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecallBudgetService, RecallCallController, RecallSearchEngine, loadRecallConfig } from '../../lib/index.js';

function history() {
  const events = [], offsets = [];
  const add = (type, data, sourceEventSeqs) => {
    const seq = events.length;
    events.push({ type, seq, data, sourceEventSeqs }); return seq;
  };
  const call = (id, step = 1) => add('tool/call', { turn: 1, step, callId: id, name: 'recall_search', arguments: '{}' });
  const result = (seq, value) => add('tool/result', { message: {
    toolCallId: events[seq].data.callId, content: [{ type: 'text', text: JSON.stringify(value) }],
  } }, [seq]);
  // A reused inherited ID must not make the new native call ambiguous.
  result(call('current'), {});
  const session = { id: 's', inheritedEventCount: events.length, snapshotEvents(offset) {
    offsets.push(offset); return events.slice(offset);
  } };
  add('turn/start', { turn: 1 }); add('step/start', { turn: 1, step: 1 });
  add('user/message', { id: 'i', source: { kind: 'user' } });
  return { session, call, result, offsets };
}

test('reservation indexes full history only once after flush and only with prior failures', async () => {
  for (const count of [0, 1, 6, 10]) {
    const { session, call, result, offsets } = history();
    const config = loadRecallConfig({ searches: 12 });
    const calls = Array.from({ length: count }, (_, i) => {
      const callId = 'failed-' + i, eventSeq = call(callId);
      result(eventSeq, { status: 'error', message: 'invalid', code: 'invalid_pattern', items: [], budget: { revision: 1 }, scanComplete: false });
      return { kind: 'direct', eventSeq, turn: 1, step: 1, callId, rootCallId: callId, name: 'recall_search', argsHash: 'hash',
        state: 'failed', authorized: true, charge: 'search', code: 'invalid_pattern', invalidKey: callId };
    });
    const row = { version: 1, sessionId: 's', interactionId: 'i', anchorSeq: 4, revision: count,
      limits: { searches: 12, shared: 12, freePages: 2, paidPages: 2 }, searches: 12 - count, shared: 12 - count, paidPages: 0,
      actualCalls: count, closed: false, queries: [], calls, invalid: calls.map(c => c.invalidKey) };
    const budget = Object.assign(Object.create(RecallBudgetService.prototype), {
      config, initialLimits: new WeakMap(), pending: new Set(), queues: new Map(), table: { get: () => row, put: async () => {} },
      ctx: { sessions: { flush: async () => { assert.deepEqual(offsets, [2]); return true; } } },
    });
    call('current', 2);
    const reservation = await budget.reserve({ agent: { session }, name: 'recall_search', callId: 'current',
      rootCallId: 'current', arguments: {} }, { check() {} }, { kind: 'search' });
    assert.deepEqual([...reservation.invalidFeedback.keys], row.invalid);
    assert.deepEqual(offsets, count ? [2, undefined] : [2]);
  }
});

test('terminal events release settled claims together without indexing an unrelated session', () => {
  const { session, call, result, offsets } = history(), handlers = new Map();
  const controller = new RecallCallController({
    on: (name, handler) => handlers.set(name, handler), tools: { guard() {} }, effect() {}, get() {},
  }, loadRecallConfig(), { names: new Map() });
  const event = handlers.get('session/event');
  for (let i = 0; i < 3; i++) {
    const eventSeq = call('claim-' + i);
    controller.pages.set(i, { key: i, exec: { agent: { session } }, reservation: { call: { eventSeq } } });
    if (i < 2) result(eventSeq, { status: 'error' });
  }
  event({ ...session }, { type: 'tool/result' });
  assert.deepEqual(offsets, []);
  event(session, { type: 'tool/result' });
  assert.deepEqual(offsets, [undefined]);
  assert.deepEqual([...controller.pages.keys()], [2]);
});

test('continuation checks share one full snapshot and see the next decision afresh', async () => {
  const { session, call, result, offsets } = history(), calls = [];
  const engine = new RecallSearchEngine({ get() {}, recallBudget: { state: () => ({ calls }) } }, loadRecallConfig());
  const query = { sessionId: session.id, id: 'q', complete: true, issued: new Set(), matches: [] };
  engine.queries.set(query.id, query);
  const canContinue = () => engine.canContinue({ id: session.id, session }, query.id);
  try {
    assert.equal(canContinue(), false);
    assert.deepEqual(offsets.splice(0), [2]);
    for (let i = 0; i < 3; i++) {
      const page = 'p' + i, eventSeq = call('reused', i + 1);
      calls.push({ name: 'recall_search', eventSeq, state: 'completed', page });
      query.issued.add(page);
      if (i === 2) assert.equal(canContinue(), true);
      result(eventSeq, { status: 'ok', scanComplete: true, items: [], budget: {}, allowed_actions: [] });
    }
    assert.deepEqual(offsets.splice(0), [2, undefined]);
    assert.equal(canContinue(), false);
    assert.deepEqual(offsets, [2, undefined]);
  } finally { await engine.dispose(); }
});
