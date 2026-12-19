import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session } from '@deepseek-ai/dsh-session';
import { RecallMemoryBudget, RecallSearchEngine, retainedBytes } from '../../lib/index.js';
import { rangeFixture, text } from '../../support/fixtures/range.mjs';
import { searchFixture } from './page-fixture.mjs';

const search = (pattern, order = 'oldest') => ({ action: 'search', mode: 'literal', patterns: [pattern], order });

test('batch boundaries count UTF-16 body, tool fields and nested metadata without splitting records', async () => {
  for (const extra of [0, 1]) {
    const session = Session.create('batch'), h = rangeFixture(session);
    const tool = h.callBlock('c', 'read', '{"file_path":"😀"}');
    h.assistant([tool]);
    const metadata = { name: 'x', more: [null, 42, { item: '中😀' }] };
    const chars = 65536 - tool.name.length - tool.arguments.length - 4 + extra;
    h.user([text('x'.repeat(chars)), { type: 'file', attachment: metadata }]);
    h.user([text('x'.repeat(70000))]);
    for (let i = 0; i < 3; i++) h.user([text('tail')]);
    const f = await searchFixture(session), starts = [];
    const engine = new RecallSearchEngine(f.ctx, f.config, {
      validate() {}, dispose() {},
      match(record) {
        starts.push(engine.stats()[0].scanned);
        return { recordId: record.id, spans: [] };
      },
    });
    try {
      assert.equal((await f.run(engine, search('absent'))).totalHits, 0);
      assert.deepEqual(starts, [0, extra, 2, 3, 3, 5]);
    } finally { await engine.dispose(); }
  }
});

test('sparse hits page in either direction from one filtered list without changing source positions', async () => {
  const session = Session.create('s'), h = rangeFixture(session), hits = [1, 3, 4, 7, 8, 11, 13];
  for (let i = 0; i < 14; i++) {
    if (i === 2) h.assistant([text('needle skipped')]);
    h.user([text((hits.includes(i) ? 'needle ' : 'empty ') + i + ' ' + 'x'.repeat(250))]);
  }
  const f = await searchFixture(session, { config: { searchPageTokens: 615 } });
  const engine = new RecallSearchEngine(f.ctx, f.config);
  const users = f.records.filter(r => r.role === 'user');
  const match = engine.matcher.match.bind(engine.matcher);
  let scans = 0;
  engine.matcher.match = (...args) => { scans++; return match(...args); };
  try {
    for (const order of ['oldest', 'newest']) {
      const expected = order === 'oldest' ? hits : [...hits].reverse();
      let request = { ...search('needle', order), roles: ['user'] }, pages = 0, seen = 0;
      do {
        const page = await f.run(engine, request);
        pages++;
        assert.equal(page.start, seen);
        assert.equal(page.totalHits, hits.length);
        for (const item of page.items) {
          const record = users[expected[seen++]];
          assert.equal(item.source.seq, record.origin.seq);
          assert.equal(item.content, record.blocks[0].content.text);
          assert.equal(f.ctx.recallReferences.resolve(item.ref).recordId, record.id);
          assert.equal(item.undisplayedMatches, 0);
        }
        assert.equal(page.end, seen);
        if (!page.nextCursor) break;
        const cursor = f.cursors.get(page.nextCursor);
        assert.equal(cursor.locator.index, seen);
        assert.equal(cursor.locator.order, order);
        request = { action: 'next', cursor: page.nextCursor };
      } while (seen < hits.length);
      assert.equal(pages, 4); assert.equal(seen, hits.length); assert.equal(scans, 14);
      assert.equal(engine.queries.size, 1);
      const [query] = engine.queries.values();
      assert.deepEqual(query.matches.map(m => m.recordIndex), hits);
      for (const m of query.matches) {
        assert.equal(m.recordId, users[m.recordIndex].id);
        assert.deepEqual(m.spans.map(s => [s.start, s.end, s.byteStart, s.byteEnd]), [[0, 6, 0, 6]]);
      }
    }
  } finally { await engine.dispose(); }
});

const hit = record => ({ recordId: record.id, spans: [{ field: 'body', start: 0, end: 1, byteStart: 0, byteEnd: 1, locations: [] }] });

test('two hits are admitted atomically at the exact retained-byte boundary, including both indices', async () => {
  const session = Session.create('limit'), h = rangeFixture(session);
  h.user([text('a')]); h.user([text('aa')]);
  const memory = new RecallMemoryBudget(), f = await searchFixture(session, { memory });
  const plain = f.records.map(hit), indexed = plain.map((m, recordIndex) => ({ ...m, recordIndex }));
  const cost = retainedBytes(indexed);
  assert.equal(cost - retainedBytes(plain), 48);
  let limit, attempts = 0;
  const engine = new RecallSearchEngine(f.ctx, f.config, {
    validate() {}, dispose() {},
    match(record) {
      if (!attempts++) {
        limit = memory.stats().usedBytes + cost;
        memory.limitBytes = limit - 1;
      }
      return hit(record);
    },
  });
  try {
    await assert.rejects(f.run(engine, search('a')), { code: 'cache_resource_limit' });
    assert.equal(attempts, 2);
    assert.equal(engine.stats()[0].scanned, 0); assert.equal(engine.stats()[0].hits, 0);
    assert.equal(memory.stats().usedBytes, limit - cost);
    memory.limitBytes = limit;
    const page = await f.run(engine, search('a'));
    assert.deepEqual(page.items.map(i => i.ref), f.handles);
    assert.equal(attempts, 4); assert.equal(memory.stats().usedBytes, limit);
  } finally { await engine.dispose(); }
  assert.equal(memory.stats().usedBytes, 0);
});

test('a failed or cancelled second batch drains out-of-order matches and resumes before the whole batch', async () => {
  for (const cancel of [false, true]) {
    const session = Session.create('retry'), h = rangeFixture(session);
    for (let i = 0; i < 5; i++) h.user([text('a' + i)]);
    const f = await searchFixture(session), stop = new AbortController(), completed = [];
    let interrupt = true;
    const engine = new RecallSearchEngine(f.ctx, f.config, {
      validate() {}, dispose() {},
      async match(record) {
        const { seq } = record.origin;
        if (seq % 2 === 0) await new Promise(resolve => setImmediate(resolve));
        completed.push(seq);
        if (seq === 3 && interrupt) {
          interrupt = false;
          if (cancel) stop.abort(); else throw new Error('match failed');
        }
        return hit(record);
      },
    });
    try {
      await assert.rejects(f.run(engine, search('a'), stop.signal), cancel ? { name: 'AbortError' } : /match failed/);
      assert.deepEqual(completed, [1, 0, 3, 2]);
      assert.equal(engine.stats()[0].scanned, 2); assert.equal(engine.stats()[0].hits, 2);
      assert.equal(engine.stats()[0].complete, false); assert.equal(f.cursors.size, 0);
      const retry = await f.run(engine, search('a'));
      assert.deepEqual(completed.slice(4), [3, 2, 4]);
      assert.deepEqual(retry.items.map(i => i.ref), f.handles);
    } finally { await engine.dispose(); }
  }
});
