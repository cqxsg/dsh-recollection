import { Service, type Context } from '@deepseek-ai/cordis';
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session';
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'dsh-recollection-zod';
import { userHistoryContent } from '../history/user-content.js';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { blockAttachments, type AttachmentSource } from './attachments.js';
import { fullyQualifiedWindowsPath, historicalPathAvailable } from './historical-path.js';
import { historicalDirectory, toolPair, toolDirectory, pairedToolDirectory, type ToolPair } from './historical-directory.js';
import { argumentsHash } from '../runtime/identity.js';
import { hashKey, type HashSource } from './hash-ledger.js';
import type { CanonicalRecord } from '../history/records.js';
import type {} from '../history/preparation.js';
import type {} from '../history/history.js';
import { RecallError } from '../protocol.js';

function sourceBinding(header: SessionHeader, seq: number, time: number, messageId: string, sourceKind: string, content: Readonly<ContentBlock>, source: AttachmentSource, directory: () => string | undefined): HashSource {
  // Preserve published bindings only for genuinely cwd-independent paths.
  const cwd = fullyQualifiedWindowsPath(source.path!) ? header.cwd : directory();
  return { sessionId: header.id, seq, messageId, block: source.block, selector: source.selector,
    fingerprint: argumentsHash([header, seq, time, messageId, sourceKind, source.block, source.selector, content]),
    referenceText: source.original!, path: source.path!, ...(cwd ? { cwd } : {}), recordedAt: time };
}
// Declarations admit only fully qualified paths. Results admit only their paired
// relative block. Recovery verifies just the persisted block against the current cut.
function toolSources(header: SessionHeader, event: SessionEvent<'assistant/message'>, events: readonly SessionEvent[], inherited: number,
  selection?: 'declaration' | { blockIndex: number; pair?: ToolPair }) {
  const { message } = event.data;
  const pair = typeof selection === 'object' ? selection.pair : undefined;
  const bind = (block: ContentBlock | undefined, index: number) => {
    if (block?.type !== 'tool-call') return [];
    const [source] = blockAttachments(block, index, 'assistant', 'tool_call');
    if (source?.type !== 'path') return [];
    if (selection === 'declaration' && !fullyQualifiedWindowsPath(source.path!)) return [];
    if (pair && fullyQualifiedWindowsPath(source.path!)) return [];
    return [sourceBinding(header, event.seq, event.time, message.id, message.source.kind, block, source,
      () => pair ? pairedToolDirectory(header, events, pair, inherited) : toolDirectory(header, events, event, block.id, inherited))];
  };
  return typeof selection === 'object' ? bind(message.content[selection.blockIndex], selection.blockIndex) : message.content.flatMap(bind);
}
export function nativeHashSources(header: SessionHeader, event: SessionEvent, events: readonly SessionEvent[] = [], inherited = 0, confirmed?: ReadonlySet<string>): HashSource[] {
  if (event.surfaceOp !== 'append') return [];
  if (event.type === 'user/message' && event.data.source.kind === 'user') {
    return event.data.content.flatMap((block, index) => blockAttachments(block, index, 'user', 'message')
      .filter(a => a.type === 'path' && (!confirmed || confirmed.has(a.path!))).map(a => sourceBinding(header, event.seq, event.time, event.data.id, event.data.source.kind, block, a, () => historicalDirectory(header, events, event.seq, inherited))));
  }
  if (event.type === 'assistant/message') return toolSources(header, event, events, inherited);
  return [];
}
export function recordHashSource(header: SessionHeader, record: CanonicalRecord, source: AttachmentSource, events: readonly SessionEvent[] = [], inherited = 0): HashSource {
  const block = record.blocks.find(b => b.index === source.block)!.content;
  return sourceBinding(header, record.origin.seq, record.origin.time, record.origin.messageId, record.origin.sourceKind,
    block, source, () => {
      if (block.type !== 'tool-call') return historicalDirectory(header, events, record.origin.seq, inherited);
      const event = events[record.origin.seq];
      return event && toolDirectory(header, events, event, block.id, inherited);
    });
}
// One row per candidate-bearing user text block. An empty array is a durable
// negative decision. The key also binds command arguments and original offsets.
const mentionSpec = defineDomain({ name: 'dsh_recall_mentions', version: 1, layout: 'single',
  tables: { confirmed: domainTable<string, string[]>(z.array(z.string())) } });
const mentionKey = (sessionId: string, seq: number, time: number, messageId: string, index: number, text: string) =>
  argumentsHash([sessionId, seq, time, messageId, index, text]);

declare module '@deepseek-ai/cordis' { interface Context { recallAttachments: RecallAttachmentService; } }

/** Listens only to new post-commit native events. Cold reads never create baselines. */
export class RecallAttachmentService extends Service {
  static inject = ['storageDomain', 'recallPreparation', 'recallHistory', 'sessions', 'fs'];
  private confirmed!: KvTable<string, string[]>;
  private readonly checking = new Set<string>();
  private readonly seen = new WeakMap<Session, number>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly jobs = new Map<string, () => void>();
  private readonly lifetime = new AbortController();
  private readonly errors = new Map<string, string>();
  private droppedErrors = 0;
  private failure(key: string, error: unknown, fallback: string) {
    this.errors.delete(key); this.errors.set(key, String((error as { code?: string })?.code ?? fallback).slice(0, 256));
    if (this.errors.size > 128) { this.errors.delete(this.errors.keys().next().value!); this.droppedErrors++; }
  }
  constructor(ctx: Context) { super(ctx, 'recallAttachments'); }
  async [Service.init]() {
    const ctx = this.ctx;
    const domain = await ctx.storageDomain.open(mentionSpec);
    this.confirmed = domain.table('confirmed');
    ctx.effect(() => async () => {
      this.lifetime.abort(new RecallError('recall_unloaded', 'Attachment admission unloaded.'));
      for (const cancel of this.jobs.values()) cancel();
      this.jobs.clear();
      await Promise.allSettled(this.pending);
      this.errors.clear();
      await domain.close();
    });
    for (const session of ctx.sessions.list()) this.seen.set(session, session.seq - 1);
    ctx.on('session/created', session => this.seen.set(session, Math.max(this.seen.get(session) ?? -1, session.seq - 1)));
    ctx.on('session/event', (session, event) => {
      const previous = this.seen.get(session) ?? event.seq - 1;
      if (event.seq <= previous || event.seq < session.inheritedEventCount || this.lifetime.signal.aborted) return;
      this.seen.set(session, event.seq);
      if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type)) return;
      const user = event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source.kind === 'user';
      const checks = user ? userHistoryContent(event.data).content.flatMap((block, index) => {
        if (block.type !== 'text') return [];
        const paths = blockAttachments(block, index, 'user', 'message');
        if (!paths.length) return [];
        const key = mentionKey(session.id, event.seq, event.time, event.data.id, index, block.text);
        this.checking.add(key);
        return [{ key, paths }];
      }) : [];
      if (event.type === 'user/message' && !checks.length) return;
      const hashes = ctx.get('recallHashes');
      if (!hashes && !checks.length) return;
      const events = event.type === 'assistant/message' ? [] : session.snapshotEvents(), inherited = session.inheritedEventCount;
      let tools: HashSource[] = [];
      if (hashes && event.type === 'tool/result' && event.surfaceOp === 'append') {
        const pair = toolPair(events, event.data.turn, event.data.step, event.data.message.toolCallId);
        if (pair && pair.result.seq === event.seq && pair.declaration.seq >= inherited) {
          tools = toolSources(session.header, pair.declaration, events, inherited, { blockIndex: pair.blockIndex, pair });
        }
      } else if (hashes && event.type === 'assistant/message' && event.surfaceOp === 'append') {
        tools = toolSources(session.header, event, events, inherited, 'declaration');
      }
      if (!checks.length && !tools.length) return;
      const signal = this.lifetime.signal;
      const work = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const paths = new Set(checks.flatMap(c => c.paths.map(p => p.path!)));
        const accepted = checks.length
          ? await this.checkPaths(paths, historicalDirectory(session.header, events, event.seq, inherited), signal)
          : undefined;
        if (!await ctx.sessions.flush(session)) throw new RecallError('hash_source_not_saved', 'Reference event could not be durably recorded.');
        for (const { key, paths } of checks) {
          signal.throwIfAborted();
          await this.confirmed.put(key, paths.filter(p => accepted?.has(p.path!)).map(p => p.selector));
          this.checking.delete(key);
        }
        if (!hashes) return;
        const sources = user ? nativeHashSources(session.header, event, events, inherited, accepted) : tools;
        for (const source of sources) {
          signal.throwIfAborted();
          try { this.schedule(hashes, await hashes.register(source)); }
          catch (error) { signal.throwIfAborted(); this.failure(hashKey(source), error, 'hash_registration_failed'); }
        }
      }).catch(error => {
        if (!signal.aborted) this.failure(argumentsHash([session.id, event.seq]), error, 'attachment_registration_failed');
      }).finally(() => { for (const { key } of checks) this.checking.delete(key); });
      this.pending.add(work); void work.finally(() => this.pending.delete(work));
    });
    ctx.inject(['recallHashes'], scope => {
      for (const row of scope.recallHashes.records()) if (row.state === 'pending' || row.state === 'sampling') this.schedule(scope.recallHashes, hashKey(row.source));
    });
  }
  // Probe each distinct spelling once per input. This runs independently of
  // baseline sampling and never opens a file or borrows the live working directory.
  private async checkPaths(paths: ReadonlySet<string>, cwd: string | undefined, signal: AbortSignal) {
    const accepted = new Set<string>();
    for (const path of paths) {
      signal.throwIfAborted();
      if (!historicalPathAvailable(path, cwd)) continue;
      try {
        const target = await this.ctx.fs.resolve(path, { ...(cwd ? { cwd } : {}), signal });
        if ((await this.ctx.fs.stat(target, signal))?.type === 'file') accepted.add(path);
      } catch { signal.throwIfAborted(); } // Unconfirmed candidates stay plain text.
    }
    return accepted;
  }
  confirmedMentions(record: CanonicalRecord, index: number, text: string): ReadonlySet<string> | undefined {
    const o = record.origin;
    const key = mentionKey(o.sessionId, o.seq, o.time, o.messageId, index, text);
    const selectors = this.checking.has(key) ? [] : this.confirmed.get(key);
    return selectors === undefined ? undefined : new Set(selectors);
  }
  async idleAdmissions(): Promise<void> { await Promise.allSettled(this.pending); }
  status() { return { queued: [...this.jobs.keys()], errors: Object.fromEntries(this.errors), droppedErrors: this.droppedErrors }; }
  private schedule(hashes: Context['recallHashes'], key: string): void {
    if (this.jobs.has(key) || this.lifetime.signal.aborted) return;
    const row = hashes.get(key);
    if (!row || row.state === 'saved' || row.state === 'failed') return;
    let verified = false;
    const cancel = this.ctx.recallPreparation.scheduleHash(key, row.source.sessionId as SessionId, async schedulerSignal => {
      const signal = AbortSignal.any([schedulerSignal, this.lifetime.signal]);
      if (!verified) {
        try {
          const matches = await this.ctx.recallHistory.withSnapshot(row.source.sessionId as SessionId, (snapshot, scope) => {
            scope.throwIfAborted(); const event = snapshot.events[row.source.seq];
            if (!event || event.seq < snapshot.inheritedEventCount || event.surfaceOp !== 'append') return false;
            const sources = event.type === 'assistant/message'
              ? toolSources(snapshot.header, event, snapshot.events, snapshot.inheritedEventCount, { blockIndex: row.source.block })
              : nativeHashSources(snapshot.header, event, snapshot.events, snapshot.inheritedEventCount, new Set([row.source.path]));
            return sources.some(source => argumentsHash(source) === argumentsHash(row.source));
          }, signal, { waitForQuiescence: true });
          if (!matches || !historicalPathAvailable(row.source.path, row.source.cwd)) throw new RecallError('hash_source_changed', 'Registered native reference no longer has a verifiable historical target.');
          if (row.resolvedPath) {
            const target = await this.ctx.fs.resolve(row.source.path, { ...(row.source.cwd ? { cwd: row.source.cwd } : {}), signal });
            if (this.ctx.fs.processPath(target) !== row.resolvedPath) throw new RecallError('hash_source_changed', 'Resolved baseline path no longer matches its historical source.');
          }
          verified = true;
        } catch (error) {
          signal.throwIfAborted();
          await hashes.fail(key, 'source_unverifiable'); this.jobs.delete(key); return true;
        }
      }
      const pending = hashes.step(key, signal); this.pending.add(pending);
      let result;
      try { result = await pending; } finally { this.pending.delete(pending); }
      const done = result.state === 'saved' || result.state === 'failed';
      if (done) this.jobs.delete(key);
      return done;
    }, error => { this.jobs.delete(key); this.failure(key, error, 'hash_task_failed'); });
    this.jobs.set(key, cancel);
  }
}
