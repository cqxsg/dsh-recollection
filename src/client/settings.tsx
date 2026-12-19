import * as React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client';
import { bounds, numericKeys, numericSettings, type NumericSetting, type Preferences } from '../shared/settings.js';
import type { PresentationLocale } from './command-presentation.js';
import { en, zh, type Field } from './settings-copy.js';
import { settingsStyle } from './settings-style.js';

interface SettingsSlots {
  inject(name: string, register: () => () => void): void;
  register(options: { name: string; key: string }, component: () => React.ReactElement): () => void;
}

export function registerSettings(ctx: Context) {
  const slots = ctx.get('slots') as unknown as SettingsSlots;
  const locale = ctx.get('locale') as unknown as PresentationLocale;
  const form = ctx.configForms.get<Preferences>('recall');
  const name = 'plugins.bundle.config';
  slots.inject(name, () => slots.register({ name, key: 'dsh-recollection' }, () => {
    const language = React.useSyncExternalStore(fn => locale.subscribe(fn), () => locale.getLocale().active);
    return <Settings form={form} copy={language.startsWith('zh') ? zh : en} />;
  }));
}

type Snapshot = ConfigFormSnapshot<Preferences>;
type Draft = { from: Snapshot; edits: Map<Field, string | boolean | null> };
const fields: Field[] = ['compatibilityMode', ...numericKeys, 'prewarm'];

function fieldValue(layer: unknown, key: Field) {
  const source = layer as Preferences | undefined;
  return key === 'prewarm' ? source?.prewarm : source?.recall?.[key];
}

function valid(key: NumericSetting, value: string) {
  const n = Number(value), { min, max } = bounds(key);
  return value.trim() !== '' && Number.isSafeInteger(n) && n >= min && n <= max;
}

function Settings({ form, copy }: { form: ConfigForm<Preferences>; copy: typeof zh }) {
  const saved = React.useSyncExternalStore(fn => form.subscribe(fn), () => form.getSnapshot());
  const [draft, setDraft] = React.useState<Draft>();
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<'saved' | 'failed' | 'offline'>();
  const [help, setHelp] = React.useState<Field>();
  const prefix = React.useId();

  const from = draft?.from ?? saved;
  if (!from.value) return <p role="status">{saved.status === 'loading' ? copy.loading : copy.unavailable}</p>;
  const disabled = !saved.writable || saved.status !== 'ready' || busy;
  const conflict = !!draft && !busy && from.revision !== saved.revision;
  function update(edits: Draft['edits']) {
    setFeedback(undefined);
    setDraft(edits.size ? { from, edits } : undefined);
  }
  function edit(key: Field, value: string | boolean) {
    const edits = new Map(draft?.edits);
    if (String(value) === String(fieldValue(from.value, key))) edits.delete(key);
    else edits.set(key, value);
    update(edits);
  }
  function reset() {
    const edits: Draft['edits'] = new Map();
    // An explicit override may equal its base. Conversely, a profile patch
    // can replace the whole config and hide a lower value without naming it.
    for (const key of fields) {
      if (fieldValue(from.user, key) !== undefined || fieldValue(from.value, key) !== fieldValue(from.base, key)) edits.set(key, null);
    }
    update(edits);
  }
  const ops: SettingsPathOpView[] = [];
  const invalid = new Set<Field>();
  for (const [key, value] of draft?.edits ?? []) {
    const path = key === 'prewarm' ? [key] : ['recall', key];
    if (value === null) ops.push({ op: 'unset', path });
    else if (typeof value === 'boolean') ops.push({ op: 'set', path, value });
    else if (key !== 'compatibilityMode' && key !== 'prewarm' && valid(key, value)) ops.push({ op: 'set', path, value: Number(value) });
    else invalid.add(key);
  }
  async function save() {
    if (disabled || conflict || invalid.size || !ops.length) return;
    setBusy(true);
    try {
      const accepted = await form.mutate(ops, from.revision);
      if (accepted) setDraft(undefined);
      setFeedback(accepted ? 'saved' : 'failed');
    } catch {
      setFeedback('offline');
    } finally { setBusy(false); }
  }
  function row(key: Field) {
    const [title, description] = copy.fields[key];
    const id = prefix + key, edited = draft?.edits.get(key);
    const value = edited === null ? fieldValue(from.base, key) : edited ?? fieldValue(from.value, key);
    let control, message;
    if (key === 'prewarm' || key === 'compatibilityMode') {
      control = <button type="button" role="switch" id={id} aria-checked={!!value} disabled={disabled} onClick={() => edit(key, !value)} />;
    } else {
      const { min, max } = bounds(key);
      const unit = key === 'cacheMiB' ? 'MiB' : key.endsWith('Tokens') ? 'tokens' : key.startsWith('context') ? copy.records : copy.calls;
      if (invalid.has(key)) message = key === 'cacheMiB' ? copy.cache : min ? copy.positive : copy.nonnegative;
      else if (key === 'searchPageTokens' && Number(value) > numericSettings[key].default) message = copy.searchWarning;
      else if (key === 'readPageTokens' && Number(value) > numericSettings[key].default) message = copy.readWarning;
      control = <div className="dr-value">
        <input type="number" inputMode="numeric" min={min} max={max} step={1} id={id} value={String(value)} disabled={disabled}
          aria-invalid={invalid.has(key)} aria-describedby={message ? id + '-message' : undefined}
          onChange={event => edit(key, event.currentTarget.value)} />
        <span>{unit}</span>
      </div>;
    }
    return <div className="dr-row" key={key}>
      <div className="dr-label">
        <label htmlFor={id}>{title}</label>
        <Help id={id + '-help'} title={copy.info + ' ' + title} text={description} open={help === key}
          toggle={open => setHelp(open ? key : undefined)} />
      </div>
      {control}
      {message && <div id={id + '-message'} role="status" className={invalid.has(key) ? 'dr-error' : 'dr-warning'}>{message}</div>}
    </div>;
  }
  const status = conflict ? copy.conflict : !saved.writable ? copy.readOnly : feedback && copy[feedback];
  return <section className="dr-settings" aria-label="DSH Recollection">
    <style>{settingsStyle}</style>
    <header><strong>DSH Recollection</strong>
      <button type="button" onClick={reset} disabled={disabled || fields.some(key => fieldValue(from.base, key) === undefined)}>{copy.reset}</button>
    </header>
    <h3>{copy.range}</h3>
    {row('compatibilityMode')}
    <h3>{copy.pages}</h3>
    {row('previewTokens')}{row('searchPageTokens')}{row('readPageTokens')}{row('contextBefore')}{row('contextAfter')}
    <details onToggle={() => setHelp(undefined)}>
      <summary>{copy.advanced}</summary>
      {row('searches')}{row('shared')}{row('freePages')}{row('paidPages')}{row('cacheMiB')}{row('prewarm')}
    </details>
    <footer>
      {status && <span role="status" className={conflict || feedback === 'failed' || feedback === 'offline' ? 'dr-error' : ''}>{status}</span>}
      <button type="button" disabled={!draft || busy} onClick={() => update(new Map())}>{copy.discard}</button>
      <button type="button" className="dr-save" disabled={disabled || conflict || !draft || !!invalid.size} onClick={save}>
        {busy ? copy.saving : copy.save}
      </button>
    </footer>
  </section>;
}

function Help({ id, title, text, open, toggle }: {
  id: string; title: string; text: string; open: boolean; toggle(open: boolean): void;
}) {
  const button = React.useRef<HTMLButtonElement>(null);
  const card = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (!open) return;
    const anchor = button.current!, panel = card.current!;
    panel.setAttribute('popover', 'manual');
    panel.showPopover?.();
    function place() {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const below = rect.bottom + 6;
      const top = below + height + 10 <= window.innerHeight ? below : rect.top - height - 6;
      panel.style.left = Math.max(10, Math.min(rect.left - 12, window.innerWidth - width - 10)) + 'px';
      panel.style.top = Math.max(10, Math.min(top, window.innerHeight - height - 10)) + 'px';
    }
    function outside(event: Event) {
      const target = event.target as Node;
      if (!anchor.contains(target) && !panel.contains(target)) toggle(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.stopPropagation(); toggle(false); anchor.focus(); }
    }
    place();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, text, toggle]);
  return <>
    <button className="dr-info" type="button" ref={button} aria-label={title} aria-expanded={open}
      aria-describedby={open ? id : undefined} onClick={() => toggle(!open)}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
        <circle cx="8" cy="8" r="6.4" /><path d="M8 7.3v4.2M8 4.5v1.3" />
      </svg>
    </button>
    {open && <div ref={card} role="note" id={id} className="dr-help">{text}</div>}
  </>;
}
