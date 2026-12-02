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

  var state = {
    info: null,
    inputUrl: "",
    streamUrl: "",
    screen: { width: 0, height: 0 },
    display: null,
    displays: [],
    quality: "hd",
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
    pollTimer: null,
    loadTimer: null,
    fallback: false,
    fallbackSeq: -1,
    fallbackTimer: null,
    fallbackStartedAt: 0,
    streamAbort: null,
    streamToken: 0,
    closeTimer: null,
    closeStarted: false,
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
  };

  function call(method, params) {
    if (!ms.backend || typeof ms.backend.call !== "function") {
      return Promise.reject(new Error("后台能力不可用"));
    }
    return Promise.resolve(ms.backend.call(method, params || null));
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
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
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
    state.quality = q.quality || "hd";
    state.fps = Number(q.fps) || 60;
    state.cursorOverlay = info.cursorOverlay === true;
    if (!state.cursorOverlay) $("s-cursor").hidden = true;
    if ($("s-quality")) $("s-quality").value = state.quality;
    if ($("s-fps")) $("s-fps").value = String(state.fps);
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
   */
  function paintFrame(bytes, token, meta) {
    if (state.ended || token !== state.streamToken) return;
    if (state.painting) {
      state.pendingFrame = { bytes: bytes, meta: meta }; // 覆盖旧帧，只保留最新
      return;
    }
    state.painting = true;
    var blob;
    try {
      blob = new Blob([bytes], { type: "image/jpeg" });
    } catch (e) {
      state.painting = false;
      onStreamError();
      return;
    }
    createImageBitmap(blob)
      .then(function (bitmap) {
        if (state.ended || token !== state.streamToken) {
          bitmap.close();
          state.painting = false;
          return;
        }
        var canvas = $("s-stream");
        var sw = (meta && meta.screenW) || bitmap.width;
        var sh = (meta && meta.screenH) || bitmap.height;
        if (canvas.width !== sw || canvas.height !== sh) {
          canvas.width = sw;
          canvas.height = sh;
          state.ctx = null;
          state.hasFullFrame = false;
        }
        var frameX = (meta && meta.x) || 0;
        var frameY = (meta && meta.y) || 0;
        var isFull = frameX === 0 && frameY === 0 && bitmap.width === sw && bitmap.height === sh;
        // 中途接入的查看器可能先收到一张局部补丁；没有整帧底图时先等 keyframe，
        // 避免把一小块画面画在黑底上。
        if (!state.hasFullFrame && !isFull) {
          bitmap.close();
          state.painting = false;
          if (state.pendingFrame) {
            var skipped = state.pendingFrame;
            state.pendingFrame = null;
            paintFrame(skipped.bytes, token, skipped.meta);
          }
          return;
        }
        if (isFull) state.hasFullFrame = true;
        if (!state.ctx) {
          state.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
        }
        if (state.ctx) state.ctx.drawImage(bitmap, frameX, frameY);
        state.frameWidth = sw;
        state.frameHeight = sh;
        bitmap.close();
        state.painting = false;
        onFramePainted();
        if (state.pendingFrame) {
          var next = state.pendingFrame;
          state.pendingFrame = null;
          paintFrame(next.bytes, token, next.meta);
        }
      })
      .catch(function () {
        state.painting = false;
        state.pendingFrame = null;
        if (token === state.streamToken) onStreamError();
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

  async function readMultipart(resp, token) {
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
        });
      }
      if (buf.length > 4 * 1024 * 1024) buf = new Uint8Array(0); // 防御畸形流
    }
  }

  function abortStream() {
    state.streamToken += 1;
    state.painting = false;
    state.pendingFrame = null;
    state.hasFullFrame = false;
    if (state.streamAbort) {
      try { state.streamAbort.abort(); } catch (e) { /* ignore */ }
      state.streamAbort = null;
    }
  }

  function stopStream() {
    abortStream();
    state.streamStarted = false;
  }

  function loadStream(resetErrors) {
    if (!state.streamUrl) return;
    stopFallback();
    stopStream();
    state.streamStarted = true;
    state.loading = true;
    if (resetErrors !== false) state.errorCount = 0;
    setOverlay("正在接收远程画面", "加密通道已建立，正在等待对方发送第一帧…", false, true);
    var token = state.streamToken;
    var controller = new AbortController();
    state.streamAbort = controller;
    var url = state.streamUrl + (state.streamUrl.includes("?") ? "&" : "?") + "_=" + Date.now();
    fetch(url, { cache: "no-store", signal: controller.signal })
      .then(function (resp) {
        if (!resp.ok || !resp.body) throw new Error("画面流 HTTP " + resp.status);
        return readMultipart(resp, token);
      })
      .catch(function (e) {
        if (state.ended || token !== state.streamToken || (e && e.name === "AbortError")) return;
        onStreamError();
      });
    clearTimeout(state.loadTimer);
    state.loadTimer = setTimeout(function () {
      if (!state.loading || state.ended) return;
      // 首选 MJPEG 失败时，改走宿主 JSON-RPC 取帧；不把画面通道绑死在 WebView 的 HTTP 策略上。
      startFallback("画面加载超时，正在切换兼容画面通道…");
    }, 7000);
  }

  function stopFallback() {
    state.fallback = false;
    state.fallbackSeq = -1;
    clearTimeout(state.fallbackTimer);
    state.fallbackTimer = null;
  }

  function startFallback(reason) {
    if (state.fallback || state.ended) return;
    abortStream();
    state.fallback = true;
    state.fallbackStartedAt = Date.now();
    state.fallbackSeq = -1;
    state.loading = true;
    clearTimeout(state.loadTimer);
    setState("兼容画面通道", true);
    setOverlay("正在切换兼容画面通道", reason || "本机回环 HTTP 可能被安全策略拦截，正在通过插件后台取帧…", false, true);
    void pollFallback();
  }

  async function pollFallback() {
    if (!state.fallback || state.ended) return;
    try {
      var frame = await call("remote.frame", { seq: state.fallbackSeq });
      if (!frame || !frame.ok) {
        if (frame && frame.code === "E_NO_SESSION") {
          showEnded(frame.message || "远控会话已结束。");
          return;
        }
      } else if (frame.jpeg) {
        state.fallbackSeq = frame.seq;
        var raw = atob(frame.jpeg);
        var bytes = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
        paintFrame(bytes, state.streamToken, {
          x: frame.x || 0,
          y: frame.y || 0,
          screenW: frame.width || 0,
          screenH: frame.height || 0,
        });
      }
    } catch (e) {
      /* 继续轮询，超时后由下方统一报错 */
    }
    if (!state.fallback || state.ended) return;
    if (Date.now() - state.fallbackStartedAt > 8000) {
      showLoadError("画面加载失败", "MJPEG 与兼容通道都没有取到画面，请检查对方抓屏或安全策略。");
      return;
    }
    state.fallbackTimer = setTimeout(function () { void pollFallback(); }, 180);
  }

  function showLoadError(title, desc) {
    state.loading = false;
    setState("画面未连接", false);
    setOverlay(title || "画面加载失败", desc || "请检查对方是否仍在远控、网络是否正常。", true, false);
  }

  function onFramePainted() {
    if (state.ended) return;
    if (state.loading) {
      state.loading = false;
      clearTimeout(state.loadTimer);
      setState(state.fallback ? "兼容画面 · 实时" : "端到端加密 · 实时画面", true);
      hideOverlay();
      state.errorCount = 0;
      // 首帧出现后把焦点交给画面，键盘可以直接操作对方。
      var stage = $("s-stage");
      stage.focus({ preventScroll: true });
    }
  }

  function onStreamError() {
    if (state.ended || state.loading || state.fallback) return;
    state.errorCount += 1;
    if (state.errorCount <= 2) {
      setTimeout(function () {
        if (!state.ended) loadStream(false);
      }, 500);
      return;
    }
    startFallback("MJPEG 连接中断，正在切换兼容画面通道…");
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

  async function startKeyboardCapture(force) {
    if (state.ended || state.keyboardBusy || state.keyboardNative) return;
    if (!state.focused) return;
    if (!force && !state.keyboardWanted) return;
    if (!state.info || !state.info.sessionId) return;
    state.keyboardBusy = true;
    try {
      var r = await call("remote.keyboardCaptureStart", {});
      if (!r || !r.ok) throw new Error((r && r.message) || "后台拒绝接管键盘");
      if (state.ended || !state.focused) {
        // 启动过程中窗口已失焦/已断开：立刻撤销，别把本机键盘扣在后台。
        state.keyboardNative = false;
        await call("remote.keyboardCaptureStop", {}).catch(function () { /* ignore */ });
        renderKeyboardState();
        return;
      }
      state.keyboardNative = true;
      state.keyboardWanted = true;
      renderKeyboardState();
      toast("键盘已接管：按键直达远程，不再进入本机");
    } catch (e) {
      state.keyboardNative = false;
      state.keyboardWanted = false;
      renderKeyboardState();
      toast("键盘接管失败，已退回窗口捕获：" + (e && e.message ? e.message : e), true);
    } finally {
      state.keyboardBusy = false;
    }
  }

  async function stopKeyboardCapture(keepWanted) {
    if (!state.keyboardNative || state.keyboardBusy) return;
    state.keyboardBusy = true;
    try {
      await call("remote.keyboardCaptureStop", {});
    } catch (e) {
      /* 断开/窗口关闭时后台可能已结束，忽略 */
    } finally {
      state.keyboardNative = false;
      if (!keepWanted) state.keyboardWanted = false;
      renderKeyboardState();
      state.keyboardBusy = false;
    }
  }

  function onWindowFocus() {
    state.focused = true;
    focusStage();
    if (state.keyboardWanted) void startKeyboardCapture(true);
  }

  function onWindowBlur() {
    // 鼠标点到本机其他窗口时立即释放钩子，避免把本机键盘继续吞掉。
    state.focused = false;
    hideCursor();
    void stopKeyboardCapture(true);
    releaseAllKeys();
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
    updateCursor(e);
    var p = normPoint(e);
    if (!p) return;
    sendMove(p.nx, p.ny);
  }

  function onMouseDown(e) {
    if (state.ended) return;
    // 先让会话窗口拿到焦点，再发按下事件；否则 WebView 的键盘焦点可能还在
    // 宿主主窗口/工具栏按钮上，按键被本地吃掉，对方收不到。
    focusStage();
    var p = normPoint(e);
    // down 本身就带坐标，native 端会先移动再按下，不再额外发一条 move，
    // 避免 move 与 down 两个请求在慢链路上乱序。
    postInput({ t: "mouse", action: "down", button: mouseButton(e.button), nx: p ? p.nx : 0, ny: p ? p.ny : 0 });
    e.preventDefault();
  }

  function onMouseUp(e) {
    if (state.ended) return;
    focusStage();
    var p = normPoint(e);
    postInput({ t: "mouse", action: "up", button: mouseButton(e.button), nx: p ? p.nx : 0, ny: p ? p.ny : 0 });
    e.preventDefault();
  }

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
      var r = await call("remote.setQuality", { quality: preset, fps: fps });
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
      var r = await call("remote.setDisplay", { display: id });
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
    if (state.ended) {
      closeWindow();
      return;
    }
    state.ended = true;
    releaseAllKeys();
    setState("正在断开", false);
    try { await call("remote.disconnect", { sessionId: state.info && state.info.sessionId }); } catch (e) { /* ignore */ }
    showEnded(reason || "已主动断开远控");
  }

  function showEnded(reason, options) {
    state.ended = true;
    releaseAllKeys();
    setState("会话已结束", false);
    $("s-cursor").hidden = true;
    var text = reason || "会话已结束。";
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
    if (state.closeStarted) return;
    state.closeStarted = true;
    clearTimeout(state.closeTimer);
    state.closeTimer = null;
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
        .catch(function () { state.closeStarted = false; toast("关闭窗口失败，请用右上角关闭按钮。", true); });
      return;
    }
    if (internals) {
      // 有 Tauri 但拿不到窗口 label 时宁可不关，也不要退回 window.close()：
      // 那会只销毁 WebView 内容，留下一个更难受的黑窗口。
      state.closeStarted = false;
      toast("关闭窗口失败，请用右上角关闭按钮。", true);
      return;
    }
    // 浏览器预览环境没有 Tauri 窗口 API；window.close() 只用于这里。
    try { window.close(); } catch (e) { /* ignore */ }
    setTimeout(function () {
      if (!state.ended) showEnded("窗口已关闭，可回到主面板重新连接。");
    }, 400);
  }

  function scheduleAutoClose(delay) {
    if (state.closeStarted || state.closeTimer) return;
    state.closeTimer = setTimeout(function () {
      state.closeTimer = null;
      closeWindow();
    }, Math.max(200, Number(delay) || 1200));
  }

  /* ======================= 数据 ======================= */

  async function loadInfo(silent) {
    if (state.ended) return;
    try {
      var info = await call("remote.sessionInfo", {});
      if (!info || !info.ok) {
        if (!silent) showEnded(info && info.message ? info.message : "远控会话已结束。");
        return;
      }
      applyInfo(info);
      // 取流只启动一次；轮询刷新状态时不要重置 img src 或加载超时计时器。
      if (state.streamStarted) return;
      loadStream();
      setState("加密通道已建立", true);
    } catch (e) {
      if (!silent) showEnded("读取会话信息失败：" + (e && e.message ? e.message : e));
    }
  }

  function subscribe() {
    if (!ms.backend || typeof ms.backend.onNotification !== "function") return;
    try {
      var off = ms.backend.onNotification("session-end", function (p) {
        if (state.ended) return;
        if (p && p.direction === "out" && (!state.info || p.sessionId === state.info.sessionId)) {
          showEnded(p.reason || "对方或本机关闭了会话。");
        }
      });
      if (typeof off === "function") state.offs.push(off);
      var offKb = ms.backend.onNotification("keyboard-capture", function (p) {
        state.keyboardNative = Boolean(p && p.active);
        renderKeyboardState();
      });
      if (typeof offKb === "function") state.offs.push(offKb);
    } catch (e) {
      /* ignore */
    }
  }

  function bind() {
    var stage = $("s-stage");
    stage.tabIndex = 0;
    focusStage();
    renderKeyboardState();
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
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("fullscreenchange", updateFullscreenButton);

    $("s-fullscreen").addEventListener("click", toggleFullscreen);
    if ($("s-keyboard-btn")) {
      $("s-keyboard-btn").addEventListener("click", function () {
        state.focused = true;
        if (state.keyboardNative) void stopKeyboardCapture(false);
        else {
          state.keyboardWanted = true;
          void startKeyboardCapture(true);
        }
      });
    }
    if ($("s-quality")) {
      $("s-quality").addEventListener("change", function () {
        void changeQuality(this.value);
      });
    }
    if ($("s-display")) {
      $("s-display").addEventListener("change", function () {
        void changeDisplay(this.value);
      });
    }
    if ($("s-fps")) {
      $("s-fps").addEventListener("change", function () {
        void changeFps(Number(this.value));
      });
    }
    $("s-disconnect").addEventListener("click", function () { void disconnect("你已断开远控"); });
    $("s-retry").addEventListener("click", function () {
      state.ended = false;
      state.errorCount = 0;
      state.streamStarted = false;
      setOverlay("正在重新连接", "正在重新获取会话与画面…", false, true);
      void loadInfo(false);
    });
    $("s-close").addEventListener("click", closeWindow);

    window.addEventListener("pagehide", function () {
      clearTimeout(state.pollTimer);
      clearTimeout(state.loadTimer);
      clearTimeout(state.moveTimer);
      clearTimeout(state.closeTimer);
      state.moveTimer = null;
      state.pendingMove = null;
      abortStream();
      releaseObjectUrl();
      stopFallback();
      releaseAllKeys();
      state.offs.forEach(function (off) { try { off(); } catch (e) { /* ignore */ } });
      if (state.keyboardNative) {
        void call("remote.keyboardCaptureStop", {}).catch(function () { /* ignore */ });
      }
      // 关闭会话窗口等同于断开远控；RPC 与 keepalive 各发一次，任一通道可用即可。
      if (!state.ended && state.info && state.info.sessionId) {
        void call("remote.disconnect", { sessionId: state.info.sessionId }).catch(function () { /* ignore */ });
      }
      if (!state.ended && state.inputUrl) {
        try {
          var url = state.inputUrl.replace("/input", "/disconnect");
          // keepalive fetch 在窗口销毁瞬间可能被丢弃；sendBeacon 是页面卸载场景的兜底。
          if (navigator.sendBeacon) {
            try { navigator.sendBeacon(url, new Blob([], { type: "text/plain" })); } catch (e) { /* ignore */ }
          }
          fetch(url, { method: "POST", keepalive: true }).catch(function () { /* ignore */ });
        } catch (e) { /* ignore */ }
      }
    }, { once: true });
  }

  async function boot() {
    bind();
    setOverlay("正在建立远控会话", "正在与对方协商加密密钥并请求画面…", false, true);
    await loadInfo(false);
    subscribe();
    state.pollTimer = setInterval(function () { void loadInfo(true); }, 4000);
    if (state.focused) void startKeyboardCapture(true);
    setTimeout(function () {
      state.focused = document.hasFocus();
      if (!state.ended && state.focused) void startKeyboardCapture(true);
    }, 350);
  }

  void boot();
})(ms, env, plugin, host);
