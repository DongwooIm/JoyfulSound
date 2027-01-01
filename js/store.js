/*
 * 데이터 계층.
 *
 * localStorage + 샘플 데이터로 동작하는 기본 구현이다.
 * js/config.js에 Supabase 값이 채워지면 supabase-store.js가 같은
 * 인터페이스의 Supabase 구현으로 window.PraiseStore를 교체한다.
 */
(function () {
  'use strict';

  var DATA_KEY = 'praise-team-app-data-v1';
  var AUTH_KEY = 'praise-team-app-auth-v1';
  var ADMIN_KEY = 'praise-team-app-admin-v1';

  // 프로토타입용 샘플 코드. 실제 배포에서는 서버 검증 + 긴 코드 + 시도 제한 필요.
  var TEAM_CODE = '1234';
  var ADMIN_PIN = '0000';

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }

  function placeholderSheet(title, page, chords) {
    var lines = '';
    for (var staff = 0; staff < 4; staff++) {
      var y = 210 + staff * 150;
      for (var i = 0; i < 5; i++) {
        lines += '<line x1="70" y1="' + (y + i * 11) + '" x2="730" y2="' + (y + i * 11) + '" stroke="#9db8cc" stroke-width="1.4"/>';
      }
      lines += '<text x="78" y="' + (y - 18) + '" font-size="27" font-weight="700" fill="#2569a8">' +
        chords[staff % chords.length] + '</text>';
      lines += '<text x="78" y="' + (y + 82) + '" font-size="25" fill="#33475c">샘플 악보 가사 자리 · ' +
        (staff + 1) + '번째 줄</text>';
    }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000" viewBox="0 0 800 1000">' +
      '<rect width="800" height="1000" fill="#ffffff"/>' +
      '<text x="400" y="92" text-anchor="middle" font-size="42" font-weight="800" fill="#17324f">' + title + '</text>' +
      '<text x="400" y="132" text-anchor="middle" font-size="22" fill="#5b7288">샘플 악보 ' + page + '페이지</text>' +
      lines + '</svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function song(title, key, bpm, form, notes, chords, pages) {
    var sheetPages = [];
    for (var i = 1; i <= (pages || 1); i++) sheetPages.push(placeholderSheet(title, i, chords));
    return {
      id: uid(), title: title, key: key, bpm: bpm, form: form, notes: notes,
      videos: [], pages: sheetPages, emergency: false
    };
  }

  function seed() {
    var p1 = {
      id: uid(), date: '2026-12-27', title: '2부',
      songs: [
        song('빛으로 비추시네', 'G', 76, 'Intro - V1 - C - V2 - C - B - C', '후렴에서 다 같이 크게', ['G', 'D/F#', 'Em', 'C'], 2),
        song('주님을 찬양합니다', 'D', 92, 'V - C - V - C - C', '간주에서 일렉 솔로', ['D', 'A', 'Bm', 'G'], 1),
        song('은혜의 강물', 'A', 68, 'V1 - V2 - C - C', '마지막 후렴은 한 번 더', ['A', 'E/G#', 'F#m', 'D'], 1)
      ]
    };
    var p2 = {
      id: uid(), date: '2026-12-31', title: '송구영신',
      songs: [
        song('새해의 기도', 'C', 72, 'V - C - B - C', '자정 카운트다운 뒤 바로 시작', ['C', 'G/B', 'Am', 'F'], 1),
        song('감사 찬양', 'E', 100, 'Intro - V - C - C', '빠른 템포, 드럼 빌드업', ['E', 'B', 'C#m', 'A'], 2)
      ]
    };
    return {
      projects: [p1, p2],
      live: { projectId: p1.id, songIndex: 0, updatedAt: Date.now() }
    };
  }

  function load() {
    try {
      var raw = localStorage.getItem(DATA_KEY);
      if (!raw) {
        var initial = seed();
        save(initial);
        return initial;
      }
      var data = JSON.parse(raw);
      if (!data || !Array.isArray(data.projects)) throw new Error('bad data');
      if (!data.live) data.live = { projectId: data.projects[0] && data.projects[0].id, songIndex: 0 };
      return data;
    } catch (e) {
      var fallback = seed();
      save(fallback);
      return fallback;
    }
  }

  function save(data) {
    localStorage.setItem(DATA_KEY, JSON.stringify(data));
  }

  var liveListeners = [];
  window.addEventListener('storage', function (event) {
    if (event.key !== DATA_KEY) return;
    var data = load();
    liveListeners.forEach(function (fn) { fn(data.live); });
  });

  window.PraiseStore = {
    isRemote: false,
    uid: uid,
    load: load,
    save: save,
    isOffline: function () { return !navigator.onLine; },
    onData: function () { return function () {}; },
    reset: function () {
      localStorage.removeItem(DATA_KEY);
      return load();
    },
    auth: {
      isEntered: function () { return localStorage.getItem(AUTH_KEY) === '1'; },
      checkTeamCode: function (code) {
        if (String(code).trim() !== TEAM_CODE) return false;
        localStorage.setItem(AUTH_KEY, '1');
        return true;
      },
      leave: function () {
        localStorage.removeItem(AUTH_KEY);
        sessionStorage.removeItem(ADMIN_KEY);
      },
      isAdmin: function () { return sessionStorage.getItem(ADMIN_KEY) === '1'; },
      checkAdminPin: function (pin) {
        if (String(pin).trim() !== ADMIN_PIN) return false;
        sessionStorage.setItem(ADMIN_KEY, '1');
        return true;
      },
      lockAdmin: function () { sessionStorage.removeItem(ADMIN_KEY); }
    },
    annotation: {
      // 로컬 모드: 이 기기에만 이름별로 저장한다 (PIN 확인 없음).
      login: function (name) {
        return Promise.resolve({ name: name, token: 'local:' + name });
      },
      get: function (token, sheetKey) {
        try {
          var all = JSON.parse(localStorage.getItem('praise-annotations-v1') || '{}');
          return Promise.resolve(all[token + '|' + sheetKey] || []);
        } catch (e) { return Promise.resolve([]); }
      },
      save: function (token, sheetKey, strokes) {
        try {
          var all = JSON.parse(localStorage.getItem('praise-annotations-v1') || '{}');
          all[token + '|' + sheetKey] = strokes;
          localStorage.setItem('praise-annotations-v1', JSON.stringify(all));
        } catch (e) { /* 무시 */ }
        return Promise.resolve();
      }
    },
    live: {
      get: function () { return load().live; },
      set: function (projectId, songIndex) {
        var data = load();
        data.live = { projectId: projectId, songIndex: songIndex, updatedAt: Date.now() };
        save(data);
        liveListeners.forEach(function (fn) { fn(data.live); });
        return data.live;
      },
      subscribe: function (fn) {
        liveListeners.push(fn);
        return function () {
          liveListeners = liveListeners.filter(function (item) { return item !== fn; });
        };
      }
    }
  };
})();
