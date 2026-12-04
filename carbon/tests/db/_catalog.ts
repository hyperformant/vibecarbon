import type pg from 'pg';

/**
 * A deterministic pg_catalog dump of every schema object the migrations own
 * (schemas, extensions, roles, tables, sequences, columns, constraints,
 * indexes, policies, functions, triggers, default privileges, pg_cron jobs,
 * seeded app_settings keys). tests/db/migrations.test.ts compares it with
 * tests/db/fixtures/baseline-catalog.json. Left out: the `drizzle` schema,
 * oids, job ids and app_settings values; ACLs are sorted. Only baseline
 * roles (BASELINE_ROLES) and keys (BASELINE_SETTINGS) are read, so other
 * suites' leftovers cannot make results order-dependent.
 */

/** Roles the baseline creates (the image owns `postgres`). */
const BASELINE_ROLES = ['app_user'];

/** app_settings keys the baseline seeds. */
const BASELINE_SETTINGS = ['api_docs_enabled', 'app_theme', 'mfa_enabled', 'user_docs_enabled'];

const OWNED_SCHEMAS = ['public', 'app', 'cron'];

async function rows<T extends Record<string, unknown>>(
  client: pg.Client,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  return (await client.query<T>(text, values)).rows;
}

const sortedAcl = (column: string) =>
  `(select coalesce(array_agg(a::text order by a::text), '{}') from unnest(${column}) a)`;

export async function catalogSnapshot(client: pg.Client): Promise<Record<string, unknown>> {
  const schemas = await rows(
    client,
    `select n.nspname as name, pg_get_userbyid(n.nspowner) as owner, ${sortedAcl('n.nspacl')} as acl
       from pg_namespace n where n.nspname = any($1) order by 1`,
    [OWNED_SCHEMAS],
  );
  const extensions = await rows(
    client,
    `select e.extname as name, e.extversion as version, n.nspname as schema
       from pg_extension e join pg_namespace n on n.oid = e.extnamespace order by 1`,
  );
  const roles = await rows(
    client,
    `select r.rolname as name, r.rolsuper as super, r.rolinherit as inherit,
            r.rolcreaterole as createrole, r.rolcreatedb as createdb, r.rolcanlogin as login,
            r.rolbypassrls as bypassrls,
            (select coalesce(array_agg(m.rolname order by m.rolname), '{}')
               from pg_auth_members am join pg_roles m on m.oid = am.member
              where am.roleid = r.oid) as members
       from pg_roles r where r.rolname = any($1) order by 1`,
    [BASELINE_ROLES],
  );
  const relations = await rows(
    client,
    `select n.nspname as schema, c.relname as name, c.relkind as kind,
            pg_get_userbyid(c.relowner) as owner, c.relrowsecurity as rls,
            c.relforcerowsecurity as force_rls, ${sortedAcl('c.relacl')} as acl
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1) and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
      order by 1, 2`,
    [OWNED_SCHEMAS],
  );
  const columns = await rows(
    client,
    `select n.nspname as schema, c.relname as table, a.attnum as position, a.attname as name,
            format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null,
            pg_get_expr(d.adbin, d.adrelid) as default, a.attidentity as identity,
            a.attgenerated as generated
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = any($1) and c.relkind in ('r', 'p', 'v', 'm')
        and a.attnum > 0 and not a.attisdropped
      order by 1, 2, 3`,
    [OWNED_SCHEMAS],
  );
  const constraints = await rows(
    client,
    `select n.nspname as schema, c.relname as table, k.conname as name, k.contype as type,
            pg_get_constraintdef(k.oid) as definition
       from pg_constraint k
       join pg_class c on c.oid = k.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1)
      order by 1, 2, 3`,
    [OWNED_SCHEMAS],
  );
  const indexes = await rows(
    client,
    `select schemaname as schema, tablename as table, indexname as name, indexdef as definition
       from pg_indexes where schemaname = any($1) order by 1, 2, 3`,
    [OWNED_SCHEMAS],
  );
  const policies = await rows(
    client,
    `select schemaname as schema, tablename as table, policyname as name, permissive,
            roles::text[] as roles, cmd, qual as using, with_check
       from pg_policies where schemaname = any($1) order by 1, 2, 3`,
    [OWNED_SCHEMAS],
  );
  const functions = await rows(
    client,
    `select n.nspname as schema, p.oid::regprocedure::text as signature,
            pg_get_userbyid(p.proowner) as owner, ${sortedAcl('p.proacl')} as acl,
            pg_get_functiondef(p.oid) as definition
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = any($1) and p.prokind in ('f', 'p')
        and not exists (select 1 from pg_depend dep
                         where dep.objid = p.oid and dep.deptype = 'e')
      order by 1, 2`,
    [OWNED_SCHEMAS],
  );
  const triggers = await rows(
    client,
    `select n.nspname as schema, c.relname as table, t.tgname as name, t.tgenabled as enabled,
            pg_get_triggerdef(t.oid) as definition
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1) and not t.tgisinternal
      order by 1, 2, 3`,
    [OWNED_SCHEMAS],
  );
  const defaultPrivileges = await rows(
    client,
    `select pg_get_userbyid(d.defaclrole) as role, n.nspname as schema, d.defaclobjtype as type,
            ${sortedAcl('d.defaclacl')} as acl
       from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
      order by 1, 2, 3`,
  );
  const cronJobs = await rows(
    client,
    `select jobname as name, schedule, command, database, username, active
       from cron.job order by 1`,
  );
  const seededSettings = (
    await rows<{ key: string }>(
      client,
      'select key from public.app_settings where key = any($1) order by 1',
      [BASELINE_SETTINGS]
    )
  ).map((r) => r.key);

  return {
    schemas,
    extensions,
    roles,
    relations,
    columns,
    constraints,
    indexes,
    policies,
    functions,
    triggers,
    defaultPrivileges,
    cronJobs,
    seededSettings,
  };
}
