import assert from 'node:assert/strict';
import { currentInteraction, renderedTokens } from '../../lib/index.js';
import { human, recovery } from '../../support/fixtures/scripted-model.mjs';
import { recallHarness } from '../../support/fixtures/recall-harness.mjs';
import { deferred, replace } from '../../support/fixtures/control.mjs';

export async function checkSettings(ctx, form) {
  const change = fields => ctx.settings.mutate('recall', Object.entries(fields).map(([key, value]) => ({
    op: 'set', path: key === 'prewarm' ? [key] : ['recall', key], value,
  })), form().revision);
  const state = agent => ctx.recallBudget.state(currentInteraction(agent.session));
  const description = () => ctx.tools.get('recall_search').description;
  // Simulate a request-only compactor ahead of the scripted provider. The
  // admitted user event remains untouched in DSH's own session history.
  let rewrites = 0, modelDescription;
  const h = recallHarness(ctx, {
    projectRequest(request) {
      const tool = request.tools?.find(t => t.name === 'recall_search');
      if (tool) modelDescription = tool.description;
      const messages = request.messages.map(message => {
        if (message.role !== 'user' || message.content[0]?.text !== 'visible needle') return message;
        rewrites++;
        return { ...message, content: [{ type: 'text', text: 'short proxy summary' }] };
      });
      return { ...request, messages };
    },
  });
  try {
    assert.equal(form().value.recall.compatibilityMode, false);
    assert.match(description(), /left the current context/);
    const revision = form().revision;
    await assert.rejects(change({ compatibilityMode: true, previewTokens: 0 }));
    assert.equal(form().revision, revision);
    assert.equal(ctx.recallTools.config.compatibilityMode, false);
    assert.equal(ctx.recallTools.config.previewTokens, 300);
    const long = 'old needle ' + 'a'.repeat(12000);
    const { agent } = await h.seed('settings-a', [long, ...Array.from({ length: 10 }, (_, i) => 'row ' + i + ' needle ' + 'x'.repeat(1600))]);
    const { agent: other } = await h.seed('settings-b', ['other needle']);
    const run = async (name, args, input = recovery()) => (await h.drive(agent, [{ name, args }], input))[0].value;
    const search = (term, input) => run('recall_search', { action: 'search', mode: 'literal', patterns: [term], order: 'oldest' }, input);
    const before = await search('needle', human('visible needle'));
    assert.match(modelDescription, /left the current context/);
    assert.equal(before.totalHits, 11);
    assert.ok(before.nextCursor);
    const ref = before.items[0].ref;
    const read = (await h.read(agent, ref)).value;
    assert.ok(read.nextCursor);
    const ledger = state(agent);
    // Save while scanning. Both the original call and its cursor keep their layout.
    const entered = deferred(), resume = deferred();
    const matcher = ctx.recallTools.search.matcher, validate = matcher.validate.bind(matcher);
    const restore = replace(matcher, 'validate', async (...args) => { entered.resolve(); await resume.promise; return validate(...args); });
    const pending = search('row');
    try {
      await entered.promise;
      const reserved = state(agent);
      assert.equal(reserved.calls.at(-1).state, 'reserved');
      await change({ compatibilityMode: true, previewTokens: 24, readPageTokens: 580, searchPageTokens: 580,
        contextBefore: 0, contextAfter: 0, searches: 3, shared: 8, freePages: 0, paidPages: 1, cacheMiB: 128, prewarm: false });
      assert.deepEqual(state(agent), reserved);
      assert.equal(ctx.recallPages.enabled, false);
      assert.equal(ctx.recallMemory.budget.limitBytes, 128 * 1024 ** 2);
      assert.match(description(), /including messages still in context/);
    } finally { restore(); resume.resolve(); }
    const inFlight = await pending;
    assert.equal(inFlight.totalHits, 10);
    assert.ok(renderedTokens(inFlight) > 580);
    assert.deepEqual(state(agent).limits, ledger.limits);
    const second = (await h.next(agent, before.nextCursor)).value;
    assert.equal(second.start, before.end);
    assert.equal(second.totalHits, before.totalHits);
    assert.ok(renderedTokens(second) > 580 && renderedTokens(second) <= 2000);
    const nextRead = await run('recall_read', { action: 'next', cursor: read.nextCursor });
    assert.equal(nextRead.items[0].start, read.items[0].end);
    assert.ok(read.items[0].content + nextRead.items[0].content === long);
    assert.ok(renderedTokens(nextRead) > 580);
    const full = await search('needle');
    assert.match(modelDescription, /including messages still in context/);
    assert.equal(full.totalHits, 12);
    assert.ok(renderedTokens(full) <= 580);
    assert.equal(full.items[0].ref, ref);
    assert.ok(full.items[0].content.length <= 96);
    const retained = await search('visible');
    assert.ok(rewrites > 0);
    assert.equal(retained.totalHits, 1);
    assert.equal(retained.items[0].content, 'visible needle');
    const visibleRef = retained.items[0].ref;
    const context = await run('recall_read', { action: 'read', ref: visibleRef, scope: 'context' });
    assert.deepEqual(context.items.map(item => item.ref), [visibleRef]);
    assert.equal((await h.read(other, visibleRef, human('verify scope'))).value.code, 'stale_reference');
    console.log('PASS: active reservations, fixed pagination, retained originals and session isolation');

    const appended = await search('needle', human('latest needle'));
    assert.equal(appended.totalHits, 13);
    assert.deepEqual(state(agent).limits, { searches: 3, shared: 8, freePages: 0, paidPages: 1 });
    await change({ compatibilityMode: false, prewarm: true, previewTokens: 300, searchPageTokens: 2000 });
    assert.match(description(), /left the current context/);
    const continued = (await h.next(agent, appended.nextCursor)).value;
    assert.equal(continued.start, appended.end);
    assert.equal(continued.totalHits, 13);
    assert.ok(renderedTokens(continued) <= 580);
    assert.equal((await h.read(agent, visibleRef)).value.items[0].content, 'visible needle');
    assert.equal((await search('needle')).totalHits, 11);
    assert.match(modelDescription, /left the current context/);
    console.log('PASS: append, next-turn limits, switching back and source verification');

    await h.drive(agent, [], human('already admitted'), false);
    assert.equal(state(agent), undefined);
    await change({ searches: 5, shared: 9 });
    await change({ searches: 7, shared: 10 });
    await search('old');
    assert.equal(state(agent).limits.shared, 8);
    await search('old', human('next turn'));
    assert.equal(state(agent).limits.shared, 10);
    console.log('PASS: a save before the first call still respects the admitted turn');
  } finally { await h.dispose(); }
}
