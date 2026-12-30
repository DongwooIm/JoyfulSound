-- 찬양팀 콘티 웹앱 초기 스키마
-- 권한 모델:
--   1. 클라이언트는 Supabase Anonymous Auth로 익명 로그인한다.
--   2. verify-code Edge Function이 팀 코드/관리자 PIN을 검증하고
--      app_metadata.praise_role 을 'viewer' 또는 'admin' 으로 설정한다.
--   3. RLS 정책은 JWT의 app_metadata.praise_role 클레임을 읽어 권한을 나눈다.
--      viewer/admin: 읽기 가능, admin만 쓰기 가능.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 테이블
-- ---------------------------------------------------------------------------

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  worship_date date not null,
  title text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.songs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  position integer not null default 0,
  title text not null default '',
  song_key text not null default '',
  bpm integer check (bpm is null or bpm > 0),
  song_form text not null default '',
  notes text not null default '',
  video_links jsonb not null default '[]'::jsonb
    check (jsonb_typeof(video_links) = 'array' and jsonb_array_length(video_links) <= 3),
  is_emergency boolean not null default false,
  created_at timestamptz not null default now()
);

create index songs_project_position_idx on public.songs (project_id, position);

create table public.sheet_pages (
  id uuid primary key default gen_random_uuid(),
  song_id uuid not null references public.songs (id) on delete cascade,
  position integer not null default 0,
  storage_path text not null
);

create index sheet_pages_song_position_idx on public.sheet_pages (song_id, position);

create table public.live_state (
  project_id uuid primary key references public.projects (id) on delete cascade,
  current_song_id uuid references public.songs (id) on delete set null,
  updated_at timestamptz not null default now()
);

-- 코드/PIN 시도 기록 (Edge Function이 service role로만 접근)
create table public.auth_attempts (
  id uuid primary key default gen_random_uuid(),
  ip text not null,
  kind text not null check (kind in ('team', 'admin')),
  success boolean not null,
  created_at timestamptz not null default now()
);

create index auth_attempts_ip_kind_created_idx
  on public.auth_attempts (ip, kind, created_at desc);

-- updated_at 자동 갱신
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger projects_set_updated_at
  before update on public.projects
  for each row execute function public.set_updated_at();

create trigger live_state_set_updated_at
  before update on public.live_state
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------

alter table public.projects enable row level security;
alter table public.songs enable row level security;
alter table public.sheet_pages enable row level security;
alter table public.live_state enable row level security;
alter table public.auth_attempts enable row level security;
-- auth_attempts에는 정책을 만들지 않는다: 클라이언트 접근 전면 차단,
-- service role(Edge Function)만 RLS를 우회해 접근한다.

-- Data API 접근 권한: 프로젝트 생성 시 'Grant API access to new tables
-- automatically'를 꺼도 동작하도록 명시적으로 부여한다.
-- 실제 행 접근은 아래 RLS 정책이 통제한다. 익명 로그인 사용자도
-- authenticated 역할이다.
grant select, insert, update, delete
  on public.projects, public.songs, public.sheet_pages, public.live_state
  to authenticated;

-- Edge Function(service role)이 시도 기록 등에 접근할 권한
grant all
  on public.projects, public.songs, public.sheet_pages, public.live_state,
     public.auth_attempts
  to service_role;

-- JWT의 praise_role 클레임 읽기
create or replace function public.praise_role()
returns text
language sql
stable
as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'praise_role', '');
$$;

-- projects
create policy "projects read for team"
  on public.projects for select
  to authenticated
  using (public.praise_role() in ('viewer', 'admin'));

create policy "projects write for admin"
  on public.projects for all
  to authenticated
  using (public.praise_role() = 'admin')
  with check (public.praise_role() = 'admin');

-- songs
create policy "songs read for team"
  on public.songs for select
  to authenticated
  using (public.praise_role() in ('viewer', 'admin'));

create policy "songs write for admin"
  on public.songs for all
  to authenticated
  using (public.praise_role() = 'admin')
  with check (public.praise_role() = 'admin');

-- sheet_pages
create policy "sheet_pages read for team"
  on public.sheet_pages for select
  to authenticated
  using (public.praise_role() in ('viewer', 'admin'));

create policy "sheet_pages write for admin"
  on public.sheet_pages for all
  to authenticated
  using (public.praise_role() = 'admin')
  with check (public.praise_role() = 'admin');

-- live_state (읽기는 팀 전체, 곡 넘김은 관리자만)
create policy "live_state read for team"
  on public.live_state for select
  to authenticated
  using (public.praise_role() in ('viewer', 'admin'));

create policy "live_state write for admin"
  on public.live_state for all
  to authenticated
  using (public.praise_role() = 'admin')
  with check (public.praise_role() = 'admin');

-- ---------------------------------------------------------------------------
-- Storage: 악보 이미지 비공개 버킷
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public)
values ('sheets', 'sheets', false)
on conflict (id) do nothing;

create policy "sheets read for team"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'sheets'
    and public.praise_role() in ('viewer', 'admin')
  );

create policy "sheets upload for admin"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'sheets'
    and public.praise_role() = 'admin'
  );

create policy "sheets update for admin"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'sheets'
    and public.praise_role() = 'admin'
  )
  with check (
    bucket_id = 'sheets'
    and public.praise_role() = 'admin'
  );

create policy "sheets delete for admin"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'sheets'
    and public.praise_role() = 'admin'
  );

-- ---------------------------------------------------------------------------
-- Realtime
-- ---------------------------------------------------------------------------

alter publication supabase_realtime add table public.live_state;
alter publication supabase_realtime add table public.songs;
alter publication supabase_realtime add table public.projects;
alter publication supabase_realtime add table public.sheet_pages;

-- 삭제 이벤트에서도 이전 행 정보를 받기 위함
alter table public.live_state replica identity full;
alter table public.songs replica identity full;
alter table public.projects replica identity full;
alter table public.sheet_pages replica identity full;
