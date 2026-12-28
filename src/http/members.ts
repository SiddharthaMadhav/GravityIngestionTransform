import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import * as db from '../db/members.js';
import { isValidMbrId } from '../domain/normalise.js';
import { rankWorklist } from '../domain/priority.js';
import { RISK_LEVELS } from '../domain/types.js';
import { authOf, requireRole } from './auth.js';
import { HttpError } from './errors.js';
import { parse } from './validate.js';

const limit = z.coerce.number().int().min(1).max(100).default(50);
const slug = z.string().regex(/^[a-z0-9-]{1,100}$/);

// Strict everywhere: an unknown field is refused, so a caller that puts a name or a
// member ID in the query string finds out at once.
const lookupBody = z.strictObject({ mbr_id: z.string().refine(isValidMbrId) });
const priorityQuery = z.strictObject({ limit });
const searchQuery = z.strictObject({
  care_manager_id: slug.optional(),
  gap: z.string().regex(/^[A-Za-z0-9-]{1,32}$/).optional(),
  risk_level: z.enum(RISK_LEVELS).optional(),
  contactable: z.enum(['true', 'false']).optional(),
  cursor: z.guid().optional(),
  limit,
});

const notFound = () => new HttpError(404, 'not_found', 'Not found.');

/** The one shape in which a member leaves this service. */
function toMember(m: db.MemberRow) {
  return {
    member_ref: m.member_ref,
    mbr_id: m.mbr_id,
    first_name: m.first_name,
    last_name: m.last_name,
    sex: m.sex,
    birth_year: m.birth_year,
    preferred_language: m.preferred_language,
    care_manager: m.care_manager_id && { id: m.care_manager_id, display_name: m.care_manager_name },
    risk_level: m.risk_level,
    open_gaps: m.open_gaps,
    last_contact_at: m.last_contact_at,
    last_contact_outcome: m.last_contact_outcome,
    contactable: m.contactable,
    contact_block_reasons: m.contact_block_reasons,
    phone: m.phone,
    phone_status: m.phone_status,
    allowed_channels: m.allowed_channels,
    data_warnings: m.warnings,
    record_source: { source: m.winner_source, snapshot_date: m.winner_snapshot_date },
  };
}

export function memberRoutes(app: FastifyInstance, pool: pg.Pool): void {
  app.addHook('onRequest', requireRole(pool, 'agent'));

  /** Written before the reply is sent: if the audit fails, no member data leaves. */
  const audit = (req: FastifyRequest, action: string, members: readonly db.MemberRow[]) => {
    const { tenantId, keyId } = authOf(req);
    const memberRefs = members.map((m) => m.member_ref);
    return db.recordAccess(tenantId, pool, { keyId, action, requestId: req.id, memberRefs });
  };

  app.post('/v1/members/lookup', async (req) => {
    const { mbr_id } = parse(lookupBody, req.body);
    const member = await db.findByMbrId(authOf(req).tenantId, pool, mbr_id);
    if (!member) throw notFound();
    await audit(req, 'member.lookup', [member]);
    return toMember(member);
  });

  app.get('/v1/members/:member_ref', async (req) => {
    const ref = z.object({ member_ref: z.guid() }).safeParse(req.params);
    if (!ref.success) throw notFound();
    const member = await db.findByRef(authOf(req).tenantId, pool, ref.data.member_ref);
    if (!member) throw notFound();
    await audit(req, 'member.read', [member]);
    return toMember(member);
  });

  app.get('/v1/members', async (req) => {
    const q = parse(searchQuery, req.query);
    // Ask for one extra row to learn whether there is another page.
    const rows = await db.searchMembers(authOf(req).tenantId, pool, {
      careManagerId: q.care_manager_id,
      gap: q.gap,
      riskLevel: q.risk_level,
      contactable: q.contactable === undefined ? undefined : q.contactable === 'true',
      after: q.cursor,
      limit: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    await audit(req, 'member.search', page);
    return {
      data: page.map(toMember),
      next_cursor: rows.length > q.limit ? page.at(-1)?.member_ref : null,
    };
  });

  app.get('/v1/care-managers', async (req) => {
    const rows = await db.careManagers(authOf(req).tenantId, pool);
    return {
      data: rows.map((r) => ({
        id: r.care_manager_id,
        display_name: r.display_name,
        worklist_count: r.worklist_count,
      })),
    };
  });

  app.get('/v1/care-managers/:id/priorities', async (req) => {
    const { tenantId } = authOf(req);
    const { limit } = parse(priorityQuery, req.query);
    const id = slug.safeParse((req.params as { id: string }).id);
    const [manager] = id.success ? await db.careManagers(tenantId, pool, id.data) : [];
    if (!manager) throw notFound();

    const rows = await db.topPriorities(tenantId, pool, manager.care_manager_id, limit);
    // Goes through the domain rule as well, which adds the rank and the reason and
    // would drop anyone who must not be on the list.
    const ranked = rankWorklist(
      rows.map((row) => ({
        row,
        mbrId: row.mbr_id,
        careManagerId: row.care_manager_id,
        contactable: row.contactable,
        openGaps: row.open_gaps,
        riskLevel: row.risk_level,
        lastContactAt: row.last_contact_at,
      })),
      manager.care_manager_id,
    );
    await audit(req, 'priorities.list', ranked.map((m) => m.row));
    return {
      care_manager: { id: manager.care_manager_id, display_name: manager.display_name },
      total: manager.worklist_count,
      data: ranked.map((m) => ({ rank: m.rank, priority_reason: m.priorityReason, member: toMember(m.row) })),
    };
  });
}
