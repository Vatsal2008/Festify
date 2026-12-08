# Live schema snapshot

`live-schema.sql` is `pg_dump --schema-only --schema=public` of the
production Supabase database (PostgreSQL 17.6), taken on 2026-12-08 right
after migrations `0009`–`0013` were applied. Treat it as the baseline:
the migrations in `supabase/migrations/` had drifted from production
(`docs/audit.md` §0), and this file is what production actually has.

Refresh it after any schema change:

    pg_dump --schema-only --schema=public --file docs/schema/live-schema.sql "<session pooler connection string>"

## Drift still open

Tables that exist in production but that no migration creates (made by
hand before the migrations were tracked):

- `event_media`
- `notifications`
- `notification_preferences`

`idx_event_media_event` also differs: production has
`(event_id, placement, sort_order) WHERE status = 'active'`, while
`0009` describes `(event_id, status, placement)`. `0009` skips it because
the name already exists, so production keeps its own definition.
