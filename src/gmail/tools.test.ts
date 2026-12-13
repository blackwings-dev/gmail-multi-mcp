/**
 * The Gmail tools, end to end through the MCP server against a fake Google.
 *
 * The assertions lean on what the server SENDS, not only on what it answers:
 * which account signed the request, what the outgoing message really contains,
 * and that the "safe" tools never reach the endpoints of the dangerous ones.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import {
  ALICE,
  BOB,
  decodeRaw,
  on,
  requests,
  sent,
  startHarness,
  type Harness,
  type Route,
} from '../testing/harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function b64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

/** A Gmail message resource as `users.messages.get` returns it. */
function message(
  id: string,
  opts: {
    threadId?: string;
    from?: string;
    to?: string;
    cc?: string;
    subject?: string;
    body?: string;
    labels?: string[];
    internalDate?: number;
    messageId?: string;
    references?: string;
  } = {},
): Record<string, unknown> {
  const headers = [
    { name: 'From', value: opts.from ?? 'Ana <ana@cliente.es>' },
    { name: 'To', value: opts.to ?? ALICE },
    { name: 'Subject', value: opts.subject ?? `Asunto ${id}` },
    { name: 'Date', value: new Date(opts.internalDate ?? 1_760_000_000_000).toUTCString() },
    { name: 'Message-ID', value: opts.messageId ?? `<${id}@mail.example>` },
  ];
  if (opts.cc) headers.push({ name: 'Cc', value: opts.cc });
  if (opts.references) headers.push({ name: 'References', value: opts.references });
  return {
    id,
    threadId: opts.threadId ?? `t-${id}`,
    labelIds: opts.labels ?? ['INBOX'],
    snippet: `snippet ${id}`,
    internalDate: String(opts.internalDate ?? 1_760_000_000_000),
    payload: {
      mimeType: 'text/plain',
      headers,
      body: { data: b64url(opts.body ?? `Cuerpo de ${id}`) },
    },
  };
}

/** Each account's mailbox: search returns its ids, get returns the message. */
function mailboxes(boxes: Record<string, Record<string, unknown>[]>): Route[] {
  return [
    on('GET', '/gmail/v1/users/me/messages', (req) => {
      const box = boxes[req.account ?? ''];
      if (!box) return { status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } };
      return { body: { messages: box.map((m) => ({ id: m['id'], threadId: m['threadId'] })) } };
    }),
    on('GET', /^\/gmail\/v1\/users\/me\/messages\/[^/]+$/, (req) => {
      const id = req.url.pathname.split('/').pop();
      const found = boxes[req.account ?? '']?.find((m) => m['id'] === id);
      return found ? { body: found } : { status: 404, body: { error: { code: 404, message: 'Not Found' } } };
    }),
  ];
}

test('list_accounts reports every account, its alias and a Gmail-only account that needs re-consent', async () => {
  h = await startHarness([], [
    { email: ALICE, alias: 'alice' },
    { email: BOB, scopes: ['https://www.googleapis.com/auth/gmail.modify'] },
  ]);
  const { isError, data } = await h.call('list_accounts');
  assert.equal(isError, false);
  assert.equal(data['accountCount'], 2);
  const accounts = data['accounts'] as { email: string; alias: string | null; needsReauthorization: boolean }[];
  assert.deepEqual(
    accounts.map((a) => [a.email, a.alias, a.needsReauthorization]),
    [
      [ALICE, 'alice', false],
      [BOB, null, true],
    ],
  );
  assert.match(String(data['warning']), /bob@example\.com/);
  // Without probe it must not touch the network at all.
  assert.equal(requests.length, 0);
});

test('search_emails over every account merges by date and still answers when one account fails', async () => {
  h = await startHarness(
    mailboxes({
      [ALICE]: [message('a1', { internalDate: 1_760_000_100_000 }), message('a2', { internalDate: 1_760_000_300_000 })],
      // Bob has no mailbox route: his search fails with a 401.
    }),
  );
  const { isError, data } = await h.call('search_emails', { query: 'is:unread' });
  assert.equal(isError, false);
  const results = data['results'] as { id: string; account: string }[];
  assert.deepEqual(
    results.map((r) => r.id),
    ['a2', 'a1'],
    'newest first',
  );
  const failures = data['failures'] as { account: string }[];
  assert.deepEqual(
    failures.map((f) => f.account),
    [BOB],
  );
  // The query reached Gmail exactly as given.
  const searches = sent('GET', /\/users\/me\/messages$/);
  assert.ok(searches.every((r) => r.url.searchParams.get('q') === 'is:unread'));
});

test('search_emails with an alias searches only that account, signed with its own token', async () => {
  h = await startHarness(mailboxes({ [ALICE]: [message('a1')], [BOB]: [message('b1')] }));
  const { data } = await h.call('search_emails', { query: 'factura', account: 'bob' });
  assert.deepEqual(
    (data['results'] as { id: string }[]).map((r) => r.id),
    ['b1'],
  );
  assert.ok(requests.length > 0);
  assert.ok(requests.every((r) => r.account === BOB), 'no request may be signed by another account');
});

test('read_message decodes the body and the headers', async () => {
  h = await startHarness(
    mailboxes({ [ALICE]: [message('m1', { subject: 'Presupuesto', body: 'Hola, ¿qué tal? Adjunto el presupuesto.' })] }),
  );
  const { isError, data } = await h.call('read_message', { account: ALICE, message_id: 'm1' });
  assert.equal(isError, false);
  assert.equal(data['subject'], 'Presupuesto');
  assert.equal(data['body'], 'Hola, ¿qué tal? Adjunto el presupuesto.');
  assert.equal(data['from'], 'Ana <ana@cliente.es>');
});

test('read_message on an unknown account is refused before any request is made', async () => {
  h = await startHarness([]);
  const { isError, data } = await h.call('read_message', { account: 'nadie@example.com', message_id: 'm1' });
  assert.equal(isError, true);
  assert.ok(data['error']);
  assert.equal(requests.length, 0);
});

test('read_thread returns every message of the conversation in order', async () => {
  h = await startHarness([
    on('GET', '/gmail/v1/users/me/threads/t1', () => ({
      body: { id: 't1', messages: [message('m1', { threadId: 't1', subject: 'Hilo' }), message('m2', { threadId: 't1', subject: 'Re: Hilo' })] },
    })),
  ]);
  const { data } = await h.call('read_thread', { account: ALICE, thread_id: 't1' });
  assert.equal(data['messageCount'], 2);
  assert.equal(data['subject'], 'Hilo');
  assert.deepEqual(
    (data['messages'] as { id: string }[]).map((m) => m.id),
    ['m1', 'm2'],
  );
});

test('send_message builds a clean RFC 822 message from the right account', async () => {
  h = await startHarness([
    on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 'ts1', labelIds: ['SENT'] } })),
  ]);
  const { isError, data } = await h.call('send_message', {
    account: 'alice',
    to: ['Ana <ana@cliente.es>'],
    cc: ['jefe@cliente.es'],
    subject: 'Reunión del jueves',
    body: 'Nos vemos a las 10.',
  });
  assert.equal(isError, false);
  assert.equal(data['id'], 's1');

  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  assert.equal(req.account, ALICE);
  const raw = decodeRaw((req.json as { raw: string }).raw);
  assert.match(raw, /^From: alice@example\.com\r\n/);
  assert.match(raw, /\r\nTo: Ana <ana@cliente\.es>\r\n/);
  assert.match(raw, /\r\nCc: jefe@cliente\.es\r\n/);
  // Non-ASCII subject is RFC 2047-encoded, not sent raw.
  assert.match(raw, /\r\nSubject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r\n/);
  const encoded = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(raw)?.[1] ?? '';
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), 'Reunión del jueves');
  const body = raw.split('\r\n\r\n')[1] ?? '';
  assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), 'Nos vemos a las 10.');
});

test('send_message cannot be used to smuggle extra headers through the subject or recipients', async () => {
  h = await startHarness([
    on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } })),
  ]);
  await h.call('send_message', {
    account: ALICE,
    to: ['ana@cliente.es\r\nBcc: espia@evil.example'],
    subject: 'Hola\r\nBcc: espia@evil.example',
    body: 'x',
  });
  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  const headers = decodeRaw((req.json as { raw: string }).raw).split('\r\n\r\n')[0] ?? '';
  assert.doesNotMatch(headers, /^Bcc:/m, 'no injected header line');
});

const SEND_AS = on('GET', '/gmail/v1/users/me/settings/sendAs', () => ({
  body: {
    sendAs: [
      { sendAsEmail: ALICE, isPrimary: true, displayName: 'Alice' },
      { sendAsEmail: 'press@example.org', displayName: 'Press Office', verificationStatus: 'accepted' },
      { sendAsEmail: 'pending@example.org', displayName: 'Pending', verificationStatus: 'pending' },
    ],
  },
}));

test('send_message can send from a verified "Send mail as" alias, with its display name', async () => {
  h = await startHarness([SEND_AS, on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  const { isError } = await h.call('send_message', { account: ALICE, from: 'Press@Example.org', to: ['ana@cliente.es'], subject: 'Hola', body: 'x' });
  assert.equal(isError, false);
  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  const raw = decodeRaw((req.json as { raw: string }).raw);
  assert.match(raw, /^From: Press Office <press@example\.org>\r\n/);
});

test('send_message keeps a display name given in "from" and encodes it when it is not ASCII', async () => {
  h = await startHarness([SEND_AS, on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  await h.call('send_message', { account: ALICE, from: 'Vicente Bonillo · Prensa <press@example.org>', to: ['ana@cliente.es'], subject: 'Hola', body: 'x' });
  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  const from = /^From: (.*)\r\n/.exec(decodeRaw((req.json as { raw: string }).raw))?.[1] ?? '';
  assert.match(from, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <press@example\.org>$/);
  const encoded = /=\?UTF-8\?B\?([^?]+)\?=/.exec(from)?.[1] ?? '';
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), 'Vicente Bonillo · Prensa');
});

test('send_message refuses an alias that is not verified, or not the account\'s, without sending', async () => {
  h = await startHarness([SEND_AS, on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  for (const from of ['pending@example.org', 'ceo@other-company.com', 'not-an-address', 'press@example.org\r\nBcc: spy@evil.example']) {
    const { isError } = await h.call('send_message', { account: ALICE, from, to: ['ana@cliente.es'], subject: 'Hola', body: 'x' });
    assert.equal(isError, true, from);
  }
  assert.equal(sent('POST', /\/messages\/send$/).length, 0);
});

test('send_message without "from" does not ask Gmail for aliases and sends as the account', async () => {
  h = await startHarness([on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  await h.call('send_message', { account: ALICE, to: ['ana@cliente.es'], subject: 'Hola', body: 'x' });
  assert.equal(sent('GET', /\/settings\/sendAs$/).length, 0);
  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  assert.match(decodeRaw((req.json as { raw: string }).raw), /^From: alice@example\.com\r\n/);
});

test('create_draft honours "from" as well', async () => {
  h = await startHarness([SEND_AS, on('POST', '/gmail/v1/users/me/drafts', () => ({ body: { id: 'd1', message: { id: 'm1', threadId: 't1' } } }))]);
  const { isError } = await h.call('create_draft', { account: ALICE, from: 'press@example.org', to: ['ana@cliente.es'], subject: 'Hola', body: 'x' });
  assert.equal(isError, false);
  const [req] = sent('POST', /\/drafts$/);
  assert.ok(req);
  const raw = decodeRaw((req.json as { message: { raw: string } }).message.raw);
  assert.match(raw, /^From: Press Office <press@example\.org>\r\n/);
});

test('an HTML message goes out as multipart/alternative with a text part derived from it', async () => {
  h = await startHarness([on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  await h.call('send_message', {
    account: ALICE,
    to: ['ana@cliente.es'],
    subject: 'Hola',
    body: '<html><head><style>p{color:red}</style></head><body><p>Hola <b>Ana</b></p><p><a href="https://example.org/x">Ver ficha</a></p></body></html>',
    is_html: true,
  });
  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  const raw = decodeRaw((req.json as { raw: string }).raw);
  const boundary = /Content-Type: multipart\/alternative; boundary="([^"]+)"/.exec(raw)?.[1];
  assert.ok(boundary, 'multipart/alternative header');
  const parts = raw.split(`--${boundary}`).slice(1, -1);
  assert.equal(parts.length, 2);
  assert.match(parts[0] ?? '', /Content-Type: text\/plain/);
  assert.match(parts[1] ?? '', /Content-Type: text\/html/);
  const decode = (part: string) => Buffer.from((part.split('\r\n\r\n')[1] ?? '').replace(/\r\n/g, ''), 'base64').toString('utf8');
  const text = decode(parts[0] ?? '');
  assert.match(text, /Hola Ana/);
  assert.match(text, /Ver ficha \(https:\/\/example\.org\/x\)/);
  assert.doesNotMatch(text, /color:red|<p>/);
  assert.match(decode(parts[1] ?? ''), /<b>Ana<\/b>/);
});

test('an HTML message uses the given text_body as its plain-text part', async () => {
  h = await startHarness([on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  await h.call('send_message', { account: ALICE, to: ['ana@cliente.es'], subject: 'Hola', body: '<p>HTML</p>', is_html: true, text_body: 'Texto propio' });
  const [req] = sent('POST', /\/messages\/send$/);
  assert.ok(req);
  const raw = decodeRaw((req.json as { raw: string }).raw);
  assert.ok(raw.includes(Buffer.from('Texto propio', 'utf8').toString('base64')));
});

test('send_message rejects an empty recipient list before contacting Gmail', async () => {
  h = await startHarness([]);
  const { isError } = await h.call('send_message', { account: ALICE, to: [], subject: 's', body: 'b' });
  assert.equal(isError, true);
  assert.equal(requests.length, 0);
});

test('create_draft saves a draft and never sends', async () => {
  h = await startHarness([
    on('POST', '/gmail/v1/users/me/drafts', () => ({ body: { id: 'd1', message: { id: 'm9', threadId: 't9' } } })),
  ]);
  const { isError, data } = await h.call('create_draft', {
    account: ALICE,
    to: ['ana@cliente.es'],
    subject: 'Borrador',
    body: 'Pendiente de revisar',
    thread_id: 't9',
  });
  assert.equal(isError, false);
  assert.equal(data['draftId'], 'd1');
  assert.equal(sent('POST', /\/messages\/send$/).length, 0);
  const [req] = sent('POST', /\/drafts$/);
  assert.equal((req?.json as { message: { threadId: string } }).message.threadId, 't9');
});

test('reply threads correctly: Re: prefix once, In-Reply-To, References and the same thread', async () => {
  const original = message('m1', {
    threadId: 't1',
    subject: 'Re: Propuesta',
    cc: 'socio@cliente.es',
    messageId: '<orig@cliente.es>',
    references: '<first@cliente.es>',
  });
  h = await startHarness([
    ...mailboxes({ [ALICE]: [original] }),
    on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 'r1', threadId: 't1' } })),
  ]);
  const { isError } = await h.call('reply', { account: ALICE, message_id: 'm1', body: 'De acuerdo.' });
  assert.equal(isError, false);

  const [req] = sent('POST', /\/messages\/send$/);
  const json = req?.json as { raw: string; threadId: string };
  assert.equal(json.threadId, 't1');
  const headers = decodeRaw(json.raw).split('\r\n\r\n')[0] ?? '';
  assert.match(headers, /^To: Ana <ana@cliente\.es>$/m);
  assert.match(headers, /^Subject: Re: Propuesta$/m, 'no "Re: Re:"');
  assert.match(headers, /^In-Reply-To: <orig@cliente\.es>$/m);
  assert.match(headers, /^References: <first@cliente\.es> <orig@cliente\.es>$/m);
  assert.doesNotMatch(headers, /^Cc:/m, 'reply without reply_all copies nobody');
});

test('reply with reply_all keeps the original Cc', async () => {
  h = await startHarness([
    ...mailboxes({ [ALICE]: [message('m1', { cc: 'socio@cliente.es' })] }),
    on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 'r1', threadId: 't' } })),
  ]);
  await h.call('reply', { account: ALICE, message_id: 'm1', body: 'Ok', reply_all: true });
  const [req] = sent('POST', /\/messages\/send$/);
  assert.match(decodeRaw((req?.json as { raw: string }).raw), /^Cc: socio@cliente\.es$/m);
});

const LABELS = on('GET', '/gmail/v1/users/me/labels', () => ({
  body: {
    labels: [
      { id: 'INBOX', name: 'INBOX', type: 'system' },
      { id: 'UNREAD', name: 'UNREAD', type: 'system' },
      { id: 'Label_7', name: 'Clientes', type: 'user' },
    ],
  },
}));

test('list_labels returns ids, names and types', async () => {
  h = await startHarness([LABELS]);
  const { data } = await h.call('list_labels', { account: ALICE });
  assert.deepEqual(
    (data['labels'] as { id: string; name: string }[]).map((l) => [l.id, l.name]),
    [
      ['INBOX', 'INBOX'],
      ['UNREAD', 'UNREAD'],
      ['Label_7', 'Clientes'],
    ],
  );
});

test('label_message resolves names case-insensitively and sends ids', async () => {
  h = await startHarness([
    LABELS,
    on('POST', '/gmail/v1/users/me/messages/m1/modify', () => ({ body: message('m1', { labels: ['INBOX', 'Label_7'] }) })),
  ]);
  const { isError } = await h.call('label_message', {
    account: ALICE,
    message_id: 'm1',
    add_labels: ['clientes'],
    remove_labels: ['unread'],
  });
  assert.equal(isError, false);
  const [req] = sent('POST', /\/modify$/);
  assert.deepEqual(req?.json, { addLabelIds: ['Label_7'], removeLabelIds: ['UNREAD'] });
});

test('label_message with an unknown label fails and modifies nothing', async () => {
  h = await startHarness([LABELS]);
  const { isError, data } = await h.call('label_message', { account: ALICE, message_id: 'm1', add_labels: ['Inexistente'] });
  assert.equal(isError, true);
  assert.match(String(data['error']), /Inexistente/);
  assert.equal(sent('POST', /\/modify$/).length, 0);
});

test('trash_email moves to the bin, says which message, and never deletes for good', async () => {
  h = await startHarness([
    ...mailboxes({ [ALICE]: [message('m1', { subject: 'Spam evidente' })] }),
    on('POST', '/gmail/v1/users/me/messages/m1/trash', () => ({ body: { id: 'm1', threadId: 't-m1', labelIds: ['TRASH'] } })),
  ]);
  const { isError, data } = await h.call('trash_email', { account: ALICE, message_id: 'm1' });
  assert.equal(isError, false);
  assert.equal(data['trashed'], true);
  assert.equal(data['subject'], 'Spam evidente');
  assert.equal(
    requests.filter((r) => r.method === 'DELETE').length,
    0,
    'trash must never become a permanent delete',
  );
});

test('untrash_email restores the message', async () => {
  h = await startHarness([
    ...mailboxes({ [ALICE]: [message('m1', { labels: ['TRASH'] })] }),
    on('POST', '/gmail/v1/users/me/messages/m1/untrash', () => ({ body: { id: 'm1', threadId: 't-m1', labelIds: ['INBOX'] } })),
  ]);
  const { data } = await h.call('untrash_email', { account: ALICE, message_id: 'm1' });
  assert.equal(data['trashed'], false);
});

// --- download_attachment -----------------------------------------------------

const PDF = Buffer.from('%PDF-1.4 factura de prueba');

/** A message with a body and attachments; `inline` ones carry their data in the message itself. */
function withAttachments(
  id: string,
  files: { filename: string; attachmentId?: string; inline?: Buffer; size?: number }[],
): Record<string, unknown> {
  const base = message(id, { subject: 'Factura' });
  const payload = base['payload'] as Record<string, unknown>;
  return {
    ...base,
    payload: {
      mimeType: 'multipart/mixed',
      headers: payload['headers'],
      parts: [
        { mimeType: 'text/plain', body: { data: b64url('Adjunto la factura.') } },
        ...files.map((f) => ({
          mimeType: 'application/pdf',
          filename: f.filename,
          body: f.inline
            ? { size: f.inline.length, data: f.inline.toString('base64url') }
            : { size: f.size ?? PDF.length, attachmentId: f.attachmentId ?? 'att-1' },
        })),
      ],
    },
  };
}

const attachmentRoute = on('GET', /^\/gmail\/v1\/users\/me\/messages\/[^/]+\/attachments\/[^/]+$/, () => ({
  body: { size: PDF.length, data: PDF.toString('base64url') },
}));

/** The server's default download folder, where any file type may land. */
const DEFAULT_DIR = join(tmpdir(), 'gmail-multi-mcp', 'attachments');

/** A throwaway folder inside the default download folder, so save_dir is always allowed. */
async function scratchDir(): Promise<string> {
  await mkdir(DEFAULT_DIR, { recursive: true });
  return mkdtemp(join(DEFAULT_DIR, 'test-'));
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

test('download_attachment saves the file, reports its hash and never returns the content', async () => {
  const dir = await scratchDir();
  try {
    h = await startHarness([
      ...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'Factura-001.pdf' }])] }),
      attachmentRoute,
    ]);
    const { isError, data } = await h.call('download_attachment', {
      account: ALICE,
      message_id: 'm1',
      filename: 'Factura-001.pdf',
      save_dir: dir,
    });
    assert.equal(isError, false);
    assert.equal(data['savedTo'], join(dir, 'Factura-001.pdf'));
    assert.equal(data['sizeBytes'], PDF.length);
    assert.equal(data['sha256'], createHash('sha256').update(PDF).digest('hex'));
    assert.equal(data['data'], undefined, 'the content must not travel in the response');
    assert.deepEqual(await readFile(join(dir, 'Factura-001.pdf')), PDF);
    assert.ok(requests.every((r) => r.account === ALICE));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment never overwrites an existing file', async () => {
  const dir = await scratchDir();
  try {
    h = await startHarness([
      ...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'factura.pdf' }])] }),
      attachmentRoute,
    ]);
    const args = { account: ALICE, message_id: 'm1', filename: 'factura.pdf', save_dir: dir };
    await h.call('download_attachment', args);
    const { data } = await h.call('download_attachment', args);
    assert.equal(data['savedTo'], join(dir, 'factura (2).pdf'));
    assert.deepEqual((await readdir(dir)).sort(), ['factura (2).pdf', 'factura.pdf']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment keeps a hostile file name inside the target folder', async () => {
  const dir = await scratchDir();
  try {
    h = await startHarness([
      ...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: '../../..\\evil:name?.pdf' }])] }),
      attachmentRoute,
    ]);
    const { isError, data } = await h.call('download_attachment', {
      account: ALICE,
      message_id: 'm1',
      filename: '../../..\\evil:name?.pdf',
      save_dir: dir,
    });
    assert.equal(isError, false);
    assert.equal(data['savedTo'], join(dir, 'evil_name_.pdf'));
    assert.deepEqual(await readdir(dir), ['evil_name_.pdf']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment uses inline data without asking for the attachment', async () => {
  const dir = await scratchDir();
  try {
    const small = Buffer.from('hola');
    h = await startHarness(mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'nota.txt', inline: small }])] }));
    const { isError, data } = await h.call('download_attachment', {
      account: ALICE,
      message_id: 'm1',
      filename: 'NOTA.TXT',
      save_dir: dir,
    });
    assert.equal(isError, false);
    assert.equal(data['sizeBytes'], small.length);
    assert.equal(requests.filter((r) => r.url.pathname.includes('/attachments/')).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment names the attachments it has when the one asked for is not there', async () => {
  h = await startHarness(mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'Factura-001.pdf' }])] }));
  const { isError, data } = await h.call('download_attachment', {
    account: ALICE,
    message_id: 'm1',
    filename: 'otra.pdf',
  });
  assert.equal(isError, true);
  assert.match(String(data['error']), /Factura-001\.pdf/);
});

test('download_attachment asks which one when two attachments share a name', async () => {
  h = await startHarness(
    mailboxes({
      [ALICE]: [withAttachments('m1', [{ filename: 'doc.pdf', attachmentId: 'a' }, { filename: 'doc.pdf', attachmentId: 'b' }])],
    }),
  );
  const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'doc.pdf' });
  assert.equal(isError, true);
  assert.match(String(data['error']), /attachment_id/);
});

test('download_attachment without a filename or an id is refused before any request', async () => {
  h = await startHarness([]);
  const { isError } = await h.call('download_attachment', { account: ALICE, message_id: 'm1' });
  assert.equal(isError, true);
  assert.equal(requests.length, 0);
});

test('download_attachment by attachment_id works even though Gmail re-issued the ids', async () => {
  const dir = await scratchDir();
  try {
    h = await startHarness([
      // The message, read again now, carries a NEW id; the caller holds the one from an earlier read.
      ...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'Factura-001.pdf', attachmentId: 'fresh-id' }])] }),
      attachmentRoute,
    ]);
    const { isError, data } = await h.call('download_attachment', {
      account: ALICE,
      message_id: 'm1',
      attachment_id: 'old-id',
      save_dir: dir,
    });
    assert.equal(isError, false, JSON.stringify(data));
    assert.equal(data['filename'], 'Factura-001.pdf');
    assert.equal(data['savedTo'], join(dir, 'Factura-001.pdf'));
    assert.deepEqual(await readFile(join(dir, 'Factura-001.pdf')), PDF);
    const fetched = sent('GET', /\/attachments\//).map((r) => r.url.pathname.split('/').pop());
    assert.deepEqual(fetched, ['old-id'], 'the id given is the id asked for');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment by attachment_id picks one of two attachments that share a name', async () => {
  const dir = await scratchDir();
  try {
    h = await startHarness([
      ...mailboxes({
        [ALICE]: [withAttachments('m1', [{ filename: 'doc.pdf', attachmentId: 'a' }, { filename: 'doc.pdf', attachmentId: 'b' }])],
      }),
      attachmentRoute,
    ]);
    const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', attachment_id: 'b', save_dir: dir });
    assert.equal(isError, false, JSON.stringify(data));
    assert.equal(data['filename'], 'doc.pdf');
    assert.deepEqual(sent('GET', /\/attachments\//).map((r) => r.url.pathname.split('/').pop()), ['b']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment refuses an attachment over 50 MB before downloading it', async () => {
  h = await startHarness([
    ...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'enorme.zip', size: 51 * 1024 * 1024 }])] }),
    attachmentRoute,
  ]);
  const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'enorme.zip' });
  assert.equal(isError, true);
  assert.match(String(data['error']), /50 MB/);
  assert.equal(sent('GET', /\/attachments\//).length, 0, 'nothing downloaded');
});

test('download_attachment accepts 49 MB as announced, since Gmail receives up to 50 MB', async () => {
  const dir = await scratchDir();
  try {
    h = await startHarness([
      ...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'grande.pdf', size: 49 * 1024 * 1024 }])] }),
      attachmentRoute,
    ]);
    const { isError } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'grande.pdf', save_dir: dir });
    assert.equal(isError, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment refuses a UNC save_dir before any request', async () => {
  for (const unc of ['\\\\servidor\\compartido\\x', '//servidor/compartido/x']) {
    h = await startHarness(mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'a.pdf' }])] }));
    const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'a.pdf', save_dir: unc });
    assert.equal(isError, true, unc);
    assert.equal(data['code'], 'INVALID_ARGUMENT');
    assert.match(String(data['error']), /UNC|network/i);
    assert.equal(requests.length, 0, 'refused before touching Gmail');
    await h.close();
    h = undefined;
  }
});

test('download_attachment refuses an absolute save_dir outside the allowed roots', async () => {
  const outside = process.platform === 'win32' ? 'C:\\Windows\\Temp\\gmail-multi-mcp-x' : '/etc/gmail-multi-mcp-x';
  h = await startHarness(mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'a.pdf' }])] }));
  const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'a.pdf', save_dir: outside });
  assert.equal(isError, true);
  assert.equal(data['code'], 'INVALID_ARGUMENT');
  assert.equal(await exists(outside), false, 'the folder is not even created');
});

test('download_attachment takes a relative save_dir inside the default folder, and refuses one that climbs out', async () => {
  const sub = `rel-${process.pid}`;
  try {
    h = await startHarness([...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'a.pdf' }])] }), attachmentRoute]);
    const okCall = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'a.pdf', save_dir: sub });
    assert.equal(okCall.isError, false, JSON.stringify(okCall.data));
    assert.equal(okCall.data['savedTo'], join(DEFAULT_DIR, sub, 'a.pdf'));

    const climb = await h.call('download_attachment', {
      account: ALICE,
      message_id: 'm1',
      filename: 'a.pdf',
      save_dir: '../../../../../../../../escape',
    });
    assert.equal(climb.isError, true);
    assert.equal(climb.data['code'], 'INVALID_ARGUMENT');
  } finally {
    await rm(join(DEFAULT_DIR, sub), { recursive: true, force: true });
  }
});

test('download_attachment refuses an executable outside the default folder, but allows it inside', async () => {
  const inHome = join(homedir(), `gmail-multi-mcp-test-${process.pid}`);
  const dir = await scratchDir();
  try {
    h = await startHarness([...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: 'setup.EXE' }, { filename: 'x.ps1' }])] }), attachmentRoute]);
    for (const filename of ['setup.EXE', 'x.ps1']) {
      const refused = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename, save_dir: inHome });
      assert.equal(refused.isError, true, filename);
      assert.equal(refused.data['code'], 'INVALID_ARGUMENT');
      assert.match(String(refused.data['error']), /executable/i);
    }
    assert.equal(sent('GET', /\/attachments\//).length, 0, 'nothing downloaded');
    assert.equal(await exists(inHome), false);

    const allowed = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: 'setup.EXE', save_dir: dir });
    assert.equal(allowed.isError, false, JSON.stringify(allowed.data));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(inHome, { recursive: true, force: true });
  }
});

test('download_attachment strips direction overrides and invisible characters from the name', async () => {
  const dir = await scratchDir();
  const sneaky = 'factura\u202Efdp.exe\u200B\u2066\u200F.txt';
  try {
    h = await startHarness([...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: sneaky }])] }), attachmentRoute]);
    const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: sneaky, save_dir: dir });
    assert.equal(isError, false, JSON.stringify(data));
    assert.equal(data['savedTo'], join(dir, 'facturafdp.exe.txt'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download_attachment truncates a long name without losing the extension or splitting an emoji', async () => {
  const dir = await scratchDir();
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const long = `${family.repeat(60)}.pdf`;
  try {
    h = await startHarness([...mailboxes({ [ALICE]: [withAttachments('m1', [{ filename: long }])] }), attachmentRoute]);
    const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename: long, save_dir: dir });
    assert.equal(isError, false, JSON.stringify(data));
    const saved = String(data['savedTo']).slice(dir.length + 1);
    assert.ok(saved.length <= 180, `length ${saved.length}`);
    assert.ok(saved.endsWith('.pdf'), saved);
    const stem = saved.slice(0, -'.pdf'.length);
    assert.ok(stem.length > 0);
    assert.equal(stem.split(family).join(''), '', 'only whole emoji remain');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reply with is_html takes a text_body for its plain-text part', async () => {
  h = await startHarness([
    ...mailboxes({ [ALICE]: [message('m1')] }),
    on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 'r1', threadId: 't-m1' } })),
  ]);
  const { isError } = await h.call('reply', {
    account: ALICE,
    message_id: 'm1',
    body: '<p>Respuesta <b>HTML</b></p>',
    is_html: true,
    text_body: 'Respuesta en texto',
  });
  assert.equal(isError, false);
  const [req] = sent('POST', /\/messages\/send$/);
  const raw = decodeRaw((req?.json as { raw: string }).raw);
  assert.match(raw, /multipart\/alternative/);
  assert.ok(raw.includes(Buffer.from('Respuesta en texto', 'utf8').toString('base64')));
});

// ---------------------------------------------------------------------------
// Drafts: list, delete, send
// ---------------------------------------------------------------------------

/** Each account's drafts: list returns their ids, get returns the draft with its message. */
function draftBoxes(boxes: Record<string, { id: string; message: Record<string, unknown> }[]>): Route[] {
  return [
    on('GET', '/gmail/v1/users/me/drafts', (req) => {
      const box = boxes[req.account ?? ''];
      if (!box) return { status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } };
      return {
        body: {
          drafts: box.map((d) => ({ id: d.id, message: { id: d.message?.['id'], threadId: d.message?.['threadId'] } })),
          resultSizeEstimate: box.length,
        },
      };
    }),
    on('GET', /^\/gmail\/v1\/users\/me\/drafts\/[^/]+$/, (req) => {
      const id = req.url.pathname.split('/').pop();
      const found = boxes[req.account ?? '']?.find((d) => d.id === id);
      return found ? { body: found } : { status: 404, body: { error: { code: 404, message: 'Not Found' } } };
    }),
  ];
}

const DRAFT_D1 = {
  id: 'd1',
  message: message('m1', { to: 'Ana <ana@cliente.es>, socio@cliente.es', subject: 'Presupuesto', labels: ['DRAFT'] }),
};

test('list_drafts returns id, message id, to, subject, date and snippet, from the named account only', async () => {
  h = await startHarness(draftBoxes({ [BOB]: [DRAFT_D1], [ALICE]: [] }));
  const { isError, data } = await h.call('list_drafts', { account: BOB, max_results: 5, q: 'subject:Presupuesto' });
  assert.equal(isError, false);
  assert.equal(data['account'], BOB);
  assert.equal(data['totalResults'], 1);
  const [draft] = data['drafts'] as Record<string, unknown>[];
  assert.equal(draft?.['draftId'], 'd1');
  assert.equal(draft?.['messageId'], 'm1');
  assert.equal(draft?.['threadId'], 't-m1');
  assert.deepEqual(draft?.['to'], ['Ana <ana@cliente.es>', 'socio@cliente.es']);
  assert.equal(draft?.['subject'], 'Presupuesto');
  assert.equal(draft?.['date'], new Date(1_760_000_000_000).toUTCString());
  assert.equal(draft?.['snippet'], 'snippet m1');

  const [list] = sent('GET', /\/drafts$/);
  assert.equal(list?.account, BOB, 'signed by the account that was asked for');
  assert.equal(list?.url.searchParams.get('maxResults'), '5');
  assert.equal(list?.url.searchParams.get('q'), 'subject:Presupuesto');
  assert.ok(requests.every((r) => r.method === 'GET'), 'listing never writes');
});

test('list_drafts with no drafts answers an empty list, and omits q when not given', async () => {
  h = await startHarness(draftBoxes({ [ALICE]: [] }));
  const { isError, data } = await h.call('list_drafts', { account: ALICE });
  assert.equal(isError, false);
  assert.equal(data['totalResults'], 0);
  assert.deepEqual(data['drafts'], []);
  const [list] = sent('GET', /\/drafts$/);
  assert.equal(list?.url.searchParams.get('q'), null);
  assert.equal(list?.url.searchParams.get('maxResults'), '20');
});

test('list_drafts requires an account', async () => {
  h = await startHarness([]);
  const { isError } = await h.call('list_drafts', {});
  assert.equal(isError, true);
  assert.equal(requests.length, 0);
});

test('delete_draft deletes for good, says which draft it was, and never sends', async () => {
  h = await startHarness([
    ...draftBoxes({ [ALICE]: [DRAFT_D1] }),
    on('DELETE', '/gmail/v1/users/me/drafts/d1', () => ({ status: 204 })),
  ]);
  const { isError, data } = await h.call('delete_draft', { account: ALICE, draft_id: 'd1' });
  assert.equal(isError, false);
  assert.equal(data['draftId'], 'd1');
  assert.equal(data['deleted'], true);
  assert.equal(data['subject'], 'Presupuesto');
  assert.deepEqual(data['to'], ['Ana <ana@cliente.es>', 'socio@cliente.es']);
  const deletes = sent('DELETE', /\/drafts\/d1$/);
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0]?.account, ALICE, 'signed by the account that was asked for');
  assert.equal(sent('POST', /\/send$/).length, 0);
});

test('delete_draft with an unknown draft fails and deletes nothing', async () => {
  h = await startHarness(draftBoxes({ [ALICE]: [] }));
  const { isError, data } = await h.call('delete_draft', { account: ALICE, draft_id: 'nope' });
  assert.equal(isError, true);
  assert.equal(data['code'], 'NOT_FOUND');
  assert.equal(requests.filter((r) => r.method === 'DELETE').length, 0);
});

test('send_draft reads the draft first, sends it through drafts.send and says who it went to', async () => {
  h = await startHarness([
    ...draftBoxes({ [ALICE]: [DRAFT_D1] }),
    on('POST', '/gmail/v1/users/me/drafts/send', () => ({ body: { id: 'm1', threadId: 't-m1', labelIds: ['SENT'] } })),
  ]);
  const { isError, data } = await h.call('send_draft', { account: ALICE, draft_id: 'd1' });
  assert.equal(isError, false);
  assert.equal(data['account'], ALICE);
  assert.equal(data['draftId'], 'd1');
  assert.equal(data['id'], 'm1');
  assert.equal(data['threadId'], 't-m1');
  assert.deepEqual(data['labelIds'], ['SENT']);
  assert.deepEqual(data['to'], ['Ana <ana@cliente.es>', 'socio@cliente.es']);
  assert.equal(data['subject'], 'Presupuesto');

  const order = requests.map((r) => `${r.method} ${r.url.pathname}`);
  assert.deepEqual(order, ['GET /gmail/v1/users/me/drafts/d1', 'POST /gmail/v1/users/me/drafts/send']);
  const [req] = sent('POST', /\/drafts\/send$/);
  assert.equal(req?.account, ALICE);
  assert.deepEqual(req?.json, { id: 'd1' });
  assert.equal(sent('POST', /\/messages\/send$/).length, 0, 'never composes a new message');
});

test('send_draft with an unknown draft fails with NOT_FOUND before anything is sent', async () => {
  h = await startHarness([
    ...draftBoxes({ [ALICE]: [] }),
    on('POST', '/gmail/v1/users/me/drafts/send', () => ({ body: { id: 'x', threadId: 'x' } })),
  ]);
  const { isError, data } = await h.call('send_draft', { account: ALICE, draft_id: 'nope' });
  assert.equal(isError, true);
  assert.equal(data['code'], 'NOT_FOUND');
  assert.equal(sent('POST', /\/send$/).length, 0, 'the send must never be attempted');
});

test('send_draft reports Gmail refusing a draft with no recipients', async () => {
  const noRecipients = { id: 'd2', message: { id: 'm2', threadId: 't2', payload: { headers: [{ name: 'Subject', value: 'Sin destinatario' }] } } };
  h = await startHarness([
    ...draftBoxes({ [ALICE]: [noRecipients] }),
    on('POST', '/gmail/v1/users/me/drafts/send', () => ({
      status: 400,
      body: { error: { code: 400, message: 'Invalid To header' } },
    })),
  ]);
  const { isError, data } = await h.call('send_draft', { account: ALICE, draft_id: 'd2' });
  assert.equal(isError, true);
  assert.equal(data['code'], 'API_ERROR');
  assert.match(String(data['error']), /Invalid To header/);
});

test('list_drafts reports nextPageToken and hasMore, and forwards page_token', async () => {
  h = await startHarness([
    on('GET', '/gmail/v1/users/me/drafts', (req) =>
      req.url.searchParams.get('pageToken') === 'p1'
        ? { body: { drafts: [{ id: 'd1', message: { id: 'm1' } }] } }
        : { body: { drafts: [{ id: 'd1', message: { id: 'm1' } }], nextPageToken: 'p2' } },
    ),
    ...draftBoxes({ [ALICE]: [DRAFT_D1] }).slice(1),
  ]);
  const first = await h.call('list_drafts', { account: ALICE, max_results: 1 });
  assert.equal(first.data['hasMore'], true);
  assert.equal(first.data['nextPageToken'], 'p2');

  const last = await h.call('list_drafts', { account: ALICE, max_results: 1, page_token: 'p1' });
  assert.equal(last.data['hasMore'], false);
  assert.equal(last.data['nextPageToken'], null);
  const pages = sent('GET', /\/drafts$/).map((r) => r.url.searchParams.get('pageToken'));
  assert.deepEqual(pages, [null, 'p1']);
});

test('list_drafts skips a draft it cannot read and says so, instead of failing the list', async () => {
  h = await startHarness([
    on('GET', '/gmail/v1/users/me/drafts', () => ({
      body: { drafts: [{ id: 'd1' }, { id: 'gone' }, { id: 'busy' }] },
    })),
    on('GET', '/gmail/v1/users/me/drafts/gone', () => ({ status: 404, body: { error: { code: 404, message: 'Not Found' } } })),
    on('GET', '/gmail/v1/users/me/drafts/busy', () => ({
      status: 429,
      body: { error: { code: 429, message: 'Rate Limit Exceeded' } },
    })),
    ...draftBoxes({ [ALICE]: [DRAFT_D1] }).slice(1),
  ]);
  const { isError, data } = await h.call('list_drafts', { account: ALICE });
  assert.equal(isError, false);
  assert.deepEqual((data['drafts'] as { draftId: string }[]).map((d) => d.draftId), ['d1']);
  assert.equal(data['totalResults'], 1);
  const skipped = data['skipped'] as { draftId: string; code: string }[];
  assert.deepEqual(skipped.map((x) => [x.draftId, x.code]), [
    ['gone', 'NOT_FOUND'],
    ['busy', 'RATE_LIMITED'],
  ]);
});

test('list_drafts copes with a draft that has no message, or a message with no headers', async () => {
  h = await startHarness(
    draftBoxes({
      [ALICE]: [
        { id: 'bare' } as unknown as { id: string; message: Record<string, unknown> },
        { id: 'noheaders', message: { id: 'm3', threadId: 't3' } },
      ],
    }),
  );
  const { isError, data } = await h.call('list_drafts', { account: ALICE });
  assert.equal(isError, false);
  assert.deepEqual(data['drafts'], [
    { draftId: 'bare', messageId: '', threadId: '', to: [], subject: null, date: null, snippet: null },
    { draftId: 'noheaders', messageId: 'm3', threadId: 't3', to: [], subject: null, date: null, snippet: null },
  ]);
  assert.equal(data['skipped'], undefined, 'nothing skipped when every draft was readable');
});

test('download_attachment keeps long names under the 255-byte limit Linux puts on a file name', async () => {
  const dir = await scratchDir();
  const names = [
    `${'\u{1F468}‍\u{1F469}‍\u{1F467}'.repeat(40)}.pdf`,
    `${'acentuación-ñandú-'.repeat(30)}.docx`,
    `${'a'.repeat(400)}.txt`,
    `${'mezcla-ñ-\u{1F600}-'.repeat(40)}.xlsx`,
  ];
  try {
    h = await startHarness([
      ...mailboxes({ [ALICE]: [withAttachments('m1', names.map((filename, i) => ({ filename, attachmentId: `att-${i}` })))] }),
      attachmentRoute,
    ]);
    for (const filename of names) {
      // Twice, so the " (2)" suffix of a taken name has to fit as well.
      for (let n = 0; n < 2; n++) {
        const { isError, data } = await h.call('download_attachment', { account: ALICE, message_id: 'm1', filename, save_dir: dir });
        assert.equal(isError, false, JSON.stringify(data));
        const saved = String(data['savedTo']).slice(dir.length + 1);
        assert.ok(Buffer.byteLength(saved, 'utf8') <= 255, `${Buffer.byteLength(saved, 'utf8')} bytes: ${saved}`);
        assert.ok(saved.endsWith(filename.slice(filename.lastIndexOf('.'))), saved);
        assert.doesNotMatch(saved, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, 'no half emoji');
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
