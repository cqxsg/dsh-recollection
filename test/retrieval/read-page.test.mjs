import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Session } from '@deepseek-ai/dsh-session';
import { RecallReadEngine, RecallMemoryBudget, recordLocator, startPerformanceCapture } from '../../lib/index.js';
import { rangeFixture, text, image, file } from '../../support/fixtures/range.mjs';
import { pageFixture } from './page-fixture.mjs';

test('compatibility context and turn reads skip injected snapshots but retain direct source verification', async () => {
  const session = Session.create('snapshot'), h = rangeFixture(session);
  h.append('turn/start', { turn: 1 });
  h.user([text('my question')]);
  h.user([text('injected copy')], { kind: 'session-reference' });
  h.assistant([text('answer')]);
  const f = await pageFixture(session, { config: { compatibilityMode: true, contextAfter: 1 } });
  const engine = new RecallReadEngine(f.ctx, f.config);
  try {
    for (const scope of ['context', 'turn']) {
      const result = await f.run(engine, { action: 'read', scope, ref: f.handles[0] });
      assert.deepEqual(result.items.map(i => i.content), ['my question', 'answer']);
    }
    const verified = await f.run(engine, { action: 'read', ref: f.handles[1] });
    assert.equal(verified.items[0].content, 'injected copy');
  } finally { engine.clear(); }
});

test('one attachment in a large turn fits without extracting the entire turn', async () => {
  const session = Session.create('a'), h = rangeFixture(session);
  for (let i = 0; i < 100; i++) h.assistant([text('x'.repeat(50)), ...(i ? [] : [file])]);
  const memory = new RecallMemoryBudget({ limitBytes: 100000 });
  const f = await pageFixture(session, { memory }), engine = new RecallReadEngine(f.ctx, f.config);
  const ref = f.handles[0], attachments = [ref + ':a1'];
  try {
    const page = await f.run(engine, { action: 'read', target: 'both', scope: 'turn', ref, attachments });
    assert.equal(page.attachmentResults[0].sourceRef, ref);
    assert.ok(page.items.length > 1 && page.nextCursor);
    assert.ok(engine.caches.get(session.id).stats().records < 100);
    const [state] = engine.states.values();
    assert.equal(state.memory.bytes, engine.stateBytes(state));
    assert.equal(state.fileGaps.get(0), 'unreachable');
    await f.run(engine, { action: 'read', target: 'attachments', ref, attachments });
    assert.deepEqual([...engine.states.values()].at(-1).units, []);
  } finally { engine.clear(); }
});

test('paired records preserve selection order and invalid identity covers every rejected ref', async () => {
  const session = Session.create('pairs'), h = rangeFixture(session);
  const x = h.callBlock('x', 'read', '{"file_path":"x.txt"}'), y = h.callBlock('y');
  h.assistant([x, y]); const logX = h.callLog(x), logY = h.callLog(y);
  h.result(y, logY, [file]); h.result(x, logX, [file, image('another')]);
  const f = await pageFixture(session), engine = new RecallReadEngine(f.ctx, f.config);
  const [ref, , other, paired] = f.handles;
  const select = attachments => f.run(engine, { action: 'read', target: 'both', ref, attachments });
  try {
    const valid = [paired + ':a1', ref + ':t0', paired + ':a0'];
    const page = await select([...valid, valid[0]]);
    assert.deepEqual(page.items.map(i => i.ref), [ref, paired]);
    assert.deepEqual(page.attachmentResults.map(a => a.ref), valid);
    const old = f.ctx.recallReferences.issue({ ...recordLocator(f.records[3]), fingerprint: '0'.repeat(64) });
    const bad = ['broken', 'expired:a0', other + ':a0', old.handle + ':a0', paired + ':a8'];
    const key = createHash('sha256').update(JSON.stringify([...bad].sort())).digest('hex');
    for (const refs of [bad, [...bad].reverse().concat(bad[0], ...valid)]) {
      await assert.rejects(select(refs), { code: 'invalid_attachment', invalidIdentity: key });
    }
    const failure = new Error('store unavailable');
    const resolve = f.ctx.recallReferences.resolve;
    f.ctx.recallReferences.resolve = handle => { if (handle === paired) throw failure; return resolve(handle); };
    await assert.rejects(select(valid), error => error === failure);
  } finally { engine.clear(); }
});

test('a single verified text anchor needs only the index and first cache classification', async () => {
  const session = Session.create('x');
  rangeFixture(session).user([text('x'.repeat(20))]);
  const f = await pageFixture(session), engine = new RecallReadEngine(f.ctx, f.config);
  const capture = startPerformanceCapture();
  try {
    const page = await f.run(engine, { action: 'read', ref: f.handles[0] });
    assert.equal(page.items[0].content, 'x'.repeat(20));
    const { aggregates } = capture.snapshot();
    assert.equal(aggregates['records.classify'].started, 1);
    assert.equal(aggregates['records.extract'].counters.preparedRecords, 1);
  } finally { capture.stop(); engine.clear(); }
});

test('only validated read results preview completion, including the truncated fragment', async () => {
  for (const [size, count] of [[20, 1], [50000, 2]]) {
    const session = Session.create('x');
    rangeFixture(session).user([text('x'.repeat(size))]);
    const f = await pageFixture(session), engine = new RecallReadEngine(f.ctx, f.config);
    const preview = f.ctx.recallBudget.previewCompletion;
    let calls = 0;
    f.ctx.recallBudget.previewCompletion = () => { calls++; return preview(); };
    try {
      const page = await f.run(engine, { action: 'read', ref: f.handles[0] });
      assert.equal(page.items[0].source.messageId, 'x-user-0');
      assert.equal(page.readComplete, size === 20);
      assert.equal(calls, count);
    } finally { engine.clear(); }
  }
});

test('oversized issued refs and cursors still fail the final page check', async () => {
  for (const store of ['recallReferences', 'recallCursors']) {
    const session = Session.create('x');
    rangeFixture(session).user([text('x'.repeat(store === 'recallReferences' ? 20 : 50000))]);
    const f = await pageFixture(session), engine = new RecallReadEngine(f.ctx, f.config);
    const issue = f.ctx[store].issue;
    f.ctx[store].issue = target => ({ ...issue(target), handle: 'x'.repeat(10000) });
    try {
      await assert.rejects(f.run(engine, { action: 'read', ref: f.handles[0] }), { code: 'output_budget_too_small' });
      assert.equal(engine.issued.size, 0);
    } finally { engine.clear(); }
  }
});

test('a later projection error cannot be hidden by a verified anchor', async () => {
  let calls = 0, failAt;
  const projections = [{ type: 'image/offload', project() {
    if (++calls === failAt) throw new Error('projection failed');
    return new Map();
  } }];
  const session = Session.create('project', undefined, undefined, 0, projections), h = rangeFixture(session);
  h.offload(h.user([text('original'), image('test')]), [0]);
  h.user([file]);
  const f = await pageFixture(session, { projections }), engine = new RecallReadEngine(f.ctx, f.config);
  try {
    const [ref, outside] = f.handles;
    for (const target of ['text', 'attachments', 'both']) for (const n of [2, 3]) {
      calls = 0; failAt = n;
      const request = { action: 'read', ref, target, ...(target === 'text' ? {} : { attachments: [ref + ':a1'] }) };
      await assert.rejects(f.run(engine, request), { code: 'stale_reference' });
      assert.equal(calls, n);
      assert.equal((await f.run(engine, request)).status, 'ok');
    }
    // All three refs fail before selecting a parent. A transient projection
    // failure must not count as feedback about this invalid selection.
    const rejected = ['broken', 'expired:a0', outside + ':a0'];
    const key = createHash('sha256').update(JSON.stringify([...rejected].sort())).digest('hex');
    for (const target of ['attachments', 'both']) {
      calls = 0; failAt = 3;
      const request = { action: 'read', ref, target, attachments: rejected };
      await assert.rejects(f.run(engine, request), { code: 'stale_reference', invalidIdentity: ref });
      await assert.rejects(f.run(engine, request), { code: 'invalid_attachment', invalidIdentity: key });
      assert.equal(engine.caches.get(session.id).stats().records, 1);
    }
    const original = engine.reference.bind(engine);
    engine.reference = async (...args) => {
      const info = await original(...args);
      f.ctx.sessions.messageProjections = [];
      return info;
    };
    await assert.rejects(f.run(engine, { action: 'read', ref }), { code: 'stale_reference' });
  } finally { engine.clear(); }
});

test('a cancelled read revalidates on retry and a cursor permits appends but rejects a rewritten prefix', async () => {
  const session = Session.create('x'), h = rangeFixture(session);
  h.user([text('x'.repeat(50000))]);
  const f = await pageFixture(session), engine = new RecallReadEngine(f.ctx, f.config);
  const request = { action: 'read', ref: f.handles[0] };
  const stop = new AbortController(), original = engine.reference.bind(engine);
  try {
    engine.reference = async (...args) => { const info = await original(...args); stop.abort(); return info; };
    await assert.rejects(f.run(engine, request, stop.signal), { name: 'AbortError' });
    assert.equal(f.cursors.size, 0);
    engine.reference = original;
    const first = await f.run(engine, request), next = { action: 'next', cursor: first.nextCursor };
    h.user([text('later')]);
    assert.equal((await f.run(engine, next)).items[0].start, first.items[0].end);
    const observe = f.ctx.recallHistory.withSnapshot;
    f.ctx.recallHistory.withSnapshot = (id, run, signal) => observe(id, cut => {
      const changed = structuredClone(cut);
      changed.events[0].data.content[0].text = 'rewritten';
      return run(changed, signal);
    }, signal);
    await assert.rejects(f.run(engine, next), { code: 'stale_reference' });
    await assert.rejects(f.run(engine, request), { code: 'stale_reference' });
    f.ctx.recallHistory.withSnapshot = observe;
    assert.equal((await f.run(engine, next)).items[0].start, first.items[0].end);
  } finally { engine.clear(); }
});
