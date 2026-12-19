import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Service, type Context } from '@deepseek-ai/cordis';
import { BASELINE } from '../../shared/baseline.js';
import type { OpenPageRequest, ViewReport, ViewState } from '../../shared/view-protocol.js';
import { PageRegistry } from './pages.js';

declare module '@deepseek-ai/cordis' {
  interface Context { recallPages: RecallPageState; }
  interface Events { 'recall/view-accepted'(view: ViewState, selectionChanged: boolean): void; }
}

/** Core page hints; no transport, Remote contract or history access. */
export class RecallPageState extends Service {
  private pages = new PageRegistry(randomUUID(), () => performance.now(), randomUUID);
  private state: 'disabled' | 'unavailable' | 'available' | 'failed';
  private reason: string | null;
  private prewarm: boolean;
  constructor(ctx: Context, enabled: boolean) {
    super(ctx, 'recallPages');
    this.prewarm = enabled;
    this.state = 'unavailable';
    this.reason = 'Page Remote is not connected.';
    ctx.effect(() => () => this.pages.clear());
  }
  get enabled() { return this.prewarm; }
  setEnabled(enabled: boolean) {
    if (this.prewarm === enabled) return;
    this.prewarm = enabled;
    if (enabled) for (const page of this.pages.snapshot()) {
      if (page.phase === 'open' && page.view) this.ctx.emit('recall/view-accepted', page.view, true);
    }
  }
  get status() {
    return { ...BASELINE, recallAvailable: !!this.ctx.get('recallTools'), pageReportsAvailable: this.enabled && this.state === 'available',
      prewarm: { enabled: this.enabled, state: this.enabled ? this.state : 'disabled', reason: this.enabled ? this.reason : null } };
  }
  failed(error: unknown) { this.state = 'failed'; this.reason = error instanceof Error ? error.message : String(error); }
  connect(): () => void {
    const pages = this.pages = new PageRegistry(randomUUID(), () => performance.now(), randomUUID);
    this.state = 'available'; this.reason = null;
    const timer = setInterval(() => pages.expire(), 5000);
    return () => {
      clearInterval(timer); pages.clear();
      if (this.pages === pages) { this.state = 'unavailable'; this.reason = 'Page Remote was disconnected.'; }
    };
  }
  private requireAvailable() { if (this.state !== 'available') throw new Error('Page prewarming is unavailable.'); }
  open(request: OpenPageRequest, owner: string) { this.requireAvailable(); return this.pages.open(request, owner); }
  report(report: ViewReport, owner: string) {
    this.requireAvailable();
    const previous = this.pages.snapshot().find(page => page.pageId === report.pageId);
    const receipt = this.pages.report(report, owner);
    if (this.enabled && receipt.accepted) this.ctx.emit('recall/view-accepted', { ...report.view },
      previous?.phase !== 'open' || previous.view?.sessionId !== report.view.sessionId
      || !previous.view?.conversationVisible || previous.view.selection !== 'selected');
    return receipt;
  }
  snapshot() { return this.enabled ? this.pages.snapshot() : []; }
}
