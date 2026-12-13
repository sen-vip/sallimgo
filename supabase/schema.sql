-- Sallimgo v0.5.0 family sync MVP. Run once in a NEW, dedicated Supabase project.
-- No client table permissions: all access is through authenticated, guarded RPCs.
begin;
create schema sallimgo_private;
revoke all on schema sallimgo_private from public, anon, authenticated;
create table sallimgo_private.homes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  data jsonb not null,
  revision bigint not null default 0 check (revision >= 0),
  last_op uuid,
  last_actor uuid,
  updated_at timestamptz not null default now()
);
create table sallimgo_private.members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  home_id uuid not null references sallimgo_private.homes(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 30)
);
create index sg_members_home_idx on sallimgo_private.members(home_id);
create table sallimgo_private.invites (
  code uuid primary key default gen_random_uuid(),
  home_id uuid not null unique references sallimgo_private.homes(id) on delete cascade,
  expires_at timestamptz not null default (now() + interval '24 hours')
);
alter table sallimgo_private.homes enable row level security;
alter table sallimgo_private.members enable row level security;
alter table sallimgo_private.invites enable row level security;
revoke all on all tables in schema sallimgo_private from public, anon, authenticated;
-- No RLS policies intentionally: all direct table access denied, including authenticated.
-- Definer RPCs have a fixed empty search_path and explicit authenticated membership checks.
create function sallimgo_private.validate_state(p_state jsonb) returns void
language plpgsql set search_path = '' as $$
begin
  if p_state is null or jsonb_typeof(p_state) is distinct from 'object'
    or p_state->'version' is distinct from '4'::jsonb
    or jsonb_typeof(p_state->'items') is distinct from 'array'
    or jsonb_typeof(p_state->'categories') is distinct from 'array'
    or jsonb_typeof(p_state->'history') is distinct from 'array'
    or jsonb_typeof(p_state->'days') is distinct from 'number'
    or (p_state->'days') not in ('7'::jsonb,'14'::jsonb,'30'::jsonb,'60'::jsonb,'90'::jsonb)
    or octet_length(p_state::text) > 4000000 then
    raise exception 'SG_INVALID_STATE';
  end if;
  if jsonb_array_length(p_state->'items') > 10000
    or jsonb_array_length(p_state->'categories') not between 1 and 100
    or jsonb_array_length(p_state->'history') > 5000 then
    raise exception 'SG_INVALID_STATE';
  end if;
  if exists (select 1 from jsonb_array_elements(p_state->'items') as i(v)
      where jsonb_typeof(i.v) is distinct from 'object'
         or jsonb_typeof(i.v->'id') is distinct from 'string'
         or jsonb_typeof(i.v->'name') is distinct from 'string'
         or jsonb_typeof(i.v->'batches') is distinct from 'array') then
    raise exception 'SG_INVALID_STATE';
  end if;
end $$;
revoke all on function sallimgo_private.validate_state(jsonb) from public, anon, authenticated;

create function public.sg_home(p_known_revision bigint default -1)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare u uuid := auth.uid(); result jsonb;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  select jsonb_build_object(
    'id', h.id, 'name', h.name, 'revision', h.revision,
    'role', case when h.owner_id=u then 'owner' else 'member' end,
    'data', case when h.revision=p_known_revision then null else h.data end,
    'members', coalesce((select jsonb_agg(jsonb_build_object(
      'id', m2.user_id, 'name', m2.display_name,
      'role', case when m2.user_id=h.owner_id then 'owner' else 'member' end)
      order by (m2.user_id=h.owner_id) desc, m2.display_name, m2.user_id)
      from sallimgo_private.members m2 where m2.home_id=h.id), '[]'::jsonb)
  ) into result from sallimgo_private.members m
  join sallimgo_private.homes h on h.id=m.home_id where m.user_id=u;
  return result;
end $$;

create function public.sg_create(p_home_name text, p_member_name text, p_state jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); h uuid;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  if p_home_name is null or char_length(btrim(p_home_name)) not between 1 and 40
    or p_member_name is null or char_length(btrim(p_member_name)) not between 1 and 30 then
    raise exception 'SG_INVALID_NAME';
  end if;
  if exists(select 1 from sallimgo_private.members where user_id=u) then raise exception 'SG_ALREADY_MEMBER'; end if;
  perform sallimgo_private.validate_state(p_state);
  insert into sallimgo_private.homes(owner_id,name,data) values(u,btrim(p_home_name),p_state) returning id into h;
  insert into sallimgo_private.members(user_id,home_id,display_name) values(u,h,btrim(p_member_name));
  return h;
end $$;

create function public.sg_invite(p_home uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); h sallimgo_private.homes%rowtype; c uuid;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  select * into h from sallimgo_private.homes where id=p_home for update;
  if not found or h.owner_id<>u then raise exception 'SG_FORBIDDEN'; end if;
  delete from sallimgo_private.invites where home_id=h.id;
  insert into sallimgo_private.invites(home_id) values(h.id) returning code into c;
  return c;
end $$;

create function public.sg_join(p_code uuid, p_member_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); hid uuid; inv sallimgo_private.invites%rowtype;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  if p_member_name is null or char_length(btrim(p_member_name)) not between 1 and 30 then raise exception 'SG_INVALID_NAME'; end if;
  if exists(select 1 from sallimgo_private.members where user_id=u) then raise exception 'SG_ALREADY_MEMBER'; end if;
  select home_id into hid from sallimgo_private.invites where code=p_code;
  if not found then raise exception 'SG_INVALID_INVITE'; end if;
  perform 1 from sallimgo_private.homes where id=hid for update;
  if not found then raise exception 'SG_INVALID_INVITE'; end if;
  select * into inv from sallimgo_private.invites where code=p_code and home_id=hid for update;
  if not found or inv.expires_at<=clock_timestamp() then raise exception 'SG_INVALID_INVITE'; end if;
  if (select count(*) from sallimgo_private.members where home_id=hid)>=12 then raise exception 'SG_MEMBER_LIMIT'; end if;
  insert into sallimgo_private.members(user_id,home_id,display_name) values(u,hid,btrim(p_member_name));
  delete from sallimgo_private.invites where code=p_code;
  return hid;
end $$;

create function public.sg_save(p_home uuid, p_expected_revision bigint, p_op uuid, p_state jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); h sallimgo_private.homes%rowtype; newrev bigint;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  select * into h from sallimgo_private.homes where id=p_home for update;
  if not found or not exists(select 1 from sallimgo_private.members where user_id=u and home_id=p_home)
    then raise exception 'SG_FORBIDDEN'; end if;
  if p_op is null or p_expected_revision is null then raise exception 'SG_INVALID_STATE'; end if;
  if h.last_op=p_op and h.last_actor=u then
    if h.data is distinct from p_state then raise exception 'SG_OP_MISMATCH'; end if;
    return jsonb_build_object('status','ok','revision',h.revision);
  end if;
  if h.revision<>p_expected_revision then
    return jsonb_build_object('status','conflict','revision',h.revision);
  end if;
  perform sallimgo_private.validate_state(p_state);
  update sallimgo_private.homes set data=p_state, revision=revision+1,
    last_op=p_op,last_actor=u,updated_at=now() where id=p_home returning revision into newrev;
  return jsonb_build_object('status','ok','revision',newrev);
end $$;

create function public.sg_remove(p_home uuid, p_target uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); h sallimgo_private.homes%rowtype;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  select * into h from sallimgo_private.homes where id=p_home for update;
  if not found or p_target is null or p_target=h.owner_id
    or (h.owner_id<>u and p_target<>u)
    or not exists(select 1 from sallimgo_private.members where user_id=u and home_id=p_home)
    then raise exception 'SG_FORBIDDEN'; end if;
  delete from sallimgo_private.members where user_id=p_target and home_id=p_home;
  if not found then raise exception 'SG_NOT_MEMBER'; end if;
  -- Revoke any outstanding code when membership changes.
  delete from sallimgo_private.invites where home_id=p_home;
end $$;

create function public.sg_cancel_invite(p_home uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); h sallimgo_private.homes%rowtype;
begin
  if u is null then raise exception 'SG_AUTH_REQUIRED'; end if;
  select * into h from sallimgo_private.homes where id=p_home for update;
  if not found or h.owner_id<>u then raise exception 'SG_FORBIDDEN'; end if;
  delete from sallimgo_private.invites where home_id=p_home;
end $$;

revoke execute on function public.sg_home(bigint), public.sg_create(text,text,jsonb),
 public.sg_invite(uuid), public.sg_join(uuid,text), public.sg_save(uuid,bigint,uuid,jsonb),
 public.sg_remove(uuid,uuid), public.sg_cancel_invite(uuid) from public, anon, authenticated;
grant execute on function public.sg_home(bigint), public.sg_create(text,text,jsonb),
 public.sg_invite(uuid), public.sg_join(uuid,text), public.sg_save(uuid,bigint,uuid,jsonb),
 public.sg_remove(uuid,uuid), public.sg_cancel_invite(uuid) to authenticated;
commit;
notify pgrst, 'reload schema';
