/**
 * 远控会话窗口。
 *
 * 画面：本机后台的 MJPEG（127.0.0.1 随机端口 + token），<img> 直接渲染。
 * 输入：鼠标/键盘 → POST /input；坐标按 object-fit: contain 的实际内容框换算 0..1。
 * 鉴权：token 只在窗口与后台之间使用，不进入日志。
 */
(function (ms, env, plugin, host) {
  "use strict";

  var root = document.getElementById("session");
  if (!root) return;
  var $ = function (id) { return document.getElementById(id); };

  function freshState() {
    return {
      info: null,
      inputUrl: "",
      streamUrl: "",
      screen: { width: 0, height: 0 },
      display: null,
      displays: [],
      quality: "original",
      fps: 60,
      cursorOverlay: false,
      qualityBusy: false,
      displayBusy: false,
      keyboardNative: false,
      keyboardWanted: true,
      keyboardBusy: false,
      focused: document.hasFocus(),
      startedAt: 0,
      ended: false,
      loading: true,
      streamStarted: false,
      errorCount: 0,
      retryCount: 0,
      lastMoveAt: 0,
      pendingMove: null,
      moveInFlight: false,
      moveTimer: null,
      loadTimer: null,
      fallback: false,
      fallbackSeq: -1,
      fallbackTimer: null,
      fallbackStartedAt: 0,
      streamAbort: null,
      streamToken: 0,
      painting: false,
      pendingFrame: null,
      frameWidth: 0,
      frameHeight: 0,
      hasFullFrame: false,
      ctx: null,
      objectUrl: "",
      pressed: Object.create(null),
      offs: [],
      toastTimer: null,
      /** 对端能力（1.0.20 及更早没有这个字段，视为全不支持）。 */
      caps: [],
      peerVersion: "",
      clipError: "",
      clipToastAt: 0,
      receiveDir: "",
      /** 本次会话里上一次选定的远端目录，作为选择器的默认值。 */
      lastDir: "",
      /** 选择远端保存位置的弹窗状态：{ paths, path, info } */
      picker: null,
      /** 按下点（取回文件时要知道“拖的是哪一个图标”）：{ nx, ny, x, y } */
      press: null,
      /** 拖拽取回状态：是否已经滑到底部取回区、是否已消费这次松手。 */
      pullZone: false,
      pullConsumed: false,
      pullBusy: false,
      /** 已把远端文件拖出窗口：{ press, at }，等在本机松手后按光标落点取回。 */
      dragOut: null,
    };
  }

  /** 一个标签 = 一台被控设备 + 它自己的一份连接状态。 */
  var tabs = new Map();
  /** 当前标签的状态；切标签时整体替换，所有共用函数自然跟着切换。 */
  var state = freshState();
  var activeId = "";
  /** 想接管键盘的意愿是全局的：切标签后继续对新设备生效。 */
  var keyboardWanted = true;
  /** 剪贴板同步的意愿同样是全局的：切标签后自动对新设备生效。 */
  var clipWanted = true;

  var view = {
    aliveTimer: null,
    pollTimer: null,
    bootInfo: null,
    switching: false,
    /** 后台键盘钩子是否可能还开着（用于失焦时强制释放，不信 UI 的本地标志）。 */
    hookActive: false,
    focusTimer: null,
    keepTimer: null,
    tauriLabel: "",
    /** 文件传输进度行：key = batchId#index。 */
    transfers: new Map(),
    /** 已注册的 Tauri 事件监听，关窗时要 unlisten。 */
    tauriListeners: [],
  };

  try {
    var tauriInternals = window.__TAURI_INTERNALS__ || null;
    view.tauriLabel = tauriInternals && tauriInternals.metadata && tauriInternals.metadata.currentWindow
      ? String(tauriInternals.metadata.currentWindow.label || "")
      : "";
  } catch (e) {
    view.tauriLabel = "";
  }

  /**
   * 原生窗口焦点。DOM 的 blur 在 WebView2 + sandbox iframe 里并不总是触发，
   * 键盘钩子一旦残留就会把整台机器的按键吞到后台会话里；所以直接问 Tauri。
   * 拿不到原生结果时退回 document.hasFocus()。
   */
  function nativeFocused() {
    return new Promise(function (resolve) {
      var internals = null;
      try { internals = window.__TAURI_INTERNALS__ || null; } catch (e) { internals = null; }
      if (!internals || !view.tauriLabel || typeof internals.invoke !== "function") {
        resolve(null);
        return;
      }
      Promise.resolve(internals.invoke("plugin:window|is_focused", { label: view.tauriLabel }))
        // 只认真正的布尔值；返回结构异常时退回 document.hasFocus()，别误判成“已失焦”。
        .then(function (v) { resolve(v === true ? true : v === false ? false : null); })
        .catch(function () { resolve(null); });
    });
  }

  function call(method, params) {
    if (!ms.backend || typeof ms.backend.call !== "function") {
      return Promise.reject(new Error("后台能力不可用"));
    }
    return Promise.resolve(ms.backend.call(method, params || null));
  }

  function supports(cap) {
    return state.caps.indexOf(String(cap)) >= 0;
  }

  /** 对端版本提示：知道版本就说版本，不知道（1.0.20 及更早）就说“较旧”。 */
  function peerOldText() {
    var v = state.peerVersion;
    return v
      ? "对方是 v" + v + "，需要两台机器都升级最新版"
      : "对方版本较旧（1.0.20 或更早），需要两台机器都升级最新版";
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (ch) {
      return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;";
    });
  }

  function toast(text, bad) {
    var el = $("s-toast");
    if (!el) return;
    el.hidden = false;
    el.className = "s-toast" + (bad ? " bad" : "");
    el.textContent = String(text || "");
    clearTimeout(view.toastTimer);
    view.toastTimer = setTimeout(function () {
      if (document.body.contains(el)) el.hidden = true;
    }, bad ? 4200 : 2600);
  }

  function setOverlay(title, desc, showActions, spin) {
    $("s-overlay").hidden = false;
    $("s-overlay-title").textContent = title || "";
    $("s-overlay-desc").textContent = desc || "";
    $("s-overlay-actions").hidden = !showActions;
    $("s-spinner").hidden = !spin;
  }

  function hideOverlay() {
    $("s-overlay").hidden = true;
  }

  function setState(text, ok) {
    $("s-state").textContent = text;
    $("s-dot").className = "s-dot " + (ok ? "ok" : "bad");
  }

  /* ======================= 多设备标签 ======================= */

  function tabTitle(tab) {
    var info = tab.state.info || {};
    return info.peerName || info.host || tab.peerName || "远程设备";
  }

  function tabOf(id) {
    return tabs.get(String(id || "")) || null;
  }

  function syncTabs() {
    var wrap = $("s-tabs");
    var strip = $("s-tabs-strip");
    if (!wrap || !strip) return;
    var list = [...tabs.values()];
    // 单会话时隐藏标签栏，保持原来的沉浸式观感。
    wrap.hidden = list.length <= 1;
    var html = "";
    for (var i = 0; i < list.length; i += 1) {
      var tab = list[i];
      var cls = "s-tab";
      if (tab.id === activeId) cls += " on";
      if (tab.state.ended) cls += " ended";
      else if (tab.state.loading) cls += "";
      else cls += " live";
      html += '<div class="' + cls + '" data-tab="' + esc(tab.id) + '" role="tab" title="' + esc(tabTitle(tab)) + '">'
        + '<span class="s-tab-dot"></span>'
        + '<span class="s-tab-name">' + esc(tabTitle(tab)) + "</span>"
        + '<button class="s-tab-close" data-close="' + esc(tab.id) + '" title="断开并关闭这个标签">'
        + '<svg aria-hidden="true"><use href="#s-close"></use></svg></button>'
        + "</div>";
    }
    html += '<button class="s-tab add" id="s-tab-add" title="在主面板选择另一台设备，会自动加到这个窗口">'
      + '<svg aria-hidden="true"><use href="#s-plus"></use></svg></button>';
    strip.innerHTML = html;
    var active = strip.querySelector('.s-tab.on');
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) { /* ignore */ }
    }
  }

  function bindTabStrip() {
    var strip = $("s-tabs-strip");
    if (!strip) return;
    strip.addEventListener("click", function (e) {
      var add = e.target.closest ? e.target.closest("#s-tab-add") : null;
      if (add) {
        toast("请在主面板再连接一台设备，会自动作为新标签加到这里");
        return;
      }
      var closeBtn = e.target.closest ? e.target.closest("[data-close]") : null;
      if (closeBtn) {
        e.stopPropagation();
        void disconnectTab(closeBtn.getAttribute("data-close"), "已断开该设备");
        return;
      }
      var el = e.target.closest ? e.target.closest("[data-tab]") : null;
      if (el) activateTab(el.getAttribute("data-tab"));
    });
  }

  function makeTab(info) {
    var tab = {
      id: String(info.sessionId),
      peerName: info.peerName || "",
      state: freshState(),
    };
    tab.state.info = info;
    tab.state.startedAt = Number(info.startedAt) || Date.now();
    tabs.set(tab.id, tab);
    return tab;
  }

  /** 把某一路会话加进窗口；已存在则只切过去。返回是否新建。 */
  function openTab(info, opts) {
    if (!info || !info.sessionId) return false;
    var id = String(info.sessionId);
    var existed = tabs.has(id);
    if (!existed) makeTab(info);
    syncTabs();
    if (opts && opts.activate === false) return !existed;
    if (activeId !== id) activateTab(id, { fromStart: true });
    else if (!existed) applyInfo(info);
    return !existed;
  }

  function deactivateCurrent() {
    if (!state.info) return;
    closePicker();
    // 后台标签不再保留 MJPEG 连接：暂停渲染，但后台会话本身不动。
    stopFallback();
    stopStream();
    clearTimeout(state.loadTimer);
    clearTimeout(state.moveTimer);
    state.loadTimer = null;
    state.moveTimer = null;
    state.pendingMove = null;
    state.streamStarted = false;
    state.loading = true;
    state.hasFullFrame = false;
    state.painting = false;
    state.pendingFrame = null;
    state.keyboardNative = false;
    state.focused = false;
  }

  function resetCanvas() {
    var canvas = $("s-stream");
    state.ctx = null;
    state.frameWidth = 0;
    state.frameHeight = 0;
    state.hasFullFrame = false;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    $("s-cursor").hidden = true;
  }

  function activateTab(id, opts) {
    var tab = tabOf(id);
    if (!tab || tab.id === activeId) {
      if (tab) syncTabs();
      return;
    }
    var previous = activeId;
    if (previous) {
      void stopKeyboardCapture(true);
      releaseAllKeys();
      deactivateCurrent();
    }
    activeId = tab.id;
    state = tab.state;
    state.keyboardWanted = keyboardWanted;
    state.focused = document.hasFocus();
    resetCanvas();
    hideOverlay();
    $("s-toast").hidden = true;
    $("s-peer").textContent = tabTitle(tab);
    $("s-host").textContent = (state.info.host || "") + (state.info.port ? ":" + state.info.port : "");
    applyInfo(state.info);
    renderKeyboardState();
    renderClipState();
    syncTabs();
    if (state.ended) {
      showEnded(state.endReason || "该设备的会话已结束。", { autoClose: false });
      return;
    }
    state.streamStarted = false;
    state.loading = true;
    setState("正在切换设备", true);
    setOverlay("正在切换到 " + tabTitle(tab), "正在重新接收这台设备的画面…", false, true);
    if (state.info && state.info.streamUrl) {
      loadStream();
    } else {
      void loadInfo(true).then(function () {
        if (activeId !== tab.id || state.ended) return;
        if (!state.streamStarted) loadStream();
      });
    }
    focusStage();
    if (state.focused) void startKeyboardCapture(true);
  }

  /** 关闭一个标签：先断开那一路，再决定是否关窗口。 */
  async function disconnectTab(id, reason) {
    var tab = tabOf(id);
    if (!tab) return;
    var sid = tab.id;
    if (!tab.state.ended) {
      tab.state.ended = true;
      tab.state.endReason = reason || "已断开该设备";
      try {
        await call("remote.disconnect", { sessionId: sid });
      } catch (e) { /* ignore */ }
    }
    closeTab(sid, reason);
  }

  function closeTab(id, reason) {
    var sid = String(id || "");
    var tab = tabOf(sid);
    if (!tab) return;
    if (tab.id === activeId) {
      void stopKeyboardCapture(true);
      releaseAllKeys();
      deactivateCurrent();
    }
    tabs.delete(sid);
    if (!tabs.size) {
      activeId = "";
      showEnded(reason || "所有远控会话都已结束。");
      return;
    }
    if (tab.id === activeId) {
      activeId = "";
      var next = [...tabs.values()][0];
      state = freshState();
      activateTab(next.id, { fromStart: true });
    }
    syncTabs();
  }

  function tabIds() {
    return [...tabs.keys()];
  }

  /** 心跳：告诉后台这个窗口还活着、当前显示哪几路会话，防止窗口崩溃后留下幽灵会话。 */
  function startAlive() {
    clearInterval(view.aliveTimer);
    var beat = function () {
      var ids = tabIds();
      if (!ids.length) return;
      void call("remote.alive", { sessionIds: ids }).catch(function () { /* ignore */ });
    };
    beat();
    view.aliveTimer = setInterval(beat, 4000);
  }

  function displayLabel(d, index) {
    var name = d && d.primary ? "主屏" : "屏幕 " + (index + 1);
    var size = d && d.w && d.h ? " · " + d.w + "×" + d.h : "";
    return name + size;
  }

  function renderDisplays() {
    var select = $("s-display");
    var wrap = $("s-display-wrap");
    if (!select || !wrap) return;
    var list = Array.isArray(state.displays) ? state.displays : [];
    if (!state.display && list.length) state.display = list[0];
    if (list.length <= 1) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    var signature = list.map(function (d, i) {
      return d.id + ":" + displayLabel(d, i);
    }).join("|");
    if (select.getAttribute("data-signature") !== signature) {
      var html = "";
      for (var i = 0; i < list.length; i += 1) {
        html += '<option value="' + esc(list[i].id) + '">' + esc(displayLabel(list[i], i)) + "</option>";
      }
      select.innerHTML = html;
      select.setAttribute("data-signature", signature);
    }
    if (state.display && state.display.id) select.value = state.display.id;
    if (state.displayBusy) select.disabled = true;
  }

  function applyInfo(info) {
    state.info = info;
    state.inputUrl = info.inputUrl || "";
    state.streamUrl = info.streamUrl || "";
    state.screen = info.screen || state.screen;
    if (info.startedAt) state.startedAt = Number(info.startedAt) || state.startedAt;
    if (!state.displayBusy) {
      state.display = info.display || state.display;
      state.displays = Array.isArray(info.displays) && info.displays.length
        ? info.displays
        : state.display
          ? [state.display]
          : [];
      renderDisplays();
    }
    $("s-peer").textContent = info.peerName || info.host || "远程设备";
    $("s-host").textContent = (info.host || "") + (info.port ? ":" + info.port : "");
    $("s-resolution").textContent = (state.screen.width || "—") + " × " + (state.screen.height || "—");
    $("s-session-id").textContent = "SESSION " + (info.sessionId || "");
    var q = info.quality || {};
    state.quality = q.quality || "original";
    state.fps = Number(q.fps) || 60;
    state.cursorOverlay = info.cursorOverlay === true;
    state.clipSync = info.clipboardSync === true;
    // 能力协商：老对端不认识 clip/files/fs/drop，宁可明确提示，也不要静默超时。
    if (Array.isArray(info.caps)) state.caps = info.caps.map(String);
    state.peerVersion = String(info.peerVersion || "");
    if (info.receiveDir) state.receiveDir = String(info.receiveDir);
    if (!supports("clip")) {
      // 只是当前对端不支持，不改变用户“要同步”的意愿：
      // 对方升级/重连后 applyInfo 会自动把它开起来。
      state.clipSync = false;
    }
    if (!state.cursorOverlay) $("s-cursor").hidden = true;
    if ($("s-quality")) $("s-quality").value = state.quality;
    if ($("s-fps")) $("s-fps").value = String(state.fps);
    renderClipState();
    var tab = tabOf(info.sessionId);
    if (tab) {
      tab.peerName = info.peerName || tab.peerName;
      syncTabs();
    }
    // 后台重启/重连后同步状态可能丢：意愿还开着、对端也支持就补开一次。
    if (clipWanted && supports("clip") && !state.clipSync && !state.ended) void syncClipboard(true, true);
  }

  function releaseObjectUrl() {
    if (state.objectUrl) {
      try { URL.revokeObjectURL(state.objectUrl); } catch (e) { /* ignore */ }
      state.objectUrl = "";
    }
  }

  /**
   * 自行读取 MJPEG 流，只保留最新一帧；用 createImageBitmap 在后台线程解码，
   * 再画到 canvas，避免 <img> 每帧重建对象 URL、在主线程解码造成输入/画面抖动。
   *
   * st 是这一帧所属标签的状态：切走后（st !== state）迟到的帧直接丢掉，
   * 不能画到当前标签的画布上。
   */
  function paintFrame(bytes, token, meta, st) {
    st = st || state;
    if (st !== state || st.ended || token !== st.streamToken) return;
    if (st.painting) {
      st.pendingFrame = { bytes: bytes, meta: meta, token: token }; // 覆盖旧帧，只保留最新
      return;
    }
    st.painting = true;
    var blob;
    try {
      blob = new Blob([bytes], { type: "image/jpeg" });
    } catch (e) {
      st.painting = false;
      onStreamError(st);
      return;
    }
    createImageBitmap(blob)
      .then(function (bitmap) {
        if (st !== state || st.ended || token !== st.streamToken) {
          bitmap.close();
          st.painting = false;
          return;
        }
        var canvas = $("s-stream");
        var sw = (meta && meta.screenW) || bitmap.width;
        var sh = (meta && meta.screenH) || bitmap.height;
        if (canvas.width !== sw || canvas.height !== sh) {
          canvas.width = sw;
          canvas.height = sh;
          st.ctx = null;
          st.hasFullFrame = false;
        }
        var frameX = (meta && meta.x) || 0;
        var frameY = (meta && meta.y) || 0;
        var isFull = frameX === 0 && frameY === 0 && bitmap.width === sw && bitmap.height === sh;
        // 中途接入的查看器可能先收到一张局部补丁；没有整帧底图时先等 keyframe，
        // 避免把一小块画面画在黑底上。
        if (!st.hasFullFrame && !isFull) {
          bitmap.close();
          st.painting = false;
          if (st.pendingFrame) {
            var skipped = st.pendingFrame;
            st.pendingFrame = null;
            paintFrame(skipped.bytes, skipped.token, skipped.meta, st);
          }
          return;
        }
        if (isFull) st.hasFullFrame = true;
        if (!st.ctx) {
          st.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
        }
        if (st.ctx) st.ctx.drawImage(bitmap, frameX, frameY);
        st.frameWidth = sw;
        st.frameHeight = sh;
        bitmap.close();
        st.painting = false;
        onFramePainted(st);
        if (st.pendingFrame) {
          var next = st.pendingFrame;
          st.pendingFrame = null;
          paintFrame(next.bytes, next.token, next.meta, st);
        }
      })
      .catch(function () {
        st.painting = false;
        st.pendingFrame = null;
        if (st === state && token === st.streamToken) onStreamError(st);
      });
  }

  function findHeaderEnd(buf) {
    for (var i = 0; i + 3 < buf.length; i++) {
      if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
        return i;
      }
    }
    return -1;
  }

  async function readMultipart(resp, token, st) {
    var reader = resp.body.getReader();
    var decoder = new TextDecoder("utf-8");
    var buf = new Uint8Array(0);
    while (true) {
      var part = await reader.read();
      if (part.done) throw new Error("画面流已结束");
      var chunk = part.value;
      if (!chunk || !chunk.length) continue;
      var merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf, 0);
      merged.set(chunk, buf.length);
      buf = merged;

      while (true) {
        var headerEnd = findHeaderEnd(buf);
        if (headerEnd < 0) break;
        var head = decoder.decode(buf.subarray(0, headerEnd));
        var m = /Content-Length:\s*(\d+)/i.exec(head);
        if (!m) {
          // 丢过边界时跳过这段头，继续找下一帧。
          buf = buf.slice(headerEnd + 4);
          continue;
        }
        var len = Number(m[1]);
        if (!Number.isFinite(len) || len <= 0 || len > 8 * 1024 * 1024) {
          buf = buf.slice(headerEnd + 4);
          continue;
        }
        if (buf.length < headerEnd + 4 + len) break;
        var jpeg = buf.slice(headerEnd + 4, headerEnd + 4 + len);
        buf = buf.slice(headerEnd + 4 + len);
        var xm = /X-LR-X:\s*(\d+)/i.exec(head);
        var ym = /X-LR-Y:\s*(\d+)/i.exec(head);
        var wm = /X-LR-W:\s*(\d+)/i.exec(head);
        var hm = /X-LR-H:\s*(\d+)/i.exec(head);
        paintFrame(jpeg, token, {
          x: xm ? Number(xm[1]) : 0,
          y: ym ? Number(ym[1]) : 0,
          screenW: wm ? Number(wm[1]) : 0,
          screenH: hm ? Number(hm[1]) : 0,
        }, st);
      }
      if (buf.length > 4 * 1024 * 1024) buf = new Uint8Array(0); // 防御畸形流
    }
  }

  function abortStream(st) {
    st = st || state;
    st.streamToken += 1;
    st.painting = false;
    st.pendingFrame = null;
    st.hasFullFrame = false;
    if (st.streamAbort) {
      try { st.streamAbort.abort(); } catch (e) { /* ignore */ }
      st.streamAbort = null;
    }
  }

  function stopStream(st) {
    st = st || state;
    abortStream(st);
    st.streamStarted = false;
  }

  function loadStream(resetErrors) {
    var s = state;
    if (!s.streamUrl) return;
    stopFallback(s);
    stopStream(s);
    s.streamStarted = true;
    s.loading = true;
    if (resetErrors !== false) s.errorCount = 0;
    setOverlay("正在接收远程画面", "加密通道已建立，正在等待对方发送第一帧…", false, true);
    var token = s.streamToken;
    var controller = new AbortController();
    s.streamAbort = controller;
    var url = s.streamUrl + (s.streamUrl.includes("?") ? "&" : "?") + "_=" + Date.now();
    fetch(url, { cache: "no-store", signal: controller.signal })
      .then(function (resp) {
        if (!resp.ok || !resp.body) throw new Error("画面流 HTTP " + resp.status);
        return readMultipart(resp, token, s);
      })
      .catch(function (e) {
        if (s !== state || s.ended || token !== s.streamToken || (e && e.name === "AbortError")) return;
        onStreamError(s);
      });
    clearTimeout(s.loadTimer);
    s.loadTimer = setTimeout(function () {
      if (s !== state || !s.loading || s.ended) return;
      // 首选 MJPEG 失败时，改走宿主 JSON-RPC 取帧；不把画面通道绑死在 WebView 的 HTTP 策略上。
      startFallback("画面加载超时，正在切换兼容画面通道…", s);
    }, 7000);
  }

  function stopFallback(st) {
    st = st || state;
    st.fallback = false;
    st.fallbackSeq = -1;
    clearTimeout(st.fallbackTimer);
    st.fallbackTimer = null;
  }

  function startFallback(reason, st) {
    st = st || state;
    if (st !== state || st.fallback || st.ended) return;
    abortStream(st);
    st.fallback = true;
    st.fallbackStartedAt = Date.now();
    st.fallbackSeq = -1;
    st.loading = true;
    clearTimeout(st.loadTimer);
    setState("兼容画面通道", true);
    setOverlay("正在切换兼容画面通道", reason || "本机回环 HTTP 可能被安全策略拦截，正在通过插件后台取帧…", false, true);
    void pollFallback(st);
  }

  async function pollFallback(st) {
    st = st || state;
    if (st !== state || !st.fallback || st.ended) return;
    try {
      var frame = await call("remote.frame", { seq: st.fallbackSeq, sessionId: st.info && st.info.sessionId });
      if (st !== state) return;
      if (!frame || !frame.ok) {
        if (frame && frame.code === "E_NO_SESSION") {
          showEnded(frame.message || "远控会话已结束。");
          return;
        }
      } else if (frame.jpeg) {
        st.fallbackSeq = frame.seq;
        var raw = atob(frame.jpeg);
        var bytes = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
        paintFrame(bytes, st.streamToken, {
          x: frame.x || 0,
          y: frame.y || 0,
          screenW: frame.width || 0,
          screenH: frame.height || 0,
        }, st);
      }
    } catch (e) {
      /* 继续轮询，超时后由下方统一报错 */
    }
    if (st !== state || !st.fallback || st.ended) return;
    if (Date.now() - st.fallbackStartedAt > 8000) {
      showLoadError("画面加载失败", "MJPEG 与兼容通道都没有取到画面，请检查对方抓屏或安全策略。");
      return;
    }
    st.fallbackTimer = setTimeout(function () { void pollFallback(st); }, 180);
  }

  function showLoadError(title, desc) {
    state.loading = false;
    setState("画面未连接", false);
    setOverlay(title || "画面加载失败", desc || "请检查对方是否仍在远控、网络是否正常。", true, false);
  }

  function onFramePainted(st) {
    st = st || state;
    if (st !== state || st.ended) return;
    if (st.loading) {
      st.loading = false;
      clearTimeout(st.loadTimer);
      setState(st.fallback ? "兼容画面 · 实时" : "端到端加密 · 实时画面", true);
      hideOverlay();
      st.errorCount = 0;
      syncTabs();
      // 首帧出现后把焦点交给画面，键盘可以直接操作对方。
      var stage = $("s-stage");
      stage.focus({ preventScroll: true });
    }
  }

  function onStreamError(st) {
    st = st || state;
    if (st !== state || st.ended || st.loading || st.fallback) return;
    st.errorCount += 1;
    if (st.errorCount <= 2) {
      setTimeout(function () {
        if (st === state && !st.ended) loadStream(false);
      }, 500);
      return;
    }
    startFallback("MJPEG 连接中断，正在切换兼容画面通道…", st);
  }

  function contentBox() {
    var canvas = $("s-stream");
    var rect = canvas.getBoundingClientRect();
    var w = state.frameWidth || canvas.width || state.screen.width || 0;
    var h = state.frameHeight || canvas.height || state.screen.height || 0;
    if (!w || !h || rect.width <= 0 || rect.height <= 0) {
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, ok: false };
    }
    var scale = Math.min(rect.width / w, rect.height / h);
    var cw = w * scale;
    var ch = h * scale;
    return {
      left: rect.left + (rect.width - cw) / 2,
      top: rect.top + (rect.height - ch) / 2,
      width: cw,
      height: ch,
      ok: true,
    };
  }

  function normPoint(e) {
    var box = contentBox();
    if (!box.ok) return null;
    var nx = (e.clientX - box.left) / box.width;
    var ny = (e.clientY - box.top) / box.height;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return null;
    return { nx: Math.max(0, Math.min(1, nx)), ny: Math.max(0, Math.min(1, ny)) };
  }

  function updateCursor(e) {
    var el = $("s-cursor");
    if (!state.cursorOverlay || state.ended) {
      el.hidden = true;
      return;
    }
    var p = normPoint(e);
    if (!p) {
      el.hidden = true;
      return;
    }
    var stage = $("s-stage");
    var rect = stage.getBoundingClientRect();
    el.style.left = (e.clientX - rect.left) + "px";
    el.style.top = (e.clientY - rect.top) + "px";
    el.hidden = false;
  }

  function hideCursor() {
    $("s-cursor").hidden = true;
  }

  function postInput(data, keepalive) {
    if (!state.inputUrl || state.ended) return Promise.resolve(false);
    if (state.fallback && state.info && state.info.sessionId) {
      // MJPEG 回环 HTTP 不可用时，输入也走同一套宿主 RPC，避免只有画面没有键鼠。
      return Promise.resolve(
        call("remote.input", { sessionId: state.info.sessionId, data: data })
      ).then(function () {
        return true;
      }).catch(function () {
        /* 输入失败不阻塞画面；下一次事件会重试 */
        return false;
      });
    }
    try {
      return fetch(state.inputUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        keepalive: Boolean(keepalive),
        cache: "no-store",
      }).then(function (r) {
        return Boolean(r && r.ok);
      }).catch(function () {
        /* 输入失败不阻塞画面；下一次事件会重试 */
        return false;
      });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function focusStage() {
    var stage = $("s-stage");
    if (!stage) return;
    try {
      stage.focus({ preventScroll: true });
    } catch (e) {
      /* ignore */
    }
  }

  function renderKeyboardState() {
    var btn = $("s-keyboard-btn");
    var text = $("s-keyboard-text");
    if (btn) {
      btn.classList.toggle("on", state.keyboardNative);
      btn.title = state.keyboardNative
        ? "按键已直达远程；点击释放键盘到本机"
        : "点击接管键盘：按键只发往远程，不进入本机";
    }
    if (text) text.textContent = state.keyboardNative ? "键盘接管中" : "键盘本地";
  }

  /* ---------- 键盘钩子存活保障 ----------
   * 钩子是全局的：只要后台还开着，它就会在整台机器上吞键。
   * 因此这里做三层保护：
   *   1. 窗口失焦立即停（DOM blur + 原生焦点轮询兜底）；
   *   2. 接管期间每 2s 给后台续租，窗口崩溃/被冻结时后台 6s 后自动释放；
   *   3. 关标签/关窗口/退出时显式停止。
   */
  function syncHookActive(active) {
    view.hookActive = Boolean(active);
    if (active) startKeepalive();
    else stopKeepalive();
  }

  function startKeepalive() {
    if (view.keepTimer) return;
    var beat = function () {
      if (!view.hookActive) return;
      var sid = state.info && state.info.sessionId;
      if (!sid) return;
      void call("remote.keyboardKeepalive", { sessionId: sid }).catch(function () { /* 下一拍重试 */ });
    };
    beat();
    view.keepTimer = setInterval(beat, 2000);
  }

  function stopKeepalive() {
    clearInterval(view.keepTimer);
    view.keepTimer = null;
  }

  async function startKeyboardCapture(force) {
    if (state.ended || state.keyboardBusy || state.keyboardNative) return;
    if (!state.focused) return;
    if (!force && !keyboardWanted) return;
    if (!state.info || !state.info.sessionId) return;
    var target = state;
    var sid = state.info.sessionId;
    state.keyboardBusy = true;
    try {
      var r = await call("remote.keyboardCaptureStart", { sessionId: sid });
      if (!r || !r.ok) throw new Error((r && r.message) || "后台拒绝接管键盘");
      if (target !== state || target.ended || !target.focused) {
        // 启动过程中切了标签/窗口已失焦/已断开：立刻撤销，别把本机键盘扣在后台。
        target.keyboardNative = false;
        await call("remote.keyboardCaptureStop", { sessionId: sid }).catch(function () { /* ignore */ });
        syncHookActive(false);
        renderKeyboardState();
        return;
      }
      target.keyboardNative = true;
      target.keyboardWanted = true;
      keyboardWanted = true;
      syncHookActive(true);
      renderKeyboardState();
      toast("键盘已接管：按键直达远程，不再进入本机");
    } catch (e) {
      target.keyboardNative = false;
      keyboardWanted = false;
      syncHookActive(false);
      renderKeyboardState();
      toast("键盘接管失败，已退回窗口捕获：" + (e && e.message ? e.message : e), true);
    } finally {
      target.keyboardBusy = false;
    }
  }

  async function stopKeyboardCapture(keepWanted) {
    // 不能只看 keyboardNative：UI 标志可能和后台真实钩子状态不同步
    // （比如启动/停止竞态、通知丢失），hookActive 是更保守的判断。
    if (state.keyboardBusy) return;
    if (!state.keyboardNative && !view.hookActive) return;
    var sid = state.info && state.info.sessionId;
    state.keyboardBusy = true;
    try {
      await call("remote.keyboardCaptureStop", { sessionId: sid });
    } catch (e) {
      /* 断开/窗口关闭时后台可能已结束，忽略 */
    } finally {
      state.keyboardNative = false;
      if (!keepWanted) keyboardWanted = false;
      syncHookActive(false);
      renderKeyboardState();
      state.keyboardBusy = false;
    }
  }

  /** 每 250ms 校正一次焦点：DOM blur 不触发时也能尽快把键盘还给本机。 */
  async function checkFocus() {
    if (!tabs.size) return;
    var focused = await nativeFocused();
    if (focused === null) focused = document.hasFocus();
    if (document.hidden) focused = false;
    if (!focused) {
      state.focused = false;
      if (state.keyboardBusy) return; // 启动流程自己会在 finally 前发现失焦
      if (state.keyboardNative || view.hookActive) {
        await stopKeyboardCapture(true);
        releaseAllKeys();
        hideCursor();
      }
      return;
    }
    if (!state.ended && !state.keyboardBusy && !state.keyboardNative && !view.hookActive && keyboardWanted) {
      state.focused = true;
      void startKeyboardCapture(true);
    }
  }

  function startFocusWatch() {
    if (view.focusTimer) return;
    view.focusTimer = setInterval(function () { void checkFocus(); }, 250);
  }

  function onWindowFocus() {
    state.focused = true;
    focusStage();
    if (keyboardWanted) void startKeyboardCapture(true);
  }

  function onWindowBlur() {
    // 鼠标点到本机其他窗口时立即释放钩子，避免把本机键盘继续吞掉。
    state.focused = false;
    hideCursor();
    if (state.dragOut) {
      // 焦点被别的窗口拿走（不是松手，是点了别处）：这次拖拽作废。
      state.dragOut = null;
      void call("remote.dragOutCancel", { sessionId: state.info && state.info.sessionId }).catch(function () { /* ignore */ });
    }
    void stopKeyboardCapture(true);
    releaseAllKeys();
    // 拖拽取回时窗口失焦收不到 mouseup：补一次抬起，别让远端鼠标一直按着。
    if (state.press && !state.ended) {
      var press = state.press;
      state.press = null;
      showPullZone(false);
      postInput({ t: "mouse", action: "up", button: "left", nx: press.nx, ny: press.ny });
    }
  }

  /* ---------- 剪贴板同步 ----------
   * 文本双向同步：本机复制 → 对方剪贴板；对方复制 → 本机剪贴板。
   * 真正的读写都在后台（原生辅助进程），页面只负责开关、状态与提示，
   * 因此 WebView 里 sandbox iframe 拿不到 navigator.clipboard 也能用。
   */
  function renderClipState() {
    var btn = $("s-clip-btn");
    var text = $("s-clip-text");
    var on = state.clipSync === true;
    if (btn) {
      var old = Boolean(state.info) && !supports("clip");
      btn.classList.toggle("on", on);
      btn.classList.toggle("old", old);
      // 不禁用：点一下会弹出“对方版本较旧”的明确提示，比一个点不动的灰按钮好。
      btn.title = old
        ? "剪贴板同步不可用：" + peerOldText()
        : on
          ? "剪贴板同步已开启：两边复制的文本和图片互通；点击关闭"
          : "点击开启剪贴板同步：复制的文本和图片会送去对方";
    }
    if (text) {
      text.textContent = on
        ? "剪贴板已同步"
        : old
          ? "剪贴板·需升级对端"
          : state.clipError
            ? "剪贴板·未连上"
            : "剪贴板";
    }
  }

  function syncClipboard(on, quiet) {
    var sid = state.info && state.info.sessionId;
    if (!sid || state.ended) return Promise.resolve(false);
    clipWanted = Boolean(on);
    // 手动开启时把当前剪贴板立刻推过去，用户马上能看到“生效了”；启动补开不推，避免翻旧内容。
    return call("remote.clipboardSync", { sessionId: sid, on: Boolean(on), force: Boolean(on) && !quiet })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.message) || "后台拒绝了剪贴板同步");
        state.clipSync = Boolean(r.on);
        renderClipState();
        if (!quiet) toast(state.clipSync ? "剪贴板已同步：复制的内容会送到对方" : "已关闭剪贴板同步");
        return true;
      })
      .catch(function (e) {
        // 失败不丢掉“想开”的意愿：对端升级或重连后 applyInfo 会自动再试一次。
        // 但启动时的静默重试不能把原因吞掉，否则看起来就是“默认没开”。
        state.clipSync = false;
        state.clipError = e && e.message ? e.message : String(e || "未知原因");
        renderClipState();
        var now = Date.now();
        if (!quiet || !state.clipToastAt || now - state.clipToastAt > 60000) {
          state.clipToastAt = now;
          toast("剪贴板同步没开起来：" + state.clipError, true);
        }
        return false;
      });
  }

  /* ---------- 拖拽发送文件 ---------- */

  /**
   * 拖拽期间只在底栏换一句提示，不再铺全屏遮罩：拖进远控窗口的手感要和
   * 在本机资源管理器里拖一样——画面不被挡住，远端光标跟着手指走，
   * 松手就落在光标下的文件夹里。
   */
  var FOOT_HINT = "点击画面后可直接操作对方桌面 · Esc 退出全屏";
  function setDragHint(on) {
    var el = $("s-foot-hint");
    if (!el) return;
    el.textContent = on ? "松手即发送：落在文件夹上就存进该文件夹，否则存默认接收目录" : FOOT_HINT;
  }

  function sendFilesTo(paths, dir) {
    var sid = activeId || (state.info && state.info.sessionId);
    if (!sid) {
      toast("当前没有可用的远控会话", true);
      return;
    }
    var list = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean);
    if (!list.length) return;
    if (!supports("files")) {
      toast("对方收不到文件：" + peerOldText(), true);
      return;
    }
    var target = String(dir || "").trim();
    // 老对端只认自己的接收目录，别让界面承诺一个它做不到的位置。
    if (!supports("fs")) target = "";
    if (target) state.lastDir = target;
    call("remote.sendFiles", { sessionId: sid, paths: list, dir: target })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.message) || "发送文件失败");
        toast("正在发送 " + r.count + " 个文件到 " + (r.dir || "对方的接收文件夹") + "…");
      })
      .catch(function (e) {
        toast("发送文件失败：" + (e && e.message ? e.message : e), true);
      });
  }

  /* ---------- 远端保存位置选择器 ---------- */

  function baseName(p) {
    var s = String(p || "");
    var i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  function dirOf(p) {
    var s = String(p || "");
    var i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    return i > 0 ? s.slice(0, i) : "";
  }

  function pickerSessionId() {
    return activeId || (state.info && state.info.sessionId) || "";
  }

  function openPicker(paths) {
    var list = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean);
    if (!list.length) return;
    if (!supports("fs")) {
      toast("不能浏览远端目录：" + peerOldText() + "；这次会存到对方的接收文件夹", true);
    }
    state.picker = { paths: list, path: state.lastDir || state.receiveDir || "", info: null };
    $("s-pick").hidden = false;
    // 右下角只有一个浮层：选目录时先把传输面板收起来，避免两块叠在一起。
    if ($("s-transfers")) $("s-transfers").hidden = true;
    $("s-pick-path").value = state.picker.path;
    $("s-pick-hint").textContent = "默认保存到 " + (state.receiveDir || "下载\\局域网远控接收");
    $("s-pick-summary").textContent =
      list.length === 1 ? "1 个文件：" + baseName(list[0]) : list.length + " 个文件";
    $("s-pick-list").innerHTML = '<div class="s-pick-empty">读取远端目录…</div>';
    if (supports("fs")) loadPicker(state.picker.path);
    else renderPicker(null, peerOldText() + "，只能发送到默认接收文件夹");
  }

  function loadPicker(path) {
    var sid = pickerSessionId();
    if (!sid || !state.picker) return;
    $("s-pick-list").innerHTML = '<div class="s-pick-empty">读取远端目录…</div>';
    call("remote.listDir", { sessionId: sid, path: String(path || "") })
      .then(function (r) {
        if (!state.picker) return;
        if (!r || !r.ok) throw new Error((r && r.message) || "无法读取远端目录");
        state.picker.info = r;
        state.picker.path = String(r.path || "");
        $("s-pick-path").value = state.picker.path;
        renderPicker(r);
      })
      .catch(function (e) {
        if (!state.picker) return;
        renderPicker(null, e && e.message ? e.message : "无法读取远端目录");
      });
  }

  function renderPicker(info, err) {
    var chips = $("s-pick-chips");
    var list = $("s-pick-list");
    if (!chips || !list) return;
    var common = (info && Array.isArray(info.common)) ? info.common : [];
    chips.innerHTML = common
      .map(function (c) {
        return '<button class="s-chip" data-path="' + esc(c.path) + '">' + esc(c.name) + "</button>";
      })
      .join("");
    if (!info) {
      list.innerHTML = '<div class="s-pick-empty">' + esc(err || "选择远端保存位置") + "</div>";
      return;
    }
    var rows = [];
    if (info.path) {
      rows.push('<button class="s-pick-row up" data-path="' + esc(info.parent || "") + '">↩ 上一级</button>');
    }
    var roots = Array.isArray(info.roots) ? info.roots : [];
    roots.forEach(function (r) {
      rows.push(
        '<button class="s-pick-row" data-path="' + esc(r.path) + '"><span class="ic">💽</span>' +
        '<span class="nm">' + esc(r.name) + "</span></button>"
      );
    });
    var dirs = Array.isArray(info.dirs) ? info.dirs : [];
    dirs.forEach(function (d) {
      rows.push(
        '<button class="s-pick-row" data-path="' + esc(d.path) + '"><span class="ic">📁</span>' +
        '<span class="nm">' + esc(d.name) + "</span></button>"
      );
    });
    if (!rows.length) rows.push('<div class="s-pick-empty">这个目录里没有子文件夹</div>');
    list.innerHTML = rows.join("");
    list.scrollTop = 0;
  }

  function closePicker() {
    state.picker = null;
    var el = $("s-pick");
    if (el) el.hidden = true;
    renderTransfers();
  }

  function confirmPicker() {
    if (!state.picker) return;
    var input = $("s-pick-path");
    var dir = String((input && input.value) || "").trim();
    if (!dir) {
      toast("请选择或填写远端保存位置", true);
      return;
    }
    var paths = state.picker.paths.slice();
    closePicker();
    sendFilesTo(paths, dir);
  }

  /** 原生的文件选择框（dialog 插件），返回本机真实路径，不经过 WebView 读文件。 */
  function pickFiles() {
    var internals = null;
    try { internals = window.__TAURI_INTERNALS__ || null; } catch (e) { internals = null; }
    if (!internals || typeof internals.invoke !== "function") {
      toast("当前环境打不开文件选择框", true);
      return;
    }
    Promise.resolve(
      internals.invoke("plugin:dialog|open", {
        options: { multiple: true, title: "选择要发送到对方的文件" },
      })
    )
      .then(function (picked) {
        var list = Array.isArray(picked) ? picked : picked ? [picked] : [];
        // 选完文件先确认“存到远端哪儿”，默认是接收文件夹。
        if (list.length) openPicker(list);
      })
      .catch(function (e) {
        toast("打开文件选择框失败：" + (e && e.message ? e.message : e), true);
      });
  }

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return Math.round(n / 1024) + " KB";
    return n + " B";
  }

  function renderTransfers() {
    var box = $("s-transfers");
    if (!box) return;
    // 选目录浮层优先占右下角，进度等它关掉再显示。
    if (state.picker) {
      box.hidden = true;
      return;
    }
    var rows = [...view.transfers.values()];
    if (!rows.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = rows
      .map(function (r) {
        var pct = r.size > 0 ? Math.min(100, Math.round((r.sent / r.size) * 100)) : r.state === "done" ? 100 : 0;
        var label = r.state === "done" ? "完成" : r.state === "failed" ? "失败" : pct + "%";
        var detail = r.state === "failed" ? r.message || "发送失败" : fmtSize(r.sent) + " / " + fmtSize(r.size);
        var cls = r.state === "done" ? "done" : r.state === "failed" ? "failed" : "";
        return (
          '<div class="s-xfer ' + cls + '">' +
          '<div class="t"><span class="n" title="' + esc(r.name) + '">' + esc(r.name) + "</span>" +
          '<span class="p">' + esc(label) + "</span></div>" +
          '<div class="bar"><i style="width:' + pct + '%"></i></div>' +
          '<div class="p" style="margin-top:4px">' + esc(detail) + "</div>" +
          "</div>"
        );
      })
      .join("");
  }

  /**
   * 收尾后的进度卡片自动消失：完成 4 秒、失败 12 秒（失败要留够阅读时间）。
   * 同一个文件如果又开始了新一轮，先撤掉旧表，别把新的进度条提前收走。
   */
  function scheduleHide(row, ms) {
    if (row.hideTimer) clearTimeout(row.hideTimer);
    row.hideTimer = setTimeout(function () {
      row.hideTimer = null;
      if (view.transfers.get(row.key) !== row) return;
      if (row.state === "sending") return;
      view.transfers.delete(row.key);
      renderTransfers();
    }, ms);
  }

  function onFileProgress(p) {
    var key = String(p.batchId || "") + "#" + String(p.index == null ? 0 : p.index);
    var row = view.transfers.get(key) || {
      key: key,
      name: p.name || "文件",
      size: Number(p.size) || 0,
      sent: 0,
      state: "sending",
    };
    if (row.hideTimer) {
      clearTimeout(row.hideTimer);
      row.hideTimer = null;
    }
    if (p.name) row.name = p.name;
    if (p.size) row.size = Number(p.size) || row.size;
    if (typeof p.sent === "number") row.sent = p.sent;
    if (p.state) row.state = p.state;
    if (p.message) row.message = p.message;
    if (p.path) row.path = String(p.path);
    row.at = Date.now();
    view.transfers.set(key, row);
    // 进度条只留最近 12 个，避免长时间会话越堆越多。
    if (view.transfers.size > 12) {
      var oldest = [...view.transfers.values()].sort(function (a, b) { return (a.at || 0) - (b.at || 0); })[0];
      if (oldest) {
        if (oldest.hideTimer) clearTimeout(oldest.hideTimer);
        view.transfers.delete(oldest.key);
      }
    }
    renderTransfers();
    if (row.state === "done") {
      toast("已存到 " + (dirOf(row.path) || "对方接收目录") + "：" + row.name);
      scheduleHide(row, 4000);
    }
    if (row.state === "failed") {
      toast("发送失败：" + row.name + "（" + (row.message || "未知错误") + "）", true);
      scheduleHide(row, 12000);
    }
  }

  /**
   * 注册 Tauri 窗口事件。插件独立窗口由宿主原生创建，拖放处理器是开着的，
   * 所以 HTML5 dragover/drop 永远不触发，只能听 Tauri 的 tauri://drag-*。
   * 拿不到 IPC（例如纯网页预览）时返回 false，让调用方退回 HTML5 分支。
   */
  function listenTauriEvent(event, handler) {
    var internals = null;
    try { internals = window.__TAURI_INTERNALS__ || null; } catch (e) { internals = null; }
    if (
      !internals ||
      !view.tauriLabel ||
      typeof internals.invoke !== "function" ||
      typeof internals.transformCallback !== "function"
    ) {
      return false;
    }
    var handlerId;
    try {
      handlerId = internals.transformCallback(function (ev) {
        handler(ev && ev.payload ? ev.payload : ev);
      });
    } catch (e) {
      return false;
    }
    Promise.resolve(
      internals.invoke("plugin:event|listen", {
        event: event,
        target: { kind: "Window", label: view.tauriLabel },
        handler: handlerId,
      })
    )
      .then(function (id) {
        view.tauriListeners.push({ event: event, id: id });
      })
      .catch(function () {
        /* 没权限就只留 HTML5 分支 */
      });
    return true;
  }

  function dropPaths(payload) {
    if (!payload) return [];
    if (Array.isArray(payload.paths)) return payload.paths.map(String);
    return [];
  }

  /**
   * Tauri 的拖放事件给的是「窗口内物理像素」坐标；换算成远控画面的归一化坐标，
   * 才能让远端光标跟着拖拽走、并在松手时算出落点。
   */
  function dragNorm(payload) {
    var pos = payload && payload.position;
    if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number") return null;
    var dpr = window.devicePixelRatio || 1;
    var cx = pos.x / dpr;
    var cy = pos.y / dpr;
    var box = contentBox();
    if (!box.ok) return null;
    var nx = (cx - box.left) / box.width;
    var ny = (cy - box.top) / box.height;
    if (!isFinite(nx) || !isFinite(ny)) return null;
    if (nx < -0.02 || nx > 1.02 || ny < -0.02 || ny > 1.02) return null;
    return { nx: Math.max(0, Math.min(1, nx)), ny: Math.max(0, Math.min(1, ny)) };
  }

  /**
   * 松手：不弹任何模态框，直接发。
   * 1) 有落点 + 对端支持 drop → 问“这个位置下面是哪个文件夹”，存进去；
   * 2) 落点不是文件夹 / 旧对端 → 存默认接收目录，用 toast 说明落到了哪。
   */
  function handleDrop(paths, point) {
    var list = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean);
    if (!list.length) return;
    if (!supports("files")) {
      toast("对方收不到文件：" + peerOldText(), true);
      return;
    }
    var sid = pickerSessionId();
    if (!point || !sid || !supports("drop")) {
      sendFilesTo(list, "");
      return;
    }
    toast("正在确认远端落点…");
    call("remote.dropTarget", { sessionId: sid, nx: point.nx, ny: point.ny })
      .then(function (r) {
        if (r && r.ok && r.dir) {
          sendFilesTo(list, r.dir);
          return;
        }
        toast("落点不在文件夹上，改存到默认接收目录");
        sendFilesTo(list, "");
      })
      .catch(function (e) {
        toast("落点没解析出来（" + (e && e.message ? e.message : e) + "），改存到默认接收目录");
        sendFilesTo(list, "");
      });
  }

  function bindDragDrop() {
    listenTauriEvent("tauri://drag-enter", function () {
      setDragHint(true);
    });
    listenTauriEvent("tauri://drag-over", function (p) {
      setDragHint(true);
      // 拖拽时让远端光标跟着动，被控端能直接看到文件会落在哪儿。
      var pt = dragNorm(p);
      if (pt) {
        var cursor = $("s-cursor");
        if (cursor) cursor.hidden = true;
        sendMove(pt.nx, pt.ny);
      }
    });
    listenTauriEvent("tauri://drag-leave", function () {
      setDragHint(false);
    });
    listenTauriEvent("tauri://drag-drop", function (p) {
      setDragHint(false);
      var paths = dropPaths(p);
      if (paths.length) handleDrop(paths, dragNorm(p));
    });

    // 宿主若关了原生拖放，浏览器会派发 HTML5 事件：给悬停反馈，但拿不到真实路径。
    window.addEventListener("dragover", function (e) {
      if (e.dataTransfer && [...e.dataTransfer.types].indexOf("Files") >= 0) {
        e.preventDefault();
        setDragHint(true);
      }
    });
    window.addEventListener("dragleave", function (e) {
      if (!e.relatedTarget) setDragHint(false);
    });
    window.addEventListener("drop", function (e) {
      if (!e.dataTransfer) return;
      var files = e.dataTransfer.files;
      if (!files || !files.length) return;
      e.preventDefault();
      setDragHint(false);
      toast("这个窗口拿不到拖入文件的真实路径，请点「发送文件」选择（" + files.length + " 个）", true);
    });
  }

  /**
   * 鼠标移动只保留「最新位置」：上一笔 HTTP 输入还没回来时不再叠请求，
   * 回来后再补发最后一个点。这样网络/后台稍慢时不会积压一串旧坐标，
   * 指针不会越拖越滞后。16ms 约 60Hz，比原来的 28ms 跟手。
   */
  function flushMove() {
    if (state.moveInFlight || !state.pendingMove || state.ended) return;
    var p = state.pendingMove;
    state.pendingMove = null;
    state.moveInFlight = true;
    postInput({ t: "mouse", action: "move", nx: p.nx, ny: p.ny }).then(function () {
      state.moveInFlight = false;
      if (state.pendingMove && !state.ended) flushMove();
    });
  }

  function sendMove(nx, ny) {
    state.pendingMove = { nx: nx, ny: ny };
    if (state.moveInFlight) return;
    var now = Date.now();
    var wait = Math.max(0, 16 - (now - state.lastMoveAt));
    if (wait === 0) {
      state.lastMoveAt = now;
      flushMove();
      return;
    }
    if (!state.moveTimer) {
      state.moveTimer = setTimeout(function () {
        state.moveTimer = null;
        if (state.ended) return;
        state.lastMoveAt = Date.now();
        flushMove();
      }, wait);
    }
  }

  function mouseButton(button) {
    if (button === 1) return "middle";
    if (button === 2) return "right";
    return "left";
  }

  function onMouseMove(e) {
    if (state.ended) return;
    // 已经拖出窗口：松手位置交给 dragOutDrop 处理，不再往远端送移动。
    if (state.dragOut) return;
    updateCursor(e);
    if (state.press && outsideWindow(e)) {
      beginDragOut();
      return;
    }
    var p = normPoint(e);
    if (!p) return;
    // 按住拖动时，滑到画面底部就露出“松手取回本机”的落点提示。
    if (state.press && !state.pullZone && p.ny > 0.74) {
      var dx = e.clientX - state.press.x;
      var dy = e.clientY - state.press.y;
      if (dx * dx + dy * dy > 24 * 24) showPullZone(true);
    }
    sendMove(p.nx, p.ny);
  }

  /** 指针是否已经离开会话窗口（client 坐标越过视口边界）。 */
  function outsideWindow(e) {
    return e.clientX < 0 || e.clientY < 0 || e.clientX > window.innerWidth || e.clientY > window.innerHeight;
  }

  /**
   * 把远端文件拖出窗口：先在按下点松开取消远端拖拽，再等本机松手时按落点取回。
   * 松手可能落在资源管理器窗口、桌面或别的程序上，落点由后台按屏幕坐标解析。
   */
  function beginDragOut() {
    if (state.ended || state.dragOut || state.pullBusy) return;
    var press = state.press;
    var sid = state.info && state.info.sessionId;
    if (!press || !sid) return;
    state.dragOut = { press: press, at: Date.now() };
    state.pendingMove = null;
    hideCursor();
    showPullZone(false);
    toast("松手：把远端文件取到光标下的文件夹 / 桌面");
    call("remote.dragOutBegin", { sessionId: sid, nx: press.nx, ny: press.ny }).then(function (r) {
      if (!r || !r.ok) {
        if (state.dragOut) state.dragOut = null;
        toast((r && r.message) || "拖拽取回失败", true);
      }
    }).catch(function (e) {
      if (state.dragOut) state.dragOut = null;
      toast((e && e.message) || "拖拽取回失败", true);
    });
  }

  function onMouseDown(e) {
    if (state.ended) return;
    // 先让会话窗口拿到焦点，再发按下事件；否则 WebView 的键盘焦点可能还在
    // 宿主主窗口/工具栏按钮上，按键被本地吃掉，对方收不到。
    focusStage();
    var p = normPoint(e);
    state.press = p ? { nx: p.nx, ny: p.ny, x: e.clientX, y: e.clientY } : null;
    showPullZone(false);
    // down 本身就带坐标，native 端会先移动再按下，不再额外发一条 move，
    // 避免 move 与 down 两个请求在慢链路上乱序。
    postInput({ t: "mouse", action: "down", button: mouseButton(e.button), nx: p ? p.nx : 0, ny: p ? p.ny : 0 });
    e.preventDefault();
  }

  function onMouseUp(e) {
    if (state.ended) return;
    // 真正的抬起统一在 document 上处理：松手可能落在画面外的“取回”区。
    e.preventDefault();
  }

  function showPullZone(show) {
    var zone = $("s-pull-zone");
    if (!zone) return;
    state.pullZone = show === true;
    zone.hidden = !state.pullZone;
  }

  /** 把远端按下点下面那个文件拉回本机（远端 Explorer 里的拖拽已被取消）。 */
  function pullRemoteAt(press) {
    var sid = state.info && state.info.sessionId;
    if (!sid || state.ended) return;
    if (state.pullBusy) return;
    state.pullBusy = true;
    call("remote.pickAt", { sessionId: sid, nx: press.nx, ny: press.ny })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.message) || "光标下面不是资源管理器里的文件");
        if (r.isDir) throw new Error("只能取回文件：文件夹请先在远端压缩成一个包");
        var name = String(r.path || "").split(/[\\/]/).pop() || r.path;
        return call("remote.pull", { sessionId: sid, path: r.path }).then(function (res) {
          if (!res || !res.ok) throw new Error((res && res.message) || "对方没有开始回传");
          toast("开始取回：" + name);
        });
      })
      .catch(function (e) {
        toast((e && e.message) || "取回失败", true);
      })
      .then(function () {
        state.pullBusy = false;
      });
  }

  /** 松手统一入口：落在取回区 = 取回文件，否则就是普通的鼠标抬起。 */
  function onDocMouseUp(e) {
    if (state.ended) return;
    // 拖出窗口后在本机松手：按屏幕落点把文件取回到光标下的文件夹 / 桌面。
    if (state.dragOut) {
      state.dragOut = null;
      state.press = null;
      showPullZone(false);
      if (outsideWindow(e)) {
        var dpr = window.devicePixelRatio || 1;
        void call("remote.dragOutDrop", {
          sessionId: state.info && state.info.sessionId,
          x: Math.round((Number(e.screenX) || 0) * dpr),
          y: Math.round((Number(e.screenY) || 0) * dpr),
        }).catch(function () { /* ignore */ });
      } else {
        // 又拖回窗口里松手：取消这次取回，不落到别的目录。
        void call("remote.dragOutCancel", { sessionId: state.info && state.info.sessionId }).catch(function () { /* ignore */ });
      }
      e.preventDefault();
      return;
    }
    var press = state.press;
    var zoneHit = false;
    if (press && state.pullZone) {
      var zone = $("s-pull-zone");
      if (zone) {
        var r = zone.getBoundingClientRect();
        zoneHit = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      }
    }
    state.press = null;
    showPullZone(false);
    if (zoneHit && press) {
      // 先在按下点松开：取消远端资源管理器里的拖拽，避免它把文件丢到别处。
      postInput({ t: "mouse", action: "up", button: "left", nx: press.nx, ny: press.ny });
      pullRemoteAt(press);
      e.preventDefault();
      return;
    }
    var p = normPoint(e);
    postInput({ t: "mouse", action: "up", button: mouseButton(e.button), nx: p ? p.nx : 0, ny: p ? p.ny : 0 });
  }

  /** 窗口失焦时的补抬起已经并进 onWindowBlur（键盘释放那段），这里不再重复定义。 */

  function onWheel(e) {
    if (state.ended) return;
    focusStage();
    var p = normPoint(e);
    var delta = e.deltaY > 0 ? -1 : 1;
    if (Math.abs(e.deltaY) > 0 && delta === 0) delta = e.deltaY > 0 ? -1 : 1;
    postInput({ t: "mouse", action: "wheel", button: "left", delta: delta, nx: p ? p.nx : 0, ny: p ? p.ny : 0 });
    e.preventDefault();
  }

  /* ======================= 键盘 ======================= */

  var CODE_VK = {
    Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 16, ShiftRight: 16,
    ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20,
    Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37,
    ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
    MetaLeft: 91, MetaRight: 92, ContextMenu: 93,
    Numpad0: 96, Numpad1: 97, Numpad2: 98, Numpad3: 99, Numpad4: 100, Numpad5: 101,
    Numpad6: 102, Numpad7: 103, Numpad8: 104, Numpad9: 105,
    NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
    Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191,
    Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
  };

  function vkFromEvent(e) {
    if (CODE_VK[e.code]) return CODE_VK[e.code];
    if (/^Key[A-Z]$/.test(e.code || "")) return e.code.charCodeAt(3);
    if (/^Digit[0-9]$/.test(e.code || "")) return e.code.charCodeAt(5);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.code || "")) return 111 + Number(e.code.slice(1));
    if (e.keyCode >= 32 && e.keyCode <= 255) return e.keyCode;
    return 0;
  }

  function sendKey(vk, down) {
    if (!vk) return;
    postInput({ t: "key", vk: vk, down: Boolean(down) });
  }

  function releaseAllKeys() {
    Object.keys(state.pressed).forEach(function (key) {
      sendKey(Number(key), false);
      delete state.pressed[key];
    });
  }

  function onKeyDown(e) {
    if (state.ended || state.keyboardNative) return;
    if (e.key === "F11") {
      e.preventDefault();
      toggleFullscreen();
      return;
    }
    if (e.key === "Escape" && document.fullscreenElement) {
      // 浏览器自己会退出全屏，Esc 不再发给远端。
      return;
    }
    var vk = vkFromEvent(e);
    if (!vk) return;
    if (!e.repeat) state.pressed[vk] = true;
    sendKey(vk, true);
    if (!["F5", "F12"].includes(e.key)) e.preventDefault();
  }

  function onKeyUp(e) {
    if (state.ended || state.keyboardNative) return;
    if (e.key === "F11") return;
    var vk = vkFromEvent(e);
    if (!vk) return;
    delete state.pressed[vk];
    sendKey(vk, false);
    if (!["F5", "F12"].includes(e.key)) e.preventDefault();
  }

  /* ======================= 全屏/断开 ======================= */

  function toggleFullscreen() {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen();
    } catch (e) {
      toast("当前环境不支持全屏", true);
    }
  }

  function updateFullscreenButton() {
    var isFull = Boolean(document.fullscreenElement);
    var btn = $("s-fullscreen");
    btn.querySelector("span").textContent = isFull ? "退出全屏" : "全屏";
    btn.querySelector("use").setAttribute("href", isFull ? "#s-exit" : "#s-expand");
  }

  async function changeCapture(preset, fps) {
    if (state.ended || state.qualityBusy) return;
    var select = $("s-quality");
    var fpsSelect = $("s-fps");
    if (!select || !fpsSelect) return;
    var previous = state.quality;
    var previousFps = state.fps;
    state.qualityBusy = true;
    select.disabled = true;
    fpsSelect.disabled = true;
    try {
      var r = await call("remote.setQuality", {
        quality: preset,
        fps: fps,
        sessionId: state.info && state.info.sessionId,
      });
      if (!r || !r.ok) throw new Error((r && r.message) || "画质切换失败");
      state.quality = (r.quality && r.quality.quality) || preset;
      state.fps = Number(r.quality && r.quality.fps) || fps;
      select.value = state.quality;
      fpsSelect.value = String(state.fps);
      toast("已切换为" + ((r.quality && r.quality.label) || preset) + " · " + state.fps + "fps");
    } catch (e) {
      select.value = previous;
      fpsSelect.value = String(previousFps);
      toast("画质切换失败：" + (e && e.message ? e.message : e), true);
    } finally {
      state.qualityBusy = false;
      select.disabled = false;
      fpsSelect.disabled = false;
    }
  }

  function changeQuality(preset) {
    return changeCapture(preset, state.fps);
  }

  function changeFps(fps) {
    return changeCapture(state.quality, Number(fps) || 60);
  }

  async function changeDisplay(id) {
    if (state.ended || state.displayBusy) return;
    var select = $("s-display");
    if (!select || !id || (state.display && state.display.id === id)) return;
    var previous = state.display;
    state.displayBusy = true;
    select.disabled = true;
    try {
      var r = await call("remote.setDisplay", { display: id, sessionId: state.info && state.info.sessionId });
      if (!r || !r.ok) throw new Error((r && r.message) || "切换显示器失败");
      state.display = r.display || state.display;
      if (Array.isArray(r.displays) && r.displays.length) state.displays = r.displays;
      state.screen = r.screen || { width: state.display.w, height: state.display.h };
      // 等新显示器的整帧 keyframe；旧屏幕的局部补丁不能画到新画布上。
      state.hasFullFrame = false;
      renderDisplays();
      $("s-resolution").textContent = (state.screen.width || "—") + " × " + (state.screen.height || "—");
      toast("已切换到 " + (state.display.name || "远端显示器"));
    } catch (e) {
      if (previous) state.display = previous;
      renderDisplays();
      toast("切换显示器失败：" + (e && e.message ? e.message : e), true);
    } finally {
      state.displayBusy = false;
      select.disabled = false;
    }
  }

  async function disconnect(reason) {
    if (!state.info || !state.info.sessionId) {
      closeWindow();
      return;
    }
    await disconnectTab(state.info.sessionId, reason || "已主动断开远控");
  }

  function showEnded(reason, options) {
    var text = reason || "会话已结束。";
    var sid = state.info && state.info.sessionId ? String(state.info.sessionId) : "";
    state.ended = true;
    state.endReason = text;
    releaseAllKeys();
    if (view.hookActive) void stopKeyboardCapture(true);
    stopFallback();
    stopStream();
    clearTimeout(state.loadTimer);
    setState("会话已结束", false);
    $("s-cursor").hidden = true;
    // 还有别的设备在连着：只摘掉这一条标签，窗口继续服务其它设备。
    if (sid && tabs.has(sid) && tabs.size > 1) {
      tabs.delete(sid);
      activeId = "";
      var next = [...tabs.values()][0];
      state = freshState();
      toast(text, true);
      syncTabs();
      if (next) activateTab(next.id);
      return;
    }
    if (sid && tabs.size <= 1) tabs.delete(sid);
    activeId = "";
    syncTabs();
    setOverlay("远控已断开", text, true, false);
    $("s-retry").hidden = true;
    $("s-close").hidden = false;
    // 会话结束后不要留一个空的黑窗口：给用户看一小段断开原因，然后
    // 和远控会话一起关掉。启动阶段就发现会话不存在时也走这条路径。
    if (!options || options.autoClose !== false) {
      $("s-overlay-desc").textContent = text + " 窗口即将自动关闭。";
      scheduleAutoClose(1200);
    }
  }

  /** 关闭当前插件独立窗口；不要用 window.close()，它在 Windows 上只销毁
   * WebView 内容、留下一个黑色的宿主窗口。Tauri 已给 plugin-win-* 授予
   * core:window:allow-close，直接走官方 plugin:window|close 命令。 */
  function closeWindow() {
    if (view.closeStarted) return;
    view.closeStarted = true;
    clearTimeout(view.closeTimer);
    view.closeTimer = null;
    // 窗口关闭 = 所有标签一起断开，不留后台会话。
    void call("remote.disconnectAll", {}).catch(function () { /* ignore */ });
    var internals = null;
    var label = "";
    try {
      internals = window.__TAURI_INTERNALS__ || null;
      label = internals && internals.metadata && internals.metadata.currentWindow
        ? String(internals.metadata.currentWindow.label || "")
        : "";
    } catch (e) { /* ignore */ }
    if (internals && label && typeof internals.invoke === "function") {
      Promise.resolve(internals.invoke("plugin:window|close", { label: label }))
        .catch(function () { view.closeStarted = false; toast("关闭窗口失败，请用右上角关闭按钮。", true); });
      return;
    }
    if (internals) {
      // 有 Tauri 但拿不到窗口 label 时宁可不关，也不要退回 window.close()：
      // 那会只销毁 WebView 内容，留下一个更难受的黑窗口。
      view.closeStarted = false;
      toast("关闭窗口失败，请用右上角关闭按钮。", true);
      return;
    }
    // 浏览器预览环境没有 Tauri 窗口 API；window.close() 只用于这里。
    try { window.close(); } catch (e) { /* ignore */ }
    setTimeout(function () {
      if (!view.closeStarted) return;
      state.ended = true;
    }, 400);
  }

  function scheduleAutoClose(delay) {
    if (view.closeStarted || view.closeTimer) return;
    view.closeTimer = setTimeout(function () {
      view.closeTimer = null;
      closeWindow();
    }, Math.max(200, Number(delay) || 1200));
  }

  /* ======================= 数据 ======================= */

  async function loadInfo(silent) {
    var s = state;
    var sid = s.info && s.info.sessionId;
    try {
      var info = await call("remote.sessionInfo", sid ? { sessionId: sid } : {});
      if (s !== state) return;
      if (!info || !info.ok) {
        if (!silent) showEnded(info && info.message ? info.message : "远控会话已结束。");
        return;
      }
      // 后台心跳回包可能带回后台新建立的会话：自动补一个标签。
      applyInfo(info);
      if (s.streamStarted) return;
      if (!info.streamUrl) return;
      loadStream();
      setState("加密通道已建立", true);
    } catch (e) {
      if (s !== state) return;
      if (!silent) showEnded("读取会话信息失败：" + (e && e.message ? e.message : e));
    }
  }

  /** 拉取窗口启动前已经建立的会话（主面板先连、再开窗口的情况）。 */
  async function bootstrapSessions() {
    try {
      var r = await call("remote.sessions", {});
      if (!r || !r.ok || !Array.isArray(r.sessions)) return false;
      if (!r.sessions.length) return false;
      for (var i = 0; i < r.sessions.length; i += 1) openTab(r.sessions[i], { activate: false });
      var last = r.sessions[r.sessions.length - 1];
      activateTab(String(last.sessionId));
      return true;
    } catch (e) {
      return false;
    }
  }

  function subscribe() {
    if (!ms.backend || typeof ms.backend.onNotification !== "function") return;
    try {
      var off = ms.backend.onNotification("session-end", function (p) {
        if (!p || p.direction !== "out") return;
        var sid = String(p.sessionId || "");
        if (!sid) return;
        closeTab(sid, p.reason || "对方或本机关闭了会话。");
      });
      if (typeof off === "function") state.offs.push(off);
      var offStart = ms.backend.onNotification("session-start", function (p) {
        if (!p || p.direction !== "out" || !p.sessionId) return;
        var sid = String(p.sessionId);
        if (tabs.has(sid)) {
          activateTab(sid);
          return;
        }
        // 主面板新连了一台设备：自动加标签并切过去。
        void call("remote.sessionInfo", { sessionId: sid }).then(function (info) {
          if (!info || !info.ok) return;
          openTab(info);
          activateTab(sid);
          toast("已连接 " + (info.peerName || info.host || "新设备"));
        }).catch(function () { /* ignore */ });
      });
      if (typeof offStart === "function") state.offs.push(offStart);
      var offKb = ms.backend.onNotification("keyboard-capture", function (p) {
        var active = Boolean(p && p.active);
        state.keyboardNative = active;
        view.hookActive = active;
        if (active) startKeepalive();
        else stopKeepalive();
        renderKeyboardState();
      });
      if (typeof offKb === "function") state.offs.push(offKb);
      var offClip = ms.backend.onNotification("clipboard", function (p) {
        if (!p) return;
        if (p.direction === "in") {
          toast(
            p.image
              ? "已接收对方的剪贴板图片" + (p.w && p.h ? "（" + p.w + "×" + p.h + "）" : "")
              : "已接收对方的剪贴板（" + (p.chars || 0) + " 字符）"
          );
        }
      });
      if (typeof offClip === "function") state.offs.push(offClip);
      var offFile = ms.backend.onNotification("file-progress", function (p) {
        if (!p) return;
        onFileProgress(p);
      });
      if (typeof offFile === "function") state.offs.push(offFile);
      // 反向取回：远端 → 本机，完成后提示保存位置。
      var offPull = ms.backend.onNotification("pull-done", function (p) {
        if (!p) return;
        var where = "";
        if (p.path) {
          var dir = String(p.path).replace(/[\\/][^\\/]+$/, "");
          where = dir ? "（" + dir.replace(/^.*[\\/]/, "") + "）" : "";
        }
        toast("已取回：" + (p.name || "文件") + where);
      });
      if (typeof offPull === "function") state.offs.push(offPull);
      var offPullBad = ms.backend.onNotification("pull-progress", function (p) {
        if (!p || p.state !== "failed") return;
        toast("取回失败：" + (p.name || "文件"), true);
      });
      if (typeof offPullBad === "function") state.offs.push(offPullBad);
      // 拖出窗口松手：后台解析完本机落点后回执，说明文件落到哪。
      var offDragOut = ms.backend.onNotification("drag-out", function (p) {
        if (!p) return;
        if (p.ok) {
          var dirName = p.dir ? String(p.dir).replace(/^.*[\\/]/, "") : "";
          toast("已取回：" + (p.name || "文件") + (p.fallback ? "（存到接收目录）" : dirName ? "（存到 " + dirName + "）" : ""));
        } else {
          toast(p.message || "拖拽取回失败", true);
        }
      });
      if (typeof offDragOut === "function") state.offs.push(offDragOut);
    } catch (e) {
      /* ignore */
    }
  }

  /** 远端保存位置弹窗的交互：路径框回车、目录双击进入、常用位置、确定/取消。 */
  function bindPicker() {
    var modal = $("s-pick");
    var pathInput = $("s-pick-path");
    var listBox = $("s-pick-list");
    var chipsBox = $("s-pick-chips");
    // 缺任何一块就别绑，免得一个 null 把整个 bind() 打断（会话页会整页失去交互）。
    if (!modal || !pathInput || !listBox || !chipsBox) return;
    if (!$("s-pick-x") || !$("s-pick-cancel") || !$("s-pick-ok")) return;
    $("s-pick-x").addEventListener("click", closePicker);
    $("s-pick-cancel").addEventListener("click", closePicker);
    $("s-pick-ok").addEventListener("click", confirmPicker);
    pathInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        loadPicker(this.value.trim());
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePicker();
      }
    });
    listBox.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-path]") : null;
      if (!btn) return;
      loadPicker(btn.getAttribute("data-path") || "");
    });
    chipsBox.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-path]") : null;
      if (!btn) return;
      loadPicker(btn.getAttribute("data-path") || "");
    });
    // 紧凑浮层没有全屏遮罩，不需要“点空白关闭”；用右上角 × 或取消。
  }

  function bind() {
    var stage = $("s-stage");    stage.tabIndex = 0;
    focusStage();
    renderKeyboardState();
    renderClipState();
    renderTransfers();
    bindTabStrip();
    bindDragDrop();
    window.addEventListener("focus", onWindowFocus);
    stage.addEventListener("mousemove", onMouseMove);
    stage.addEventListener("mouseenter", updateCursor);
    stage.addEventListener("mouseleave", hideCursor);
    stage.addEventListener("mousedown", onMouseDown);
    stage.addEventListener("mouseup", onMouseUp);
    stage.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("click", function () {
      try { stage.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    });
    stage.addEventListener("mouseleave", function () {
      state.pendingMove = null;
    });

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("keyup", onKeyUp, true);
    // 松手可能落在画面外的“取回本机”区，抬起统一在 document 上收。
    document.addEventListener("mouseup", onDocMouseUp);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("fullscreenchange", updateFullscreenButton);

    $("s-fullscreen").addEventListener("click", toggleFullscreen);
    if ($("s-keyboard-btn")) {
      $("s-keyboard-btn").addEventListener("click", function () {
        state.focused = true;
        if (state.keyboardNative) void stopKeyboardCapture(false);
        else {
          keyboardWanted = true;
          void startKeyboardCapture(true);
        }
      });
    }
    if ($("s-quality")) {
      $("s-quality").addEventListener("change", function () {
        void changeQuality(this.value);
      });
    }
    if ($("s-clip-btn")) {
      $("s-clip-btn").addEventListener("click", function () {
        if (state.ended) return;
        void syncClipboard(!state.clipSync, false);
      });
    }
    if ($("s-send")) {
      $("s-send").addEventListener("click", function () {
        if (state.ended) {
          toast("会话已结束", true);
          return;
        }
        pickFiles();
      });
    }
    bindPicker();
    if ($("s-display")) {
      $("s-display").addEventListener("change", function () {
        void changeDisplay(this.value);
      });
    }    if ($("s-fps")) {
      $("s-fps").addEventListener("change", function () {
        void changeFps(Number(this.value));
      });
    }
    $("s-disconnect").addEventListener("click", function () {
      void disconnect(tabs.size > 1 ? "已断开当前标签" : "你已断开远控");
    });
    $("s-retry").addEventListener("click", function () {
      state.ended = false;
      state.errorCount = 0;
      state.streamStarted = false;
      setOverlay("正在重新连接", "正在重新获取会话与画面…", false, true);
      void loadInfo(false);
    });
    $("s-close").addEventListener("click", closeWindow);
    // 标签快捷键：Ctrl+Tab 循环，Ctrl+1..8 直达第 N 台。
    document.addEventListener("keydown", function (e) {
      if (!e.ctrlKey || e.altKey) return;
      var list = [...tabs.values()];
      if (list.length < 2) return;
      if (e.key === "Tab") {
        e.preventDefault();
        var idx = list.findIndex(function (t) { return t.id === activeId; });
        var next = list[(idx + (e.shiftKey ? list.length - 1 : 1)) % list.length];
        if (next) activateTab(next.id);
        return;
      }
      if (/^[1-8]$/.test(e.key || "")) {
        var want = list[Number(e.key) - 1];
        if (want) {
          e.preventDefault();
          activateTab(want.id);
        }
      }
    }, true);

    window.addEventListener("pagehide", function () {
      clearInterval(view.aliveTimer);
      clearInterval(view.pollTimer);
      clearInterval(view.focusTimer);
      clearInterval(view.keepTimer);
      view.focusTimer = null;
      view.keepTimer = null;
      clearTimeout(state.loadTimer);
      clearTimeout(state.moveTimer);
      clearTimeout(view.closeTimer);
      state.moveTimer = null;
      state.pendingMove = null;
      view.transfers.forEach(function (r) { if (r && r.hideTimer) clearTimeout(r.hideTimer); });
      abortStream(state);
      releaseObjectUrl();
      stopFallback(state);
      releaseAllKeys();
      state.offs.forEach(function (off) { try { off(); } catch (e) { /* ignore */ } });
      // 退订 Tauri 窗口事件，避免窗口销毁后回调还挂着。
      try {
        var internals = window.__TAURI_INTERNALS__ || null;
        if (internals && typeof internals.invoke === "function") {
          view.tauriListeners.forEach(function (l) {
            void Promise.resolve(
              internals.invoke("plugin:event|unlisten", { event: l.event, eventId: l.id })
            ).catch(function () { /* ignore */ });
          });
        }
      } catch (e) {
        /* ignore */
      }
      view.tauriListeners = [];
      // 关闭会话窗口等同于断开全部远控；一次 RPC 收掉所有标签（含键盘钩子进程）。
      void call("remote.keyboardCaptureStop", {
        sessionId: state.info && state.info.sessionId,
        dispose: true,
      }).catch(function () { /* ignore */ });
      void call("remote.disconnectAll", {}).catch(function () { /* ignore */ });
    }, { once: true });
  }

  async function boot() {
    bind();
    setOverlay("正在建立远控会话", "正在与对方协商加密密钥并请求画面…", false, true);
    subscribe();
    var ok = await bootstrapSessions();
    if (!ok) {
      // 兼容直接打开窗口/旧调用：退回“最近建立的一路”。
      try {
        var info = await call("remote.sessionInfo", {});
        if (info && info.ok) openTab(info);
      } catch (e) { /* ignore */ }
    }
    if (!tabs.size) {
      setOverlay("没有可用的远控会话", "请在主面板选择一台设备连接。", true, false);
      $("s-retry").hidden = true;
      $("s-close").hidden = false;
      scheduleAutoClose(3000);
      return;
    }
    startAlive();
    clearInterval(view.pollTimer);
    view.pollTimer = setInterval(function () {
      if (!state.ended) void loadInfo(true);
    }, 4000);
    // 先问原生窗口焦点再接管：会话窗口若是被后台拉起/没有前置，绝不能把键盘吞进远控。
    async function settleFocus() {
      var focused = await nativeFocused();
      if (focused === null) focused = document.hasFocus();
      if (document.hidden) focused = false;
      state.focused = focused;
      if (!state.ended && focused) void startKeyboardCapture(true);
    }
    await settleFocus();
    // 原生焦点轮询：DOM blur 在 WebView2/iframe 里可能不触发，不能让键盘钩子留在后台。
    startFocusWatch();
    setTimeout(function () { void settleFocus(); }, 150);
  }

  void boot();
})(ms, env, plugin, host);
