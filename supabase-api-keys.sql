-- ── MCP API keys ─────────────────────────────────────────────────────────────
--
-- Run once in the Supabase SQL editor, after supabase-setup.sql.
--
-- One key per computer (Claude Desktop extension), many per user. Keys are only
-- accepted by /api/mcp, and only for the tools their scopes allow; every other
-- API route still requires a normal login. Only a SHA-256 hash of each key is
-- stored: the key itself is shown to the user once, at creation.

create table if not exists public.api_keys (
  id            uuid        primary key default gen_random_uuid(),
  user_id       uuid        not null references auth.users(id) on delete cascade,
  name          text        not null check (char_length(name) between 1 and 100),
  key_prefix    text        not null,                    -- e.g. "hg_live_a1b2c3", shown in the UI
  key_hash      text        not null unique,             -- sha256(key), hex
  scopes        text[]      not null default '{read}'
                check (scopes <@ array['read', 'edit']::text[]),
  last_used_at  timestamptz,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now()
);

create index if not exists api_keys_user_id_idx on public.api_keys (user_id);

alter table public.api_keys enable row level security;

-- Users see and manage only their own keys (list, rename, revoke, delete).
drop policy if exists "users read own api keys"   on public.api_keys;
drop policy if exists "users insert own api keys" on public.api_keys;
drop policy if exists "users update own api keys" on public.api_keys;
drop policy if exists "users delete own api keys" on public.api_keys;

create policy "users read own api keys"
  on public.api_keys for select using (auth.uid() = user_id);
create policy "users insert own api keys"
  on public.api_keys for insert with check (auth.uid() = user_id);
create policy "users update own api keys"
  on public.api_keys for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "users delete own api keys"
  on public.api_keys for delete using (auth.uid() = user_id);

-- Replace Supabase's default table-wide grants with exactly what the app uses.
-- Signed-out visitors get nothing. Signed-in users can read every column except
-- key_hash (select the columns explicitly; `select *` is refused), create keys,
-- delete them, and change only a key's name or revoke it. (A column-level revoke
-- alone wouldn't work while the table-wide grant exists, hence revoke all first.)
revoke all on public.api_keys from anon, authenticated;
grant select (id, user_id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at)
  on public.api_keys to authenticated;
grant insert, delete on public.api_keys to authenticated;
grant update (name, revoked_at) on public.api_keys to authenticated;
