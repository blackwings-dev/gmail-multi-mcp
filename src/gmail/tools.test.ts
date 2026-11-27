/**
 * The Gmail tools, end to end through the MCP server against a fake Google.
 *
 * The assertions lean on what the server SENDS, not only on what it answers:
 * which account signed the request, what the outgoing message really contains,
 * and that the "safe" tools never reach the endpoints of the dangerous ones.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  files: { filename: string; attachmentId?: string; inline?: Buffer }[],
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
            : { size: PDF.length, attachmentId: f.attachmentId ?? 'att-1' },
        })),
      ],
    },
  };
}

const attachmentRoute = on('GET', /^\/gmail\/v1\/users\/me\/messages\/[^/]+\/attachments\/[^/]+$/, () => ({
  body: { size: PDF.length, data: PDF.toString('base64url') },
}));

async function scratchDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'gmail-multi-mcp-test-'));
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

test('send_message attaches local files as multipart/mixed, with accents in the file name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gmm-att-'));
  try {
    const pdf = join(dir, 'Presupuesto ñandú.pdf');
    await writeFile(pdf, Buffer.from('%PDF-1.4 prueba'));
    const csv = join(dir, 'datos.csv');
    await writeFile(csv, 'a,b\n1,2\n');
    h = await startHarness([on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
    const { isError } = await h.call('send_message', {
      account: ALICE,
      to: ['ana@cliente.es'],
      subject: 'Con adjuntos',
      body: '<p>Hola</p>',
      is_html: true,
      attachments: [{ path: pdf }, { path: csv, filename: 'informe.csv' }],
    });
    assert.equal(isError, false);
    const [req] = sent('POST', /\/messages\/send$/);
    assert.ok(req);
    const raw = decodeRaw((req.json as { raw: string }).raw);
    const boundary = /\r\nContent-Type: multipart\/mixed; boundary="([^"]+)"/.exec(raw)?.[1];
    assert.ok(boundary, 'multipart/mixed header');
    const parts = raw.split(`--${boundary}`).slice(1, -1);
    assert.equal(parts.length, 3);
    assert.match(parts[0] ?? '', /Content-Type: multipart\/alternative/);
    assert.match(parts[1] ?? '', /Content-Type: application\/pdf/);
    assert.match(parts[1] ?? '', /filename\*=UTF-8''Presupuesto%20%C3%B1and%C3%BA\.pdf/);
    const word = /filename="=\?UTF-8\?B\?([^?]+)\?="/.exec(parts[1] ?? '')?.[1] ?? '';
    assert.equal(Buffer.from(word, 'base64').toString('utf8'), 'Presupuesto ñandú.pdf');
    const pdfData = (parts[1] ?? '').split('\r\n\r\n')[1] ?? '';
    assert.equal(Buffer.from(pdfData.replace(/\r\n/g, ''), 'base64').toString(), '%PDF-1.4 prueba');
    assert.match(parts[2] ?? '', /Content-Type: text\/csv/);
    assert.match(parts[2] ?? '', /filename="informe\.csv"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('send_message refuses a missing attachment before contacting Gmail', async () => {
  h = await startHarness([on('POST', '/gmail/v1/users/me/messages/send', () => ({ body: { id: 's1', threadId: 't' } }))]);
  const { isError } = await h.call('send_message', {
    account: ALICE,
    to: ['ana@cliente.es'],
    subject: 'x',
    body: 'y',
    attachments: [{ path: join(tmpdir(), 'no-existe-gmm.pdf') }],
  });
  assert.equal(isError, true);
  assert.equal(sent('POST', /\/messages\/send$/).length, 0);
});
