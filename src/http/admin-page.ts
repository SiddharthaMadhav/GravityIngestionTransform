import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { HARBORVIEW } from '../bootstrap.js';
import { getStatus, type RunSummary, type Status } from '../db/status.js';

/** Everything shown should be a count or one of our own codes; escape it all anyway. */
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

/** Gap codes are free text from the vendor, and anyone can read this page. */
function knownGaps(gaps: Record<string, number>): Record<string, number> {
  const { CBP = 0, 'BCS-E': bcs = 0, ...rest } = gaps;
  const other = Object.values(rest).reduce((sum, n) => sum + n, 0);
  return { CBP, 'BCS-E': bcs, ...(other > 0 && { Other: other }) };
}

const statusPage = (tenantId: string, s: Status) =>
  page(`<h1>Ingest status: ${esc(tenantId)}</h1>
${runTable('Last attempt', s.last_attempt)}
${runTable('Last success', s.last_success)}
${table('Members', { Total: s.members.total, Contactable: s.members.contactable, 'Not contactable': s.members.not_contactable })}
${table('Not contactable, by reason (a member can have several)', s.members.blocked_by_reason)}
${table('Open gaps', knownGaps(s.open_gaps))}
${table('Claims', { Total: s.claims.total, 'No matching member yet': s.claims.unmatched })}
${table('Rejected member rows, by reason', s.rejected_rows.by_reason.member)}
${table('Rejected claim rows, by reason', s.rejected_rows.by_reason.claim)}
${table('Data warnings', s.data_warnings)}`);

/**
 * Open to anyone with the URL, by decision: it shows Harborview's counts and reason
 * codes, never a member. Everything that returns or changes data needs a key.
 */
export function adminPageRoutes(app: FastifyInstance, pool: pg.Pool): void {
  app.get('/admin', async (_req, reply) => {
    const status = await getStatus(HARBORVIEW, pool);
    return reply
      .headers({
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      })
      .type('text/html; charset=utf-8')
      .send(statusPage(HARBORVIEW, status));
  });
}
