/*
 * Supabase 데이터 계층.
 *
 * js/config.js에 SUPABASE_URL / SUPABASE_ANON_KEY가 채워져 있을 때만
 * window.PraiseStore를 이 구현으로 교체한다. 비어 있으면 store.js의
 * localStorage 모드가 그대로 동작한다.
 *
 * 인터페이스는 store.js와 동일하다: load/save/auth/live.
 * 다만 네트워크 작업은 비동기라서,
 *   - load()는 메모리 캐시(마지막으로 받아둔 데이터)를 즉시 반환하고,
 *     최신 데이터가 도착하면 onData 구독자에게 알린다.
 *   - save()와 auth.checkTeamCode/checkAdminPin은 Promise를 반환한다.
 *   - 조회가 실패하면(네트워크 끊김 등) 캐시를 그대로 유지한다.
 *     화면의 "연결 끊김 · 마지막 악보 표시 중" 배너는 isOffline()으로 판단한다.
 *
 * 권한: 익명 로그인 후 verify-code Edge Function이 팀 코드/PIN을 검증해
 * app_metadata.praise_role(viewer/admin)을 설정한다. 실제 접근 제어는 RLS가 한다.
 */
(function () {
  'use strict';

  var config = window.PraiseConfig || {};
  if (!config.SUPABASE_URL || !config.SUPABASE_ANON_KEY) return; // localStorage 모드
  if (!window.supabase || !window.supabase.createClient) {
    console.error('Supabase JS 클라이언트(CDN)를 불러오지 못해 localStorage 모드로 실행합니다.');
    return;
  }

  var CACHE_KEY = 'praise-team-app-supabase-cache-v1';
  var ROLE_KEY = 'praise-team-app-role-v1';
  var ADMIN_LOCK_KEY = 'praise-team-app-admin-lock-v1';
  var SIGNED_URL_TTL = 60 * 60 * 12; // 12시간

  var client = window.supabase.createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY);

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  function emptyData() {
    return { projects: [], live: { projectId: null, songIndex: 0, updatedAt: 0 } };
  }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  /* ---------- 캐시 ---------- */

  var cache = emptyData();
  try {
    var raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.projects)) cache = parsed;
    }
  } catch (e) { /* 캐시가 깨졌으면 빈 상태로 시작 */ }
  if (!cache.live) cache.live = { projectId: null, songIndex: 0, updatedAt: 0 };

  var baseline = clone(cache); // 마지막으로 서버와 맞춘 상태 (save diff 기준)
  var pagePathByUrl = {};      // 서명 URL -> storage_path
  var fetchFailed = false;
  var role = localStorage.getItem(ROLE_KEY) || '';

  var dataListeners = [];
  var liveListeners = [];
  var realtimeStarted = false;

  function persistCache() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch (e) { /* 용량 초과 시 무시 */ }
  }

  function notifyData() {
    dataListeners.forEach(function (fn) { fn(cache); });
  }

  function notifyLive() {
    liveListeners.forEach(function (fn) { fn(cache.live); });
  }

  function setRole(next) {
    role = next || '';
    if (role) localStorage.setItem(ROLE_KEY, role);
    else localStorage.removeItem(ROLE_KEY);
  }

  /* ---------- 세션/권한 ---------- */

  var sessionPromise = null;
  function ensureSession() {
    if (!sessionPromise) {
      sessionPromise = client.auth.getSession().then(function (result) {
        var session = result.data && result.data.session;
        if (session) return session;
        return client.auth.signInAnonymously().then(function (anon) {
          if (anon.error) throw anon.error;
          return anon.data.session;
        });
      }).catch(function (err) {
        sessionPromise = null;
        throw err;
      });
    }
    return sessionPromise;
  }

  function roleFromSession(session) {
    var user = session && session.user;
    var meta = user && user.app_metadata;
    return (meta && meta.praise_role) || '';
  }

  function verifyCode(code, kind) {
    return ensureSession().then(function (session) {
      return client.functions.invoke('verify-code', {
        body: { code: String(code).trim(), kind: kind, access_token: session.access_token }
      });
    }).then(function (result) {
      if (result.error) {
        // Edge Function이 돌려준 에러 본문({error:{code,message}})을 꺼내본다.
        var context = result.error.context;
        if (context && typeof context.json === 'function') {
          return context.json().then(function (body) {
            var err = new Error((body && body.error && body.error.message) || '코드를 확인하지 못했어요.');
            err.code = body && body.error && body.error.code;
            throw err;
          }, function () { throw result.error; });
        }
        throw result.error;
      }
      return client.auth.refreshSession();
    }).then(function (refreshed) {
      if (refreshed.error) throw refreshed.error;
      setRole(roleFromSession(refreshed.data.session));
      sessionPromise = Promise.resolve(refreshed.data.session);
      if (kind === 'admin') sessionStorage.removeItem(ADMIN_LOCK_KEY);
      return fetchAll();
    }).then(function () {
      return true;
    });
  }

  /* ---------- 조회 ---------- */

  function fetchAll() {
    if (!role) return Promise.resolve(cache);
    // 저장(악보 업로드 포함)이 진행 중이면 끝난 뒤에 조회한다.
    // 중간 상태로 캐시를 덮으면 방금 추가한 곡이 화면에서 사라진다.
    return saveChain.then(function () { return fetchAllNow(); }, function () { return fetchAllNow(); });
  }

  function fetchAllNow() {
    return Promise.all([
      client.from('projects').select('*').order('worship_date', { ascending: false }),
      client.from('songs').select('*').order('position', { ascending: true }),
      client.from('sheet_pages').select('*').order('position', { ascending: true }),
      client.from('live_state').select('*')
    ]).then(function (results) {
      for (var i = 0; i < results.length; i++) {
        if (results[i].error) throw results[i].error;
      }
      var projects = results[0].data || [];
      var songs = results[1].data || [];
      var pages = results[2].data || [];
      var liveRows = results[3].data || [];

      var paths = pages.map(function (p) { return p.storage_path; });
      var signPromise = paths.length
        ? client.storage.from('sheets').createSignedUrls(paths, SIGNED_URL_TTL)
        : Promise.resolve({ data: [], error: null });

      return signPromise.then(function (signed) {
        if (signed.error) throw signed.error;
        var urlByPath = {};
        // 이전 서명 URL 매핑도 유지한다 (삭제된 페이지의 경로를 찾기 위함).
        (signed.data || []).forEach(function (item) {
          if (item.signedUrl) {
            urlByPath[item.path] = item.signedUrl;
            pagePathByUrl[item.signedUrl] = item.path;
          }
        });

        var pagesBySong = {};
        pages.forEach(function (page) {
          if (!pagesBySong[page.song_id]) pagesBySong[page.song_id] = [];
          var url = urlByPath[page.storage_path];
          if (url) pagesBySong[page.song_id].push(url);
        });

        var songsByProject = {};
        songs.forEach(function (song) {
          if (!songsByProject[song.project_id]) songsByProject[song.project_id] = [];
          songsByProject[song.project_id].push({
            id: song.id,
            title: song.title || '',
            key: song.song_key || '',
            bpm: song.bpm == null ? '' : song.bpm,
            form: song.song_form || '',
            notes: song.notes || '',
            videos: Array.isArray(song.video_links) ? song.video_links.slice(0, 3) : [],
            pages: pagesBySong[song.id] || [],
            emergency: !!song.is_emergency
          });
        });

        var nextProjects = projects.map(function (project) {
          return {
            id: project.id,
            date: project.worship_date,
            title: project.title || '',
            songs: songsByProject[project.id] || []
          };
        });

        // 실황 상태: 가장 최근에 바뀐 프로젝트를 현재 실황으로 본다.
        var live = cache.live;
        if (liveRows.length) {
          var latest = liveRows.slice().sort(function (a, b) {
            return String(b.updated_at).localeCompare(String(a.updated_at));
          })[0];
          var liveProject = nextProjects.find(function (p) { return p.id === latest.project_id; });
          var index = liveProject
            ? liveProject.songs.findIndex(function (s) { return s.id === latest.current_song_id; })
            : -1;
          live = {
            projectId: latest.project_id,
            songIndex: index >= 0 ? index : 0,
            updatedAt: Date.parse(latest.updated_at) || Date.now()
          };
        }

        cache = { projects: nextProjects, live: live };
        baseline = clone(cache);
        fetchFailed = false;
        persistCache();
        notifyData();
        notifyLive();
        return cache;
      });
    }).catch(function (err) {
      // 네트워크 끊김 등: 마지막 데이터 유지, 배너만 표시되게 플래그를 세운다.
      fetchFailed = true;
      console.warn('Supabase 조회 실패, 마지막 데이터를 유지합니다.', err);
      notifyData();
      return cache;
    });
  }

  var refetchTimer = null;
  function scheduleRefetch() {
    clearTimeout(refetchTimer);
    refetchTimer = setTimeout(fetchAll, 250);
  }

  function subscribeRealtime() {
    if (realtimeStarted) return;
    realtimeStarted = true;
    var channel = client.channel('praise-team-changes');
    ['live_state', 'songs', 'projects', 'sheet_pages'].forEach(function (table) {
      channel.on('postgres_changes',
        { event: '*', schema: 'public', table: table },
        scheduleRefetch);
    });
    channel.subscribe();
  }

  /* ---------- 저장 (diff 동기화) ---------- */

  function indexById(list) {
    var map = {};
    (list || []).forEach(function (item) { map[item.id] = item; });
    return map;
  }

  function dataUrlToBlob(dataUrl) {
    var parts = dataUrl.split(',');
    var mime = (parts[0].match(/:(.*?);/) || [])[1] || 'image/jpeg';
    var binary = atob(parts[1]);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function uploadPage(songId, dataUrl) {
    var blob = dataUrlToBlob(dataUrl);
    var ext = blob.type === 'image/png' ? 'png' : 'jpg';
    var path = songId + '/' + uid() + '.' + ext;
    return client.storage.from('sheets')
      .upload(path, blob, { contentType: blob.type, upsert: false })
      .then(function (result) {
        if (result.error) throw result.error;
        return client.storage.from('sheets').createSignedUrl(path, SIGNED_URL_TTL);
      })
      .then(function (signed) {
        if (signed.error) throw signed.error;
        pagePathByUrl[signed.data.signedUrl] = path;
        return { path: path, url: signed.data.signedUrl };
      });
  }

  var saveChain = Promise.resolve();
  function save(data) {
    cache = data;
    persistCache();
    // 저장이 겹치지 않게 순서대로 실행한다.
    saveChain = saveChain.then(function () { return syncToServer(data); });
    return saveChain;
  }

  function syncToServer(data) {
    if (!role) return Promise.resolve();
    var oldProjects = indexById(baseline.projects);
    var newProjects = indexById(data.projects);
    var ops = [];

    // 삭제는 diff로 하지 않는다. 오래된 스냅샷 저장이 그사이 추가된
    // 프로젝트/곡을 지우는 사고를 막기 위해, 삭제는 deleteProject/
    // deleteSong 명시 호출로만 한다.

    // 프로젝트 upsert
    if (data.projects.length) {
      ops.push(client.from('projects').upsert(data.projects.map(function (p) {
        return { id: p.id, worship_date: p.date, title: p.title || '' };
      })));
    }

    return Promise.all(ops.map(throwIfError)).then(function () {
      var songOps = [];
      var pageJobs = [];

      data.projects.forEach(function (project) {
        var oldSongs = indexById((oldProjects[project.id] || {}).songs);
        var newSongs = indexById(project.songs);

        project.songs.forEach(function (song, index) {
          songOps.push(client.from('songs').upsert({
            id: song.id,
            project_id: project.id,
            position: index,
            title: song.title || '',
            song_key: song.key || '',
            bpm: song.bpm === '' || song.bpm == null ? null : Number(song.bpm),
            song_form: song.form || '',
            notes: song.notes || '',
            video_links: (song.videos || []).slice(0, 3),
            is_emergency: !!song.emergency
          }));
          pageJobs.push(function () { return syncPages(song, oldSongs[song.id]); });
        });
      });

      return Promise.all(songOps.map(throwIfError))
        .then(function () {
          return Promise.all(pageJobs.map(function (job) { return job(); }));
        });
    }).then(function () {
      baseline = clone(data);
      persistCache();
      notifyData();
    }).catch(function (err) {
      fetchFailed = true;
      console.warn('Supabase 저장 실패', err);
      throw err;
    });
  }

  function throwIfError(promise) {
    return promise.then(function (result) {
      if (result && result.error) throw result.error;
      return result;
    });
  }

  // 곡 하나의 악보 페이지 목록을 서버와 맞춘다.
  // data URL(새 업로드)은 Storage에 올리고 서명 URL로 교체한다.
  function syncPages(song, oldSong) {
    var oldPaths = ((oldSong && oldSong.pages) || [])
      .map(function (url) { return pagePathByUrl[url]; })
      .filter(Boolean);

    var uploads = song.pages.map(function (page) {
      if (typeof page === 'string' && page.indexOf('data:') === 0) {
        return uploadPage(song.id, page);
      }
      return Promise.resolve({ path: pagePathByUrl[page] || null, url: page });
    });

    return Promise.all(uploads).then(function (resolved) {
      song.pages = resolved.map(function (item) { return item.url; });
      var newPaths = resolved.map(function (item) { return item.path; }).filter(Boolean);
      var unchanged = newPaths.length === oldPaths.length &&
        newPaths.every(function (path, i) { return path === oldPaths[i]; });
      if (unchanged) return null;
      var removedPaths = oldPaths.filter(function (path) {
        return newPaths.indexOf(path) === -1;
      });

      var jobs = [
        throwIfError(client.from('sheet_pages').delete().eq('song_id', song.id))
          .then(function () {
            if (!newPaths.length) return null;
            return throwIfError(client.from('sheet_pages').insert(
              newPaths.map(function (path, index) {
                return { song_id: song.id, position: index, storage_path: path };
              })));
          })
      ];
      if (removedPaths.length) {
        jobs.push(throwIfError(
          client.storage.from('sheets').remove(removedPaths)));
      }
      return Promise.all(jobs);
    });
  }

  /* ---------- 초기화 ---------- */

  ensureSession().then(function (session) {
    var sessionRole = roleFromSession(session);
    if (sessionRole) setRole(sessionRole);
    else if (role) setRole(''); // 세션에 역할이 없으면 캐시된 역할도 버린다
    if (role) {
      subscribeRealtime();
      return fetchAll();
    }
    notifyData();
    return null;
  }).catch(function (err) {
    fetchFailed = true;
    console.warn('Supabase 세션 초기화 실패', err);
    notifyData();
  });

  window.addEventListener('online', scheduleRefetch);

  /* ---------- 공개 인터페이스 ---------- */

  window.PraiseStore = {
    isRemote: true,
    uid: uid,
    load: function () { return cache; },
    save: save,
    isOffline: function () { return fetchFailed || !navigator.onLine; },
    deleteSong: function (songId) {
      saveChain = saveChain.then(function () {
        return throwIfError(client.from('songs').delete().eq('id', songId));
      }).then(function () {
        baseline.projects.forEach(function (p) {
          p.songs = p.songs.filter(function (s) { return s.id !== songId; });
        });
      });
      return saveChain;
    },
    deleteProject: function (projectId) {
      saveChain = saveChain.then(function () {
        return throwIfError(client.from('projects').delete().eq('id', projectId));
      }).then(function () {
        baseline.projects = baseline.projects.filter(function (p) { return p.id !== projectId; });
      });
      return saveChain;
    },
    onData: function (fn) {
      dataListeners.push(fn);
      return function () {
        dataListeners = dataListeners.filter(function (item) { return item !== fn; });
      };
    },
    auth: {
      isEntered: function () { return role === 'viewer' || role === 'admin'; },
      checkTeamCode: function (code) {
        return verifyCode(code, 'team').then(function () {
          subscribeRealtime();
          return true;
        });
      },
      leave: function () {
        setRole('');
        sessionStorage.removeItem(ADMIN_LOCK_KEY);
        cache = emptyData();
        baseline = clone(cache);
        persistCache();
        sessionPromise = null;
        client.auth.signOut().catch(function () {});
      },
      isAdmin: function () {
        return role === 'admin' && sessionStorage.getItem(ADMIN_LOCK_KEY) !== '1';
      },
      checkAdminPin: function (pin) {
        return verifyCode(pin, 'admin').then(function () {
          subscribeRealtime();
          return true;
        });
      },
      lockAdmin: function () { sessionStorage.setItem(ADMIN_LOCK_KEY, '1'); }
    },
    annotation: {
      login: function (name, pin) {
        return ensureSession().then(function () {
          return client.rpc('annotation_login', { p_name: name, p_pin: pin });
        }).then(function (result) {
          if (result.error) throw new Error(result.error.message || '필기 로그인에 실패했어요.');
          return result.data;
        });
      },
      get: function (token, sheetKey) {
        return ensureSession().then(function () {
          return client.rpc('annotation_get', { p_token: token, p_sheet_key: sheetKey });
        }).then(function (result) {
          if (result.error) throw new Error(result.error.message || '필기를 불러오지 못했어요.');
          return result.data || [];
        });
      },
      save: function (token, sheetKey, strokes) {
        return ensureSession().then(function () {
          return client.rpc('annotation_save', {
            p_token: token, p_sheet_key: sheetKey, p_strokes: strokes
          });
        }).then(function (result) {
          if (result.error) throw new Error(result.error.message || '필기를 저장하지 못했어요.');
        });
      }
    },
    live: {
      get: function () { return cache.live; },
      set: function (projectId, songIndex) {
        var project = cache.projects.find(function (p) { return p.id === projectId; });
        var song = project && project.songs[songIndex];
        cache.live = { projectId: projectId, songIndex: songIndex, updatedAt: Date.now() };
        persistCache();
        notifyLive();
        if (song) {
          // 돌발 곡 추가 직후처럼 곡 저장이 먼저 끝나야 FK를 만족한다.
          saveChain.then(function () {
            return throwIfError(client.from('live_state').upsert({
              project_id: projectId,
              current_song_id: song.id
            }));
          }).catch(function (err) {
            fetchFailed = true;
            console.warn('실황 상태 저장 실패', err);
            notifyData();
          });
        }
        return cache.live;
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
