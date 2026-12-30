(function () {
  'use strict';

  var store = window.PraiseStore;
  var app = document.getElementById('app');
  var modalRoot = document.getElementById('modal-root');
  var toastEl = document.getElementById('toast');

  var data = store.load();
  var route = { name: 'projects', projectId: null, songIndex: 0, pageIndex: 0 };
  var liveRole = 'member'; // 'member' | 'admin'
  var livePersonalIndex = null; // 팀원이 개인적으로 다른 곡을 볼 때
  var editingSongId = null;
  var wakeLock = null;
  var zoom = { scale: 1, x: 0, y: 0 };

  /* ---------- 공통 ---------- */

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
  }

  function persist() {
    try {
      var result = store.save(data);
      if (result && typeof result.catch === 'function') {
        result.catch(function () {
          toast('저장하지 못했어요. 연결을 확인해주세요.');
        });
      }
    } catch (e) {
      toast('저장 공간이 부족해요. 악보 이미지를 줄여주세요.');
    }
  }

  function projectById(id) {
    return data.projects.find(function (p) { return p.id === id; }) || null;
  }

  function currentProject() {
    return projectById(route.projectId) || data.projects[0] || null;
  }

  function formatDateLabel(project) {
    var parts = String(project.date || '').split('-');
    var yymmdd = parts.length === 3
      ? parts[0].slice(2) + parts[1] + parts[2]
      : String(project.date || '');
    return { date: yymmdd, name: project.title || '' };
  }

  function sortedProjects() {
    return data.projects.slice().sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date));
    });
  }

  function clampSongIndex(project, index) {
    if (!project || !project.songs.length) return 0;
    return Math.max(0, Math.min(index, project.songs.length - 1));
  }

  function resetZoom() { zoom = { scale: 1, x: 0, y: 0 }; }

  function go(name, projectId, songIndex) {
    route.name = name;
    if (projectId) route.projectId = projectId;
    if (typeof songIndex === 'number') route.songIndex = songIndex;
    route.pageIndex = 0;
    resetZoom();
    render();
  }

  /* ---------- Wake Lock ---------- */

  function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      wakeLock = lock;
    }).catch(function () { /* 미지원/거부 시 조용히 무시 */ });
  }

  function releaseWakeLock() {
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' &&
        (route.name === 'share' || route.name === 'live')) {
      requestWakeLock();
    }
  });

  window.addEventListener('online', render);
  window.addEventListener('offline', render);

  /* ---------- 모달 ---------- */

  function closeModal() { modalRoot.innerHTML = ''; }

  function openModal(html) {
    modalRoot.innerHTML =
      '<div class="modal-backdrop" data-close-modal>' +
      '<section class="modal card" role="dialog" aria-modal="true">' + html + '</section></div>';
    modalRoot.querySelector('[data-close-modal]').addEventListener('click', function (event) {
      if (event.target === event.currentTarget) closeModal();
    });
    var first = modalRoot.querySelector('input, textarea');
    if (first) first.focus();
  }

  function askConfirm(message, onConfirm) {
    openModal(
      '<h2>확인</h2><p class="muted">' + esc(message) + '</p>' +
      '<div class="actions"><button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn danger" data-confirm>삭제</button></div>'
    );
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    modalRoot.querySelector('[data-confirm]').addEventListener('click', function () {
      closeModal();
      onConfirm();
    });
  }

  function askAdminPin(onSuccess) {
    if (store.auth.isAdmin()) { onSuccess(); return; }
    openModal(
      '<h2>관리자 PIN</h2>' +
      '<p class="muted small">편집과 실황 제어는 관리자만 할 수 있어요.' +
      (store.isRemote ? '' : ' (프로토타입 샘플 PIN: 0000)') + '</p>' +
      '<input id="pin-input" class="code-input" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN">' +
      '<div class="error" id="pin-error"></div>' +
      '<div class="actions"><button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn" data-confirm>확인</button></div>'
    );
    var input = document.getElementById('pin-input');
    function submit() {
      Promise.resolve(store.auth.checkAdminPin(input.value)).then(function (ok) {
        if (ok) {
          closeModal();
          onSuccess();
        } else {
          document.getElementById('pin-error').textContent = 'PIN이 맞지 않아요.';
          input.select();
        }
      }).catch(function (err) {
        document.getElementById('pin-error').textContent =
          (err && err.message) || 'PIN을 확인하지 못했어요.';
        input.select();
      });
    }
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    modalRoot.querySelector('[data-confirm]').addEventListener('click', submit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  /* ---------- 이미지 업로드 ---------- */

  function readImageFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = reject;
      reader.onload = function () {
        var img = new Image();
        img.onerror = reject;
        img.onload = function () {
          var maxWidth = 1400;
          var scale = Math.min(1, maxWidth / img.naturalWidth);
          if (scale === 1 && file.size < 700 * 1024) { resolve(reader.result); return; }
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(img.naturalWidth * scale);
          canvas.height = Math.round(img.naturalHeight * scale);
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* ---------- 상단 바 ---------- */

  function topbar(active) {
    var project = currentProject();
    if (active === 'projects' || !project) {
      return '<header class="topbar"><div class="toprow">' +
        '<div class="brand">찬양팀 콘티</div>' +
        (store.auth.isAdmin() ? '' : '<button class="icon-btn" data-action="become-admin-top">관리자</button>') +
        '<button class="icon-btn" data-action="leave" title="입장 해제">입장 해제</button></div></header>';
    }
    var label = formatDateLabel(project);
    var tabs = [['share', '콘티'], ['live', '라이브']];
    if (store.auth.isAdmin()) tabs.push(['edit', '편집']);
    return '<header class="topbar"><div class="toprow">' +
      '<button class="icon-btn back-btn" data-action="tab" data-tab="projects" aria-label="프로젝트 목록으로">‹</button>' +
      '<div class="project-title">' + esc(label.date) +
        (label.name ? '-' + esc(label.name) : '') + '</div>' +
      '<nav class="tabs">' + tabs.map(function (tab) {
        return '<button class="tab' + (active === tab[0] ? ' active' : '') +
          (tab[0] === 'live' ? ' live-tab' : '') + '" data-action="tab" data-tab="' + tab[0] + '">' +
          tab[1] + '</button>';
      }).join('') + '</nav>' +
      (store.auth.isAdmin() ? '' : '<button class="icon-btn" data-action="become-admin-top">관리자</button>') +
      '</div></header>';
  }

  function bindTopbar() {
    app.querySelectorAll('[data-action="tab"]').forEach(function (button) {
      button.addEventListener('click', function () {
        var tab = button.dataset.tab;
        if (tab === 'projects') { go('projects'); return; }
        var project = currentProject();
        if (!project) { toast('먼저 프로젝트를 만들어주세요.'); return; }
        if (tab === 'edit') {
          askAdminPin(function () { go('edit', project.id); });
          return;
        }
        if (tab === 'live') {
          liveRole = store.auth.isAdmin() ? liveRole : 'member';
          livePersonalIndex = null;
          go('live', project.id, clampSongIndex(project, data.live.songIndex || 0));
          return;
        }
        go('share', project.id, clampSongIndex(project, route.songIndex));
      });
    });
    var becomeAdmin = app.querySelector('[data-action="become-admin-top"]');
    if (becomeAdmin) becomeAdmin.addEventListener('click', function () {
      askAdminPin(function () { render(); });
    });
    var leave = app.querySelector('[data-action="leave"]');
    if (leave) leave.addEventListener('click', function () {
      store.auth.leave();
      liveRole = 'member';
      route = { name: 'projects', projectId: null, songIndex: 0, pageIndex: 0 };
      render();
    });
  }

  /* ---------- 입장 화면 ---------- */

  function renderGate() {
    releaseWakeLock();
    app.innerHTML =
      '<main class="gate"><section class="gate-card card">' +
      '<h1>찬양팀 콘티</h1>' +
      '<p class="muted">팀 코드를 입력하면 입장해요.<br>한 번 입력하면 이 기기가 기억합니다.</p>' +
      '<input id="team-code" class="code-input" type="password" inputmode="numeric" autocomplete="off" placeholder="팀 코드">' +
      '<div class="error" id="gate-error"></div>' +
      '<button class="btn" id="gate-enter" style="width:100%">입장</button>' +
      (store.isRemote ? '' : '<p class="muted small">프로토타입용 샘플 코드: 1234</p>') +
      '</section></main>';
    var input = document.getElementById('team-code');
    input.focus();
    function submit() {
      var button = document.getElementById('gate-enter');
      button.disabled = true;
      button.textContent = '확인 중…';
      Promise.resolve(store.auth.checkTeamCode(input.value)).then(function (ok) {
        if (ok) {
          render();
        } else {
          button.disabled = false;
          button.textContent = '입장';
          document.getElementById('gate-error').textContent = '팀 코드가 맞지 않아요.';
          input.select();
        }
      }).catch(function (err) {
        button.disabled = false;
        button.textContent = '입장';
        document.getElementById('gate-error').textContent =
          (err && err.message) || '팀 코드를 확인하지 못했어요.';
        input.select();
      });
    }
    document.getElementById('gate-enter').addEventListener('click', submit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  /* ---------- 프로젝트 리스트 ---------- */

  function renderProjects() {
    releaseWakeLock();
    var items = sortedProjects().map(function (project) {
      var label = formatDateLabel(project);
      return '<div class="project-item card" role="button" tabindex="0" data-open-project="' + project.id + '">' +
        '<div class="project-main"><span class="project-date">' + esc(label.date) + '</span>' +
        (label.name ? '<span class="project-name">-' + esc(label.name) + '</span>' : '') +
        '<div class="project-meta">' + project.songs.length + '곡</div></div>' +
        (store.auth.isAdmin()
          ? '<button class="btn secondary small edit-mini" data-edit-project="' + project.id + '">수정</button>'
          : '') + '</div>';
    }).join('');

    app.innerHTML = topbar('projects') +
      '<main class="page"><div class="list-head"><h1>예배 프로젝트</h1><div class="spacer"></div>' +
      (store.auth.isAdmin() ? '<button class="btn" id="new-project">+ 새 프로젝트</button>' : '') + '</div>' +
      '<div class="project-list">' + (items || '<p class="muted">아직 프로젝트가 없어요.</p>') + '</div></main>';
    bindTopbar();

    app.querySelectorAll('[data-open-project]').forEach(function (item) {
      function open() { go('share', item.dataset.openProject, 0); }
      item.addEventListener('click', function (event) {
        if (event.target.closest('[data-edit-project]')) return;
        open();
      });
      item.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') open();
      });
    });
    app.querySelectorAll('[data-edit-project]').forEach(function (button) {
      button.addEventListener('click', function () {
        askAdminPin(function () { openProjectForm(projectById(button.dataset.editProject)); });
      });
    });
    var newProject = document.getElementById('new-project');
    if (newProject) newProject.addEventListener('click', function () {
      askAdminPin(function () { openProjectForm(null); });
    });
  }

  function openProjectForm(project) {
    var today = new Date();
    var iso = today.getFullYear() + '-' +
      String(today.getMonth() + 1).padStart(2, '0') + '-' +
      String(today.getDate()).padStart(2, '0');
    openModal(
      '<h2>' + (project ? '프로젝트 수정' : '새 프로젝트') + '</h2>' +
      '<div class="editor-grid">' +
      '<label class="field">예배 날짜<input id="project-date" type="date" value="' +
        esc(project ? project.date : iso) + '"></label>' +
      '<label class="field">예배 이름<input id="project-title" type="text" placeholder="예: 2부, 송구영신" value="' +
        esc(project ? project.title : '') + '"></label></div>' +
      '<div class="actions">' +
      (project ? '<button class="btn danger" data-delete>삭제</button><div class="spacer"></div>' : '') +
      '<button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn" data-save>저장</button></div>'
    );
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    modalRoot.querySelector('[data-save]').addEventListener('click', function () {
      var date = document.getElementById('project-date').value;
      var title = document.getElementById('project-title').value.trim();
      if (!date) { toast('날짜를 선택해주세요.'); return; }
      if (project) {
        project.date = date;
        project.title = title;
      } else {
        data.projects.push({ id: store.uid(), date: date, title: title, songs: [] });
      }
      persist();
      closeModal();
      render();
    });
    var deleteButton = modalRoot.querySelector('[data-delete]');
    if (deleteButton) deleteButton.addEventListener('click', function () {
      askConfirm('이 프로젝트와 곡을 모두 삭제할까요?', function () {
        data.projects = data.projects.filter(function (p) { return p.id !== project.id; });
        persist();
        if (store.deleteProject) store.deleteProject(project.id);
        go('projects');
      });
    });
  }

  /* ---------- 악보 뷰 (공유/실황 공통) ---------- */

  function sheetViewHtml(project, songIndex, options) {
    var song = project.songs[songIndex];
    var pageCount = song ? song.pages.length : 0;
    var pageIndex = Math.max(0, Math.min(route.pageIndex, Math.max(0, pageCount - 1)));
    route.pageIndex = pageIndex;

    var sheet = song && pageCount
      ? '<img class="sheet-img" id="sheet-img" alt="' + esc(song.title || '악보') + '" src="' + song.pages[pageIndex] + '">'
      : '<div class="sheet-empty">악보가 아직 없어요.<br>편집 페이지에서 악보 이미지를 올려주세요.</div>';

    var overlay = '';
    if (options.live) {
      overlay = '<div class="live-overlay"><span class="live-badge">LIVE</span>' +
        (liveRole === 'admin'
          ? '<span class="chip admin">관리자</span><div class="spacer"></div>' +
            '<button class="chip" data-action="emergency">+ 돌발 악보</button>' +
            '<button class="chip" data-action="lock-admin">잠금</button>'
          : '<span class="chip">팀원</span><div class="spacer"></div>' +
            '<button class="chip" data-action="become-admin">관리자 전환</button>') +
        '</div>';
    }

    var videos = '';
    if (!options.live && song && song.videos.length) {
      videos = '<div class="video-links">' + song.videos.map(function (url, i) {
        return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">참조영상 ' + (i + 1) + '</a>';
      }).join('') + '</div>';
    }

    return '<div class="song-head">' +
      (options.live ? '' : '') +
      '<span class="song-title">' + (song ? (songIndex + 1) + '. ' : '') +
      esc(song ? (song.title || '돌발 악보') : '곡 없음') + '</span>' +
      '<span class="song-meta">' + (song
        ? song.key ? 'Key ' + song.key : ''
        : '') + '</span></div>' +
      (store.isOffline() ? '<div class="offline-banner">연결 끊김 · 마지막 악보 표시 중</div>' : '') +
      '<div class="sheet-wrap">' + overlay +
      '<div class="sheet-viewport" id="sheet-viewport">' + sheet +
      (zoom.scale > 1 ? '<span class="zoom-indicator">' + zoom.scale.toFixed(1) + '×</span>' : '') +
      (pageCount > 1
        ? '<div class="page-controls"><button data-action="page-prev" aria-label="이전 페이지">‹</button>' +
          '<span class="small">' + (pageIndex + 1) + ' / ' + pageCount + '</span>' +
          '<button data-action="page-next" aria-label="다음 페이지">›</button></div>'
        : '') +
      '</div></div>' +
      '<section class="song-info">' +
      (song && (song.bpm || song.key) ? '<div class="form">BPM : ' + esc(song.bpm || '-') +
        (song.key ? ' &nbsp;·&nbsp; Key : ' + esc(song.key) : '') + '</div>' : '') +
      (song && song.form ? '<div class="form">송폼 : ' + esc(song.form) + '</div>' : '') +
      (song && song.notes ? '<div class="notes">' + esc(song.notes) + '</div>' : '') +
      videos + '</section>' +
      (options.live && liveRole === 'member' && livePersonalIndex !== null
        ? '<div style="padding:8px 16px"><button class="btn secondary" data-action="return-live" style="width:100%">현재 곡으로 돌아가기</button></div>'
        : '') +
      '<nav class="song-nav">' +
      '<button class="btn secondary nav-arrow" data-action="song-prev" ' + (songIndex <= 0 ? 'disabled' : '') + ' aria-label="이전 곡">‹</button>' +
      '<span class="position">' + (project.songs.length ? (songIndex + 1) + ' / ' + project.songs.length : '0 / 0') + '</span>' +
      '<button class="btn secondary nav-arrow" data-action="song-next" ' +
        (songIndex >= project.songs.length - 1 ? 'disabled' : '') + ' aria-label="다음 곡">›</button></nav>';
  }

  function applyZoom() {
    var img = document.getElementById('sheet-img');
    if (img) {
      img.style.transform = 'translate(' + zoom.x + 'px,' + zoom.y + 'px) scale(' + zoom.scale + ')';
    }
  }

  function bindSheetGestures(onSwipeSong, canPrev, canNext) {
    var viewport = document.getElementById('sheet-viewport');
    if (!viewport) return;
    var pointers = new Map();
    var startDistance = 0;
    var startScale = 1;
    var lastTap = 0;
    var dragStart = null;
    var swipeStart = null;

    function sheetImg() { return document.getElementById('sheet-img'); }

    viewport.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'touch') return;
      viewport.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        var pts = Array.from(pointers.values());
        startDistance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        startScale = zoom.scale;
        swipeStart = null;
        var img = sheetImg();
        if (img) { img.style.transition = ''; img.style.transform = ''; }
      } else if (pointers.size === 1) {
        dragStart = { x: event.clientX, y: event.clientY, zoomX: zoom.x, zoomY: zoom.y };
        swipeStart = { x: event.clientX, y: event.clientY, time: Date.now() };
        var now = Date.now();
        if (now - lastTap < 320) {
          zoom = zoom.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: 2.5, x: 0, y: 0 };
          applyZoom();
          renderZoomIndicator();
        }
        lastTap = now;
      }
    });

    viewport.addEventListener('pointermove', function (event) {
      if (event.pointerType === 'touch') return;
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2 && startDistance > 0) {
        var pts = Array.from(pointers.values());
        var distance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        zoom.scale = Math.max(1, Math.min(4, startScale * distance / startDistance));
        if (zoom.scale === 1) { zoom.x = 0; zoom.y = 0; }
        applyZoom();
      } else if (pointers.size === 1 && dragStart && zoom.scale > 1) {
        zoom.x = dragStart.zoomX + event.clientX - dragStart.x;
        zoom.y = dragStart.zoomY + event.clientY - dragStart.y;
        applyZoom();
      } else if (pointers.size === 1 && swipeStart && zoom.scale === 1) {
        var dx = event.clientX - swipeStart.x;
        var dy = event.clientY - swipeStart.y;
        if (Math.abs(dx) > Math.abs(dy)) {
          var img = sheetImg();
          if (img) {
            var resisted = (dx < 0 && !canNext) || (dx > 0 && !canPrev) ? dx * 0.35 : dx;
            img.style.transition = 'none';
            img.style.transform = 'translateX(' + resisted + 'px)';
          }
        }
      }
    });

    function endPointer(event) {
      if (event.pointerType === 'touch') return;
      var wasSingle = pointers.size === 1;
      pointers.delete(event.pointerId);
      if (wasSingle && zoom.scale === 1 && swipeStart) {
        var dx = event.clientX - swipeStart.x;
        var dy = event.clientY - swipeStart.y;
        var elapsed = Math.max(1, Date.now() - swipeStart.time);
        var velocity = Math.abs(dx) / elapsed;
        var threshold = Math.min(viewport.clientWidth * 0.25, 110);
        var direction = dx < 0 ? 1 : -1;
        var canMove = direction > 0 ? canNext : canPrev;
        var img = sheetImg();
        if (canMove && Math.abs(dx) > Math.abs(dy) &&
            (Math.abs(dx) >= threshold || (Math.abs(dx) >= 40 && velocity >= 0.5))) {
          if (img) {
            img.style.transition = 'transform .18s ease-out';
            img.style.transform = 'translateX(' + (direction > 0 ? -viewport.clientWidth : viewport.clientWidth) + 'px)';
            setTimeout(function () { onSwipeSong(direction); }, 180);
          } else {
            onSwipeSong(direction);
          }
        } else if (img) {
          img.style.transition = 'transform .2s ease-out';
          img.style.transform = '';
        }
      }
      if (pointers.size === 0) { dragStart = null; swipeStart = null; renderZoomIndicator(); }
    }
    viewport.addEventListener('pointerup', endPointer);
    viewport.addEventListener('pointercancel', endPointer);

    /* 터치 전용 처리: 일부 태블릿 브라우저에서 pointer 이벤트가
       중간에 취소되는 경우가 있어 touch 이벤트로 직접 받는다. */
    var touchSwipe = null;
    var touchPinch = null;
    var touchDrag = null;
    viewport.addEventListener('touchstart', function (event) {
      if (event.touches.length === 2) {
        var a = event.touches[0], b = event.touches[1];
        touchPinch = {
          distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
          scale: zoom.scale
        };
        touchSwipe = null;
        var img = sheetImg();
        if (img) { img.style.transition = ''; img.style.transform = ''; }
      } else if (event.touches.length === 1) {
        var t = event.touches[0];
        touchSwipe = { x: t.clientX, y: t.clientY, time: Date.now() };
        touchDrag = { x: t.clientX, y: t.clientY, zoomX: zoom.x, zoomY: zoom.y };
        var now = Date.now();
        if (now - lastTap < 320) {
          zoom = zoom.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: 2.5, x: 0, y: 0 };
          applyZoom();
          renderZoomIndicator();
        }
        lastTap = now;
      }
    }, { passive: true });

    viewport.addEventListener('touchmove', function (event) {
      event.preventDefault();
      if (event.touches.length === 2 && touchPinch) {
        var a = event.touches[0], b = event.touches[1];
        var distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        zoom.scale = Math.max(1, Math.min(4, touchPinch.scale * distance / touchPinch.distance));
        if (zoom.scale === 1) { zoom.x = 0; zoom.y = 0; }
        applyZoom();
      } else if (event.touches.length === 1 && touchSwipe) {
        var t = event.touches[0];
        if (zoom.scale > 1 && touchDrag) {
          zoom.x = touchDrag.zoomX + t.clientX - touchDrag.x;
          zoom.y = touchDrag.zoomY + t.clientY - touchDrag.y;
          applyZoom();
        } else {
          var dx = t.clientX - touchSwipe.x;
          var dy = t.clientY - touchSwipe.y;
          if (Math.abs(dx) > Math.abs(dy)) {
            var img = sheetImg();
            if (img) {
              var resisted = (dx < 0 && !canNext) || (dx > 0 && !canPrev) ? dx * 0.35 : dx;
              img.style.transition = 'none';
              img.style.transform = 'translateX(' + resisted + 'px)';
            }
          }
        }
      }
    }, { passive: false });

    function endTouch(event) {
      if (touchSwipe && zoom.scale === 1 && event.changedTouches.length) {
        var t = event.changedTouches[0];
        var dx = t.clientX - touchSwipe.x;
        var dy = t.clientY - touchSwipe.y;
        var elapsed = Math.max(1, Date.now() - touchSwipe.time);
        var velocity = Math.abs(dx) / elapsed;
        var threshold = Math.min(viewport.clientWidth * 0.25, 110);
        var direction = dx < 0 ? 1 : -1;
        var canMove = direction > 0 ? canNext : canPrev;
        var img = sheetImg();
        if (canMove && Math.abs(dx) > Math.abs(dy) &&
            (Math.abs(dx) >= threshold || (Math.abs(dx) >= 40 && velocity >= 0.5))) {
          if (img) {
            img.style.transition = 'transform .18s ease-out';
            img.style.transform = 'translateX(' + (direction > 0 ? -viewport.clientWidth : viewport.clientWidth) + 'px)';
            setTimeout(function () { onSwipeSong(direction); }, 180);
          } else {
            onSwipeSong(direction);
          }
        } else if (img) {
          img.style.transition = 'transform .2s ease-out';
          img.style.transform = '';
        }
      }
      touchSwipe = null;
      touchPinch = null;
      touchDrag = null;
      renderZoomIndicator();
    }
    viewport.addEventListener('touchend', endTouch);
    viewport.addEventListener('touchcancel', endTouch);
    applyZoom();
  }

  function renderZoomIndicator() {
    var viewport = document.getElementById('sheet-viewport');
    if (!viewport) return;
    var old = viewport.querySelector('.zoom-indicator');
    if (old) old.remove();
    if (zoom.scale > 1) {
      var el = document.createElement('span');
      el.className = 'zoom-indicator';
      el.textContent = zoom.scale.toFixed(1) + '×';
      viewport.appendChild(el);
    }
  }

  function bindSheetView(project, songIndex, options) {
    function moveSong(delta) {
      var next = clampSongIndex(project, songIndex + delta);
      options.onSongChange(next);
    }
    function movePage(delta) {
      var song = project.songs[songIndex];
      if (!song) return;
      var next = route.pageIndex + delta;
      if (next < 0 || next >= song.pages.length) return;
      route.pageIndex = next;
      resetZoom();
      render();
    }
    var prev = app.querySelector('[data-action="song-prev"]');
    var next = app.querySelector('[data-action="song-next"]');
    if (prev) prev.addEventListener('click', function () { moveSong(-1); });
    if (next) next.addEventListener('click', function () { moveSong(1); });
    var pagePrev = app.querySelector('[data-action="page-prev"]');
    var pageNext = app.querySelector('[data-action="page-next"]');
    if (pagePrev) pagePrev.addEventListener('click', function () { movePage(-1); });
    if (pageNext) pageNext.addEventListener('click', function () { movePage(1); });
    bindSheetGestures(moveSong, songIndex > 0, songIndex < project.songs.length - 1);
  }

  /* ---------- 콘티 공유 뷰 ---------- */

  function renderShare() {
    var project = currentProject();
    if (!project) { go('projects'); return; }
    route.projectId = project.id;
    route.songIndex = clampSongIndex(project, route.songIndex);
    requestWakeLock();
    app.innerHTML = topbar('share') + '<main>' +
      sheetViewHtml(project, route.songIndex, { live: false }) + '</main>';
    bindTopbar();
    bindSheetView(project, route.songIndex, {
      onSongChange: function (next) {
        route.songIndex = next;
        route.pageIndex = 0;
        resetZoom();
        render();
      }
    });
  }

  /* ---------- 예배 실황 뷰 ---------- */

  function renderLive() {
    var project = currentProject();
    if (!project) { go('projects'); return; }
    route.projectId = project.id;
    requestWakeLock();

    var liveIndex = data.live.projectId === project.id
      ? clampSongIndex(project, data.live.songIndex || 0) : 0;
    var shownIndex = liveRole === 'member' && livePersonalIndex !== null
      ? clampSongIndex(project, livePersonalIndex) : liveIndex;
    route.songIndex = shownIndex;

    app.innerHTML = topbar('live') + '<main class="live-mode">' +
      sheetViewHtml(project, shownIndex, { live: true }) + '</main>';
    bindTopbar();
    bindSheetView(project, shownIndex, {
      onSongChange: function (next) {
        route.pageIndex = 0;
        resetZoom();
        if (liveRole === 'admin') {
          data.live = store.live.set(project.id, next);
          livePersonalIndex = null;
        } else {
          livePersonalIndex = next === liveIndex ? null : next;
        }
        render();
      }
    });

    var becomeAdmin = app.querySelector('[data-action="become-admin"]');
    if (becomeAdmin) becomeAdmin.addEventListener('click', function () {
      askAdminPin(function () {
        liveRole = 'admin';
        livePersonalIndex = null;
        render();
      });
    });
    var lockAdmin = app.querySelector('[data-action="lock-admin"]');
    if (lockAdmin) lockAdmin.addEventListener('click', function () {
      store.auth.lockAdmin();
      liveRole = 'member';
      render();
    });
    var emergency = app.querySelector('[data-action="emergency"]');
    if (emergency) emergency.addEventListener('click', function () {
      openEmergencyForm(project, shownIndex);
    });
    var returnLive = app.querySelector('[data-action="return-live"]');
    if (returnLive) returnLive.addEventListener('click', function () {
      livePersonalIndex = null;
      route.pageIndex = 0;
      resetZoom();
      render();
    });
  }

  function openEmergencyForm(project) {
    var pages = [];
    openModal(
      '<h2>돌발 악보 추가</h2>' +
      '<label class="upload-box">악보 이미지 선택<input type="file" id="emergency-file" accept="image/*" multiple></label>' +
      '<div class="thumb-row" id="emergency-thumbs"></div>' +
      '<div class="actions"><button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn" id="emergency-save" disabled>저장하고 이동</button></div>'
    );
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    document.getElementById('emergency-file').addEventListener('change', function (event) {
      readFiles(event.target.files).then(function (result) {
        pages = result;
        document.getElementById('emergency-thumbs').innerHTML = pages.map(function (page) {
          return '<img src="' + page + '" alt="">';
        }).join('');
        document.getElementById('emergency-save').disabled = !pages.length;
      });
    });
    document.getElementById('emergency-save').addEventListener('click', function () {
      if (!pages.length) return;
      var song = {
        id: uid(), title: '', key: '', bpm: '', form: '', notes: '',
        videos: [], pages: pages, emergency: true
      };
      project.songs.splice(songIndex + 1, 0, song);
      songIndex += 1;
      pageIndex = 0;
      followingLive = true;
      persist();
      closeModal();
      store.live.set(project.id, songIndex);
      render();
      toast('돌발 악보로 이동했어요.');
    });
  }

  function askAdminPin(onSuccess) {
    if (store.auth.isAdmin()) { onSuccess(); return; }
    openModal(
      '<h2>관리자 PIN</h2>' +
      '<p class="muted small">편집과 실황 제어는 관리자만 할 수 있어요.' +
      (store.isRemote ? '' : ' (프로토타입 샘플 PIN: 0000)') + '</p>' +
      '<input id="pin-input" class="code-input" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN">' +
      '<div class="error" id="pin-error"></div>' +
      '<div class="actions"><button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn" data-confirm>확인</button></div>'
    );
    var input = document.getElementById('pin-input');
    function submit() {
      Promise.resolve(store.auth.checkAdminPin(input.value)).then(function (ok) {
        if (ok) {
          closeModal();
          onSuccess();
        } else {
          document.getElementById('pin-error').textContent = 'PIN이 맞지 않아요.';
          input.select();
        }
      }).catch(function (err) {
        document.getElementById('pin-error').textContent =
          (err && err.message) || 'PIN을 확인하지 못했어요.';
        input.select();
      });
    }
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    modalRoot.querySelector('[data-confirm]').addEventListener('click', submit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  /* ---------- 이미지 업로드 ---------- */

  function readImageFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = reject;
      reader.onload = function () {
        var img = new Image();
        img.onerror = reject;
        img.onload = function () {
          var maxWidth = 1400;
          var scale = Math.min(1, maxWidth / img.naturalWidth);
          if (scale === 1 && file.size < 700 * 1024) { resolve(reader.result); return; }
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(img.naturalWidth * scale);
          canvas.height = Math.round(img.naturalHeight * scale);
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* ---------- 상단 바 ---------- */

  function topbar(active) {
    var project = currentProject();
    if (active === 'projects' || !project) {
      return '<header class="topbar"><div class="toprow">' +
        '<div class="brand">찬양팀 콘티</div>' +
        (store.auth.isAdmin() ? '' : '<button class="icon-btn" data-action="become-admin-top">관리자</button>') +
        '<button class="icon-btn" data-action="leave" title="입장 해제">입장 해제</button></div></header>';
    }
    var label = formatDateLabel(project);
    var tabs = [['share', '콘티'], ['live', '라이브']];
    if (store.auth.isAdmin()) tabs.push(['edit', '편집']);
    return '<header class="topbar"><div class="toprow">' +
      '<button class="icon-btn back-btn" data-action="tab" data-tab="projects" aria-label="프로젝트 목록으로">‹</button>' +
      '<div class="project-title">' + esc(label.date) +
        (label.name ? '-' + esc(label.name) : '') + '</div>' +
      '<nav class="tabs">' + tabs.map(function (tab) {
        return '<button class="tab' + (active === tab[0] ? ' active' : '') +
          (tab[0] === 'live' ? ' live-tab' : '') + '" data-action="tab" data-tab="' + tab[0] + '">' +
          tab[1] + '</button>';
      }).join('') + '</nav>' +
      (store.auth.isAdmin() ? '' : '<button class="icon-btn" data-action="become-admin-top">관리자</button>') +
      '</div></header>';
  }

  function bindTopbar() {
    app.querySelectorAll('[data-action="tab"]').forEach(function (button) {
      button.addEventListener('click', function () {
        var tab = button.dataset.tab;
        if (tab === 'projects') { go('projects'); return; }
        var project = currentProject();
        if (!project) { toast('먼저 프로젝트를 만들어주세요.'); return; }
        if (tab === 'edit') {
          askAdminPin(function () { go('edit', project.id); });
          return;
        }
        if (tab === 'live') {
          liveRole = store.auth.isAdmin() ? liveRole : 'member';
          livePersonalIndex = null;
          go('live', project.id, clampSongIndex(project, data.live.songIndex || 0));
          return;
        }
        go('share', project.id, clampSongIndex(project, route.songIndex));
      });
    });
    var becomeAdmin = app.querySelector('[data-action="become-admin-top"]');
    if (becomeAdmin) becomeAdmin.addEventListener('click', function () {
      askAdminPin(function () { render(); });
    });
    var leave = app.querySelector('[data-action="leave"]');
    if (leave) leave.addEventListener('click', function () {
      store.auth.leave();
      liveRole = 'member';
      route = { name: 'projects', projectId: null, songIndex: 0, pageIndex: 0 };
      render();
    });
  }

  /* ---------- 입장 화면 ---------- */

  function renderGate() {
    releaseWakeLock();
    app.innerHTML =
      '<main class="gate"><section class="gate-card card">' +
      '<h1>찬양팀 콘티</h1>' +
      '<p class="muted">팀 코드를 입력하면 입장해요.<br>한 번 입력하면 이 기기가 기억합니다.</p>' +
      '<input id="team-code" class="code-input" type="password" inputmode="numeric" autocomplete="off" placeholder="팀 코드">' +
      '<div class="error" id="gate-error"></div>' +
      '<button class="btn" id="gate-enter" style="width:100%">입장</button>' +
      (store.isRemote ? '' : '<p class="muted small">프로토타입용 샘플 코드: 1234</p>') +
      '</section></main>';
    var input = document.getElementById('team-code');
    input.focus();
    function submit() {
      var button = document.getElementById('gate-enter');
      button.disabled = true;
      button.textContent = '확인 중…';
      Promise.resolve(store.auth.checkTeamCode(input.value)).then(function (ok) {
        if (ok) {
          render();
        } else {
          button.disabled = false;
          button.textContent = '입장';
          document.getElementById('gate-error').textContent = '팀 코드가 맞지 않아요.';
          input.select();
        }
      }).catch(function (err) {
        button.disabled = false;
        button.textContent = '입장';
        document.getElementById('gate-error').textContent =
          (err && err.message) || '팀 코드를 확인하지 못했어요.';
        input.select();
      });
    }
    document.getElementById('gate-enter').addEventListener('click', submit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  /* ---------- 프로젝트 리스트 ---------- */

  function renderProjects() {
    releaseWakeLock();
    var items = sortedProjects().map(function (project) {
      var label = formatDateLabel(project);
      return '<div class="project-item card" role="button" tabindex="0" data-open-project="' + project.id + '">' +
        '<div class="project-main"><span class="project-date">' + esc(label.date) + '</span>' +
        (label.name ? '<span class="project-name">-' + esc(label.name) + '</span>' : '') +
        '<div class="project-meta">' + project.songs.length + '곡</div></div>' +
        (store.auth.isAdmin()
          ? '<button class="btn secondary small edit-mini" data-edit-project="' + project.id + '">수정</button>'
          : '') + '</div>';
    }).join('');

    app.innerHTML = topbar('projects') +
      '<main class="page"><div class="list-head"><h1>예배 프로젝트</h1><div class="spacer"></div>' +
      (store.auth.isAdmin() ? '<button class="btn" id="new-project">+ 새 프로젝트</button>' : '') + '</div>' +
      '<div class="project-list">' + (items || '<p class="muted">아직 프로젝트가 없어요.</p>') + '</div></main>';
    bindTopbar();

    app.querySelectorAll('[data-open-project]').forEach(function (item) {
      function open() { go('share', item.dataset.openProject, 0); }
      item.addEventListener('click', function (event) {
        if (event.target.closest('[data-edit-project]')) return;
        open();
      });
      item.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') open();
      });
    });
    app.querySelectorAll('[data-edit-project]').forEach(function (button) {
      button.addEventListener('click', function () {
        askAdminPin(function () { openProjectForm(projectById(button.dataset.editProject)); });
      });
    });
    var newProject = document.getElementById('new-project');
    if (newProject) newProject.addEventListener('click', function () {
      askAdminPin(function () { openProjectForm(null); });
    });
  }

  function openProjectForm(project) {
    var today = new Date();
    var iso = today.getFullYear() + '-' +
      String(today.getMonth() + 1).padStart(2, '0') + '-' +
      String(today.getDate()).padStart(2, '0');
    openModal(
      '<h2>' + (project ? '프로젝트 수정' : '새 프로젝트') + '</h2>' +
      '<div class="editor-grid">' +
      '<label class="field">예배 날짜<input id="project-date" type="date" value="' +
        esc(project ? project.date : iso) + '"></label>' +
      '<label class="field">예배 이름<input id="project-title" type="text" placeholder="예: 2부, 송구영신" value="' +
        esc(project ? project.title : '') + '"></label></div>' +
      '<div class="actions">' +
      (project ? '<button class="btn danger" data-delete>삭제</button><div class="spacer"></div>' : '') +
      '<button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn" data-save>저장</button></div>'
    );
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    modalRoot.querySelector('[data-save]').addEventListener('click', function () {
      var date = document.getElementById('project-date').value;
      var title = document.getElementById('project-title').value.trim();
      if (!date) { toast('날짜를 선택해주세요.'); return; }
      if (project) {
        project.date = date;
        project.title = title;
      } else {
        data.projects.push({ id: store.uid(), date: date, title: title, songs: [] });
      }
      persist();
      closeModal();
      render();
    });
    var deleteButton = modalRoot.querySelector('[data-delete]');
    if (deleteButton) deleteButton.addEventListener('click', function () {
      askConfirm('이 프로젝트와 곡을 모두 삭제할까요?', function () {
        data.projects = data.projects.filter(function (p) { return p.id !== project.id; });
        persist();
        if (store.deleteProject) store.deleteProject(project.id);
        go('projects');
      });
    });
  }

  /* ---------- 악보 뷰 (공유/실황 공통) ---------- */

  function sheetViewHtml(project, songIndex, options) {
    var song = project.songs[songIndex];
    var pageCount = song ? song.pages.length : 0;
    var pageIndex = Math.max(0, Math.min(route.pageIndex, Math.max(0, pageCount - 1)));
    route.pageIndex = pageIndex;

    var sheet = song && pageCount
      ? '<img class="sheet-img" id="sheet-img" alt="' + esc(song.title || '악보') + '" src="' + song.pages[pageIndex] + '">'
      : '<div class="sheet-empty">악보가 아직 없어요.<br>편집 페이지에서 악보 이미지를 올려주세요.</div>';

    var overlay = '';
    if (options.live) {
      overlay = '<div class="live-overlay"><span class="live-badge">LIVE</span>' +
        (liveRole === 'admin'
          ? '<span class="chip admin">관리자</span><div class="spacer"></div>' +
            '<button class="chip" data-action="emergency">+ 돌발 악보</button>' +
            '<button class="chip" data-action="lock-admin">잠금</button>'
          : '<span class="chip">팀원</span><div class="spacer"></div>' +
            '<button class="chip" data-action="become-admin">관리자 전환</button>') +
        '</div>';
    }

    var videos = '';
    if (!options.live && song && song.videos.length) {
      videos = '<div class="video-links">' + song.videos.map(function (url, i) {
        return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">참조영상 ' + (i + 1) + '</a>';
      }).join('') + '</div>';
    }

    return '<div class="song-head">' +
      (options.live ? '' : '') +
      '<span class="song-title">' + (song ? (songIndex + 1) + '. ' : '') +
      esc(song ? (song.title || '돌발 악보') : '곡 없음') + '</span>' +
      '<span class="song-meta">' + (song
        ? song.key ? 'Key ' + song.key : ''
        : '') + '</span></div>' +
      (store.isOffline() ? '<div class="offline-banner">연결 끊김 · 마지막 악보 표시 중</div>' : '') +
      '<div class="sheet-wrap">' + overlay +
      '<div class="sheet-viewport" id="sheet-viewport">' + sheet +
      (zoom.scale > 1 ? '<span class="zoom-indicator">' + zoom.scale.toFixed(1) + '×</span>' : '') +
      (pageCount > 1
        ? '<div class="page-controls"><button data-action="page-prev" aria-label="이전 페이지">‹</button>' +
          '<span class="small">' + (pageIndex + 1) + ' / ' + pageCount + '</span>' +
          '<button data-action="page-next" aria-label="다음 페이지">›</button></div>'
        : '') +
      '</div></div>' +
      '<section class="song-info">' +
      (song && (song.bpm || song.key) ? '<div class="form">BPM : ' + esc(song.bpm || '-') +
        (song.key ? ' &nbsp;·&nbsp; Key : ' + esc(song.key) : '') + '</div>' : '') +
      (song && song.form ? '<div class="form">송폼 : ' + esc(song.form) + '</div>' : '') +
      (song && song.notes ? '<div class="notes">' + esc(song.notes) + '</div>' : '') +
      videos + '</section>' +
      (options.live && liveRole === 'member' && livePersonalIndex !== null
        ? '<div style="padding:8px 16px"><button class="btn secondary" data-action="return-live" style="width:100%">현재 곡으로 돌아가기</button></div>'
        : '') +
      '<nav class="song-nav">' +
      '<button class="btn secondary nav-arrow" data-action="song-prev" ' + (songIndex <= 0 ? 'disabled' : '') + ' aria-label="이전 곡">‹</button>' +
      '<span class="position">' + (project.songs.length ? (songIndex + 1) + ' / ' + project.songs.length : '0 / 0') + '</span>' +
      '<button class="btn secondary nav-arrow" data-action="song-next" ' +
        (songIndex >= project.songs.length - 1 ? 'disabled' : '') + ' aria-label="다음 곡">›</button></nav>';
  }

  function applyZoom() {
    var img = document.getElementById('sheet-img');
    if (img) {
      img.style.transform = 'translate(' + zoom.x + 'px,' + zoom.y + 'px) scale(' + zoom.scale + ')';
    }
  }

  function bindSheetGestures(onSwipeSong, canPrev, canNext) {
    var viewport = document.getElementById('sheet-viewport');
    if (!viewport) return;
    var pointers = new Map();
    var startDistance = 0;
    var startScale = 1;
    var lastTap = 0;
    var dragStart = null;
    var swipeStart = null;

    function sheetImg() { return document.getElementById('sheet-img'); }

    viewport.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'touch') return;
      viewport.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        var pts = Array.from(pointers.values());
        startDistance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        startScale = zoom.scale;
        swipeStart = null;
        var img = sheetImg();
        if (img) { img.style.transition = ''; img.style.transform = ''; }
      } else if (pointers.size === 1) {
        dragStart = { x: event.clientX, y: event.clientY, zoomX: zoom.x, zoomY: zoom.y };
        swipeStart = { x: event.clientX, y: event.clientY, time: Date.now() };
        var now = Date.now();
        if (now - lastTap < 320) {
          zoom = zoom.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: 2.5, x: 0, y: 0 };
          applyZoom();
          renderZoomIndicator();
        }
        lastTap = now;
      }
    });

    viewport.addEventListener('pointermove', function (event) {
      if (event.pointerType === 'touch') return;
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2 && startDistance > 0) {
        var pts = Array.from(pointers.values());
        var distance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        zoom.scale = Math.max(1, Math.min(4, startScale * distance / startDistance));
        if (zoom.scale === 1) { zoom.x = 0; zoom.y = 0; }
        applyZoom();
      } else if (pointers.size === 1 && dragStart && zoom.scale > 1) {
        zoom.x = dragStart.zoomX + event.clientX - dragStart.x;
        zoom.y = dragStart.zoomY + event.clientY - dragStart.y;
        applyZoom();
      } else if (pointers.size === 1 && swipeStart && zoom.scale === 1) {
        var dx = event.clientX - swipeStart.x;
        var dy = event.clientY - swipeStart.y;
        if (Math.abs(dx) > Math.abs(dy)) {
          var img = sheetImg();
          if (img) {
            var resisted = (dx < 0 && !canNext) || (dx > 0 && !canPrev) ? dx * 0.35 : dx;
            img.style.transition = 'none';
            img.style.transform = 'translateX(' + resisted + 'px)';
          }
        }
      }
    });

    function endPointer(event) {
      if (event.pointerType === 'touch') return;
      var wasSingle = pointers.size === 1;
      pointers.delete(event.pointerId);
      if (wasSingle && zoom.scale === 1 && swipeStart) {
        var dx = event.clientX - swipeStart.x;
        var dy = event.clientY - swipeStart.y;
        var elapsed = Math.max(1, Date.now() - swipeStart.time);
        var velocity = Math.abs(dx) / elapsed;
        var threshold = Math.min(viewport.clientWidth * 0.25, 110);
        var direction = dx < 0 ? 1 : -1;
        var canMove = direction > 0 ? canNext : canPrev;
        var img = sheetImg();
        if (canMove && Math.abs(dx) > Math.abs(dy) &&
            (Math.abs(dx) >= threshold || (Math.abs(dx) >= 40 && velocity >= 0.5))) {
          if (img) {
            img.style.transition = 'transform .18s ease-out';
            img.style.transform = 'translateX(' + (direction > 0 ? -viewport.clientWidth : viewport.clientWidth) + 'px)';
            setTimeout(function () { onSwipeSong(direction); }, 180);
          } else {
            onSwipeSong(direction);
          }
        } else if (img) {
          img.style.transition = 'transform .2s ease-out';
          img.style.transform = '';
        }
      }
      if (pointers.size === 0) { dragStart = null; swipeStart = null; renderZoomIndicator(); }
    }
    viewport.addEventListener('pointerup', endPointer);
    viewport.addEventListener('pointercancel', endPointer);

    /* 터치 전용 처리: 일부 태블릿 브라우저에서 pointer 이벤트가
       중간에 취소되는 경우가 있어 touch 이벤트로 직접 받는다. */
    var touchSwipe = null;
    var touchPinch = null;
    var touchDrag = null;
    viewport.addEventListener('touchstart', function (event) {
      if (event.touches.length === 2) {
        var a = event.touches[0], b = event.touches[1];
        touchPinch = {
          distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
          scale: zoom.scale
        };
        touchSwipe = null;
        var img = sheetImg();
        if (img) { img.style.transition = ''; img.style.transform = ''; }
      } else if (event.touches.length === 1) {
        var t = event.touches[0];
        touchSwipe = { x: t.clientX, y: t.clientY, time: Date.now() };
        touchDrag = { x: t.clientX, y: t.clientY, zoomX: zoom.x, zoomY: zoom.y };
        var now = Date.now();
        if (now - lastTap < 320) {
          zoom = zoom.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: 2.5, x: 0, y: 0 };
          applyZoom();
          renderZoomIndicator();
        }
        lastTap = now;
      }
    }, { passive: true });

    viewport.addEventListener('touchmove', function (event) {
      event.preventDefault();
      if (event.touches.length === 2 && touchPinch) {
        var a = event.touches[0], b = event.touches[1];
        var distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        zoom.scale = Math.max(1, Math.min(4, touchPinch.scale * distance / touchPinch.distance));
        if (zoom.scale === 1) { zoom.x = 0; zoom.y = 0; }
        applyZoom();
      } else if (event.touches.length === 1 && touchSwipe) {
        var t = event.touches[0];
        if (zoom.scale > 1 && touchDrag) {
          zoom.x = touchDrag.zoomX + t.clientX - touchDrag.x;
          zoom.y = touchDrag.zoomY + t.clientY - touchDrag.y;
          applyZoom();
        } else {
          var dx = t.clientX - touchSwipe.x;
          var dy = t.clientY - touchSwipe.y;
          if (Math.abs(dx) > Math.abs(dy)) {
            var img = sheetImg();
            if (img) {
              var resisted = (dx < 0 && !canNext) || (dx > 0 && !canPrev) ? dx * 0.35 : dx;
              img.style.transition = 'none';
              img.style.transform = 'translateX(' + resisted + 'px)';
            }
          }
        }
      }
    }, { passive: false });

    function endTouch(event) {
      if (touchSwipe && zoom.scale === 1 && event.changedTouches.length) {
        var t = event.changedTouches[0];
        var dx = t.clientX - touchSwipe.x;
        var dy = t.clientY - touchSwipe.y;
        var elapsed = Math.max(1, Date.now() - touchSwipe.time);
        var velocity = Math.abs(dx) / elapsed;
        var threshold = Math.min(viewport.clientWidth * 0.25, 110);
        var direction = dx < 0 ? 1 : -1;
        var canMove = direction > 0 ? canNext : canPrev;
        var img = sheetImg();
        if (canMove && Math.abs(dx) > Math.abs(dy) &&
            (Math.abs(dx) >= threshold || (Math.abs(dx) >= 40 && velocity >= 0.5))) {
          if (img) {
            img.style.transition = 'transform .18s ease-out';
            img.style.transform = 'translateX(' + (direction > 0 ? -viewport.clientWidth : viewport.clientWidth) + 'px)';
            setTimeout(function () { onSwipeSong(direction); }, 180);
          } else {
            onSwipeSong(direction);
          }
        } else if (img) {
          img.style.transition = 'transform .2s ease-out';
          img.style.transform = '';
        }
      }
      touchSwipe = null;
      touchPinch = null;
      touchDrag = null;
      renderZoomIndicator();
    }
    viewport.addEventListener('touchend', endTouch);
    viewport.addEventListener('touchcancel', endTouch);
    applyZoom();
  }

  function renderZoomIndicator() {
    var viewport = document.getElementById('sheet-viewport');
    if (!viewport) return;
    var old = viewport.querySelector('.zoom-indicator');
    if (old) old.remove();
    if (zoom.scale > 1) {
      var el = document.createElement('span');
      el.className = 'zoom-indicator';
      el.textContent = zoom.scale.toFixed(1) + '×';
      viewport.appendChild(el);
    }
  }

  function bindSheetView(project, songIndex, options) {
    function moveSong(delta) {
      var next = clampSongIndex(project, songIndex + delta);
      options.onSongChange(next);
    }
    function movePage(delta) {
      var song = project.songs[songIndex];
      if (!song) return;
      var next = route.pageIndex + delta;
      if (next < 0 || next >= song.pages.length) return;
      route.pageIndex = next;
      resetZoom();
      render();
    }
    var prev = app.querySelector('[data-action="song-prev"]');
    var next = app.querySelector('[data-action="song-next"]');
    if (prev) prev.addEventListener('click', function () { moveSong(-1); });
    if (next) next.addEventListener('click', function () { moveSong(1); });
    var pagePrev = app.querySelector('[data-action="page-prev"]');
    var pageNext = app.querySelector('[data-action="page-next"]');
    if (pagePrev) pagePrev.addEventListener('click', function () { movePage(-1); });
    if (pageNext) pageNext.addEventListener('click', function () { movePage(1); });
    bindSheetGestures(moveSong, songIndex > 0, songIndex < project.songs.length - 1);
  }

  /* ---------- 콘티 공유 뷰 ---------- */

  function renderShare() {
    var project = currentProject();
    if (!project) { go('projects'); return; }
    route.projectId = project.id;
    route.songIndex = clampSongIndex(project, route.songIndex);
    requestWakeLock();
    app.innerHTML = topbar('share') + '<main>' +
      sheetViewHtml(project, route.songIndex, { live: false }) + '</main>';
    bindTopbar();
    bindSheetView(project, route.songIndex, {
      onSongChange: function (next) {
        route.songIndex = next;
        route.pageIndex = 0;
        resetZoom();
        render();
      }
    });
  }

  /* ---------- 예배 실황 뷰 ---------- */

  function renderLive() {
    var project = currentProject();
    if (!project) { go('projects'); return; }
    route.projectId = project.id;
    requestWakeLock();

    var liveIndex = data.live.projectId === project.id
      ? clampSongIndex(project, data.live.songIndex || 0) : 0;
    var shownIndex = liveRole === 'member' && livePersonalIndex !== null
      ? clampSongIndex(project, livePersonalIndex) : liveIndex;
    route.songIndex = shownIndex;

    app.innerHTML = topbar('live') + '<main class="live-mode">' +
      sheetViewHtml(project, shownIndex, { live: true }) + '</main>';
    bindTopbar();
    bindSheetView(project, shownIndex, {
      onSongChange: function (next) {
        route.pageIndex = 0;
        resetZoom();
        if (liveRole === 'admin') {
          data.live = store.live.set(project.id, next);
          livePersonalIndex = null;
        } else {
          livePersonalIndex = next === liveIndex ? null : next;
        }
        render();
      }
    });

    var becomeAdmin = app.querySelector('[data-action="become-admin"]');
    if (becomeAdmin) becomeAdmin.addEventListener('click', function () {
      askAdminPin(function () {
        liveRole = 'admin';
        livePersonalIndex = null;
        render();
      });
    });
    var lockAdmin = app.querySelector('[data-action="lock-admin"]');
    if (lockAdmin) lockAdmin.addEventListener('click', function () {
      store.auth.lockAdmin();
      liveRole = 'member';
      render();
    });
    var emergency = app.querySelector('[data-action="emergency"]');
    if (emergency) emergency.addEventListener('click', function () {
      openEmergencyForm(project, shownIndex);
    });
    var returnLive = app.querySelector('[data-action="return-live"]');
    if (returnLive) returnLive.addEventListener('click', function () {
      livePersonalIndex = null;
      route.pageIndex = 0;
      resetZoom();
      render();
    });
  }

  function openEmergencyForm(project, currentIndex) {
    openModal(
      '<h2>돌발 악보 추가</h2>' +
      '<p class="muted small">악보 이미지만 필수예요. 현재 곡 다음에 넣고 바로 그 곡으로 넘어갑니다.</p>' +
      '<div class="editor-grid">' +
      '<label class="field">악보 이미지 (필수)<input id="emergency-file" type="file" accept="image/*"></label>' +
      '<label class="field">제목 (선택)<input id="emergency-title" type="text" placeholder="비우면 ‘돌발 악보’"></label>' +
      '<div class="two"><label class="field">키<input id="emergency-key" type="text"></label>' +
      '<label class="field">BPM<input id="emergency-bpm" type="number" min="1"></label></div>' +
      '<label class="field">송폼<input id="emergency-form" type="text"></label>' +
      '<label class="field">노트<textarea id="emergency-notes"></textarea></label></div>' +
      '<div class="error" id="emergency-error"></div>' +
      '<div class="actions"><button class="btn secondary" data-cancel>취소</button>' +
      '<button class="btn" data-save>추가하고 넘어가기</button></div>'
    );
    modalRoot.querySelector('[data-cancel]').addEventListener('click', closeModal);
    modalRoot.querySelector('[data-save]').addEventListener('click', function () {
      var file = document.getElementById('emergency-file').files[0];
      if (!file) {
        document.getElementById('emergency-error').textContent = '악보 이미지를 선택해주세요.';
        return;
      }
      readImageFile(file).then(function (dataUrl) {
        var bpm = document.getElementById('emergency-bpm').value;
        var inserted = {
          id: store.uid(),
          title: document.getElementById('emergency-title').value.trim(),
          key: document.getElementById('emergency-key').value.trim(),
          bpm: bpm ? Number(bpm) : '',
          form: document.getElementById('emergency-form').value.trim(),
          notes: document.getElementById('emergency-notes').value.trim(),
          videos: [], pages: [dataUrl], emergency: true
        };
        var insertAt = project.songs.length ? currentIndex + 1 : 0;
        project.songs.splice(insertAt, 0, inserted);
        persist();
        data.live = store.live.set(project.id, insertAt);
        livePersonalIndex = null;
        route.pageIndex = 0;
        resetZoom();
        closeModal();
        render();
      }).catch(function () {
        document.getElementById('emergency-error').textContent = '이미지를 읽지 못했어요.';
      });
    });
  }

  /* ---------- 편집 페이지 ---------- */

  function renderEdit() {
    releaseWakeLock();
    var project = currentProject();
    if (!project) { go('projects'); return; }
    route.projectId = project.id;
    if (!project.songs.some(function (s) { return s.id === editingSongId; })) {
      editingSongId = null;
    }
    var song = project.songs.find(function (s) { return s.id === editingSongId; }) || null;

    var rows = project.songs.map(function (item, index) {
      return '<div class="song-row card' + (song && item.id === song.id ? ' selected' : '') + '">' +
        '<span class="position">' + (index + 1) + '</span>' +
        '<div class="grow"><div class="name">' + esc(item.title || '돌발 악보') + '</div>' +
        '<div class="muted small">' + esc([item.key, item.bpm ? 'BPM ' + item.bpm : ''].filter(Boolean).join(' · ')) + '</div></div>' +
        '<button class="icon-btn" data-move="-1" data-id="' + item.id + '" aria-label="위로">↑</button>' +
        '<button class="icon-btn" data-move="1" data-id="' + item.id + '" aria-label="아래로">↓</button>' +
        '<button class="btn secondary small" data-select-song="' + item.id + '">편집</button></div>';
    }).join('');

    var form = song ? songFormHtml(song) : '';

    app.innerHTML = topbar('edit') +
      '<main class="page editor-grid">' +
      '<div class="row"><h1 style="margin:0;font-size:22px">콘티 편집</h1><div class="spacer"></div>' +
      '<button class="btn" id="add-song">+ 곡 추가</button></div>' +
      '<div class="song-list">' + rows + '</div>' + form + '</main>';
    bindTopbar();
    bindEditor(project, song);
  }

  function songFormHtml(song) {
    var videos = [0, 1, 2].map(function (i) {
      return '<label class="field">참조영상 링크 ' + (i + 1) +
        '<input data-video="' + i + '" type="url" placeholder="https://youtube.com/..." value="' +
        esc(song.videos[i] || '') + '"></label>';
    }).join('');
    var thumbs = song.pages.map(function (page, i) {
      return '<div class="thumb"><img alt="악보 ' + (i + 1) + '페이지" src="' + page + '">' +
        '<button class="btn danger small" data-remove-page="' + i + '">삭제</button></div>';
    }).join('');

    return '<section class="form-card card"><h2 style="margin:0">곡 정보</h2>' +
      '<label class="field">제목<input id="song-title" type="text" value="' + esc(song.title) + '"></label>' +
      '<div class="two"><label class="field">키<input id="song-key" type="text" value="' + esc(song.key) + '"></label>' +
      '<label class="field">BPM<input id="song-bpm" type="number" min="1" value="' + esc(song.bpm) + '"></label></div>' +
      '<label class="field">송폼<input id="song-form" type="text" value="' + esc(song.form) + '"></label>' +
      '<label class="field">노트<textarea id="song-notes">' + esc(song.notes) + '</textarea></label>' +
      videos +
      '<div><div class="field" style="margin-bottom:8px">악보 페이지</div>' +
      '<div class="thumbs">' + (thumbs || '<span class="muted small">아직 악보가 없어요.</span>') + '</div>' +
      '<label class="field" style="margin-top:12px">악보 이미지 추가' +
      '<input id="song-files" type="file" accept="image/*" multiple></label>' +
      '<p class="muted small">여러 장을 한 번에 고를 수 있어요. 큰 이미지는 자동으로 줄여 저장합니다.</p></div>' +
      '<div class="row"><button class="btn danger" id="delete-song">곡 삭제</button><div class="spacer"></div>' +
      '<button class="btn secondary" id="cancel-song">닫기</button>' +
      '<button class="btn" id="save-song">저장</button></div></section>';
  }

  function readSongForm(song) {
    if (!song || !document.getElementById('song-title')) return;
    song.title = document.getElementById('song-title').value.trim();
    song.key = document.getElementById('song-key').value.trim();
    var bpm = document.getElementById('song-bpm').value;
    song.bpm = bpm ? Number(bpm) : '';
    song.form = document.getElementById('song-form').value.trim();
    song.notes = document.getElementById('song-notes').value.trim();
    song.videos = Array.from(app.querySelectorAll('[data-video]'))
      .map(function (input) { return input.value.trim(); })
      .filter(Boolean).slice(0, 3);
  }

  function bindEditor(project, song) {
    document.getElementById('add-song').addEventListener('click', function () {
      var created = {
        id: store.uid(), title: '새 곡', key: '', bpm: '', form: '', notes: '',
        videos: [], pages: [], emergency: false
      };
      project.songs.push(created);
      editingSongId = created.id;
      persist();
      render();
      var form = app.querySelector('.form-card');
      if (form) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
      var titleInput = document.getElementById('song-title');
      if (titleInput) { titleInput.focus(); titleInput.select(); }
    });

    app.querySelectorAll('[data-select-song]').forEach(function (button) {
      button.addEventListener('click', function () {
        editingSongId = button.dataset.selectSong;
        render();
        var form = app.querySelector('.form-card');
        if (form) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
    app.querySelectorAll('[data-move]').forEach(function (button) {
      button.addEventListener('click', function () {
        var index = project.songs.findIndex(function (s) { return s.id === button.dataset.id; });
        var target = index + Number(button.dataset.move);
        if (index < 0 || target < 0 || target >= project.songs.length) return;
        var moved = project.songs.splice(index, 1)[0];
        project.songs.splice(target, 0, moved);
        persist();
        render();
      });
    });

    if (!song) return;

    app.querySelectorAll('[data-remove-page]').forEach(function (button) {
      button.addEventListener('click', function () {
        readSongForm(song);
        song.pages.splice(Number(button.dataset.removePage), 1);
        persist();
        render();
      });
    });

    document.getElementById('song-files').addEventListener('change', function (event) {
      var files = Array.from(event.target.files || []);
      readSongForm(song);
      Promise.all(files.map(readImageFile)).then(function (images) {
        song.pages = song.pages.concat(images);
        persist();
        render();
        toast('악보 ' + images.length + '장을 추가했어요.');
      }).catch(function () { toast('이미지를 읽지 못했어요.'); });
    });

    document.getElementById('save-song').addEventListener('click', function () {
      readSongForm(song);
      persist();
      editingSongId = null;
      render();
      toast('저장했어요.');
    });

    document.getElementById('cancel-song').addEventListener('click', function () {
      editingSongId = null;
      render();
    });

    document.getElementById('delete-song').addEventListener('click', function () {
      askConfirm('이 곡을 삭제할까요?', function () {
        project.songs = project.songs.filter(function (s) { return s.id !== song.id; });
        editingSongId = null;
        persist();
        if (store.deleteSong) store.deleteSong(song.id);
        render();
        toast('곡을 삭제했어요.');
      });
    });
  }

  /* ---------- 렌더/시작 ---------- */

  function render() {
    data = store.load();
    if (!store.auth.isEntered()) { renderGate(); return; }
    if (route.name === 'share') renderShare();
    else if (route.name === 'edit') renderEdit();
    else if (route.name === 'live') renderLive();
    else renderProjects();
  }

  // Supabase 모드에서 원격 데이터가 도착하면 화면을 갱신한다.
  // 편집 중이거나 모달이 열려 있으면 입력 중인 내용을 지키기 위해 건너뛴다.
  if (store.onData) {
    store.onData(function () {
      // 편집 중에는 data를 서버 캐시로 교체하지 않는다.
      // 교체하면 입력 중인 곡 객체와 data가 분리돼 저장이 반영되지 않는다.
      if (modalRoot.innerHTML || route.name === 'edit') return;
      data = store.load();
      render();
    });
  }

  store.live.subscribe(function (live) {
    data.live = live;
    if (route.name === 'live' && liveRole === 'member' && livePersonalIndex === null) {
      route.pageIndex = 0;
      resetZoom();
      render();
    }
  });

  render();
})();
