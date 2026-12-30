/*
 * Supabase 연결 설정.
 *
 * 두 값이 모두 비어 있으면 localStorage 모드(샘플 데이터, 이 기기에서만 동작)로
 * 실행된다. Supabase 프로젝트를 만든 뒤 아래 값을 채우면 Supabase 모드로
 * 전환되어 팀원 기기끼리 데이터와 실황 상태가 동기화된다.
 *
 * 값 위치: Supabase 대시보드 → Project Settings → API
 *   SUPABASE_URL      = Project URL
 *   SUPABASE_ANON_KEY = anon public 키 (공개돼도 되는 키. 접근 제어는 RLS가 담당)
 *
 * service_role 키는 절대 여기에 넣지 말 것. 그 키는 Edge Function 안에서만 쓴다.
 */
window.PraiseConfig = {
  SUPABASE_URL: 'https://vhsbbttzzdspjrheiqci.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_3HP5UJbANJpzlb3B9LhHpA_3sTn9uY3'
};
