// Applies every Supabase migration to a real (embedded, WASM) PostgreSQL and
// checks that the SQL does what the API assumes it does.
//
//   cd scripts/db-check && npm install && npm run check
//
// No Docker or server needed: PGlite is PostgreSQL itself compiled to WASM.
// It does not have Supabase's own scaffolding, so the roles and schemas the
// migrations reference (anon, authenticated, service_role, extensions) are
// created first, and `event_media` -- a table production has but the
// migrations folder never defined -- is stubbed so its index and foreign
// key are exercised too.
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../supabase/migrations');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

// DBCHECK_TRGM_SCHEMA=public  runs the "pg_trgm already lives in public" case.
const TRGM_SCHEMA = process.env.DBCHECK_TRGM_SCHEMA === 'public' ? 'public' : 'extensions';
console.log(`pg_trgm schema under test: ${TRGM_SCHEMA}`);
const db = new PGlite({ extensions: { pg_trgm } });
let failures = 0;
let passed = 0;

const ok = (name) => { passed++; console.log(`  ok    ${name}`); };
const bad = (name, why) => { failures++; console.log(`  FAIL  ${name}\n        ${why}`); };
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

async function check(name, fn) {
  try { await fn(); ok(name); } catch (e) { bad(name, e.message.split('\n')[0]); }
}
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ?? 'mismatch'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const truthy = (v, msg) => { if (!v) throw new Error(msg); };
const rejects = async (sql, msg) => { try { await db.exec(sql); } catch { return; } throw new Error(msg); };

async function apply(file) {
  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  try { await db.exec(sql); console.log(`  applied ${file}`); }
  catch (e) { failures++; console.log(`  FAIL  ${file}\n        ${e.message}`); throw e; }
}

console.log('Supabase scaffolding');
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA extensions;
`);

console.log('Migrations 0001-0008 (the existing schema)');
for (const f of files.filter((f) => f < '0009')) await apply(f);

// What production has that the repo's migrations never created.
await db.exec(`
  CREATE TABLE event_media (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid REFERENCES events(id),
    storage_path text, status text DEFAULT 'active', placement text, sort_order int DEFAULT 0, kind text DEFAULT 'image'
  );
  -- The live project has these columns; the repo's 0001 may not.
  ALTER TABLE ticket_theft_reports ADD COLUMN IF NOT EXISTS replacement_ticket_id uuid REFERENCES tickets(id);
  ALTER TABLE user_groups ADD COLUMN IF NOT EXISTS event_id uuid REFERENCES events(id);

  -- Production's CHECK constraints predate the migration folder and need not
  -- carry the names 0001 gave them. Rename them to something else: a
  -- migration that DROPs a guessed name would silently leave them in place.
  ALTER TABLE events           RENAME CONSTRAINT events_status_check          TO chk_legacy_event_state;
  ALTER TABLE tickets          RENAME CONSTRAINT tickets_status_check         TO chk_legacy_ticket_state;
  ALTER TABLE org_member_roles RENAME CONSTRAINT org_member_roles_role_check  TO chk_legacy_member_role;
`);
// Older Supabase projects installed pg_trgm into `public`, not `extensions`.
if (TRGM_SCHEMA === 'public') await db.exec('CREATE EXTENSION pg_trgm WITH SCHEMA public');

// Legacy-shaped data, so the migrations have something to transform.
const U = {}; for (const n of ['ow', 'mg', 'ck', 'buyer', 'buyer2']) U[n] = (await one(`INSERT INTO users(email) VALUES ($1) RETURNING id`, [`${n}@x.test`])).id;
const ORG = (await one(`INSERT INTO org_groups(name) VALUES ('Org') RETURNING id`)).id;
for (const [u, r] of [['ow', 'leader'], ['mg', 'manager'], ['ck', 'ticket_checker']])
  await db.query(`INSERT INTO org_member_roles(org_group_id,user_id,role) VALUES ($1,$2,$3)`, [ORG, U[u], r]);
// a duplicate: the same person is both leader and manager
await db.query(`INSERT INTO org_member_roles(org_group_id,user_id,role) VALUES ($1,$2,'manager')`, [ORG, U.ow]);

const ev = async (title, startHours, endHours, status = 'live') => (await one(
  `INSERT INTO events(org_group_id,title,starts_at,ends_at,status,category)
   VALUES ($1,$2, now() + ($3 || ' hours')::interval, now() + ($4 || ' hours')::interval, $5,'Music') RETURNING id`,
  [ORG, title, String(startHours), String(endHours), status])).id;

const PAST = await ev('Past', -30, -26);
const FUTURE = await ev('Future', 20, 24);
const NOEND = (await one(`INSERT INTO events(org_group_id,title,starts_at,status,category) VALUES ($1,'NoEnd', now() + interval '5 hours','live','Music') RETURNING id`, [ORG])).id;
const tier = async (event, price, name = 'T') => (await one(`INSERT INTO ticket_tiers(event_id,name,price,pool_capacity) VALUES ($1,$2,$3,100) RETURNING id`, [event, name, price])).id;
const T1 = await tier(PAST, 100), T2 = await tier(PAST, 300);
await db.query(`INSERT INTO event_hypes(event_id,user_id) VALUES ($1,$2),($1,$3)`, [PAST, U.buyer, U.buyer2]);
await db.query(`INSERT INTO event_reviews(event_id,user_id,rating) VALUES ($1,$2,4),($1,$3,5)`, [PAST, U.buyer, U.buyer2]);
const order = (await one(`INSERT INTO orders(event_id,buyer_id,quantity,total_amount,status) VALUES ($1,$2,2,200,'paid') RETURNING id`, [PAST, U.buyer])).id;
const refunded = (await one(`INSERT INTO orders(event_id,buyer_id,quantity,total_amount,status) VALUES ($1,$2,1,50,'refunded') RETURNING id`, [PAST, U.buyer2])).id;
const tk = async (tierId, status, price, orderId = order) => (await one(
  `INSERT INTO tickets(event_id,ticket_tier_id,order_id,owner_id,verify_code,price_paid,status) VALUES ($1,$2,$3,$4,md5(random()::text),$5,$6) RETURNING id`,
  [PAST, tierId, orderId, U.buyer, price, status])).id;
const TK_ISSUED = await tk(T1, 'issued', 100);
const TK_SCANNED = await tk(T2, 'scanned', 100);
await db.query(`INSERT INTO ticket_scans(ticket_id,day_number,scanned_at) VALUES ($1,1,now())`, [TK_SCANNED]);
await db.query(`INSERT INTO org_payouts(org_group_id,order_id,gross_amount,platform_fee,net_amount) VALUES ($1,$2,200,20,180)`, [ORG, order]);
await db.query(`INSERT INTO event_media(event_id,storage_path) VALUES ($1,'x/cover.jpg')`, [PAST]);

// Second-level dependants: rows that hang off a CHILD of the event, not off the
// event itself. A purge that only rewrites direct foreign keys fails on these.
const GRP = (await one(`INSERT INTO user_groups(owner_id,event_id,name) VALUES ($1,$2,'Crew') RETURNING id`, [U.buyer, PAST])).id;
await db.query(`INSERT INTO user_group_members(group_id,user_id,status) VALUES ($1,$2,'accepted')`, [GRP, U.buyer2]);
const POLL = (await one(`INSERT INTO event_polls(event_id,question) VALUES ($1,'Move it?') RETURNING id`, [PAST])).id;
await db.query(`INSERT INTO event_poll_votes(poll_id,user_id,vote) VALUES ($1,$2,true)`, [POLL, U.buyer]);
await db.query(`INSERT INTO event_change_requests(event_id,poll_id,change_details) VALUES ($1,$2,'later')`, [PAST, POLL]);

// Events that are OVER but never ran. 'expired' would overwrite the only record
// of what they were, and the purge would then delete their paid orders.
const NEVER_RAN = {};
for (const st of ['cancelled', 'postponed', 'draft', 'pending']) {
  NEVER_RAN[st] = await ev(`Past ${st}`, -30, -26, st);
  const o = (await one(`INSERT INTO orders(event_id,buyer_id,quantity,total_amount,status) VALUES ($1,$2,1,500,'paid') RETURNING id`, [NEVER_RAN[st], U.buyer])).id;
  const tr = await tier(NEVER_RAN[st], 500, 'GA');
  await db.query(`INSERT INTO tickets(event_id,ticket_tier_id,order_id,owner_id,verify_code,price_paid,status) VALUES ($1,$2,$3,$4,md5(random()::text),500,'issued')`, [NEVER_RAN[st], tr, o, U.buyer]);
}

console.log('Migrations 0009-0012 (this change)');
for (const f of files.filter((f) => f >= '0009')) await apply(f);

console.log('\nChecks');

await check('0010 maps legacy roles and removes the duplicate', async () => {
  const rows = await q(`SELECT user_id, role FROM org_member_roles WHERE org_group_id = $1 ORDER BY role`, [ORG]);
  eq(rows.map((r) => r.role).sort(), ['manager', 'owner', 'security']);
  eq(rows.filter((r) => r.user_id === U.ow).map((r) => r.role), ['owner'], 'leader+manager collapsed to the higher role');
});
await check('0010 rejects roles outside the four and a second row per person', async () => {
  await rejects(`INSERT INTO org_member_roles(org_group_id,user_id,role) VALUES ('${ORG}','${U.buyer}','admin')`, 'accepted role "admin"');
  await rejects(`INSERT INTO org_member_roles(org_group_id,user_id,role) VALUES ('${ORG}','${U.ow}','staff')`, 'allowed two roles for one person');
  await db.query(`INSERT INTO org_member_roles(org_group_id,user_id,role) VALUES ($1,$2,'staff')`, [ORG, U.buyer]);
});

await check('effective_end is ends_at, or start + 12h when there is none', async () => {
  const past = await one(`SELECT effective_end = ends_at AS same FROM events WHERE id = $1`, [PAST]);
  truthy(past.same, 'backfill should copy ends_at');
  const noend = await one(`SELECT (EXTRACT(EPOCH FROM (effective_end - starts_at)) / 3600)::int AS h FROM events WHERE id = $1`, [NOEND]);
  eq(noend.h, 12);
});
await check('effective_end follows later edits to starts_at/ends_at (trigger)', async () => {
  await db.query(`UPDATE events SET ends_at = starts_at + interval '2 hours' WHERE id = $1`, [FUTURE]);
  const r = await one(`SELECT (EXTRACT(EPOCH FROM (effective_end - starts_at)) / 3600)::int AS h FROM events WHERE id = $1`, [FUTURE]);
  eq(r.h, 2);
});

await check('hype_count is backfilled and kept current by trigger', async () => {
  eq((await one(`SELECT hype_count FROM events WHERE id=$1`, [PAST])).hype_count, 2, 'backfill');
  await db.query(`INSERT INTO event_hypes(event_id,user_id) VALUES ($1,$2)`, [PAST, U.ck]);
  eq((await one(`SELECT hype_count FROM events WHERE id=$1`, [PAST])).hype_count, 3, 'after insert');
  await db.query(`DELETE FROM event_hypes WHERE event_id=$1 AND user_id=$2`, [PAST, U.ck]);
  eq((await one(`SELECT hype_count FROM events WHERE id=$1`, [PAST])).hype_count, 2, 'after delete');
});
await check('min_price/max_price follow tiers (backfill + insert + update + delete)', async () => {
  const get = () => one(`SELECT min_price::int AS lo, max_price::int AS hi FROM events WHERE id=$1`, [PAST]);
  eq(await get(), { lo: 100, hi: 300 }, 'backfill');
  const t3 = await tier(PAST, 50, 'Cheap');
  eq(await get(), { lo: 50, hi: 300 }, 'insert');
  await db.query(`UPDATE ticket_tiers SET price = 500 WHERE id=$1`, [T2]);
  eq(await get(), { lo: 50, hi: 500 }, 'update');
  await db.query(`DELETE FROM ticket_tiers WHERE id=$1`, [t3]);
  eq(await get(), { lo: 100, hi: 500 }, 'delete');
  await db.query(`UPDATE ticket_tiers SET price = 300 WHERE id=$1`, [T2]);
});

await check('aggregate functions return one row per group', async () => {
  const sold = await q(`SELECT ticket_tier_id, sold::int FROM tier_sold_counts(ARRAY[$1]::uuid[]) ORDER BY sold`, [PAST]);
  eq(sold.length, 2);
  const rev = await one(`SELECT avg_rating::float AS a, review_count::int AS n FROM event_review_stats(ARRAY[$1]::uuid[])`, [PAST]);
  eq(rev, { a: 4.5, n: 2 });
  const sales = await one(`SELECT tickets_sold::int AS n, revenue::int AS rev FROM event_sales_totals(ARRAY[$1]::uuid[])`, [PAST]);
  eq(sales, { n: 2, rev: 200 });
});

await check('the expected indexes exist', async () => {
  const have = new Set((await q(`SELECT indexname FROM pg_indexes WHERE schemaname='public'`)).map((r) => r.indexname));
  const want = ['idx_events_feed_date', 'idx_events_feed_hype', 'idx_events_feed_price_asc', 'idx_events_feed_price_desc',
    'idx_events_title_trgm', 'idx_events_venue_trgm', 'idx_events_to_expire', 'idx_events_to_purge', 'idx_tickets_event_status',
    'idx_tickets_owner_created', 'uq_tickets_verify_code', 'idx_event_media_event', 'uq_org_member_roles_member',
    'uq_ticket_scans_client', 'idx_gate_tokens_event'];
  const missing = want.filter((i) => !have.has(i));
  eq(missing, [], 'missing indexes');
});

await check('the feed query can use its partial index (hype sort)', async () => {
  await db.exec(`SET enable_seqscan = off`);
  const plan = (await q(`EXPLAIN SELECT id FROM events WHERE visibility='public'
    AND status IN ('live','early_access','on_sale','sold_out','ongoing')
    AND effective_end > now() ORDER BY hype_count DESC, id DESC LIMIT 25`)).map((r) => r['QUERY PLAN']).join('\n');
  await db.exec(`RESET enable_seqscan`);
  truthy(/idx_events_feed_hype/.test(plan), `planner ignored idx_events_feed_hype:\n${plan}`);
});
await check('search can use the trigram index', async () => {
  await db.exec(`SET enable_seqscan = off`);
  const plan = (await q(`EXPLAIN SELECT id FROM events WHERE title ILIKE '%jazz%'`)).map((r) => r['QUERY PLAN']).join('\n');
  await db.exec(`RESET enable_seqscan`);
  truthy(/idx_events_title_trgm/.test(plan), `planner ignored the trigram index:\n${plan}`);
});

await check('tickets accept every status the application writes', async () => {
  for (const s of ['issued', 'scanned', 'used', 'expired', 'cancelled', 'revoked', 'theft_reported'])
    await db.query(`UPDATE tickets SET status=$1 WHERE id=$2`, [s, TK_ISSUED]);
  await db.query(`UPDATE tickets SET status='issued' WHERE id=$1`, [TK_ISSUED]);
  await rejects(`UPDATE tickets SET status='bogus' WHERE id='${TK_ISSUED}'`, 'accepted a bogus status');
});

await check('0011 backfilled ticket_scans.event_id', async () => {
  eq((await one(`SELECT event_id FROM ticket_scans WHERE ticket_id=$1`, [TK_SCANNED])).event_id, PAST);
});
await check('gate_tokens: hashes are unique, children cascade from the parent', async () => {
  const g = (await one(`INSERT INTO gate_tokens(event_id,label,token_hash,expires_at) VALUES ($1,'A','h1', now()+interval '1 day') RETURNING id`, [FUTURE])).id;
  await db.query(`INSERT INTO gate_tokens(event_id,parent_id,token_hash,expires_at) VALUES ($1,$2,'h2', now()+interval '1 day')`, [FUTURE, g]);
  await rejects(`INSERT INTO gate_tokens(event_id,token_hash,expires_at) VALUES ('${FUTURE}','h1', now())`, 'duplicate token hash allowed');
  await db.query(`DELETE FROM gate_tokens WHERE id=$1`, [g]);
  eq((await one(`SELECT count(*)::int AS n FROM gate_tokens WHERE event_id=$1`, [FUTURE])).n, 0, 'child survived its parent');
});
await check('scan idempotency keys are unique', async () => {
  await db.query(`INSERT INTO scan_conflicts(event_id,kind,scanned_at,client_scan_id) VALUES ($1,'duplicate',now(),'c-1')`, [PAST]);
  await rejects(`INSERT INTO scan_conflicts(event_id,kind,scanned_at,client_scan_id) VALUES ('${PAST}','duplicate',now(),'c-1')`, 'same client_scan_id twice');
});

await check('anon/authenticated cannot call the internal functions', async () => {
  const rows = await q(`SELECT has_function_privilege('anon','expire_finished_events(timestamptz)','EXECUTE') AS a,
                               has_function_privilege('service_role','expire_finished_events(timestamptz)','EXECUTE') AS s,
                               has_function_privilege('anon','tier_sold_counts(uuid[])','EXECUTE') AS a2`);
  eq(rows[0], { a: false, s: true, a2: false });
});

await check('expire_finished_events flips finished events and expires unscanned tickets', async () => {
  const flipped = (await q(`SELECT event_id FROM expire_finished_events()`)).map((r) => r.event_id);
  truthy(flipped.includes(PAST), 'the past event was not expired');
  truthy(!flipped.includes(FUTURE) && !flipped.includes(NOEND), 'a live event was expired');
  eq((await one(`SELECT status FROM events WHERE id=$1`, [PAST])).status, 'expired');
  truthy((await one(`SELECT expired_at FROM events WHERE id=$1`, [PAST])).expired_at, 'expired_at not set');
  eq((await one(`SELECT status FROM tickets WHERE id=$1`, [TK_ISSUED])).status, 'expired');
  eq((await one(`SELECT status FROM tickets WHERE id=$1`, [TK_SCANNED])).status, 'scanned', 'scanned ticket must keep its status');
  eq((await q(`SELECT event_id FROM expire_finished_events()`)).length, 0, 'second run must find nothing');
});

await check('archive_event_history aggregates correctly and is idempotent', async () => {
  await db.query(`SELECT archive_event_history($1)`, [PAST]);
  await db.query(`SELECT archive_event_history($1)`, [PAST]);
  const h = await one(`SELECT tickets_sold, tickets_checked_in, orders_paid, gross_revenue::int AS gross,
    refunded_amount::int AS refunded, platform_fees::int AS fees, net_payout::int AS net, hype_count, review_count, avg_rating::float AS rating
    FROM event_history WHERE event_id=$1`, [PAST]);
  eq(h, { tickets_sold: 2, tickets_checked_in: 1, orders_paid: 1, gross: 200, refunded: 50, fees: 20, net: 180, hype_count: 2, review_count: 2, rating: 4.5 });
  eq((await one(`SELECT count(*)::int AS n FROM event_history WHERE event_id=$1`, [PAST])).n, 1);
});

await check('deleting an event cascades to everything that hangs off it', async () => {
  await db.query(`INSERT INTO gate_tokens(event_id,token_hash,expires_at) VALUES ($1,'h9', now()+interval '1 day')`, [PAST]);
  await db.query(`DELETE FROM events WHERE id=$1`, [PAST]);
  for (const t of ['ticket_tiers', 'tickets', 'orders', 'ticket_scans', 'event_hypes', 'event_reviews', 'gate_tokens', 'scan_conflicts', 'event_media']) {
    const col = t === 'ticket_scans' ? 'event_id' : 'event_id';
    const n = (await one(`SELECT count(*)::int AS n FROM ${t} WHERE ${col}=$1`, [PAST])).n;
    eq(n, 0, `${t} rows survived`);
  }
  // Second level: rows that hang off a child (a group's members, a poll's votes).
  eq((await one(`SELECT count(*)::int AS n FROM user_group_members WHERE group_id=$1`, [GRP])).n, 0, 'group members survived');
  eq((await one(`SELECT count(*)::int AS n FROM user_groups WHERE id=$1`, [GRP])).n, 0, 'user group survived');
  eq((await one(`SELECT count(*)::int AS n FROM event_poll_votes WHERE poll_id=$1`, [POLL])).n, 0, 'poll votes survived');
  eq((await one(`SELECT count(*)::int AS n FROM event_polls WHERE id=$1`, [POLL])).n, 0, 'poll survived');
});
await check('the aggregate and the payout ledger survive the delete', async () => {
  eq((await one(`SELECT count(*)::int AS n FROM event_history WHERE event_id=$1`, [PAST])).n, 1, 'event_history was deleted with the event');
  const p = await one(`SELECT order_id, net_amount::int AS net FROM org_payouts WHERE org_group_id=$1`, [ORG]);
  eq(p, { order_id: null, net: 180 }, 'payout row must survive with its order link cleared');
});

await check('differently-named legacy CHECK constraints were replaced, not left behind', async () => {
  const left = await q(`SELECT conrelid::regclass::text AS t, conname FROM pg_constraint
    WHERE contype='c' AND conname LIKE 'chk_legacy_%'`);
  eq(left, [], 'old constraints still present');
  await db.query(`INSERT INTO events(org_group_id,title,starts_at,status,category) VALUES ($1,'Exp', now(),'expired','Music')`, [ORG]);
  await rejects(`INSERT INTO events(org_group_id,title,starts_at,status,category) VALUES ('${ORG}','Bad', now(),'nonsense','Music')`, 'events.status accepts anything');
  const live = (await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='events'::regclass AND contype='c' AND pg_get_constraintdef(oid) ~ '\\mstatus\\M'`))[0].n;
  eq(live, 1, 'exactly one status CHECK on events');
});

await check('foreign-key delete rules: cascade by default, SET NULL for the three references that must not cascade', async () => {
  const rule = async (table, col) => (await one(
    `SELECT c.confdeltype AS d FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
      WHERE c.contype='f' AND c.conrelid=$1::regclass AND a.attname=$2`, [table, col])).d;
  eq(await rule('tickets', 'event_id'), 'c', 'tickets.event_id');
  eq(await rule('ticket_scans', 'ticket_id'), 'c', 'ticket_scans.ticket_id');
  eq(await rule('event_hypes', 'event_id'), 'c', 'event_hypes.event_id');
  eq(await rule('org_payouts', 'order_id'), 'n', 'org_payouts.order_id');
  eq(await rule('orders', 'captain_ticket_id'), 'n', 'orders.captain_ticket_id');
  eq(await rule('ticket_theft_reports', 'replacement_ticket_id'), 'n', 'ticket_theft_reports.replacement_ticket_id');
});

await check('deleting one ticket does not delete its order, or the order\'s other tickets', async () => {
  const ev2 = (await one(`INSERT INTO events(org_group_id,title,starts_at,status,category) VALUES ($1,'Solo', now() + interval '1 day','live','Music') RETURNING id`, [ORG])).id;
  const tr = await tier(ev2, 10, 'T');
  const o = (await one(`INSERT INTO orders(event_id,buyer_id,quantity,total_amount,status) VALUES ($1,$2,2,20,'paid') RETURNING id`, [ev2, U.buyer])).id;
  const mk = async () => (await one(`INSERT INTO tickets(event_id,ticket_tier_id,order_id,owner_id,verify_code,status) VALUES ($1,$2,$3,$4,md5(random()::text),'issued') RETURNING id`, [ev2, tr, o, U.buyer])).id;
  const captain = await mk(); const other = await mk();
  await db.query(`UPDATE orders SET captain_ticket_id=$1 WHERE id=$2`, [captain, o]);
  await db.query(`DELETE FROM tickets WHERE id=$1`, [captain]);
  const order = await one(`SELECT captain_ticket_id FROM orders WHERE id=$1`, [o]);
  truthy(order, 'the order was deleted along with the captain ticket');
  eq(order.captain_ticket_id, null, 'captain pointer should be cleared');
  eq((await one(`SELECT count(*)::int AS n FROM tickets WHERE id=$1`, [other])).n, 1, 'the order\'s other ticket was deleted');
  await db.query(`DELETE FROM events WHERE id=$1`, [ev2]);   // a purge still removes the lot
  eq((await one(`SELECT count(*)::int AS n FROM orders WHERE id=$1`, [o])).n, 0, 'purge left the order behind');
});

await check('expiry leaves cancelled / postponed / draft / pending events and their paid orders alone', async () => {
  // PAST ran (status live) and was already expired by the earlier check; these never ran.
  for (const [st, id] of Object.entries(NEVER_RAN)) {
    const e = await one(`SELECT status, expired_at FROM events WHERE id=$1`, [id]);
    eq([e.status, e.expired_at], [st, null], `${st} event was touched`);
    eq((await one(`SELECT status FROM tickets WHERE event_id=$1`, [id])).status, 'issued', `${st} event's ticket was expired`);
  }
  const ids = (await q(`SELECT event_id FROM expire_finished_events(now() + interval '400 days')`)).map((r) => r.event_id);
  truthy(!Object.values(NEVER_RAN).some((id) => ids.includes(id)), 'a far-future run still expired one of them');
});

await check('a ticket_scans row inserted without event_id (the old API) gets it from its ticket', async () => {
  const t = await one(`SELECT id, event_id FROM tickets WHERE event_id=$1 LIMIT 1`, [NEVER_RAN.draft]);
  const s = await one(`INSERT INTO ticket_scans(ticket_id,day_number,scanned_at) VALUES ($1,1,now()) RETURNING event_id`, [t.id]);
  eq(s.event_id, t.event_id, 'event_id was not filled in');
});

await check('event_checkin_by_gate aggregates per gate', async () => {
  await db.query(`INSERT INTO ticket_scans(ticket_id,event_id,day_number,scanned_at,gate_label) SELECT id, event_id, 2, now(), 'North' FROM tickets WHERE event_id=$1 LIMIT 1`, [NEVER_RAN.cancelled]);
  const rows = await q(`SELECT gate_label, scans::int AS n FROM event_checkin_by_gate($1)`, [NEVER_RAN.cancelled]);
  eq(rows, [{ gate_label: 'North', n: 1 }]);
});

await check('0013: every public table has row-level security, including the payout ledger', async () => {
  const off = await q(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity`);
  eq(off, [], 'tables still without RLS');
});

await check('0013: the anon role cannot read payouts or unpublished events, but can still read live public ones', async () => {
  await db.exec(`GRANT USAGE ON SCHEMA public TO anon; GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon;`);
  await db.exec(`SET ROLE anon`);
  try {
    eq((await q(`SELECT 1 FROM org_payouts`)).length, 0, 'anon read org_payouts');
    const seen = (await q(`SELECT DISTINCT status FROM events`)).map((r) => r.status);
    truthy(!seen.some((s) => ['draft', 'pending', 'expired'].includes(s)), `anon saw ${seen.join(',')}`);
    truthy(seen.includes('live') || seen.includes('cancelled'), 'anon lost access to public events altogether');
    const tiers = await q(`SELECT 1 FROM ticket_tiers t JOIN events e ON e.id=t.event_id WHERE e.status='draft'`);
    eq(tiers.length, 0, 'anon read tiers of a draft event');
  } finally { await db.exec(`RESET ROLE`); }
});

await check('re-running 0009-0013 is harmless', async () => {
  for (const f of files.filter((f) => f >= '0009')) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
});

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
