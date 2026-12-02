// Runs the new migrations against a REPLICA of a live Supabase project's
// structure, rebuilt from that project's own PostgREST OpenAPI document.
//
//   curl -s "$SUPABASE_URL/rest/v1/" -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
//        -H "Accept: application/openapi+json" > live-schema.json
//   node replica_check.mjs live-schema.json
//
// Why: the migrations folder does not define every table production has, and
// production's column types and foreign keys can differ from what 0001-0008
// say. check_migrations.mjs proves the SQL is right against the SCHEMA THE
// REPO DESCRIBES; this proves it applies to the schema the project ACTUALLY
// HAS -- and that every column the application reads or writes exists once
// the migrations have run.
//
// What the OpenAPI document does not carry (so what this cannot see): CHECK
// constraints, UNIQUE constraints other than primary keys, triggers, row-level
// security, and the data. The replica is empty.
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../supabase/migrations');
const specPath = process.argv[2];
if (!specPath) { console.error('usage: node replica_check.mjs <openapi.json>'); process.exit(2); }
const defs = JSON.parse(fs.readFileSync(specPath, 'utf8')).definitions;

const db = new PGlite({ extensions: { pg_trgm } });
let failures = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { failures++; console.log(`  FAIL  ${m}`); };
const q = async (sql, p) => (await db.query(sql, p)).rows;

// ---- 1. rebuild the structure ------------------------------------------------
const TYPE = {
  uuid: 'uuid', text: 'text', 'character varying': 'text', varchar: 'text', integer: 'integer', bigint: 'bigint',
  smallint: 'smallint', numeric: 'numeric', 'double precision': 'double precision', real: 'real', boolean: 'boolean',
  'timestamp with time zone': 'timestamptz', 'timestamp without time zone': 'timestamp', date: 'date',
  'time without time zone': 'time', jsonb: 'jsonb', json: 'json', inet: 'text',
};
const pgType = (p) => (p.type === 'array' ? `${TYPE[p.items?.format] ?? 'text'}[]` : TYPE[p.format] ?? 'text');

// OpenAPI reports a column default as text. Expressions (now(), gen_random_uuid(),
// 'x'::text, true, 0) are kept; a bare word such as  draft  is a string value
// that PostgREST has already unquoted, so it is quoted again here.
function defaultClause(p) {
  const d = p.default;
  if (d === undefined || d === null) return '';
  const s = String(d);
  if (/^nextval/i.test(s)) return '';
  if (/^[a-z_][a-z0-9_]*\(.*\)$/i.test(s) || /::/.test(s) || /^'.*'$/.test(s) || /^(true|false|null)$/i.test(s) || /^-?\d+(\.\d+)?$/.test(s)) return ` DEFAULT ${s}`;
  return ` DEFAULT '${s.replace(/'/g, "''")}'`;
}

await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA extensions;`);

const fks = [];
let tableCount = 0;
for (const [table, def] of Object.entries(defs)) {
  const required = new Set(def.required ?? []);
  const pk = [];
  const cols = Object.entries(def.properties).map(([name, p]) => {
    const note = p.description ?? '';
    if (note.includes('<pk')) pk.push(name);
    const fk = note.match(/<fk table='([^']+)' column='([^']+)'/);
    if (fk) fks.push({ table, col: name, ref: fk[1], refCol: fk[2] });
    const notNull = required.has(name) || note.includes('<pk');
    return `"${name}" ${pgType(p)}${notNull ? ' NOT NULL' : ''}${defaultClause(p)}`;
  });
  if (pk.length) cols.push(`PRIMARY KEY (${pk.map((c) => `"${c}"`).join(', ')})`);
  try { await db.exec(`CREATE TABLE public."${table}" (${cols.join(', ')})`); tableCount++; }
  catch (e) { bad(`could not recreate table ${table}: ${e.message.split('\n')[0]}`); }
}
let fkCount = 0;
for (const f of fks) {
  if (!defs[f.ref]) continue;
  try { await db.exec(`ALTER TABLE public."${f.table}" ADD FOREIGN KEY ("${f.col}") REFERENCES public."${f.ref}" ("${f.refCol}")`); fkCount++; }
  catch (e) { bad(`foreign key ${f.table}.${f.col} -> ${f.ref}: ${e.message.split('\n')[0]}`); }
}
console.log(`Replica of the live structure: ${tableCount}/${Object.keys(defs).length} tables, ${fkCount}/${fks.length} foreign keys`);

// ---- 2. the migrations, in the order the deploy uses -----------------------
const ORDER = ['0009', '0011', '0012', '0010', '0013'];
console.log(`Applying migrations in deploy order: ${ORDER.join(' -> ')}`);
for (const n of ORDER) {
  const file = fs.readdirSync(dir).find((f) => f.startsWith(n));
  try { await db.exec(fs.readFileSync(path.join(dir, file), 'utf8')); ok(`${file} applies to the live structure`); }
  catch (e) { bad(`${file}: ${e.message.split('\n')[0]}`); }
}

// ---- 3. what the replica looks like afterwards ------------------------------
const have = new Map();
for (const r of await q(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public'`))
  (have.get(r.table_name) ?? have.set(r.table_name, new Set()).get(r.table_name)).add(r.column_name);

// What the application reads and writes through PostgREST, table by table.
const USES = {
  events: 'id org_group_id college_id title description category visibility status venue starts_at ends_at capacity waitlist_enabled sales_close_at edit_lock_at youtube_video_id hype_count min_price max_price effective_end expired_at qr_revealed_at gate_opened_at',
  ticket_tiers: 'id event_id name price pool_capacity is_college_only valid_days min_team_size max_team_size_override',
  org_groups: 'id name college_id is_college_committee trust_tier successful_event_count score',
  event_media: 'event_id storage_path placement sort_order kind status',
  tickets: 'id event_id ticket_tier_id order_id owner_id verify_code price_paid policy_snapshot status created_at',
  users: 'id email full_name college_id college_verified_at',
  ticket_scans: 'id ticket_id event_id day_number scanned_at device_id gate_token_id gate_label source client_scan_id',
  scan_conflicts: 'id event_id ticket_id day_number kind detail kept_scan_id client_scan_id scanned_at gate_token_id gate_label device_id acknowledged_at created_at',
  gate_tokens: 'id event_id parent_id label token_hash pin_hash created_by created_at expires_at revoked_at last_used_at use_count',
  event_history: 'event_id org_group_id college_id title category venue starts_at ends_at tickets_sold tickets_checked_in orders_paid gross_revenue refunded_amount platform_fees net_payout hype_count review_count avg_rating expired_at archived_at',
  event_hypes: 'event_id user_id',
  event_wishlist: 'event_id user_id',
  event_reviews: 'event_id rating',
  orders: 'id event_id buyer_id quantity total_amount status razorpay_order_id',
  org_payouts: 'org_group_id order_id gross_amount platform_fee net_amount status created_at',
  bulk_purchase_requests: 'id event_id status',
  org_member_roles: 'id org_group_id user_id role granted_by',
};
console.log('Columns the application reads or writes, after the migrations:');
for (const [table, cols] of Object.entries(USES)) {
  const missing = cols.split(' ').filter((c) => !have.get(table)?.has(c));
  if (missing.length) bad(`${table}: missing ${missing.join(', ')}`); else ok(`${table} (${cols.split(' ').length} columns)`);
}

// ---- 4. behaviour that depends on the live foreign-key set ------------------
// Every foreign key into a table that hangs off events/tickets/orders/ticket_tiers
// at ANY depth (poll votes hang off polls, which hang off events).
const rules = await q(`WITH RECURSIVE tree(relid) AS (
    SELECT 'events'::regclass::oid UNION SELECT 'tickets'::regclass::oid UNION SELECT 'orders'::regclass::oid UNION SELECT 'ticket_tiers'::regclass::oid
    UNION SELECT c.conrelid FROM pg_constraint c JOIN tree t ON c.confrelid=t.relid WHERE c.contype='f')
  SELECT c.conrelid::regclass::text AS child, a.attname AS col, c.confrelid::regclass::text AS parent, c.confdeltype AS rule
  FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
  WHERE c.contype='f' AND c.confrelid IN (SELECT relid FROM tree) ORDER BY 1,2`);
const left = rules.filter((r) => r.rule === 'a' || r.rule === 'r');
left.length ? bad(`foreign keys still NO ACTION/RESTRICT: ${left.map((r) => `${r.child}.${r.col}`).join(', ')}`) : ok(`all ${rules.length} foreign keys into the events/tickets/orders/ticket_tiers tree (any depth) now cascade or null`);
const nulls = rules.filter((r) => r.rule === 'n').map((r) => `${r.child}.${r.col}`);
console.log(`    SET NULL: ${nulls.join(', ')}`);
console.log(`    CASCADE : ${rules.filter((r) => r.rule === 'c').map((r) => `${r.child}.${r.col}`).join(', ')}`);

try { await db.query('SELECT * FROM expire_finished_events()'); ok('expire_finished_events() runs'); } catch (e) { bad(`expire_finished_events: ${e.message}`); }
try { await db.query(`SELECT archive_event_history(gen_random_uuid())`); ok('archive_event_history() runs'); } catch (e) { bad(`archive_event_history: ${e.message}`); }
try { await db.query(`SELECT * FROM tier_sold_counts(ARRAY[]::uuid[])`); await db.query(`SELECT * FROM event_review_stats(ARRAY[]::uuid[])`); await db.query(`SELECT * FROM event_sales_totals(ARRAY[]::uuid[])`); ok('the three aggregate functions run'); } catch (e) { bad(`aggregate functions: ${e.message}`); }

console.log(failures ? `\n${failures} problem(s)` : '\nno problems');
process.exit(failures ? 1 : 0);
