# 2026-10-16: Supabase replaced with Postgres and libraries (#194)

The template now runs its own Postgres 17 image, Better Auth in the app
process, Drizzle with per-request row-level security, and uploads through
signed object-storage URLs. The Supabase services are gone: Kong, GoTrue,
PostgREST, Realtime, Storage, Studio, the connection pooler and edge
functions. On k8s the database is its
own StatefulSet.

**Why:** local infrastructure idles at about 60 MiB, down from about 1.5 GB.

**Rejected:** compatibility code for old secrets, database builds on servers,
and public database ports.

**Compatibility:** deploy refuses to run over a database the old stack made.

**Do not undo:** cookie sessions need the origin check on every mutating
`/api/*` route. The admin proxy cookie must never carry the session token.
Do not give the modes different core stacks.
