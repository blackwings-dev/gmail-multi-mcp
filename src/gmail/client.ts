/**
 * The Gmail layer: authenticated clients, MIME parsing and MIME building.
 *
 * Everything that touches `gmail_v1` lives here so the rest of the codebase
 * works with the clean types from `./types.js`.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';

import { gmail as gmailApi, type gmail_v1 } from '@googleapis/gmail';
import { GMAIL_SCOPES } from '../auth/oauth.js';
import { mapGoogleError } from '../core/errors.js';
import { AccountClientCache } from '../core/google-client.js';
import type {
  AccountId,
  AttachmentInfo,
  DownloadedAttachment,
  DraftResult,
  EmailMessage,
  EmailSummary,
  LabelInfo,
  OutgoingAttachment,
  OutgoingMessage,
  SendResult,
  ThreadResult,
  TrashResult,
} from './types.js';
import { GmailMcpError } from './types.js';

/** Bodies above this are truncated: a single email must not blow the context window. */
const MAX_BODY_CHARS = 60_000;

/**
 * Gmail's client cache. The gate it carries is satisfied by every account that
 * ever worked here — `gmail.modify` was the only scope this server used to ask
 * for — so nothing regresses; it is wired the same way as Drive and Calendar so
 * there is one implementation of the idea and not three.
 */
const gmailClients = new AccountClientCache<gmail_v1.Gmail>(
  { name: 'Gmail', anyOf: GMAIL_SCOPES },
  (authClient) => gmailApi({ version: 'v1', auth: authClient }),
);

/** Resolves an account reference (email or alias) and returns a ready client. */
export function gmailFor(reference: AccountId): Promise<{
  email: AccountId;
  api: gmail_v1.Gmail;
}> {
  return gmailClients.for(reference);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Gmail-flavoured wrapper over the shared mapper.
 *
 * Kept as its own name because every call site inside `gmail/` reads better for
 * it, and because the service label is what tells a user which of the three APIs
 * refused them.
 */
export function mapGmailError(error: unknown, account?: AccountId): GmailMcpError {
  return mapGoogleError(error, 'Gmail', account);
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function headerValue(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const lower = name.toLowerCase();
  for (const header of headers) {
    if (header.name?.toLowerCase() === lower) return header.value ?? null;
  }
  return null;
}

/** Splits an address header on commas that are not inside quotes or angle brackets. */
function splitAddresses(value: string | null): string[] {
  if (!value) return [];
  const out: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;

  for (const char of value) {
    if (char === '"') inQuotes = !inQuotes;
    else if (char === '<') inAngle = true;
    else if (char === '>') inAngle = false;

    if (char === ',' && !inQuotes && !inAngle) {
      const trimmed = current.trim();
      if (trimmed) out.push(trimmed);
      current = '';
      continue;
    }
    current += char;
  }
  const last = current.trim();
  if (last) out.push(last);
  return out;
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data, 'base64url').toString('utf8');
}

/** Last-resort conversion so an HTML-only email is still readable as text. */
function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface ExtractedBody {
  plain: string[];
  html: string[];
  attachments: AttachmentInfo[];
}

/** Walks the MIME tree once, collecting text, HTML and attachment metadata. */
function walkParts(part: gmail_v1.Schema$MessagePart | undefined, out: ExtractedBody): void {
  if (!part) return;

  const mimeType = part.mimeType ?? '';
  const filename = part.filename ?? '';
  const data = part.body?.data;

  if (filename.length > 0) {
    out.attachments.push({
      attachmentId: part.body?.attachmentId ?? null,
      filename,
      mimeType: mimeType || 'application/octet-stream',
      sizeBytes: part.body?.size ?? 0,
    });
  } else if (data) {
    if (mimeType === 'text/plain') out.plain.push(decodeBase64Url(data));
    else if (mimeType === 'text/html') out.html.push(decodeBase64Url(data));
  }

  for (const child of part.parts ?? []) walkParts(child, out);
}

function extractBody(payload: gmail_v1.Schema$MessagePart | undefined): {
  body: string;
  truncated: boolean;
  attachments: AttachmentInfo[];
} {
  const collected: ExtractedBody = { plain: [], html: [], attachments: [] };
  walkParts(payload, collected);

  // text/plain wins; HTML is only stripped when there is nothing else.
  const raw =
    collected.plain.length > 0
      ? collected.plain.join('\n').trim()
      : collected.html.length > 0
        ? htmlToText(collected.html.join('\n'))
        : '';

  const truncated = raw.length > MAX_BODY_CHARS;
  return {
    body: truncated ? `${raw.slice(0, MAX_BODY_CHARS)}\n\n[... truncated ...]` : raw,
    truncated,
    attachments: collected.attachments,
  };
}

export function parseMessage(account: AccountId, message: gmail_v1.Schema$Message): EmailMessage {
  const headers = message.payload?.headers ?? undefined;
  const { body, truncated, attachments } = extractBody(message.payload ?? undefined);

  const parsed: EmailMessage = {
    account,
    id: message.id ?? '',
    threadId: message.threadId ?? '',
    labelIds: message.labelIds ?? [],
    from: headerValue(headers, 'From'),
    to: splitAddresses(headerValue(headers, 'To')),
    cc: splitAddresses(headerValue(headers, 'Cc')),
    subject: headerValue(headers, 'Subject'),
    date: headerValue(headers, 'Date'),
    snippet: message.snippet ?? null,
    body,
    attachments,
    messageIdHeader: headerValue(headers, 'Message-ID'),
    referencesHeader: headerValue(headers, 'References'),
  };
  if (truncated) parsed.bodyTruncated = true;
  return parsed;
}

export function summarizeMessage(
  account: AccountId,
  message: gmail_v1.Schema$Message,
): EmailSummary {
  const headers = message.payload?.headers ?? undefined;
  const labelIds = message.labelIds ?? [];
  return {
    account,
    id: message.id ?? '',
    threadId: message.threadId ?? '',
    from: headerValue(headers, 'From'),
    subject: headerValue(headers, 'Subject'),
    date: headerValue(headers, 'Date'),
    snippet: message.snippet ?? null,
    labelIds,
    unread: labelIds.includes('UNREAD'),
  };
}

// ---------------------------------------------------------------------------
// Building outgoing mail
// ---------------------------------------------------------------------------

/**
 * RFC 2047 encoded-word, needed for any header that is not pure ASCII.
 *
 * Without this a subject like "Reunión" arrives mojibake — a bug that only
 * shows up outside English and is easy to ship unnoticed.
 */
function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** Strips CR/LF so a crafted value cannot inject extra headers. */
function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * The From header for an outgoing message. Without `requested`, the account address (unchanged behaviour).
 * With it, the address must be the account itself or one of its "Send mail as" aliases that Gmail lists as
 * verified: anything else is refused before Gmail's send endpoint is called, so the tool cannot forge a
 * sender. Gmail signs mail from a verified alias exactly as when the user picks it in the web UI.
 */
export async function resolveSender(
  api: gmail_v1.Gmail,
  account: AccountId,
  requested: string | undefined,
): Promise<string> {
  if (requested === undefined || requested.trim() === '') return account;
  const clean = sanitizeHeaderValue(requested);
  const angle = /^(.*)<([^<>\s]+@[^<>\s]+)>$/.exec(clean);
  const address = (angle ? (angle[2] ?? '') : clean).trim().toLowerCase();
  const givenName = angle ? (angle[1] ?? '').trim().replace(/^"|"$/g, '') : '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
    throw new GmailMcpError('INVALID_ARGUMENT', `"from" is not an email address: ${clean}`, account);
  }
  const response = await api.users.settings.sendAs.list({ userId: 'me' });
  const aliases = response.data.sendAs ?? [];
  const usable = aliases.filter(
    (a) => typeof a.sendAsEmail === 'string' && (a.isPrimary === true || a.verificationStatus === 'accepted'),
  );
  const match = usable.find((a) => (a.sendAsEmail ?? '').toLowerCase() === address);
  if (!match) {
    const allowed = usable.map((a) => a.sendAsEmail).join(', ') || account;
    throw new GmailMcpError(
      'INVALID_ARGUMENT',
      `"${address}" is not a verified "Send mail as" address of ${account}. Allowed: ${allowed}.`,
      account,
    );
  }
  const name = givenName || (match.displayName ?? '').trim();
  return name ? `${encodeHeader(name)} <${address}>` : address;
}

/** A readable plain-text version of an HTML body, for the text/plain part of multipart/alternative. */
export function htmlToPlainAlternative(html: string): string {
  return html
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => {
      const label = text.replace(/<[^>]+>/g, '').trim();
      return label && label !== href ? `${label} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function base64Part(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
}

/** Gmail's own ceiling for a message with its attachments. */
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

/**
 * Above this size the message goes through Gmail's media upload endpoint instead of a JSON body:
 * a base64url "raw" inside JSON hits the metadata request limit long before Gmail's 25 MB cap.
 */
const MEDIA_UPLOAD_THRESHOLD = 4 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ics': 'text/calendar',
  '.eml': 'message/rfc822',
};

/** A content type from the file extension; unknown extensions go as a generic binary. */
export function guessContentType(filename: string): string {
  return MIME_TYPES[extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Reads attachment files from disk. Fails before anything is sent if a path is missing, is not a
 * file, or the total would exceed Gmail's 25 MB limit.
 */
export async function loadAttachments(
  files: { path: string; filename?: string; contentType?: string }[],
): Promise<OutgoingAttachment[]> {
  const loaded: OutgoingAttachment[] = [];
  let total = 0;
  for (const file of files) {
    const fullPath = resolve(file.path);
    let size: number;
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) {
        throw new GmailMcpError('INVALID_ARGUMENT', `Attachment is not a file: ${fullPath}`);
      }
      size = info.size;
    } catch (error) {
      if (error instanceof GmailMcpError) throw error;
      throw new GmailMcpError('INVALID_ARGUMENT', `Attachment not found: ${fullPath}`);
    }
    total += size;
    if (total > MAX_MESSAGE_BYTES) {
      throw new GmailMcpError(
        'INVALID_ARGUMENT',
        "Attachments add up to more than Gmail's 25 MB limit. Share large files through Drive instead.",
      );
    }
    const filename = (file.filename ?? '').trim() || basename(fullPath);
    loaded.push({
      filename,
      contentType: file.contentType ?? guessContentType(filename),
      data: await readFile(fullPath),
    });
  }
  return loaded;
}

function boundaryFor(kind: string, message: OutgoingMessage): string {
  const files = (message.attachments ?? []).map((a) => `${a.filename}:${a.data.length}`).join(',');
  const seed = createHash('sha256')
    .update(`${kind}|${message.subject}|${message.body}|${files}`)
    .digest('hex')
    .slice(0, 24);
  return `=_${kind}_${seed}`;
}

/** Content-Disposition that keeps accents: RFC 2047 word in filename= plus RFC 2231 filename*. */
function dispositionFor(filename: string): string {
  const clean = sanitizeHeaderValue(filename).replace(/["\\]/g, '_');
  if (/^[\x20-\x7e]*$/.test(clean)) return `attachment; filename="${clean}"`;
  // Gmail and Outlook read the RFC 2047 word in filename=; strict RFC 2231 readers use filename*.
  return `attachment; filename="${encodeHeader(clean)}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/** The body as a MIME entity: its own Content-Type headers, a blank line, then the content. */
function bodyEntity(message: OutgoingMessage): string {
  if (message.isHtml === true) {
    // multipart/alternative: text first, HTML last (clients show the last part they can render).
    const boundary = boundaryFor('alt', message);
    const text =
      message.textBody && message.textBody.trim() !== ''
        ? message.textBody
        : htmlToPlainAlternative(message.body);
    const parts = [
      `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Part(text)}`,
      `--${boundary}\r\nContent-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Part(message.body)}`,
      `--${boundary}--`,
    ];
    return `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n${parts.join('\r\n')}\r\n`;
  }
  // Gmail accepts long base64 lines, but wrapping keeps the message RFC-clean.
  return `Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Part(message.body)}`;
}

/** The full RFC 822 message as text (not yet base64url-encoded). */
export function buildMimeMessage(from: AccountId, message: OutgoingMessage): string {
  if (message.to.length === 0) {
    throw new GmailMcpError('INVALID_ARGUMENT', 'At least one "to" recipient is required.');
  }

  const headers: string[] = [
    `From: ${sanitizeHeaderValue(from)}`,
    `To: ${message.to.map((a) => sanitizeHeaderValue(a)).join(', ')}`,
  ];

  if (message.cc && message.cc.length > 0) {
    headers.push(`Cc: ${message.cc.map((a) => sanitizeHeaderValue(a)).join(', ')}`);
  }
  if (message.bcc && message.bcc.length > 0) {
    headers.push(`Bcc: ${message.bcc.map((a) => sanitizeHeaderValue(a)).join(', ')}`);
  }

  headers.push(`Subject: ${encodeHeader(sanitizeHeaderValue(message.subject))}`);

  // These two are what actually make a reply thread in every mail client.
  if (message.inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeaderValue(message.inReplyTo)}`);
  if (message.references) headers.push(`References: ${sanitizeHeaderValue(message.references)}`);

  headers.push('MIME-Version: 1.0');

  const attachments = message.attachments ?? [];
  if (attachments.length === 0) {
    return `${headers.join('\r\n')}\r\n${bodyEntity(message)}`;
  }

  const boundary = boundaryFor('mix', message);
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts = [`--${boundary}\r\n${bodyEntity(message)}`];
  for (const file of attachments) {
    const name = encodeHeader(sanitizeHeaderValue(file.filename)).replace(/["\\]/g, '_');
    parts.push(
      `--${boundary}\r\n` +
        `Content-Type: ${sanitizeHeaderValue(file.contentType)}; name="${name}"\r\n` +
        `Content-Disposition: ${dispositionFor(file.filename)}\r\n` +
        'Content-Transfer-Encoding: base64\r\n\r\n' +
        file.data.toString('base64').replace(/(.{76})/g, '$1\r\n'),
    );
  }
  parts.push(`--${boundary}--`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n`;
}

function toRaw(mime: string): string {
  return Buffer.from(mime, 'utf8').toString('base64url');
}

export function buildRawMessage(from: AccountId, message: OutgoingMessage): string {
  return toRaw(buildMimeMessage(from, message));
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export async function fetchMessage(reference: AccountId, messageId: string): Promise<EmailMessage> {
  const { email, api } = await gmailFor(reference);
  try {
    const response = await api.users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'full',
    });
    return parseMessage(email, response.data);
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

export async function fetchThread(reference: AccountId, threadId: string): Promise<ThreadResult> {
  const { email, api } = await gmailFor(reference);
  try {
    const response = await api.users.threads.get({
      userId: 'me',
      id: threadId,
      format: 'full',
    });
    const messages = (response.data.messages ?? []).map((m) => parseMessage(email, m));
    return {
      account: email,
      threadId,
      subject: messages[0]?.subject ?? null,
      messageCount: messages.length,
      messages,
    };
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

export async function listLabels(reference: AccountId): Promise<{
  account: AccountId;
  labels: LabelInfo[];
}> {
  const { email, api } = await gmailFor(reference);
  try {
    const response = await api.users.labels.list({ userId: 'me' });
    const labels: LabelInfo[] = (response.data.labels ?? []).map((label) => {
      const info: LabelInfo = {
        id: label.id ?? '',
        name: label.name ?? '',
        type: label.type ?? null,
      };
      if (typeof label.messagesTotal === 'number') info.messagesTotal = label.messagesTotal;
      if (typeof label.messagesUnread === 'number') info.messagesUnread = label.messagesUnread;
      return info;
    });
    return { account: email, labels };
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

/**
 * Resolves a label name to its id, because agents naturally say "Important",
 * not "IMPORTANT" or "Label_42".
 */
async function resolveLabelIds(
  api: gmail_v1.Gmail,
  account: AccountId,
  names: string[],
): Promise<string[]> {
  const response = await api.users.labels.list({ userId: 'me' });
  const labels = response.data.labels ?? [];

  return names.map((name) => {
    const needle = name.trim().toLowerCase();
    const match =
      labels.find((l) => l.id?.toLowerCase() === needle) ??
      labels.find((l) => l.name?.toLowerCase() === needle);
    if (!match?.id) {
      const known = labels.map((l) => l.name).filter(Boolean).join(', ');
      throw new GmailMcpError(
        'NOT_FOUND',
        `No label matching "${name}" in ${account}. Available: ${known}`,
        account,
      );
    }
    return match.id;
  });
}

export async function labelMessage(
  reference: AccountId,
  messageId: string,
  addLabels: string[],
  removeLabels: string[],
): Promise<EmailSummary> {
  const { email, api } = await gmailFor(reference);
  try {
    const addLabelIds = addLabels.length > 0 ? await resolveLabelIds(api, email, addLabels) : [];
    const removeLabelIds =
      removeLabels.length > 0 ? await resolveLabelIds(api, email, removeLabels) : [];

    if (addLabelIds.length === 0 && removeLabelIds.length === 0) {
      throw new GmailMcpError(
        'INVALID_ARGUMENT',
        'Nothing to do: provide at least one label in "add_labels" or "remove_labels".',
        email,
      );
    }

    const response = await api.users.messages.modify({
      userId: 'me',
      id: messageId,
      requestBody: { addLabelIds, removeLabelIds },
    });
    return summarizeMessage(email, response.data);
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

export async function createDraft(
  reference: AccountId,
  message: OutgoingMessage,
): Promise<DraftResult> {
  const { email, api } = await gmailFor(reference);
  try {
    const mime = buildMimeMessage(await resolveSender(api, email, message.from), message);
    const response =
      Buffer.byteLength(mime) > MEDIA_UPLOAD_THRESHOLD
        ? await api.users.drafts.create({
            userId: 'me',
            requestBody: message.threadId ? { message: { threadId: message.threadId } } : {},
            media: { mimeType: 'message/rfc822', body: mime },
          })
        : await api.users.drafts.create({
            userId: 'me',
            requestBody: {
              message: message.threadId
                ? { raw: toRaw(mime), threadId: message.threadId }
                : { raw: toRaw(mime) },
            },
          });
    return {
      account: email,
      draftId: response.data.id ?? '',
      messageId: response.data.message?.id ?? '',
      threadId: response.data.message?.threadId ?? '',
    };
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

export async function sendMessage(
  reference: AccountId,
  message: OutgoingMessage,
): Promise<SendResult> {
  const { email, api } = await gmailFor(reference);
  try {
    const mime = buildMimeMessage(await resolveSender(api, email, message.from), message);
    const response =
      Buffer.byteLength(mime) > MEDIA_UPLOAD_THRESHOLD
        ? await api.users.messages.send({
            userId: 'me',
            requestBody: message.threadId ? { threadId: message.threadId } : {},
            media: { mimeType: 'message/rfc822', body: mime },
          })
        : await api.users.messages.send({
            userId: 'me',
            requestBody: message.threadId
              ? { raw: toRaw(mime), threadId: message.threadId }
              : { raw: toRaw(mime) },
          });
    return {
      account: email,
      id: response.data.id ?? '',
      threadId: response.data.threadId ?? '',
      labelIds: response.data.labelIds ?? [],
    };
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

/**
 * Replies to a message, keeping the thread intact.
 *
 * Threading needs three things and all three are easy to forget: the same
 * `threadId`, an `In-Reply-To` pointing at the original `Message-ID`, and a
 * `References` chain. Omit them and the reply shows up as a new conversation.
 */
export async function replyToMessage(
  reference: AccountId,
  messageId: string,
  body: string,
  options: { replyAll?: boolean; isHtml?: boolean; from?: string; attachments?: OutgoingAttachment[] } = {},
): Promise<SendResult> {
  const original = await fetchMessage(reference, messageId);

  const to = original.from ? [original.from] : [];
  if (to.length === 0) {
    throw new GmailMcpError(
      'INVALID_ARGUMENT',
      `Message ${messageId} has no From header to reply to.`,
      original.account,
    );
  }

  const cc = options.replyAll === true ? original.cc : [];
  const subject = original.subject ?? '';
  const replySubject = /^re:/i.test(subject) ? subject : `Re: ${subject}`;

  const references = [original.referencesHeader, original.messageIdHeader]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');

  const outgoing: OutgoingMessage = {
    to,
    subject: replySubject,
    body,
    threadId: original.threadId,
  };
  if (cc.length > 0) outgoing.cc = cc;
  if (original.messageIdHeader) outgoing.inReplyTo = original.messageIdHeader;
  if (references) outgoing.references = references;
  if (options.isHtml === true) outgoing.isHtml = true;
  if (options.from !== undefined) outgoing.from = options.from;
  if (options.attachments && options.attachments.length > 0) outgoing.attachments = options.attachments;

  return sendMessage(reference, outgoing);
}

/** Live probe used by `list_accounts` to report more than "a file exists". */
export async function probeAccount(reference: AccountId): Promise<{
  emailAddress: string;
  messagesTotal: number;
}> {
  const { email, api } = await gmailFor(reference);
  try {
    const profile = await api.users.getProfile({ userId: 'me' });
    return {
      emailAddress: profile.data.emailAddress ?? email,
      messagesTotal: profile.data.messagesTotal ?? 0,
    };
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

/**
 * Moves a message to the bin, or takes it back out.
 *
 * ⚠️ "Not permanent" deserves a footnote: Gmail empties the bin on its own
 * after 30 days, so trashing is reversible for a month and then it is not.
 * There is deliberately no permanent-delete tool here — `users.messages.delete`
 * needs the full-mailbox scope this server does not request, and an
 * unrecoverable action does not belong behind an agent.
 *
 * The message is read first so the answer can say WHICH message moved. "Done"
 * is a poor confirmation when the id came from a model.
 */
async function setTrashed(
  reference: AccountId,
  messageId: string,
  trashed: boolean,
): Promise<TrashResult> {
  const { email, api } = await gmailFor(reference);

  try {
    const before = await api.users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'metadata',
      metadataHeaders: ['From', 'Subject', 'Date'],
    });
    const summary = summarizeMessage(email, before.data);

    const response = trashed
      ? await api.users.messages.trash({ userId: 'me', id: messageId })
      : await api.users.messages.untrash({ userId: 'me', id: messageId });

    const labelIds = response.data.labelIds ?? [];

    return {
      account: email,
      id: response.data.id ?? messageId,
      threadId: response.data.threadId ?? summary.threadId,
      // Reported from the labels that came back, not from the intent.
      trashed: labelIds.includes('TRASH'),
      labelIds,
      subject: summary.subject,
      from: summary.from,
      date: summary.date,
    };
  } catch (error) {
    throw mapGmailError(error, email);
  }
}

/** Moves a message to the bin. Recoverable with `untrashMessage` for 30 days. */
export function trashMessage(reference: AccountId, messageId: string): Promise<TrashResult> {
  return setTrashed(reference, messageId, true);
}

/** Takes a message back out of the bin, restoring its previous labels. */
export function untrashMessage(reference: AccountId, messageId: string): Promise<TrashResult> {
  return setTrashed(reference, messageId, false);
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/** Gmail caps a message at 25 MB, so anything above this is not a real attachment. */
const MAX_ATTACHMENT_BYTES = 30 * 1024 * 1024;

/** Where attachments land when the caller does not say: one folder, outside any project. */
export const DEFAULT_ATTACHMENT_DIR = join(tmpdir(), 'gmail-multi-mcp', 'attachments');

interface AttachmentPart {
  filename: string;
  mimeType: string;
  attachmentId: string | null;
  /** Small attachments come inline in the message instead of behind an attachment id. */
  inlineData: string | null;
}

function collectAttachmentParts(part: gmail_v1.Schema$MessagePart | undefined, out: AttachmentPart[]): void {
  if (!part) return;
  if ((part.filename ?? '').length > 0) {
    out.push({
      filename: part.filename ?? '',
      mimeType: part.mimeType || 'application/octet-stream',
      attachmentId: part.body?.attachmentId ?? null,
      inlineData: part.body?.data ?? null,
    });
  }
  for (const child of part.parts ?? []) collectAttachmentParts(child, out);
}

/**
 * Turns a sender-supplied name into one that is safe to write: no directories,
 * no characters Windows refuses, no leading or trailing dots. The sender
 * controls this string, so it is treated as hostile.
 */
export function safeFilename(name: string): string {
  const cleaned = basename(name.replace(/\\/g, '/'))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, 180);
  return cleaned.length > 0 ? cleaned : 'attachment';
}

/** Writes without ever overwriting: `factura.pdf`, then `factura (2).pdf`, and so on. */
async function writeUnique(dir: string, name: string, data: Buffer): Promise<string> {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; n < 1000; n++) {
    const candidate = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await writeFile(candidate, data, { flag: 'wx' });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new GmailMcpError('API_ERROR', `Too many files called "${name}" in ${dir}.`);
}

/**
 * Downloads one attachment to disk and reports where it went.
 *
 * Attachments are picked by `filename` because Gmail hands out a different
 * `attachmentId` every time a message is read, so an id from an earlier
 * `read_message` may no longer match. An id is accepted too, for the rare
 * message carrying two attachments with the same name.
 */
export async function downloadAttachment(
  reference: AccountId,
  messageId: string,
  options: { filename?: string; attachmentId?: string; saveDir?: string },
): Promise<DownloadedAttachment> {
  const { filename, attachmentId, saveDir } = options;
  if (!filename && !attachmentId) {
    throw new GmailMcpError('INVALID_ARGUMENT', 'Give either "filename" or "attachment_id".');
  }
  const { email, api } = await gmailFor(reference);

  const parts: AttachmentPart[] = [];
  try {
    const response = await api.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
    collectAttachmentParts(response.data.payload ?? undefined, parts);
  } catch (error) {
    throw mapGmailError(error, email);
  }

  let matches = attachmentId
    ? parts.filter((p) => p.attachmentId === attachmentId)
    : parts.filter((p) => p.filename === filename);
  if (matches.length === 0 && filename && !attachmentId) {
    const wanted = filename.toLowerCase();
    matches = parts.filter((p) => p.filename.toLowerCase() === wanted);
  }
  if (matches.length === 0) {
    const available = parts.map((p) => p.filename).join(', ') || 'none';
    throw new GmailMcpError(
      'NOT_FOUND',
      `No such attachment in message ${messageId}. Attachments: ${available}.`,
      email,
    );
  }
  if (matches.length > 1) {
    throw new GmailMcpError(
      'INVALID_ARGUMENT',
      `${matches.length} attachments are called "${filename}". Pass attachment_id (from read_message) to choose one.`,
      email,
    );
  }
  const part = matches[0]!;

  let encoded = part.inlineData;
  if (!encoded) {
    if (!part.attachmentId) {
      throw new GmailMcpError('NOT_FOUND', `"${part.filename}" has no downloadable content.`, email);
    }
    try {
      const response = await api.users.messages.attachments.get({
        userId: 'me',
        messageId,
        id: part.attachmentId,
      });
      encoded = response.data.data ?? '';
    } catch (error) {
      throw mapGmailError(error, email);
    }
  }

  const data = Buffer.from(encoded, 'base64url');
  if (data.length > MAX_ATTACHMENT_BYTES) {
    throw new GmailMcpError('INVALID_ARGUMENT', `"${part.filename}" is larger than 30 MB.`, email);
  }

  const dir = resolve(saveDir ?? DEFAULT_ATTACHMENT_DIR);
  await mkdir(dir, { recursive: true });
  const savedTo = await writeUnique(dir, safeFilename(part.filename), data);

  return {
    account: email,
    messageId,
    filename: part.filename,
    savedTo,
    mimeType: part.mimeType,
    sizeBytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}
