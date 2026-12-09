// Builds a local, in-memory copy of the GoHealth schema from supabase/migrations, in file order.
// File order is the hosted migration order: every file is named <hosted version>_<hosted name>.sql.
// Nothing here connects to the hosted database; all data in tests is synthetic.
import { PGlite } from "@electric-sql/pglite";
import { readFile, readdir } from "node:fs/promises";

export const migrationsDir = new URL("../supabase/migrations/", import.meta.url);

// Minimal stand-ins for what the Supabase platform provides (auth, storage, platform roles and
// the platform's rls_auto_enable event trigger function). They are not part of the GoHealth schema.
const platform = `
  create role anon; create role authenticated; create role service_role; create role authenticator;
  grant usage on schema public to authenticated, anon;
  create schema auth;
  create table auth.users(id uuid primary key, banned_until timestamptz, email text, email_confirmed_at timestamptz,
    raw_user_meta_data jsonb default '{}', last_sign_in_at timestamptz, aud text, role text);
  create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade, not_after timestamptz,
    created_at timestamptz default now(), user_agent text, ip inet);
  create function auth.jwt() returns jsonb language sql as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
  create function auth.uid() returns uuid language sql as $$select (auth.jwt()->>'sub')::uuid$$;
  grant usage on schema auth to authenticated;
  create schema storage;
  create table storage.buckets(id text primary key, name text not null, public boolean not null default false,
    file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text not null references storage.buckets,
    name text not null, version text, metadata jsonb, owner uuid, owner_id text, unique(bucket_id, name));
  create function storage.allow_only_operation(expected text) returns boolean language sql stable as $$
    select coalesce(regexp_replace(current_setting('storage.operation', true), '^storage\\.', '') =
      regexp_replace(expected, '^storage\\.', ''), false) $$;
  create function storage.allow_any_operation(expected text[]) returns boolean language sql stable as $$
    select exists (select 1 from unnest(expected) operation where storage.allow_only_operation(operation)) $$;
  create function storage.foldername(name text) returns text[] language sql as $$select string_to_array(name, '/')$$;
  alter table storage.objects enable row level security;
  grant usage on schema storage to authenticated, anon;
  grant select, insert, update, delete on storage.objects to authenticated;
  grant select on storage.objects to anon;
  create function public.rls_auto_enable() returns event_trigger language plpgsql security definer
    set search_path = pg_catalog as $$begin end$$;
`;

/** Migration files in apply order. Rejects names that the Supabase CLI or the hosted history would not accept. */
export async function migrationFiles() {
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  const versions = new Set();
  for (const file of files) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_[a-z0-9_]+\.sql$/.exec(file);
    if (!match) throw new Error(`Migration name must be <YYYYMMDDHHMMSS>_<snake_case>.sql: ${file}`);
    const [, y, mo, d, h, mi, s] = match.map(Number);
    const time = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    if (time.getUTCFullYear() !== y || time.getUTCMonth() !== mo - 1 || time.getUTCDate() !== d ||
        time.getUTCHours() !== h || time.getUTCMinutes() !== mi || time.getUTCSeconds() !== s)
      throw new Error(`Migration version is not a valid UTC time: ${file}`);
    const version = file.slice(0, 14);
    if (versions.has(version)) throw new Error(`Duplicate migration version: ${file}`);
    versions.add(version);
  }
  return files;
}

export async function buildDatabase() {
  const db = new PGlite();
  await db.exec(platform);
  for (const file of await migrationFiles()) {
    try {
      await db.exec(await readFile(new URL(file, migrationsDir), "utf8"));
    } catch (e) {
      await db.close();
      throw new Error(`Migration ${file} failed: ${e.message}`);
    }
  }
  return db;
}
