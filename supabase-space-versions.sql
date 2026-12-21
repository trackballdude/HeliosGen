-- ── Workflow (space) versions: safe concurrent saves ──────────────────────────
--
-- Run once in the Supabase SQL editor, after supabase-setup.sql.
--
-- Every saved workflow carries a version number. A save says which version it
-- was based on; `save_space` checks and writes in one step, so if anyone else
-- (another tab, another device, MCP) saved in between, the save is refused and
-- the caller gets the current copy back to merge with.

alter table public.spaces
  add column if not exists version bigint not null default 1;

-- Save one workflow, if it hasn't changed since `p_base_version`.
--
--   p_base_version = 0 → the caller believes it's new: insert it.
--
-- Returns jsonb:
--   { "status": "saved",    "version": <new version> }
--   { "status": "conflict", "version": <current>, "name": ..., "data": ..., "is_public": ... }
--   { "status": "missing" }      the caller had a version, but it was deleted elsewhere
--
-- SECURITY INVOKER: runs as the signed-in user, so the row-level security
-- policies on public.spaces still apply (a user can only see and change their
-- own workflows). The explicit owner check below is a second guard.
create or replace function public.save_space(
  p_id           text,
  p_base_version bigint,
  p_name         text,
  p_data         jsonb,
  p_is_public    boolean
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  cur public.spaces%rowtype;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;

  -- Lock the row so the check and the write can't interleave with another save.
  select * into cur from public.spaces where id = p_id for update;

  if not found then
    if coalesce(p_base_version, 0) <> 0 then
      return jsonb_build_object('status', 'missing');
    end if;
    insert into public.spaces (id, user_id, name, data, is_public, version)
      values (p_id, auth.uid(), p_name, p_data, coalesce(p_is_public, false), 1);
    return jsonb_build_object('status', 'saved', 'version', 1);
  end if;

  if cur.user_id <> auth.uid() then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if cur.version <> coalesce(p_base_version, 0) then
    return jsonb_build_object(
      'status',    'conflict',
      'version',   cur.version,
      'name',      cur.name,
      'data',      cur.data,
      'is_public', cur.is_public
    );
  end if;

  update public.spaces
     set name = p_name, data = p_data, is_public = coalesce(p_is_public, cur.is_public),
         version = cur.version + 1
   where id = p_id;
  return jsonb_build_object('status', 'saved', 'version', cur.version + 1);
end;
$$;

revoke all on function public.save_space(text, bigint, text, jsonb, boolean) from public, anon;
grant execute on function public.save_space(text, bigint, text, jsonb, boolean) to authenticated;
