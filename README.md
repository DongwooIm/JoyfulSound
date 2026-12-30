# 찬양팀 콘티 웹앱

빌드 도구 없이 동작하는 정적 웹앱입니다. HTML/CSS/JavaScript만으로 구성되어 있어
GitHub Pages에 그대로 올릴 수 있습니다.

## 기능

- 팀 코드 입장(기기 기억), 편집·실황 관리자 PIN
- 날짜별 예배 프로젝트 리스트 (`261227-2부` 형식, 날짜 볼드 표시)
- 콘티 공유 뷰: 악보, 송폼, 노트, 참조영상 링크(곡당 최대 3개), 이전/다음 곡
- 편집 페이지: 곡 추가/수정/삭제/순서 변경, 악보 이미지 업로드(자동 리사이즈)
- 예배 실황 뷰: 관리자 곡 넘김, 돌발 악보 추가(악보만 필수)
- 악보 핀치 줌·더블탭 줌·확대 시 드래그, 화면 꺼짐 방지(Wake Lock)
- 네트워크가 끊겨도 마지막으로 받아둔 악보 유지 + 연결 끊김 배너

## 두 가지 실행 모드

- **localStorage 모드 (기본)**: `js/config.js`가 비어 있으면 샘플 데이터로
  이 기기에서만 동작합니다. 프로토타입 샘플 코드: 팀 코드 `1234`, 관리자 PIN `0000`.
- **Supabase 모드**: `js/config.js`에 프로젝트 값을 채우면 팀원 기기끼리
  프로젝트·곡·악보·실황 상태가 동기화됩니다. 팀 코드/PIN은 서버
  (Edge Function)에서 검증하고, 접근 제어는 RLS가 담당합니다.

## 로컬 실행

정적 파일이라 간단한 서버로 띄우면 됩니다.

```bash
cd praise-team-app
python3 -m http.server 8000
```

브라우저에서 <http://localhost:8000> 을 엽니다.
(`index.html`을 파일로 직접 열어도 대체로 동작하지만, 서버로 여는 쪽을 권장합니다.)

## GitHub Pages 배포

1. GitHub에 저장소를 만들고 이 폴더를 push 합니다.
2. 저장소 **Settings → Pages** 에서 Source를 **Deploy from a branch** 로 고릅니다.
3. Branch는 `main`, 폴더는 `/ (root)` 로 지정하고 저장합니다.
4. 잠시 뒤 `https://<사용자명>.github.io/<저장소명>/` 주소로 열립니다.

주의: 비공개 저장소라도 GitHub Pages로 발행된 사이트 자체는 링크를 아는 사람이
열 수 있습니다(접근 제한은 Enterprise 플랜 기능). 그래서 실제 악보와 데이터는
저장소가 아니라 Supabase에 두고 팀 코드로 막는 구조입니다. `js/config.js`에
들어가는 anon 키는 공개돼도 되는 키이며, service_role 키는 절대 넣지 마세요.

## Supabase 설정 순서

무료 요금제로 시작할 수 있습니다. 단, 무료 프로젝트는 일주일 정도 활동이 적으면
일시정지될 수 있으니 예배 전에 한 번 열어보는 습관을 들이는 게 좋습니다.

### 1. 프로젝트 생성과 익명 로그인 켜기

1. [supabase.com](https://supabase.com)에서 새 프로젝트를 만듭니다.
2. 대시보드 **Authentication → Sign In / Providers → Anonymous sign-ins** 를 켭니다.
   (팀 코드 방식은 개인 계정 없이 익명 세션에 권한을 붙이는 구조입니다.)

### 2. DB 스키마 적용

방법 A — Supabase CLI (권장):

```bash
supabase link --project-ref <프로젝트 ref>
supabase db push
```

방법 B — 대시보드 **SQL Editor**에 `supabase/migrations/` 안의 SQL 파일 내용을
붙여넣고 실행합니다.

이 마이그레이션이 만드는 것: `projects` / `songs` / `sheet_pages` / `live_state`
테이블, RLS 정책(viewer·admin 읽기, admin만 쓰기), 비공개 Storage 버킷 `sheets`,
Realtime 발행, 코드 시도 기록용 `auth_attempts` 테이블.

### 3. 팀 코드/PIN 해시 만들기

코드는 평문이 아니라 SHA-256 해시로 서버에 둡니다. 길고 추측하기 어려운
코드를 쓰세요 (예: 팀 코드는 숫자 6자리 이상, PIN은 그와 다르게).

```bash
printf '%s' '여기에-팀-코드' | sha256sum
printf '%s' '여기에-관리자-PIN' | sha256sum
```

### 4. Edge Function 배포와 시크릿 설정

```bash
supabase functions deploy verify-code
supabase secrets set TEAM_CODE_HASH=<위에서 만든 팀 코드 해시>
supabase secrets set ADMIN_PIN_HASH=<위에서 만든 PIN 해시>
```

CLI 없이 대시보드에서 하려면 **Edge Functions → Deploy a new function** 으로
`verify-code` 함수를 만들고 `supabase/functions/verify-code/index.ts` 내용을
붙여넣은 뒤, **Edge Functions → Secrets** 에서 같은 이름으로 시크릿을 넣습니다.

시도 제한: 같은 IP에서 10분 내 10회 이상 틀리면 429로 막힙니다.

### 5. 프론트엔드 연결

`js/config.js`에 값을 채웁니다. 위치는 대시보드 **Project Settings → API** 입니다.

```js
window.PraiseConfig = {
  SUPABASE_URL: 'https://<프로젝트 ref>.supabase.co',
  SUPABASE_ANON_KEY: '<anon public 키>'
};
```

채운 뒤 새로고침하면 Supabase 모드로 전환됩니다. 처음에는 프로젝트가 비어
있으니, 팀 코드로 입장한 뒤 관리자 PIN으로 새 프로젝트를 만들어 시작하세요.

### 동작 방식 메모

- 입장: 익명 로그인 → `verify-code`가 팀 코드 검증 → `praise_role=viewer`
- 관리자: PIN 검증 → `praise_role=admin` (편집·실황 제어·업로드 가능)
- 악보 이미지: Storage `sheets` 버킷(비공개)에 올리고 서명 URL로 표시
- 실황 동기화: `live_state` 변경을 Realtime으로 구독해 팀원 화면 갱신
- 오프라인: 마지막으로 받아둔 데이터를 기기에 캐시해 그대로 표시

## 파일 구조

```
index.html                              진입 페이지
css/styles.css                          테마·레이아웃
js/config.js                            Supabase 연결 설정 (비우면 localStorage 모드)
js/store.js                             데이터 계층 (localStorage, 샘플 데이터)
js/supabase-store.js                    데이터 계층 (Supabase 구현, 같은 인터페이스)
js/app.js                               화면 렌더링과 상호작용
supabase/migrations/                    DB 스키마·RLS·Storage·Realtime SQL
supabase/functions/verify-code/         팀 코드/PIN 검증 Edge Function
supabase/config.toml                    Supabase CLI 설정
```
