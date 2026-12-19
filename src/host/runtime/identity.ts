import { createHash } from 'node:crypto';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { indexExecutions } from './executions.js';
import { READ_TOOL_NAME, SEARCH_TOOL_NAME } from '../tool-names.js';

export interface InteractionIdentity {
  readonly sessionId: string;
  readonly interactionId: string;
  readonly anchorSeq: number;
}

export const interactionKey = (identity: InteractionIdentity): string => JSON.stringify([identity.sessionId, identity.interactionId]);

export interface CallIdentity {
  readonly kind: 'direct' | 'ptc';
  readonly eventSeq: number;
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly rootCallId: string;
  readonly name: string;
  readonly argsHash: string;
}

const missingCall = 'Native call event is missing or callId is ambiguous';
const mismatchedCall = 'Native input or call provenance does not match execution';
const admissionIdentityErrors = new Set([missingCall, mismatchedCall, 'PTC root call is missing or ambiguous'].map(message => `Error: ${message}`));
export const missingPriorBudget = 'Prior native recall calls have no authoritative budget for this interaction.';

function identityError(message: string): never {
  throw new HarnessError(message, 'RECALL_IDENTITY_UNVERIFIED');
}

/** Hash arguments for consistency checks, never as the identity of a call. */
export function argumentsHash(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(canonical).join(',')}]`;
    if (item && typeof item === 'object') return `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${canonical((item as Record<string, unknown>)[key])}`).join(',')}}`;
    const encoded = JSON.stringify(item);
    if (encoded === undefined) return identityError('Tool arguments must be JSON');
    return encoded;
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}

type DirectCall = SessionEvent<'tool/call'>;
type CallStart = DirectCall | SessionEvent<'tool/ptc-dispatch-start'>;

/**
 * Fold native admitted messages, not inbox notifications or UI selection.
 * Rebuildable on reload; no subscription gap and no durable copy of content.
 * Only this session's own suffix can establish a new interaction.
 */
function foldInteractions(session: Session, events: readonly SessionEvent[],
  onCall?: (event: CallStart, interaction: InteractionIdentity | undefined) => void) {
  let current: InteractionIdentity | undefined;
  let turn = 0, step = 0, firstStep = 0;
  let choseHuman = false;
  const messages = new Map<string, InteractionIdentity>();
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn = event.data.turn; step = 0; firstStep = 0; choseHuman = false;
    } else if (event.type === 'turn/end') {
      turn = 0; step = 0;
    } else if (event.type === 'step/start') {
      step = event.data.step;
      if (!firstStep) firstStep = step;
    } else if (event.type === 'user/message' && event.data.source.kind === 'user') {
      if (!turn || !step) identityError('User input has no admitted native step');
      const prior = messages.get(event.data.id);
      if (!choseHuman && step === firstStep) {
        // A repeated identified message is recovery, even in a technical new turn.
        current = prior ?? { sessionId: session.id, interactionId: event.data.id, anchorSeq: event.seq };
        choseHuman = true;
      } else if (!current) {
        current = prior ?? { sessionId: session.id, interactionId: event.data.id, anchorSeq: event.seq };
        choseHuman = true;
      } else if (prior && prior.interactionId !== current.interactionId) {
        identityError('Conflicting replayed input inside the current interaction');
      }
      messages.set(event.data.id, current);
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') onCall?.(event, current);
  }
  return current;
}

/** Visibility and guards need only the admitted input, even in tool-heavy histories. */
export function currentInteraction(session: Session): InteractionIdentity | undefined {
  return foldInteractions(session, session.snapshotEvents(session.inheritedEventCount));
}

function callArguments(event: CallStart): unknown {
  if (event.type === 'tool/ptc-dispatch-start') return event.data.arguments;
  const raw = event.data.arguments;
  try { return raw ? JSON.parse(raw) : {}; }
  catch { return raw; }
}
/** Check the called tool's success marker and required top-level fields only. */
export function successfulRecallContent(name: string, content: unknown): boolean {
  if (!Array.isArray(content) || content[0]?.type !== 'text') return false;
  try {
    const value = JSON.parse(content[0].text);
    if (value?.status !== 'ok' || !Array.isArray(value.items) || !Array.isArray(value.allowed_actions)
      || value.budget === null || typeof value.budget !== 'object' || Array.isArray(value.budget)) return false;
    return name === SEARCH_TOOL_NAME ? value.scanComplete === true
      : name === READ_TOOL_NAME && typeof value.readComplete === 'boolean';
  } catch { return false; }
}
/** Use for one synchronous decision. Admission above the inherited prefix and
 * post-flush feedback must never share an event snapshot. */
export function nativeCallChecks(session: Session) {
  let index: ReturnType<typeof indexExecutions> | undefined;
  const executions = () => index ??= indexExecutions(session.snapshotEvents());
  return {
    // Blocked or replaced results settle a call without delivering a page.
    settled: (call: Pick<CallIdentity, 'eventSeq'>) => executions().results.has(call.eventSeq),
    delivered(call: Pick<CallIdentity, 'eventSeq' | 'name'>) {
      const event = executions().results.get(call.eventSeq);
      const message = event?.type === 'tool/result' ? event.data.message : event?.data;
      return !message?.isError && successfulRecallContent(call.name, message?.content);
    },
    invalidFeedback(previous: CallIdentity & { code?: string | undefined }, current: CallIdentity) {
      if (!previous.code || previous.eventSeq >= current.eventSeq) return false;
      return invalidFeedback(executions(), previous, current);
    },
  };
}

/** Only feedback available before this request can establish an uncorrected repeat. */
function invalidFeedback({ results, rootByDispatch }: ReturnType<typeof indexExecutions>,
  previous: CallIdentity & { code?: string | undefined }, current: CallIdentity): boolean {
  // Direct calls in one model step were decided together. Within one PTC root,
  // a later dispatch can instead be a decision made after reading SDK feedback.
  const previousRoot = rootByDispatch.get(previous.eventSeq);
  if (previous.turn === current.turn && previous.step === current.step
    && !(previousRoot !== undefined && previousRoot === rootByDispatch.get(current.eventSeq))) return false;
  const event = results.get(previous.eventSeq);
  if (!event || event.seq >= current.eventSeq) return false;
  const message = event.type === 'tool/result' ? event.data.message : event.data;
  const content = message.isError ? undefined : message.content;
  if (content?.[0]?.type !== 'text') return false;
  try {
    const value = JSON.parse(content[0].text);
    return value.status === 'error' && value.code === previous.code && typeof value.message === 'string' && value.message.length > 0
      && Array.isArray(value.items) && value.items.length === 0 && typeof value.budget?.revision === 'number'
      && (value.scanComplete === false || value.readComplete === false);
  } catch { return false; }
}

/** Capture a unique native call event; ToolExecution itself has no turn/step. */
export function resolveCallIdentity(exec: ToolExecution, toolNames: ReadonlySet<string> = new Set([exec.name])): {
  interaction: InteractionIdentity; call: CallIdentity; hasSettledCalls: boolean; settled: boolean;
} {
  if (!exec.agent) return identityError('An executing agent is required');
  const session = exec.agent.session, events = session.snapshotEvents(session.inheritedEventCount);
  const { rootByDispatch, results } = indexExecutions(events);
  const roots = new Map<number, { event: DirectCall; interaction: InteractionIdentity | undefined }>();
  const calls: { event: CallStart; root: DirectCall | undefined; interaction: InteractionIdentity | undefined }[] = [];
  foldInteractions(session, events, (event, interaction) => {
    if (event.type === 'tool/call') {
      roots.set(event.seq, { event, interaction });
      calls.push({ event, root: event, interaction });
    } else {
      const rootSeq = rootByDispatch.get(event.seq);
      const root = rootSeq === undefined ? undefined : roots.get(rootSeq);
      calls.push({ event, root: root?.event, interaction: root?.interaction });
    }
  });
  // Count every matching ID, including ambiguous dispatches. Only the unique
  // candidate needs its argument payload parsed and hashed.
  const candidates = calls.filter(({ event }) => (event.type === 'tool/call' ? event.data.callId : event.data.subCallId) === exec.callId);
  if (candidates.length !== 1) return identityError(missingCall);
  const { event, root, interaction } = candidates[0]!;
  if (!interaction || !root || event.data.name !== exec.name || root.data.callId !== exec.rootCallId
    || (event.type === 'tool/ptc-dispatch-start') !== !!exec.parent) return identityError(mismatchedCall);
  const argsHash = argumentsHash(callArguments(event));
  if (argsHash !== argumentsHash(exec.arguments)) return identityError(mismatchedCall);
  const call: CallIdentity = { kind: event.type === 'tool/call' ? 'direct' : 'ptc', eventSeq: event.seq,
    turn: root.data.turn, step: root.data.step, callId: exec.callId, rootCallId: root.data.callId, name: event.data.name, argsHash };
  // Only the native error produced before admission proves no ledger should
  // exist. Unknown failures still require authoritative accounting; even this
  // rejected call remains settled and cannot itself be replayed.
  const hasSettledCalls = calls.some(({ interaction: owner, event: start }) => {
    if (owner?.interactionId !== interaction.interactionId || !toolNames.has(start.data.name)) return false;
    const event = results.get(start.seq);
    if (!event) return false;
    const { error } = event.data;
    const message = event.type === 'tool/result' ? event.data.message : event.data;
    if (!message.isError || !error) return true;
    const [body] = message.content;
    const text = message.content.length === 1 && body?.type === 'text' ? body.text : '';
    if (error.name === 'HarnessError' && error.code === 'RECALL_IDENTITY_UNVERIFIED') return !admissionIdentityErrors.has(text);
    // A retry blocked at the missing-ledger check also made no reservation. Any
    // original charge is still independently checked against its own native result.
    return !(error.name === 'RecallError' && (error.code === 'timeout_policy_unavailable' || error.code === 'provenance_write_failed'
      || (error.code === 'ledger_missing' && text === `Error: ${missingPriorBudget}`)));
  });
  return { interaction, call, hasSettledCalls, settled: results.has(call.eventSeq) };
}
