/**
 * lan-broadcast.plugin — 局域网投送（客户端采集端）
 *
 * 协议对齐 go-musicfox 的 broadcast（见仓库根目录 lan_broadcast.md）：
 *   GET /events  Server-Sent Events，event: nowplaying + data: <JSON>
 *   GET /cover   当前封面图片
 *   GET /lyric   当前歌曲完整歌词（本框架扩展）
 *
 * 分工：
 *   - 本插件跑在**页面上下文**，负责采集（歌曲/歌词/进度/封面）并 POST 给原生；
 *   - 服务端由原生 DLL 提供（页面 JS 无法监听端口）。
 *
 * 数据来源：
 *   ncm.player.refresh()           → 主动拉取当前歌曲元信息+歌词（新 API）
 *   ncm.player.current()           → song / lyric(lines, index) / cover
 *   ncm.player.getProgress()       → 原生精确进度（playedTime 秒）
 *   ncm.player.control.isPlaying() → 播放状态
 *
 * 注意事项（实测）：
 *   1) 桌宠等子页面也会执行这份插件，且它们的 player 是空的 → 必须只在主窗口启动，
 *      否则空快照会与主窗口交替推送（实测 4/10 帧为空）。
 *   2) 切歌时先推送封面/完整歌词，再发布 nowplaying，避免客户端按新歌去取旧图。
 */
(function () {
  if (window.__LAN_BROADCAST_PLUGIN__) return;
  window.__LAN_BROADCAST_PLUGIN__ = 1;

  /* ★ 只在主窗口启动（桌宠/其他子页面的 player 为空，会推空快照） */
  if (window.ncm && ncm.app && ncm.app.isMainWindow === false) {
    try { ncm.log('info', '[lan-broadcast] 非主窗口，不启动'); } catch (e) {}
    try { delete window.__LAN_BROADCAST_PLUGIN__; } catch (e) { window.__LAN_BROADCAST_PLUGIN__ = undefined; }
    return;
  }

  var CONFIG = {
    port: 8765,           /* 与服务端 broadcast.json 的 port 保持一致 */
    windowBefore: 4,      /* 歌词窗口：当前行之前 */
    windowAfter: 8,       /* 歌词窗口：当前行之后 */
    coverSize: 512,       /* 封面请求分辨率 */
    tickMs: 2000,         /* 周期性刷新（校正漂移） */
    version: 1
  };

  /* 实际端口由原生决定（8765 可能被 go-musicfox 等程序占用，
   * 原生会在 8765..8774 里挑一个空闲的），这里通过既有通道查询。 */
  var BASE = 'http://127.0.0.1:' + CONFIG.port;
  var PORT_READY = false;

  /* ★ 插件脚本可能比宿主的 player API 更早执行（实测就是这样），
   *   所以这里**等待** player 初始化，而不是直接 return。 */
  /* 端口解析要重试：插件可能比原生服务先起来（实测会拿到 0）。 */
  function resolvePort(cb, tries) {
    tries = tries || 0;
    fetch('http://127.0.0.1:38021/bcast-port', { cache: 'no-store' })
      .then(function (r) { return r.text(); })
      .then(function (t) {
        var p = parseInt(String(t).trim(), 10);
        if (p > 0) {
          CONFIG.port = p;
          BASE = 'http://127.0.0.1:' + p;
          PORT_READY = true;
          cb();
          return;
        }
        retry();
      })
      .catch(function () { retry(); });

    function retry() {
      if (tries >= 40) {                 /* 最多等 20 秒，之后用默认端口 */
        PORT_READY = true;
        cb();
        return;
      }
      setTimeout(function () { resolvePort(cb, tries + 1); }, 500);
    }
  }

  function whenPlayerReady(cb, tries) {
    tries = tries || 0;
    if (window.ncm && window.ncm.player) { cb(); return; }
    if (tries > 120) {                        /* 最多等 60 秒 */
      try { ncm.log('warn', '[lan-broadcast] 等待 player API 超时（60s），放弃'); } catch (e) {}
      return;
    }
    setTimeout(function () { whenPlayerReady(cb, tries + 1); }, 500);
  }

  var seq = 0;
  var lastKey = '';
  var lastSongId = '';
  var lastCoverKey = '';
  var lastLyricKey = '';
  var everHadSong = false;       /* 本窗口是否见过真实歌曲（用于过滤子页面的空快照） */
  var stopped = false;
  var syncBusy = false;
  var coverVer = 0;              /* 封面版本，写进 coverUrl?v= 避免缓存旧图 */
  var lyricVer = 0;              /* 歌词版本 */
  var currentFullLines = [];     /* 最近一次 buildSnapshot 拿到的完整歌词 */

  /* ── 歌词：拆出原文与翻译 ───────────────────────────────────────────── */
  function splitLine(raw) {
    var parts = String(raw || '').split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!parts.length) return { text: '', translation: '' };
    return { text: parts[0], translation: parts.slice(1).join(' ') };
  }

  /* ── 构造文档约定的 nowplaying 负载 ─────────────────────────────────── */
  function buildSnapshot() {
    var s = window.ncm.player.current();
    var prog = window.ncm.player.getProgress ? window.ncm.player.getProgress() : null;
    var playing = false;
    try {
      playing = !!(window.ncm.player.control && window.ncm.player.control.isPlaying());
    } catch (e) {}

    var lines = (s.lyric && s.lyric.lines) || [];
    currentFullLines = lines;
    var idx = (s.lyric && typeof s.lyric.index === 'number') ? s.lyric.index : -1;

    /* 播放位置：优先原生进度，其次当前行时间，最后 0 */
    var positionMs = 0;
    if (prog && typeof prog.playedTime === 'number' && (Date.now() - prog.at) < 5000) {
      positionMs = Math.round(prog.playedTime * 1000);
    } else if (idx >= 0 && lines[idx]) {
      positionMs = Math.round(lines[idx].t * 1000);
    }

    var durationMs = (s.audio && s.audio.durationMs) ? s.audio.durationMs : (s.song && s.song.durationMs) || 0;

    /* 歌词窗口：当前行未知时也从开头给一段，避免推空数组 */
    var win = [];
    if (lines.length) {
      var from, to;
      if (idx >= 0) {
        from = Math.max(0, idx - CONFIG.windowBefore);
        to = Math.min(lines.length - 1, idx + CONFIG.windowAfter);
      } else {
        from = 0;
        to = Math.min(lines.length - 1, CONFIG.windowBefore + CONFIG.windowAfter);
      }
      for (var i = from; i <= to; i++) {
        var cur = lines[i];
        var next = lines[i + 1];
        var startMs = Math.round((cur.t || 0) * 1000);
        var endMs = next ? Math.round((next.t || 0) * 1000) : (startMs + 4000);
        /* 载荷已把原文/翻译拆好；只有旧数据才需要按换行再分一次 */
        var text = cur.text || '';
        var translation = cur.translation || '';
        if (!translation && text.indexOf('\n') >= 0) {
          var t = splitLine(text);
          text = t.text;
          translation = t.translation;
        }
        var item = {
          index: i,
          startMs: startMs,
          endMs: endMs,
          text: text,
          translation: translation
        };
        if (cur.words && cur.words.length) {
          item.words = cur.words.map(function (w) {
            var ss = (w.startMs !== undefined) ? w.startMs : Math.round((w.t || 0) * 1000);
            var ee = (w.endMs !== undefined) ? w.endMs
                   : (w.endT !== undefined ? Math.round(w.endT * 1000) : ss);
            return { startMs: ss, endMs: ee, text: w.text || '' };
          });
        }
        win.push(item);
      }
    }

    var state = playing ? 'playing' : (durationMs ? 'paused' : 'stopped');

    return {
      type: 'nowplaying',
      version: CONFIG.version,
      seq: ++seq,
      playing: playing,
      state: state,
      positionMs: positionMs,
      durationMs: durationMs,
      updatedAtMs: Date.now(),
      song: {
        /* 用载荷解析出的可信 ID（与歌名/歌词同源），而不是音频的 preload ID */
        id: (s.song && s.song.id) || (s.audio && s.audio.songId ? parseInt(s.audio.songId, 10) || 0 : 0),
        name: s.song && s.song.name ? s.song.name : '',
        artists: s.song && s.song.artist ? s.song.artist : '',
        album: s.song && s.song.album ? s.song.album : '',
        durationMs: durationMs,
        picUrl: s.cover || '',
        coverUrl: '/cover'
      },
      lyric: win
    };
  }

  function hasSong(snap) {
    return !!(snap && snap.song && ((snap.song.id && snap.song.id > 0) || snap.song.name));
  }

  /* ── 推送快照 ───────────────────────────────────────────────────────── */
  function publish(snap) {
    try {
      snap.song.coverUrl = '/cover?v=' + coverVer;
      snap.lyricUrl = '/lyric?v=' + lyricVer;
      fetch(BASE + '/publish', {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snap)
      }).catch(function () {});
    } catch (e) {}
  }

  /* ── 完整歌词推送（供客户端切歌后主动拉取 /lyric） ─────────────────── */
  function audioMs(v, fallbackSec) {
    if (typeof v === 'number') return Math.round(v);
    return Math.round((fallbackSec || 0) * 1000);
  }

  function pushLyric(lines, songId) {
    return new Promise(function (resolve) {
      try {
        if (!lines || !lines.length) { resolve(false); return; }
        var arr = lines.map(function (l, i) {
          var next = lines[i + 1];
          var startMs = (l.startMs !== undefined) ? l.startMs : Math.round((l.t || 0) * 1000);
          var endMs = (l.endMs !== undefined) ? l.endMs
                    : (next ? ((next.startMs !== undefined) ? next.startMs : Math.round((next.t || 0) * 1000))
                            : startMs + 4000);
          var o = {
            index: i,
            startMs: startMs,
            endMs: endMs,
            text: l.text || '',
            translation: l.translation || ''
          };
          if (l.words && l.words.length) {
            o.words = l.words.map(function (w) {
              var ws = (w.startMs !== undefined) ? w.startMs : Math.round((w.t || 0) * 1000);
              var we = (w.endMs !== undefined) ? w.endMs
                     : (w.endT !== undefined ? Math.round(w.endT * 1000) : ws);
              return { startMs: ws, endMs: we, text: w.text || '' };
            });
          }
          return o;
        });
        var payload = { songId: songId || 0, updatedAtMs: Date.now(), lines: arr };
        fetch(BASE + '/lyric', {
          method: 'POST', mode: 'no-cors',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(function () { resolve(true); }).catch(function () { resolve(false); });
      } catch (e) { resolve(false); }
    });
  }

  /* ── 封面：拉成大图后用 canvas 转 JPEG（避免依赖 scheme/跨域） ───────── */
  function coverUrls(src, size) {
    var n = parseInt(size, 10) || CONFIG.coverSize;
    var list = [];
    /* 新 API：优先 meta 里的封面（切歌后立刻可用），已经过 orpheus://cache 包裹 */
    try {
      if (window.ncm && ncm.player && ncm.player.getCoverURL) {
        var u = ncm.player.getCoverURL(n);
        if (u) list.push(u);
      }
    } catch (e) {}
    /* 兜底：当前快照里的 picUrl（上游 CDN 地址） */
    if (src && src.indexOf('music.126.net') >= 0) {
      var u2 = src.indexOf('orpheus://cache/?') === 0
        ? src
        : ('orpheus://cache/?' + src + (src.indexOf('?') >= 0 ? '&' : '?') + 'param=' + n + 'y' + n);
      if (list.indexOf(u2) < 0) list.push(u2);
    }
    return list;
  }

  function pushCover(src, size) {
    return new Promise(function (resolve) {
      if (!src) { resolve(false); return; }
      var urls = coverUrls(src, size);
      if (!urls.length) { resolve(false); return; }
      var idx = 0;

      function tryNext() {
        if (idx >= urls.length) { resolve(false); return; }
        var url = urls[idx++];
        var img = new Image();
        var done = false;

        img.onload = function () {
          if (done) return;
          try {
            var c = document.createElement('canvas');
            c.width = img.naturalWidth || img.width;
            c.height = img.naturalHeight || img.height;
            /* 太小的图（实测启动瞬间会拿到 40x40 的界面小图）不推送，继续试下一个来源 */
            if (!c.width || !c.height || c.width < 100 || c.height < 100) { tryNext(); return; }
            c.getContext('2d').drawImage(img, 0, 0);
            var b64 = c.toDataURL('image/jpeg', 0.9).split(',')[1];
            var bin = atob(b64);
            var buf = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
            fetch(BASE + '/cover?type=image/jpeg', {
              method: 'POST', mode: 'no-cors', body: buf
            }).then(function () {
              done = true;
              try { ncm.log('info', '[lan-broadcast] 封面已推送 ' + c.width + 'x' + c.height); } catch (e) {}
              resolve(true);
            }).catch(function () {
              done = true;
              try { ncm.log('warn', '[lan-broadcast] 封面 POST 失败'); } catch (e) {}
              resolve(false);
            });
          } catch (e) {
            tryNext();
          }
        };
        img.onerror = function () { if (!done) tryNext(); };
        img.src = url;
      }
      tryNext();
    });
  }

  function lyricKeyOf(lines) {
    if (!lines || !lines.length) return '';
    return lines.length + '|' + (lines[0] ? lines[0].text : '') +
           '|' + (lines[lines.length - 1] ? lines[lines.length - 1].text : '');
  }

  /* 推送：媒体（完整歌词/封面）有变化时先推，然后才发布 nowplaying */
  function doSync(snap) {
    if (syncBusy) return Promise.resolve();

    var lines = currentFullLines || [];
    /* 判重键包含 songId：切歌瞬间可能先拿到歌词但 id 还是 0，
     * id 稍后才解析出来，这时候必须把同一份歌词重新推一次（修正 /lyric 的 songId）。 */
    var lk = lyricKeyOf(lines) + '@' + String(snap.song.id || '');
    var ck = String(snap.song.id) + '|' + (snap.song.picUrl || '');
    var jobs = [];

    if (lines.length && lk !== lastLyricKey) {
      lastLyricKey = lk;
      jobs.push(pushLyric(lines, snap.song.id).then(function (ok) {
        if (ok) lyricVer++;
        return ok;
      }));
    }

    if (ck !== lastCoverKey) {
      lastCoverKey = ck;
      if (snap.song.picUrl) {
        jobs.push(pushCover(snap.song.picUrl, CONFIG.coverSize).then(function (ok) {
          if (ok) coverVer++;
          else lastCoverKey = '';      /* 失败下次 tick 重试 */
          return ok;
        }));
      }
    }

    if (!jobs.length) {
      publish(snap);
      return Promise.resolve();
    }

    syncBusy = true;
    return Promise.all(jobs).then(function () {
      syncBusy = false;
      var fresh;
      try { fresh = buildSnapshot(); } catch (e) { fresh = snap; }
      publish(fresh);
    }, function () {
      syncBusy = false;
      publish(snap);
    });
  }

  /* ── 主循环：切歌主动拉取 + 变化即推 + 定期刷新 ─────────────────────── */
  function tick() {
    if (stopped || syncBusy) return;
    var snap;
    try { snap = buildSnapshot(); } catch (e) { return; }

    var has = hasSong(snap);
    if (!has && !everHadSong) return;      /* 从未见过歌曲（子页面/未播放）不推空快照 */
    if (has) everHadSong = true;

    var sid = String(snap.song.id || '');
    var canRefresh = !!(window.ncm && ncm.player && typeof ncm.player.refresh === 'function');

    /* 切歌（或首次）→ 主动拉取歌词/元信息，再同步媒体，最后发布 */
    if (sid && sid !== lastSongId && canRefresh) {
      lastSongId = sid;
      syncBusy = true;
      var p;
      try { p = ncm.player.refresh(); } catch (e) { p = Promise.resolve(); }
      if (!p || typeof p.then !== 'function') p = Promise.resolve();
      p.catch(function () {}).then(function () {
        var fresh;
        try { fresh = buildSnapshot(); } catch (e) { fresh = snap; }
        syncBusy = false;
        return doSync(fresh);
      }, function () { syncBusy = false; });
      return;
    }
    if (sid) lastSongId = sid;

    /* 周期性/变化推送 */
    var key = snap.song.id + '|' + snap.playing + '|' + (snap.lyric.length ? snap.lyric[0].index : -1);
    lastKey = key;           /* 保留变量，便于后续调试/扩展 */
    doSync(snap).catch(function () {});
  }

  /* 热重载支持：清理定时器与守卫标记 */
  function cleanup() {
    stopped = true;
    try { delete window.__LAN_BROADCAST_PLUGIN__; } catch (e) { window.__LAN_BROADCAST_PLUGIN__ = undefined; }
  }
  try { if (typeof ncm !== "undefined" && ncm.onDispose) ncm.onDispose(cleanup); } catch (e) {}

  resolvePort(function () {
    whenPlayerReady(function () {
      setInterval(tick, CONFIG.tickMs);
      setTimeout(tick, 300);
      try { ncm.log('info', '[lan-broadcast] 已启动，SSE 端点为 ' + BASE + '/events'); } catch (e) {}
    });
  });
})();
