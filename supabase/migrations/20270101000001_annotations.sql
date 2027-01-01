-- 개인 필기: 이름(아이디) + PIN 방식
-- 테이블은 클라이언트 직접 접근을 막고(RLS 정책 없음 + 권한 회수),
-- security definer RPC 함수로만 접근한다. PIN은 bcrypt 해시로 저장하고,
-- 로그인 성공 시 토큰을 발급해 해시만 보관한다.

create extension if not exists pgcrypto;

create table if not exists public.annotation_profiles (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  pin_hash text not null,
  created_at timestamptz not null default now()
);
create unique index if not exists annotation_profiles_name_key
  on public.annotation_profiles (lower(name));

create table if not exists public.annotation_sessions (
  token_hash text primary key,
  profile_id uuid not null references public.annotation_profiles (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists public.annotations (
  profile_id uuid not null references public.annotation_profiles (id) on delete cascade,
  sheet_key text not null,
  strokes jsonb not null default '[]'::jsonb check (jsonb_typeof(strokes) = 'array'),
  updated_at timestamptz not null default now(),
  primary key (profile_id, sheet_key)
);

create table if not exists public.annotation_attempts (
  id uuid primary key default gen_random_uuid(),
  name_key text not null,
  success boolean not null,
  created_at timestamptz not null default now()
);
create index if not exists annotation_attempts_name_created_idx
  on public.annotation_attempts (name_key, created_at desc);

alter table public.annotation_profiles enable row level security;
alter table public.annotation_sessions enable row level security;
alter table public.annotations enable row level security;
alter table public.annotation_attempts enable row level security;
revoke all on public.annotation_profiles, public.annotation_sessions,
  public.annotations, public.annotation_attempts from anon, authenticated;

-- 이름+PIN 로그인. 이름이 없으면 새로 만들고, 있으면 PIN을 확인한다.
create or replace function public.annotation_login(p_name text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_key text;
  v_profile public.annotation_profiles%rowtype;
  v_failures integer;
  v_token text;
begin
  if char_length(v_name) < 1 or char_length(v_name) > 30 then
    raise exception '이름을 1~30자로 입력해주세요.';
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,8}$' then
    raise exception 'PIN은 숫자 4~8자리로 입력해주세요.';
  end if;
  v_key := lower(v_name);

  select count(*) into v_failures
  from public.annotation_attempts
  where name_key = v_key and not success
    and created_at > now() - interval '10 minutes';
  if v_failures >= 10 then
    raise exception '시도가 너무 많습니다. 10분 뒤에 다시 시도해주세요.';
  end if;

  select * into v_profile
  from public.annotation_profiles where lower(name) = v_key;

  if not found then
    insert into public.annotation_profiles (name, pin_hash)
    values (v_name, crypt(p_pin, gen_salt('bf')))
    returning * into v_profile;
  elsif v_profile.pin_hash <> crypt(p_pin, v_profile.pin_hash) then
    insert into public.annotation_attempts (name_key, success) values (v_key, false);
    raise exception 'PIN이 맞지 않습니다. 처음이면 다른 이름으로 만들어주세요.';
  end if;

  insert into public.annotation_attempts (name_key, success) values (v_key, true);
  delete from public.annotation_attempts where created_at < now() - interval '1 day';
  delete from public.annotation_sessions where expires_at < now();

  v_token := encode(gen_random_bytes(32), 'hex');
  insert into public.annotation_sessions (token_hash, profile_id, expires_at)
  values (encode(digest(v_token, 'sha256'), 'hex'), v_profile.id, now() + interval '180 days');

  return jsonb_build_object('name', v_profile.name, 'token', v_token);
end;
$$;

create or replace function public.annotation_profile_id(p_token text)
returns uuid
language sql
security definer
set search_path = public, extensions
as $$
  select profile_id from public.annotation_sessions
  where token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex')
    and expires_at > now();
$$;

create or replace function public.annotation_get(p_token text, p_sheet_key text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_profile_id uuid := public.annotation_profile_id(p_token);
  v_strokes jsonb;
begin
  if v_profile_id is null then
    raise exception '필기 로그인이 만료됐습니다. 이름+PIN을 다시 입력해주세요.';
  end if;
  select strokes into v_strokes from public.annotations
  where profile_id = v_profile_id and sheet_key = p_sheet_key;
  return coalesce(v_strokes, '[]'::jsonb);
end;
$$;

create or replace function public.annotation_save(p_token text, p_sheet_key text, p_strokes jsonb)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_profile_id uuid := public.annotation_profile_id(p_token);
begin
  if v_profile_id is null then
    raise exception '필기 로그인이 만료됐습니다. 이름+PIN을 다시 입력해주세요.';
  end if;
  if p_sheet_key is null or char_length(p_sheet_key) < 1 or char_length(p_sheet_key) > 300 then
    raise exception '악보 식별자가 올바르지 않습니다.';
  end if;
  if p_strokes is null or jsonb_typeof(p_strokes) <> 'array'
     or pg_column_size(p_strokes) > 2000000 then
    raise exception '필기 데이터가 올바르지 않습니다.';
  end if;
  insert into public.annotations (profile_id, sheet_key, strokes, updated_at)
  values (v_profile_id, p_sheet_key, p_strokes, now())
  on conflict (profile_id, sheet_key)
  do update set strokes = excluded.strokes, updated_at = now();
end;
$$;

revoke all on function public.annotation_login(text, text) from public;
revoke all on function public.annotation_get(text, text) from public;
revoke all on function public.annotation_save(text, text, jsonb) from public;
revoke all on function public.annotation_profile_id(text) from public;
grant execute on function public.annotation_login(text, text) to authenticated;
grant execute on function public.annotation_get(text, text) to authenticated;
grant execute on function public.annotation_save(text, text, jsonb) to authenticated;
