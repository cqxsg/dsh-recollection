import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { FsTarget, FsInfo } from '@deepseek-ai/dsh-fs';
import type {} from '@deepseek-ai/dsh-attachment';
import { hasSpillNotice } from '@deepseek-ai/dsh-spill-policy/notice';
import { posix, win32 } from 'node:path';
import type { CanonicalRecord } from '../history/records.js';
import type { AttachmentItem } from '../protocol.js';
import { historicalPathAvailable } from './historical-path.js';

export interface AttachmentSource {
  selector: string;
  block: number;
  type: 'file' | 'image' | 'path' | 'spill';
  metadata: Record<string, any>;
  original?: string;
  path?: string;
  offset?: number;
  media?: Extract<ContentBlock, { type: 'file' | 'image' }>;
}
/** Native prompt spelling, not arbitrary prose/markdown paths. No filesystem I/O. */
export function fileMentions(text: string): { original: string; path: string; offset: number }[] {
  const out: ReturnType<typeof fileMentions> = [];
  for (const match of text.matchAll(/(?:^|\s)(@(?:"([^"\r\n]+)"|([^\s"]+)))(?=\s|$)/gu)) {
    const path = match[2] ?? match[3]!;
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(path)) continue;
    out.push({ original: match[1]!, path, offset: match.index! + match[0].length - match[1]!.length });
  }
  return out;
}
/** Recognize native local footer conventions, never a digest or proof of saved content. */
function spillLocation(text: string, toolName?: string): { path: string; offset: number; convention: string } | undefined {
  const suffix = '. Use read with offset/limit, or grep this path to search within it.)';
  if (!text.endsWith(suffix)) return;
  let marker: string, convention: string;
  if (hasSpillNotice(text)) { marker = ' Full formatted result stored at: '; convention = 'rc.4-local-spill-notice'; }
  else if (toolName === 'grep' && /^Found \d+ of \d+ matches\n\n/u.test(text)) {
    marker = '\n\n(Full grep result stored at: '; convention = 'native-grep-local-spill-notice';
  } else if (toolName === 'glob' && /\n\n\(Showing \d+ of \d+ paths(?:\.|, sampled across \d+ of the \d+ top-level entries this pattern matched instead of taken in modification-time order\.(?: Narrow path to inspect a specific subtree\.)?) Full sorted result stored at: /u.test(text)) {
    marker = ' Full sorted result stored at: '; convention = 'native-glob-local-spill-notice';
  } else return;
  const start = text.lastIndexOf(marker);
  if (start < 0) return;
  const path = text.slice(start + marker.length, -suffix.length);
  if (!absoluteFilePath(path) || /[\0\r\n]/u.test(path)) return;
  return { path, offset: start + marker.length, convention };
}
export const absoluteFilePath = (path: string): boolean => posix.isAbsolute(path) || win32.isAbsolute(path);

export function blockAttachments(block: Readonly<ContentBlock>, index: number, role: string, kind: string, toolName?: string): AttachmentSource[] {
  if (block.type === 'file' || block.type === 'image') return [{ selector: `a${index}`, block: index, type: block.type, metadata: { ...block.attachment }, media: block }];
  if (block.type === 'text' && role === 'user') return fileMentions(block.text).map(p => ({ selector: `p${index}:${p.offset}`, block: index, type: 'path', ...p, metadata: { original: p.original, path: p.path, offset: p.offset } }));
  if (block.type === 'tool-call' && ['read', 'read_image'].includes(block.name)) {
    try {
      const args = JSON.parse(block.arguments);
      if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
      const path = args.file_path;
      if (typeof path === 'string' && path.trim().length && !path.includes('\0')) return [{ selector: `t${index}`, block: index, type: 'path', original: path, path, metadata: { path, tool: block.name } }];
    } catch { /* Malformed old arguments are text, never a guessed file source. */ }
  }
  if (block.type === 'text' && kind === 'tool_result') {
    const location = spillLocation(block.text, toolName);
    if (location) return [{ selector: `s${index}:${location.offset}`, block: index, type: 'spill', path: location.path, offset: location.offset,
      original: location.path, metadata: { path: location.path, locatorConvention: location.convention, authenticatedContent: false, originallyDelivered: 'preview_and_locator' } }];
  }
  return [];
}
export function recordAttachments(record: CanonicalRecord, admission?: Context['recallAttachments']): AttachmentSource[] {
  return record.blocks.flatMap(block => {
    const sources = blockAttachments(block.content, block.index, record.role, record.kind, record.tool?.name);
    if (!sources.length || record.role !== 'user' || block.content.type !== 'text') return sources;
    const confirmed = admission?.confirmedMentions(record, block.index, block.content.text);
    return confirmed ? sources.filter(source => confirmed.has(source.selector)) : sources;
  });
}
export function attachmentMetadata(sourceRef: string, source: AttachmentSource): AttachmentItem {
  return { ref: `${sourceRef}:${source.selector}`, block: source.block, type: source.type, metadata: source.metadata, state: 'not_checked' };
}
export type AccessState = 'accessible' | 'missing' | 'permission_denied' | 'unreachable' | 'unresolved' | 'not_file' | 'error';
export interface AttachmentAccess {
  state: AccessState; path?: string; target?: FsTarget; info?: FsInfo; reason?: string;
}
export function fileFailure(error: unknown): Exclude<AccessState, 'accessible'> {
  const code = (error as { code?: string })?.code ?? '';
  if (['ENOENT', 'ENOTDIR', 'FS_NOT_FOUND', 'FS_NOT_DIRECTORY'].includes(code)) return 'missing';
  if (['EACCES', 'EPERM', 'FS_PERMISSION_DENIED', 'FS_SANDBOX_DENIED'].includes(code)) return 'permission_denied';
  if (['FS_NOT_REGULAR_FILE', 'EISDIR'].includes(code)) return 'not_file';
  return 'error';
}
/** All probes use the executing world's provider; no Host-side read or export fallback. */
export async function accessAttachment(ctx: Context, source: AttachmentSource, cwd: string | undefined, signal: AbortSignal, resolvedPath?: string): Promise<AttachmentAccess> {
  signal.throwIfAborted();
  const fs = ctx.get('fs');
  if (!fs) return { state: 'unreachable', reason: 'filesystem_provider_unavailable' };
  try {
    let path: string | undefined = resolvedPath ?? source.path;
    if (source.media) {
      const attachments = ctx.get('attachments');
      if (!attachments) return { state: 'unreachable', reason: 'attachment_store_unavailable' };
      const hostPath = source.media.type === 'file' ? attachments.fileHostPath(source.media.attachment) : attachments.imageHostPath(source.media.attachment);
      path = hostPath && fs.processPathFromHostPath(hostPath);
      if (!path) return { state: 'unreachable', reason: 'no_execution_path_mapping' };
    } else if (source.type === 'spill') {
      path = source.path && fs.processPathFromHostPath(source.path);
      if (!path) return { state: 'unreachable', reason: 'no_execution_path_mapping' };
    }
    if (!path || !historicalPathAvailable(path, cwd)) return { state: 'unresolved', reason: 'historical_working_directory_unavailable' };
    const target = await fs.resolve(path, { ...(cwd ? { cwd } : {}), signal });
    const info = await fs.stat(target, signal);
    if (!info) return { state: 'missing', reason: 'file_not_found' };
    if (info.type !== 'file') return { state: 'not_file', reason: info.type };
    // stat alone cannot prove permission. A bounded probe opens even an empty file.
    await fs.readByteRange(target, { offset: 0, length: 1 }, signal);
    signal.throwIfAborted();
    return { state: 'accessible', path: fs.processPath(target), target, info };
  } catch (error) {
    signal.throwIfAborted();
    return { state: fileFailure(error), reason: String((error as { code?: string })?.code ?? 'file_access_failed') };
  }
}
