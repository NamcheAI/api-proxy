import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

process.env.API_PROXY_NO_LISTEN = '1';
process.env.CONFIG_PATH = fileURLToPath(new URL('./fixtures/config.yaml', import.meta.url));

const { app, parseLead, resetLeadRateLimits, setLeadTransport } = await import('../index.mjs');

const sent = [];
let failNext = false;
setLeadTransport({
  async sendMail(message) {
    if (failNext) {
      failNext = false;
      const error = new Error('connection refused');
      error.code = 'ECONNECTION';
      throw error;
    }
    sent.push(message);
    return { messageId: 'test' };
  },
});

const ORIGIN = 'https://belegbar.example';
let ipCounter = 0;

function post(body, { origin = ORIGIN, ip } = {}) {
  ipCounter += 1;
  const headers = { 'content-type': 'application/json', 'x-real-ip': ip ?? `192.0.2.${ipCounter}` };
  if (origin) headers.origin = origin;
  return app.request('/v1/lead', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function pilot(overrides = {}) {
  return {
    site: 'belegbar',
    kind: 'pilot',
    name: 'Erika Muster',
    email: `erika${ipCounter}@kanzlei.example`,
    organization: 'Kanzlei Muster',
    page: '/preise',
    website: '',
    ...overrides,
  };
}

test.beforeEach(() => {
  sent.length = 0;
  resetLeadRateLimits();
});

test('accepts a lead and mails the site recipients with Reply-To', async () => {
  const res = await post(pilot({ fields: { mandanten: 12 }, message: 'Bitte\r\nmelden' }));
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(sent.length, 1);
  const [mail] = sent;
  assert.deepEqual(mail.to, ['office@example.test']);
  assert.equal(mail.from, 'Namche Leads <leads@example.test>');
  assert.deepEqual(mail.replyTo, { name: 'Erika Muster', address: mail.replyTo.address });
  assert.match(mail.replyTo.address, /@kanzlei\.example$/);
  assert.equal(mail.subject, '[belegbar.ai] pilot: Kanzlei Muster');
  assert.match(mail.text, /Organisation: Kanzlei Muster/);
  assert.match(mail.text, /mandanten: +12/);
  assert.match(mail.text, /Bitte\nmelden/);
  assert.match(mail.text, /Seite: +\/preise/);
});

test('answers the CORS preflight only for configured origins', async () => {
  const ok = await app.request('/v1/lead', {
    method: 'OPTIONS',
    headers: { origin: 'https://aletora.example', 'access-control-request-method': 'POST' },
  });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://aletora.example');

  const denied = await app.request('/v1/lead', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
  });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('rejects an origin that belongs to another site or is missing', async () => {
  assert.equal((await post(pilot(), { origin: 'https://aletora.example' })).status, 403);
  assert.equal((await post(pilot(), { origin: null })).status, 403);
  assert.equal(sent.length, 0);
});

test('rejects unknown sites, bad JSON and invalid fields', async () => {
  assert.equal((await post(pilot({ site: 'nope' }))).status, 400);
  assert.equal((await post('{not json')).status, 400);
  assert.equal((await post(pilot({ email: 'not-an-address' }))).status, 400);
  assert.equal((await post(pilot({ email: 'a@b.example\r\nBcc: x@y.example' }))).status, 400);
  assert.equal((await post(pilot({ name: 'x'.repeat(201) }))).status, 400);
  assert.equal((await post(pilot({ kind: 'Pilot Anfrage' }))).status, 400);
  assert.equal((await post(pilot({ fields: { nested: { a: 1 } } }))).status, 400);
  assert.equal(sent.length, 0);
});

test('rejects bodies over 16 KB', async () => {
  const res = await post(pilot({ message: 'x'.repeat(17 * 1024) }));
  assert.equal(res.status, 413);
});

test('drops honeypot submissions silently', async () => {
  const res = await post(pilot({ website: 'https://spam.example' }));
  assert.equal(res.status, 202);
  assert.equal(sent.length, 0);
});

test('rate-limits per IP and per e-mail but still answers 202', async () => {
  const ip = '198.51.100.7';
  for (let i = 0; i < 3; i += 1) {
    const res = await post(pilot({ email: `p${i}@kanzlei.example` }), { ip });
    assert.equal(res.status, 202);
  }
  assert.equal(sent.length, 2);

  sent.length = 0;
  for (let i = 0; i < 3; i += 1) {
    const res = await post(pilot({ email: 'same@kanzlei.example' }));
    assert.equal(res.status, 202);
  }
  assert.equal(sent.length, 2);
});

test('reports a failed delivery so the page can ask to retry', async () => {
  failNext = true;
  const res = await post(pilot());
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'delivery_failed' });
});

test('strips line breaks from single-line fields', () => {
  const { lead } = parseLead({ site: 'belegbar', email: 'a@b.example', name: 'A\r\nBcc: evil' });
  assert.equal(lead.name, 'A Bcc: evil');
});

test('lists the lead route in healthz without recipients', async () => {
  const res = await app.request('/healthz');
  const body = await res.json();
  assert.ok(body.routes.includes('/v1/lead'));
  assert.deepEqual(body.leadSites, ['belegbar', 'aletora']);
  assert.equal(JSON.stringify(body).includes('office@example.test'), false);
});
