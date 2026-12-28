import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { findAdminById, findKey } from '../db/api-keys.js';
import { getStatus, type RunSummary, type Status } from '../db/status.js';
import { CLEAR_COOKIE, readSession, sessionCookie } from './session.js';

/** Some values, such as gap codes, come from the source files, so escape everything. */
const esc = (value: unknown) =>
  String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (body: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Ingest status</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 44rem; margin: 2rem auto; padding: 0 1rem }
  table { border-collapse: collapse; width: 100% }
  th, td { text-align: left; padding: .3rem .5rem; border-bottom: 1px solid #ccc }
  td { text-align: right }
</style>
${body}
</html>`;

const table = (title: string, rows: Record<string, unknown>) => {
  const entries = Object.entries(rows);
  const body = entries.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`);
  return `<h2>${esc(title)}</h2>\n${entries.length ? `<table>${body.join('\n')}</table>` : '<p>None</p>'}`;
};

function runTable(title: string, run: RunSummary | null): string {
  if (!run) return table(title, {});
  return table(title, {
    Status: run.status,
    ...(run.error_code && { 'Error code': run.error_code }),
    Trigger: run.trigger,
    'Started (UTC)': run.started_at.toISOString(),
    'Finished (UTC)': run.finished_at?.toISOString() ?? 'not finished',
    'Members received / inserted / unchanged / rejected':
      `${run.members.received} / ${run.members.inserted} / ${run.members.unchanged} / ${run.members.rejected}`,
    'Claims received / inserted / updated / unchanged / rejected':
      `${run.claims.received} / ${run.claims.inserted} / ${run.claims.updated} / ${run.claims.unchanged} / ${run.claims.rejected}`,
    'Golden records changed': run.golden_records_changed,
  });
}

const statusPage = (tenantId: string, s: Status) =>
  page(`<h1>Ingest status: ${esc(tenantId)}</h1>
<form method="post" action="/admin/logout"><button>Sign out</button></form>
${runTable('Last attempt', s.last_attempt)}
${runTable('Last success', s.last_success)}
${table('Members', { Total: s.members.total, Contactable: s.members.contactable, 'Not contactable': s.members.not_contactable })}
${table('Not contactable, by reason (a member can have several)', s.members.blocked_by_reason)}
${table('Open gaps', s.open_gaps)}
${table('Claims', { Total: s.claims.total, 'No matching member yet': s.claims.unmatched })}
${table('Rejected member rows, by reason', s.rejected_rows.by_reason.member)}
${table('Rejected claim rows, by reason', s.rejected_rows.by_reason.claim)}
${table('Data warnings', s.data_warnings)}`);

const loginPage = (message = '') =>
  page(`<h1>Ingest status</h1>
${message && `<p role="alert">${esc(message)}</p>`}
<form method="post" action="/admin/login">
  <label>Admin key <input type="password" name="key" required autocomplete="off"></label>
  <button>Sign in</button>
</form>`);

const html = (reply: FastifyReply, status: number, body: string) =>
  reply.code(status).type('text/html; charset=utf-8').send(body);

export function adminPageRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  secret: string,
  now: () => Date,
): void {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => done(null, new URLSearchParams(body as string)),
  );
  app.addHook('onRequest', async (_req, reply) => {
    reply.headers({
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    });
  });

  app.get('/admin', async (req, reply) => {
    const keyId = readSession(req.headers.cookie, secret, now());
    // Checked on every request, so retiring a key ends its sessions at once.
    req.auth = keyId ? await findAdminById(pool, keyId) : null;
    if (!req.auth) return html(reply, 401, loginPage());

    const status = await getStatus(req.auth.tenantId, pool);
    // Each visit starts a new 15 minutes: the timeout is for inactivity.
    reply.header('set-cookie', sessionCookie(req.auth.keyId, secret, now()));
    return html(reply, 200, statusPage(req.auth.tenantId, status));
  });

  app.post('/admin/login', async (req, reply) => {
    const key = req.body instanceof URLSearchParams ? req.body.get('key')?.trim() : null;
    const auth = key ? await findKey(pool, key) : null;
    if (auth?.role !== 'admin') return html(reply, 401, loginPage('That is not a valid admin key.'));
    req.auth = auth;
    return reply.header('set-cookie', sessionCookie(auth.keyId, secret, now())).redirect('/admin', 303);
  });

  app.post('/admin/logout', async (_req, reply) =>
    reply.header('set-cookie', CLEAR_COOKIE).redirect('/admin', 303),
  );
}
