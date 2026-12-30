// 팀 코드 / 관리자 PIN 검증 Edge Function
//
// 요청: POST { code: string, kind: 'team' | 'admin', access_token: string }
//   - access_token 은 클라이언트의 익명 로그인 세션 토큰이다.
//   - 코드가 맞으면 service role로 해당 사용자의
//     app_metadata.praise_role 을 'viewer'(team) 또는 'admin'(admin)으로 설정한다.
//   - 클라이언트는 이후 supabase.auth.refreshSession()으로 새 클레임을 받아야 한다.
// 환경변수(시크릿): TEAM_CODE_HASH, ADMIN_PIN_HASH (SHA-256 hex, 소문자)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY 는 플랫폼이 자동 주입한다.
// 시도 제한: 같은 IP + kind 로 10분 내 실패 10회 이상이면 429.

import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MAX_FAILURES = 10;
const WINDOW_MINUTES = 10;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse(status, { error: { code, message } });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// 길이가 같은 hex 문자열끼리 상수 시간 비교
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.headers.get('cf-connecting-ip') ?? 'unknown';
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return errorResponse(405, 'method_not_allowed', 'POST만 허용됩니다.');
  }

  let payload: { code?: unknown; kind?: unknown; access_token?: unknown };
  try {
    payload = await req.json();
  } catch {
    return errorResponse(400, 'bad_request', 'JSON 본문이 필요합니다.');
  }

  const code = typeof payload.code === 'string' ? payload.code.trim() : '';
  const kind = payload.kind === 'team' || payload.kind === 'admin' ? payload.kind : null;
  const accessToken =
    typeof payload.access_token === 'string' ? payload.access_token : '';
  if (!code || !kind || !accessToken) {
    return errorResponse(400, 'bad_request', 'code, kind, access_token이 필요합니다.');
  }

  const expectedHash = (
    kind === 'team'
      ? Deno.env.get('TEAM_CODE_HASH')
      : Deno.env.get('ADMIN_PIN_HASH')
  )?.toLowerCase();
  if (!expectedHash) {
    return errorResponse(500, 'not_configured', '서버에 코드 해시가 설정되지 않았습니다.');
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return errorResponse(500, 'not_configured', 'Supabase 환경변수가 없습니다.');
  }
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 익명 세션 사용자 확인
  const { data: userData, error: userError } = await admin.auth.getUser(accessToken);
  if (userError || !userData.user) {
    return errorResponse(401, 'invalid_session', '세션이 유효하지 않습니다. 다시 입장해주세요.');
  }
  const user = userData.user;
  const ip = clientIp(req);

  // 시도 제한: 최근 실패 횟수 확인
  const since = new Date(Date.now() - WINDOW_MINUTES * 60 * 1000).toISOString();
  const { count, error: countError } = await admin
    .from('auth_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('ip', ip)
    .eq('kind', kind)
    .eq('success', false)
    .gte('created_at', since);
  if (countError) {
    return errorResponse(500, 'server_error', '시도 기록을 확인하지 못했습니다.');
  }
  if ((count ?? 0) >= MAX_FAILURES) {
    return errorResponse(
      429,
      'too_many_attempts',
      `시도가 너무 많습니다. ${WINDOW_MINUTES}분 뒤에 다시 시도해주세요.`,
    );
  }

  const matched = timingSafeEqual(await sha256Hex(code), expectedHash);

  await admin.from('auth_attempts').insert({ ip, kind, success: matched });
  // 오래된 시도 기록 정리 (실패해도 무시)
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await admin.from('auth_attempts').delete().lt('created_at', dayAgo);

  if (!matched) {
    return errorResponse(401, 'invalid_code', '코드가 맞지 않습니다.');
  }

  const role = kind === 'admin' ? 'admin' : 'viewer';
  // 이미 admin인 사용자가 팀 코드를 다시 넣어도 admin을 유지한다.
  const currentRole = (user.app_metadata as Record<string, unknown> | undefined)?.praise_role;
  const nextRole = currentRole === 'admin' ? 'admin' : role;

  const { error: updateError } = await admin.auth.admin.updateUserById(user.id, {
    app_metadata: { ...(user.app_metadata ?? {}), praise_role: nextRole },
  });
  if (updateError) {
    return errorResponse(500, 'server_error', '권한을 설정하지 못했습니다.');
  }

  return jsonResponse(200, { ok: true, role: nextRole });
});
