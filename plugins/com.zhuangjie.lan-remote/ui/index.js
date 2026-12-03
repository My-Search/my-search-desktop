/**
 * 局域网远控 —— 主面板脚本（宿主注入执行）。
 *
 * 数据流：后台是唯一权威。界面只展示 status 快照、把操作转成 RPC、订阅通知。
 * 未连接时是「左侧导航 + 右侧工作区」；连接后打开独立会话窗口（session.html）。
 */
(function (ms, env, plugin, host) {
  "use strict";

  // 内嵌（inlay）形态下 host 是本实例的会话载体：所有查找都必须收敛在载体内部。
  // 宿主重新挂载插件时会新建一个载体，旧脚本的定时器若按 document 全局查找，
  // 会写进新载体的同名元素（例如 #temp-countdown），表现为「倒计时 / 已过期」闪换。
  var scopeEl = host && typeof host.querySelector === "function" ? host : document;
  var app = scopeEl.querySelector("#app");
  if (!app) return;

  var $ = function (id) { return scopeEl.querySelector("#" + id); };
  var state = {
    status: null,
    settings: null,
    page: "home",
    mode: "temp",
    quality: "original",
    fps: 60,
    busy: false,
    modal: null,
    pollTimer: null,
    countdownTimer: null,
    offs: [],
    lastToastAt: 0,
    settingsDirty: false,
    lastStatusKey: "",
    refreshing: false,
    sessionWindowLabel: "",
    sessionWindowId: "",
  };

  function alive() {
    return document.body && document.body.contains(app);
  }

  function call(method, params) {
    if (!ms.backend || typeof ms.backend.call !== "function") {
      return Promise.reject(new Error("后台能力不可用（需要授权 backend.spawn）"));
    }
    try {
      return Promise.resolve(ms.backend.call(method, params || null));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;";
    });
  }

  function errorText(e) {
    if (!e) return "未知错误";
    return String(e.message || e);
  }

  var ERROR_TEXT = {
    E_OFFLINE: "连接失败：对方不在线，或防火墙拦截了控制端口。",
    E_CODE_CHANGED: "控制码不正确，或对方已经更换了控制码。",
    E_PASSWORD_STALE: "对方的临时密码已经更换，请重新输入新的临时密码。",
    E_BAD_PASSWORD: "密码不正确，请重新输入。",
    E_PASSWORD_REQUIRED: "需要输入密码。",
    E_NO_FIXED_PASSWORD: "对方没有设置固定密码，请改用临时密码。",
    E_CONTROL_DISABLED: "对方已关闭「允许控制本设备」，暂时无法连接。",
    E_DEVICE_BUSY: "对方正在被其他设备控制，请稍后再试。",
    E_RATE_LIMITED: "密码尝试过于频繁，请一分钟后再试。",
    E_IDENTITY_CHANGED: "对方设备身份与首次连接时不一致，可能是重装插件或换了设备。如确认安全，请删除历史后重新连接。",
    E_IDENTITY_INVALID: "对方身份签名无效，已中止连接。",
    E_ALREADY_CONNECTED: "这台设备已经在远控会话窗口里了，切换标签即可。",
    E_TOO_MANY: "同时连接的设备已达上限（8 台），请先在会话窗口断开一台。",
    E_TIMEOUT: "连接对方超时，请检查 IP、端口和防火墙。",
    E_SERVICE_OFF: "对方没有开启远控服务。",
    E_HELPER: "本机辅助进程未就绪，无法抓屏或注入键鼠。请重装插件。",
    E_NETWORK: "网络异常，连接已中断。",
  };

  function friendlyError(code, message) {
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    return message || "操作失败";
  }

  function toast(text, bad) {
    var el = $("toast");
    if (!el) return;
    state.lastToastAt = Date.now();
    el.hidden = false;
    el.className = "lr-toast" + (bad ? " bad" : "");
    el.textContent = String(text || "");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      if (alive()) el.hidden = true;
    }, bad ? 4600 : 3000);
  }

  function copyText(text, btn) {
    var value = String(text || "");
    if (!value) return;
    function done() {
      if (btn) {
        btn.classList.add("copied");
        setTimeout(function () { btn.classList.remove("copied"); }, 1200);
      }
      toast("已复制到剪贴板");
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(value).then(done).catch(function () { fallbackCopy(value, done); });
    } else {
      fallbackCopy(value, done);
    }
  }

  function fallbackCopy(value, done) {
    try {
      var ta = document.createElement("textarea");
      ta.value = value;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) done();
      else toast("复制失败，请手动选择", true);
    } catch (e) {
      toast("复制失败，请手动选择", true);
    }
  }

  function formatRelative(ts) {
    var n = Number(ts) || 0;
    if (!n) return "尚未连接";
    var diff = Date.now() - n;
    if (diff < 60 * 1000) return "刚刚";
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + " 分钟前";
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + " 小时前";
    if (diff < 7 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + " 天前";
    var d = new Date(n);
    return (d.getMonth() + 1) + "月" + d.getDate() + "日";
  }

  function formatClock(ts) {
    if (!ts) return "—";
    var d = new Date(ts);
    var p = function (v) { return String(v).padStart(2, "0"); };
    return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function countdownText(expiresAt) {
    var msLeft = Number(expiresAt) - Date.now();
    if (!Number.isFinite(msLeft) || msLeft <= 0) return "已过期";
    var sec = Math.floor(msLeft / 1000);
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + " 后更换";
  }

  function currentControl() {
    return state.status && state.status.control ? state.status.control : null;
  }

  function active() {
    return state.status && state.status.active ? state.status.active : null;
  }

  /** 所有本机主动远控的会话（一台设备一条），用于多标签提示与逐条断开。 */
  function actives() {
    var list = state.status && Array.isArray(state.status.actives) ? state.status.actives : [];
    if (list.length) return list;
    var one = active();
    return one && one.direction === "out" ? [one] : [];
  }

  /** 找某台设备当前的主动会话（同一设备只允许一个）。 */
  function activeForPeer(peerId) {
    if (!peerId) return null;
    var list = actives();
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].peerId === peerId) return list[i];
    }
    return null;
  }

  /* ======================= 渲染 ======================= */

  var PAGE_META = {
    home: {
      kicker: "REMOTE CONTROL",
      title: "远程控制",
      desc: "用控制码和密码连接同一局域网内的设备，或让其他设备控制本机。",
    },
    devices: {
      kicker: "DEVICES",
      title: "设备列表",
      desc: "自动发现附近设备，管理连接过的历史与凭据。",
    },
    logs: {
      kicker: "SECURITY AUDIT",
      title: "安全日志",
      desc: "每一次远控认证都会记录在案，失败原因可追溯到错误码。",
    },
    settings: {
      kicker: "SETTINGS",
      title: "设置",
      desc: "设备名称、服务端口、密码轮换与安全凭据。",
    },
  };

  function renderPage() {
    var meta = PAGE_META[state.page] || PAGE_META.home;
    $("page-kicker").textContent = meta.kicker;
    $("page-title").textContent = meta.title;
    $("page-desc").textContent = meta.desc;
    ["home", "devices", "logs", "settings"].forEach(function (p) {
      var section = $("page-" + p);
      if (section) section.hidden = p !== state.page;
    });
    Array.prototype.forEach.call(document.querySelectorAll(".lr-nav-item[data-page]"), function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-page") === state.page);
    });
  }

  function renderShell() {
    var st = state.status;
    if (!st) return;
    if (!alive()) { cleanup(); return; }
    var device = st.device || {};
    var ctl = st.control || {};
    var svc = st.service || {};
    var activeInfo = st.active;

    $("side-device-name").textContent = device.name || "我的电脑";
    var idText = String(device.id || "");
    $("side-device-id").textContent = idText.slice(0, 6) + "… · 本机";
    $("side-dot").className = "lr-dot " + (svc.running ? "ok" : svc.enabled ? "idle" : "bad");
    $("side-service").textContent = svc.running ? "在线" : svc.enabled ? "未启动" : "已关闭";

    var pill = $("service-pill");
    if (!svc.enabled) {
      pill.className = "lr-service-pill off";
      pill.querySelector("span").textContent = "服务已关闭";
      pill.title = "远控服务已关闭，本机不接受连接";
    } else if (!svc.running) {
      pill.className = "lr-service-pill warn";
      pill.querySelector("span").textContent = "服务未启动";
      pill.title = svc.error || "服务未启动";
    } else {
      pill.className = "lr-service-pill";
      pill.querySelector("span").textContent = "服务运行中";
      pill.title = "TCP " + (svc.listenPort || "—") + " · UDP " + (svc.udpPort || "—");
    }

    $("nav-device-count").textContent = String((st.history || []).length);

    // 首页本机信息
    $("device-chip").textContent = device.name || "本机";
    $("control-code").textContent = ctl.codeFormatted || "— — —";
    $("temp-password").textContent = ctl.tempPasswordFormatted || "— — — —";
    $("temp-countdown").textContent = ctl.tempExpiresAt ? countdownText(ctl.tempExpiresAt) : "—";
    $("fixed-state").textContent = ctl.fixedPasswordSet ? "已设置" : "未设置";
    $("fixed-state").className = ctl.fixedPasswordSet ? "" : "muted";
    $("listen-port").textContent = svc.listenPort || ctl.listenPort || "—";
    $("discovery-state").textContent = svc.discoveryOk ? "局域网发现已开启" : "仅支持 IP 直连";
    $("allow-toggle").checked = Boolean(svc.allowControl);
    $("allow-label").textContent = svc.allowControl ? "已允许" : "已关闭";

    // 活动会话提示（支持同时远控多台）
    var banner = $("global-banner");
    var outList = actives();
    if (activeInfo) {
      var dirText;
      if (activeInfo.direction === "out") {
        dirText = outList.length > 1
          ? "正在远控 <b>" + outList.length + " 台设备</b> · " + esc(outList.map(function (a) {
            return a.peerName || a.host || "设备";
          }).join("、"))
          : "正在远控 <b>" + esc(activeInfo.peerName || activeInfo.host) + "</b>";
      } else {
        dirText = "本机正在被 <b>" + esc(activeInfo.peerName || activeInfo.host) + "</b> 控制 · 可按 <b>Ctrl+Alt+Shift+X</b> 结束";
      }
      banner.hidden = false;
      banner.className = "lr-banner";
      banner.innerHTML = '<span>' + dirText + '</span>' +
        '<button type="button" class="lr-text-btn" data-action="open-session">打开会话</button>' +
        (activeInfo.direction === "in"
          ? '<button type="button" class="lr-text-btn danger" data-action="disconnect-active">断开</button>'
          : '<button type="button" class="lr-text-btn danger" data-action="disconnect-all">全部断开</button>');
    } else {
      banner.hidden = true;
      banner.innerHTML = "";
    }

    renderHistory($("history-list"), st.history || [], false);
    renderHistory($("device-history"), st.history || [], true);
    renderPeers(st.peers || []);
    renderAudit(st.audit || []);
    renderConnectMode();
    renderSettingsFromStatus();
  }

  function historyRow(h, isDevicePage) {
    var online = Boolean(h.online);
    var liveSession = activeForPeer(h.id);
    var isActive = Boolean(liveSession);
    var name = h.name || h.host || "未知设备";
    var initial = String(name).slice(0, 1).toUpperCase();
    var modeText = h.authMode === "fixed" ? "固定密码" : "临时密码";
    // 控制中时按钮直接变成“断开”，不要只给一个禁用的“控制中”按钮。
    var btnText = isActive ? "断开" : online ? "立即连接" : "尝试连接";
    var btnAction = isActive ? "disconnect-peer" : "history-connect";
    var btnClass = isActive ? "lr-ghost danger" : "lr-ghost";
    return '<div class="lr-hist-row" data-history-id="' + esc(h.id) + '">' +
      '<div class="lr-hist-avatar">' + esc(initial) + '</div>' +
      '<div class="lr-hist-main"><strong>' + esc(name) + '</strong><span>' +
      esc(h.host || "") + (h.port ? ":" + esc(h.port) : "") + ' · ' + esc(formatRelative(h.lastConnectedAt)) +
      '</span></div>' +
      '<span class="lr-hist-state ' + (isActive ? "online" : "") + '"><i class="lr-dot ' + (online || isActive ? "ok" : "idle") + '"></i>' +
      (isActive ? "控制中" : online ? "在线" : "离线") + '</span>' +
      '<span class="lr-hist-tag">' + modeText + '</span>' +
      '<button type="button" class="' + btnClass + '" data-action="' + btnAction + '"' +
      (isActive ? ' data-session="' + esc(liveSession.sessionId) + '" title="断开这台设备的远控"' : '') + '>' + btnText + '</button>' +
      '<button type="button" class="lr-icon-btn small" data-action="history-remove" title="删除这条历史"><svg><use href="#i-trash"></use></svg></button>' +
      '</div>';
  }

  function renderHistory(container, list, isDevicePage) {
    if (!container) return;
    if (!list.length) {
      container.innerHTML = '<div class="lr-empty"><svg><use href="#i-devices"></use></svg>' +
        '<strong>还没有连接记录</strong><span>连接成功后会出现在这里，在线设备可一键重连。</span></div>';
      return;
    }
    container.innerHTML = list.map(function (h) { return historyRow(h, isDevicePage); }).join("");
  }

  function renderPeers(peers) {
    var grid = $("peer-grid");
    if (!grid) return;
    if (!peers.length) {
      grid.innerHTML = '<div class="lr-empty" style="grid-column:1/-1"><svg><use href="#i-search"></use></svg>' +
        '<strong>附近还没有发现设备</strong><span>确认双方在同一局域网、对方已开启远控服务；也可以直接输入 IP 连接。</span></div>';
      return;
    }
    grid.innerHTML = peers.map(function (p) {
      var liveSession = activeForPeer(p.id);
      var isActive = Boolean(liveSession);
      return '<div class="lr-peer-card" data-peer-id="' + esc(p.id) + '">' +
        '<div class="lr-peer-icon"><svg><use href="#i-monitor"></use></svg></div>' +
        '<div class="lr-peer-main"><strong>' + esc(p.name || "局域网设备") + '</strong><span>' +
        esc(p.host || "") + ":" + esc(p.port || 45931) + '</span></div>' +
        (isActive ? '<span class="lr-hist-state online"><i class="lr-dot ok"></i>控制中</span>' : '') +
        '<button type="button" class="lr-ghost' + (isActive ? " danger" : "") + '" data-action="' +
        (isActive ? "disconnect-peer" : "peer-connect") + '"' +
        (isActive ? ' data-session="' + esc(liveSession.sessionId) + '" title="断开这台设备的远控"' : '') +
        '>' + (isActive ? "断开" : "连接") + '</button>' +
        '</div>';
    }).join("");
  }

  function auditText(a) {
    var dir = a.type === "in" ? "被控连接" : "主动连接";
    var result = a.result === "ok" ? "认证成功" : "认证失败";
    var detail = a.error ? " · " + (a.error || "") : "";
    return dir + " · " + result + detail;
  }

  function renderAudit(list) {
    var el = $("audit-list");
    if (!el) return;
    if (!list.length) {
      el.innerHTML = '<div class="lr-empty"><svg><use href="#i-shield"></use></svg>' +
        '<strong>暂无安全日志</strong><span>连接成功或失败后，这里会留下可追溯的记录。</span></div>';
      return;
    }
    el.innerHTML = list.map(function (a) {
      var ok = a.result === "ok";
      return '<div class="lr-log-row">' +
        '<div class="lr-log-icon ' + (ok ? "" : "bad") + '"><svg><use href="#' + (ok ? "i-check" : "i-x") + '"></use></svg></div>' +
        '<div class="lr-log-main"><strong>' + esc(auditText(a)) + '</strong><span>' +
        esc(a.peerName || "") + (a.host ? " · " + esc(a.host) : "") + '</span></div>' +
        '<span class="lr-log-time">' + esc(formatClock(a.at)) + '</span>' +
        '</div>';
    }).join("");
  }

  function renderConnectMode() {
    Array.prototype.forEach.call(document.querySelectorAll("#auth-mode button"), function (b) {
      b.classList.toggle("active", b.getAttribute("data-mode") === state.mode);
    });
    var label = state.mode === "fixed" ? "固定密码" : "临时密码";
    $("password-label").textContent = label;
    $("connect-password").placeholder = state.mode === "fixed"
      ? "输入对方设置的固定密码"
      : "输入对方当前临时密码";
    $("connect-hint").textContent = state.mode === "fixed"
      ? "固定密码不会自动轮换；查看器侧的凭据会用 Windows DPAPI 加密保存。"
      : "临时密码会轮换，对方更换后需要重新输入。";
  }

  function renderSettingsFromStatus() {
    var st = state.status;
    if (!st) return;
    var svc = st.service || {};
    var ctl = st.control || {};
    if (!$("set-service")) return;
    // 只在用户没有正在编辑设置时同步，避免把输入框里的内容冲掉。
    var focusInSettings = document.activeElement && document.activeElement.closest && document.activeElement.closest("#page-settings");
    if (focusInSettings && state.settingsDirty) return;
    $("set-service").checked = Boolean(svc.enabled);
    $("set-allow").checked = Boolean(svc.allowControl);
    $("fixed-setting-state").textContent = ctl.fixedPasswordSet
      ? "已设置。对方可凭固定密码免输临时密码，查看器凭据由 DPAPI 保护。"
      : "未设置。设置后对方可用固定密码免输临时密码。";
    $("temp-setting-state").textContent = "每 " + (ctl.rotateMinutes || 30) + " 分钟自动更换，对方需要重新输入。";
    if (!state.settingsDirty) {
      $("set-name").value = (st.device && st.device.name) || "";
      $("set-listen-port").value = String(svc.listenPortConfigured || svc.listenPort || "");
      $("set-udp-port").value = String(svc.udpPort || "");
      $("set-rotate").value = String(ctl.rotateMinutes || 30);
      if ($("set-quality") && st.captureQuality) $("set-quality").value = st.captureQuality.quality || "original";
      if ($("set-fps") && st.captureQuality) $("set-fps").value = String(st.captureQuality.fps || 60);
    }
  }

  function fillSettingsForm(settings) {
    if (!settings) return;
    $("set-name").value = settings.deviceName || "";
    $("set-service").checked = Boolean(settings.serviceEnabled);
    $("set-allow").checked = Boolean(settings.allowControl);
    $("set-listen-port").value = String(settings.listenPort || "");
    $("set-udp-port").value = String(settings.udpPort || "");
    $("set-rotate").value = String(settings.rotateMinutes || 30);
    if ($("set-quality")) $("set-quality").value = settings.captureQuality || "original";
    if ($("set-fps")) $("set-fps").value = String(settings.captureFps || 60);
    state.settingsDirty = false;
  }

  /* ======================= 数据刷新 ======================= */

  function applyStatus(st) {
    if (!st || typeof st !== "object") return;
    // 宿主后台更新/重连时会重复下发同一份状态；不比较就直接 renderShell
    // 会每 5 秒重排一次历史/设备/日志列表，表现为界面“卡一下”。
    var key = "";
    try { key = JSON.stringify(st); } catch (e) { /* ignore */ }
    if (key && key === state.lastStatusKey) return;
    state.lastStatusKey = key;
    state.status = st;
    renderShell();
  }

  async function refresh(silent) {
    if (state.refreshing) return;
    if (document.hidden) return;
    state.refreshing = true;
    try {
      var st = await call("status");
      if (!alive()) return;
      if (st && st.ok === false) throw new Error(st.message || "读取状态失败");
      applyStatus(st);
    } catch (e) {
      if (!silent) toast("刷新状态失败：" + errorText(e), true);
    } finally {
      state.refreshing = false;
    }
  }

  function subscribe() {
    if (!ms.backend || typeof ms.backend.onNotification !== "function") return;
    var handlers = {
      status: function (p) { applyStatus(p); },
      "peers-changed": function (p) {
        if (state.status) state.status.peers = (p && p.peers) || [];
        renderShell();
      },
      "password-changed": function (p) {
        if (state.status) state.status.control = p;
        renderShell();
        toast("本机密码/控制码已更新");
      },
      "session-start": function (p) {
        void refresh(true);
        toast((p && p.direction === "out" ? "已连接到 " : "已接受来自 ") + ((p && p.peerName) || "设备") + " 的远控");
      },
      "session-end": function (p) {
        // 会话窗口自己管理标签：某台断开只关那一个标签，全部结束才关窗口。
        // 主面板这里只负责刷新状态，不再主动关窗（否则会误杀其它标签）。
        if (p && p.direction === "out" && state.sessionWindowId && p.sessionId === state.sessionWindowId) {
          state.sessionWindowId = "";
        }
        void refresh(true);
        toast("远控会话已结束" + (p && p.peerName ? " · " + p.peerName : "") + (p && p.reason ? "：" + p.reason : ""));
      },
      audit: function (p) {
        if (state.status && p && p.entry) {
          state.status.audit = [p.entry].concat(state.status.audit || []).slice(0, 30);
          renderShell();
        }
      },
      toast: function (p) {
        toast((p && p.text) || "", p && p.kind === "error");
      },
    };
    Object.keys(handlers).forEach(function (name) {
      try {
        var off = ms.backend.onNotification(name, handlers[name]);
        if (typeof off === "function") state.offs.push(off);
      } catch (e) {
        /* 某个通知不可用不影响其它 */
      }
    });
  }

  /* ======================= 连接流程 ======================= */

  function setConnectError(text) {
    var el = $("connect-error");
    if (!el) return;
    if (!text) { el.hidden = true; el.textContent = ""; return; }
    el.hidden = false;
    el.textContent = text;
  }

  function setBusy(busy) {
    state.busy = busy;
    var btn = $("connect-btn");
    if (btn) {
      btn.disabled = busy;
      btn.querySelector("span").textContent = busy ? "连接中…" : "连接";
    }
  }

  async function openSessionWindow(session) {
    try {
      var r = await ms.ui.openWindow({
        entry: "ui/session.html",
        title: "远控 · " + (session.peerName || session.host || "远程设备"),
        width: 1280,
        height: 800,
        isolated: false,
      });
      if (r === false) throw new Error("宿主拒绝了窗口打开请求");
      state.sessionWindowLabel = typeof r === "string" ? r : "";
      state.sessionWindowId = session.sessionId || "";
    } catch (e) {
      setConnectError("会话已建立，但无法打开独立窗口：" + errorText(e));
      toast("会话已建立，打开窗口失败", true);
    }
  }

  /** 关闭远控独立窗口。插件详情页和会话窗口都在 Tauri 主进程里，
   * `plugin:window|close` 对 `plugin-win-*` 有授权；这样即使会话窗口的
   * WebView 已经卡死/黑屏，主面板也能把残留的宿主窗口一起关掉。 */
  function closeSessionWindow() {
    var label = state.sessionWindowLabel;
    state.sessionWindowLabel = "";
    state.sessionWindowId = "";
    if (!label) return;
    try {
      var internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === "function") {
        void Promise.resolve(internals.invoke("plugin:window|close", { label: label })).catch(function () { /* 窗口可能已自行关闭 */ });
        return;
      }
    } catch (e) { /* ignore */ }
    // 浏览器预览没有 Tauri 窗口 API，不需要处理。
  }

  async function manualConnect() {
    if (state.busy) return;
    setConnectError("");
    var host = String($("connect-host").value || "").trim();
    var port = Number(String($("connect-port").value || "").trim() || 45931);
    var code = String($("connect-code").value || "").replace(/[\s-]/g, "");
    var password = String($("connect-password").value || "");
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
      setConnectError("请输入对方的 IPv4 地址，例如 192.168.1.23。");
      return;
    }
    if (!/^\d{9}$/.test(code)) {
      setConnectError("控制码是 9 位数字，请检查输入。");
      return;
    }
    if (!password) {
      setConnectError(state.mode === "fixed" ? "请输入对方的固定密码。" : "请输入对方的临时密码。");
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setConnectError("端口不合法。");
      return;
    }
    setBusy(true);
    try {
      var r = await call("remote.connect", {
        host: host,
        port: port,
        code: code,
        authMode: state.mode,
        password: password,
        quality: state.quality,
        fps: state.fps,
      });
      if (!r || !r.ok) {
        setConnectError(friendlyError(r && r.code, r && r.message));
        return;
      }
      setConnectError("");
      $("connect-password").value = "";
      toast("连接成功");
      await refresh(true);
      await openSessionWindow(r.session || {});
    } catch (e) {
      setConnectError("连接失败：" + errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function historyParams(h, password, mode) {
    var authMode = mode || (h.authMode === "fixed" ? "fixed" : "temp");
    var params = {
      peerId: h.id,
      host: h.host || "",
      port: Number(h.port) || 0,
      code: h.lastCode || "",
      authMode: authMode,
      quality: state.quality,
      fps: state.fps,
      // 用户重新输入密码时不带旧 epoch：让服务端用当前临时密码验证，
      // 否则旧的 epoch 会在本地预检阶段再次被判为过期。
      passwordEpoch: password ? 0 : (h.passwordEpoch || 0),
    };
    if (password) params.password = password;
    return params;
  }

  async function attemptHistory(h, inputPassword) {
    if (state.busy) return;
    var password = inputPassword || "";
    var mode = h.authMode === "fixed" ? "fixed" : "temp";
    var triedFixedFallback = false;
    var attempts = 0;
    while (attempts < 4) {
      attempts += 1;
      setBusy(true);
      setConnectError("");
      var r = null;
      try {
        r = await call("remote.connect", historyParams(h, password, mode));
      } catch (e) {
        setBusy(false);
        setConnectError("连接失败：" + errorText(e));
        toast("连接失败", true);
        return;
      }
      setBusy(false);
      if (r && r.ok) {
        toast("连接成功");
        await refresh(true);
        await openSessionWindow(r.session || {});
        return;
      }
      var code = r && r.code;
      var message = friendlyError(code, r && r.message);
      if (code === "E_PASSWORD_STALE" || code === "E_BAD_PASSWORD" || code === "E_PASSWORD_REQUIRED" || code === "E_NO_FIXED_PASSWORD") {
        // 历史记录只记得上次用的是临时密码；对方后来可能设置了固定密码。
        // 用户输入同一个密码时先自动换固定模式再试一次，避免“固定密码怎么都连不上”。
        if (mode !== "fixed" && password && !triedFixedFallback) {
          triedFixedFallback = true;
          mode = "fixed";
          continue;
        }
        var again = await promptPassword({
          title: "输入密码",
          desc: "连接到「" + (h.name || h.host) + "」。" + message,
          detail: code === "E_PASSWORD_STALE" ? "对方临时密码已更换，历史里的旧密码已失效；如果对方设置了固定密码，可以在下方切换固定模式。" : "",
          mode: mode === "fixed" ? "fixed" : "temp",
          entry: h,
          value: password || "",
          allowFixedSwitch: true,
        });
        if (!again) return;
        password = again.value;
        mode = again.mode;
        triedFixedFallback = mode === "fixed";
        continue;
      }
      setConnectError(message);
      toast(message, true);
      return;
    }
  }

  async function connectHistory(id) {
    var h = (state.status && state.status.history || []).find(function (x) { return x.id === id; });
    if (!h) return;
    if (!h.lastCode) {
      toast("这条历史缺少控制码，请在上方手动输入对方控制码。", true);
      return;
    }
    // 先尝试历史里 DPAPI 保护的派生凭据；临时密码轮换会由后台返回
    // E_PASSWORD_STALE，再弹窗要求输入新密码。固定密码通常可直接连上。
    await attemptHistory(h, "");
  }

  /* ======================= 密码弹窗 ======================= */

  function promptPassword(opts) {
    return new Promise(function (resolve) {
      state.modal = { opts: opts, resolve: resolve, mode: opts.mode === "fixed" ? "fixed" : "temp" };
      $("modal-title").textContent = opts.title || "输入密码";
      $("modal-desc").textContent = opts.desc || "";
      var meta = $("modal-meta");
      if (opts.detail) { meta.hidden = false; meta.textContent = opts.detail; }
      else { meta.hidden = true; meta.textContent = ""; }
      var modeRow = $("modal-mode-row");
      if (modeRow) modeRow.hidden = !opts.allowFixedSwitch;
      renderModalMode();
      var input = $("modal-input");
      input.type = "password";
      input.value = opts.value || "";
      $("modal-error").hidden = true;
      $("modal-error").textContent = "";
      $("modal").hidden = false;
      setTimeout(function () { try { input.focus(); input.select(); } catch (e) { /* ignore */ } }, 20);
    });
  }

  function renderModalMode() {
    var modal = state.modal;
    if (!modal) return;
    var mode = modal.mode === "fixed" ? "fixed" : "temp";
    Array.prototype.forEach.call(document.querySelectorAll("#modal-mode button"), function (b) {
      b.classList.toggle("active", b.getAttribute("data-mode") === mode);
    });
    $("modal-field-label").textContent = mode === "fixed" ? "固定密码（8–32 位）" : "临时密码（8 位，可带 -）";
    $("modal-input").placeholder = mode === "fixed" ? "输入固定密码" : "例如 AB2CD3EF";
    $("modal-input").value = modal.opts && modal.opts.value && modal.opts.mode === mode ? modal.opts.value : $("modal-input").value;
  }

  function closeModal(value) {
    var modal = state.modal;
    state.modal = null;
    $("modal").hidden = true;
    if (modal && typeof modal.resolve === "function") {
      modal.resolve(value == null ? null : { value: value, mode: modal.mode });
    }
  }

  function submitModal() {
    var modal = state.modal;
    if (!modal) return;
    var value = String($("modal-input").value || "");
    var mode = modal.mode === "fixed" ? "fixed" : "temp";
    if (!value.trim()) {
      $("modal-error").hidden = false;
      $("modal-error").textContent = "密码不能为空。";
      return;
    }
    if (mode === "fixed" && value.length < 8) {
      $("modal-error").hidden = false;
      $("modal-error").textContent = "固定密码至少 8 个字符。";
      return;
    }
    if (mode === "fixed" && value.length > 32) {
      $("modal-error").hidden = false;
      $("modal-error").textContent = "固定密码最多 32 个字符。";
      return;
    }
    closeModal(value);
  }

  /* ======================= 设置/操作 ======================= */

  async function setAllow(checked) {
    try {
      var r = await call("settings.set", { allowControl: Boolean(checked) });
      if (r && r.status) applyStatus(r.status);
      toast(checked ? "已允许其他设备控制本机" : "已关闭被控，新连接会被拒绝");
    } catch (e) {
      toast("保存失败：" + errorText(e), true);
      await refresh(true);
    }
  }

  async function rotateTemp() {
    try {
      await call("password.rotateTemp");
      await refresh(true);
      toast("临时密码已更换");
    } catch (e) {
      toast("更换失败：" + errorText(e), true);
    }
  }

  async function setFixedPassword() {
    var pwd = await promptPassword({
      title: "设置固定密码",
      desc: "设置后，知道控制码和这个密码的设备可以免输临时密码直接连接本机。",
      detail: "固定密码只保存 scrypt 派生值，不保存明文。",
      mode: "fixed",
    });
    if (!pwd) return;
    try {
      await call("password.setFixed", { password: pwd.value });
      await refresh(true);
      toast("固定密码已设置");
    } catch (e) {
      toast("设置失败：" + errorText(e), true);
    }
  }

  async function regenerateCode() {
    if (!window.confirm("更换控制码后，旧控制码会立即失效；已保存历史的设备需要更新控制码。确定继续？")) return;
    try {
      await call("code.regenerate");
      await refresh(true);
      toast("控制码已更换");
    } catch (e) {
      toast("更换失败：" + errorText(e), true);
    }
  }

  async function saveSettings() {
    var body = {
      deviceName: String($("set-name").value || "").trim(),
      serviceEnabled: Boolean($("set-service").checked),
      allowControl: Boolean($("set-allow").checked),
      listenPort: Number($("set-listen-port").value),
      udpPort: Number($("set-udp-port").value),
      rotateMinutes: Number($("set-rotate").value),
      captureQuality: $("set-quality") ? $("set-quality").value : "original",
      captureFps: Number($("set-fps") ? $("set-fps").value : 60),
    };
    if (!body.deviceName) { toast("设备名称不能为空", true); return; }
    try {
      var r = await call("settings.set", body);
      state.settingsDirty = false;
      if (r && r.status) applyStatus(r.status);
      $("settings-hint").textContent = "已保存";
      toast("设置已保存");
      setTimeout(function () { if (alive()) $("settings-hint").textContent = ""; }, 2500);
    } catch (e) {
      toast("保存失败：" + errorText(e), true);
    }
  }

  async function removeHistory(id) {
    try {
      await call("history.remove", { id: id });
      await refresh(true);
      toast("已删除这条历史");
    } catch (e) {
      toast("删除失败：" + errorText(e), true);
    }
  }

  async function disconnectSession(sessionId) {
    if (!sessionId) return;
    try {
      await call("remote.disconnect", { sessionId: sessionId });
      await refresh(true);
      toast("已断开这台设备");
    } catch (e) {
      toast("断开失败：" + errorText(e), true);
    }
  }

  async function disconnectActive() {
    var a = active();
    if (!a) return;
    if (a.direction === "out") {
      await disconnectSession(a.sessionId);
      return;
    }
    try {
      await call("remote.disconnect", { sessionId: a.sessionId });
      await refresh(true);
      toast("已断开远控会话");
    } catch (e) {
      toast("断开失败：" + errorText(e), true);
    }
  }

  async function disconnectAll() {
    var list = actives();
    if (!list.length) return;
    try {
      await call("remote.disconnectAll", {});
      await refresh(true);
      toast(list.length > 1 ? "已断开全部 " + list.length + " 台设备" : "已断开远控会话");
    } catch (e) {
      toast("断开失败：" + errorText(e), true);
    }
  }

  async function openActiveSession() {
    var a = active();
    if (!a) return;
    if (a.direction !== "out") {
      toast("当前是本机被控会话，请在对方设备上查看画面");
      return;
    }
    var info = null;
    try { info = await call("remote.sessionInfo", { sessionId: a.sessionId }); } catch (e) { /* ignore */ }
    await openSessionWindow(info && info.ok ? info : { peerName: a.peerName, host: a.host });
  }

  /* ======================= 事件 ======================= */

  function bind() {
    if (ms.ui && typeof ms.ui.setHeight === "function") {
      try { ms.ui.setHeight(600); } catch (e) { /* ignore */ }
    }

    Array.prototype.forEach.call(document.querySelectorAll(".lr-nav-item[data-page]"), function (btn) {
      btn.addEventListener("click", function () {
        var page = btn.getAttribute("data-page");
        if (!page) return;
        state.page = page;
        renderPage();
        if (page === "settings") {
          call("settings.get").then(function (r) {
            if (r && r.settings) {
              state.settings = r.settings;
              fillSettingsForm(r.settings);
              if (r.status) applyStatus(r.status);
            }
          }).catch(function (e) { toast("读取设置失败：" + errorText(e), true); });
        }
        if (page === "devices" || page === "logs") void refresh(true);
      });
    });

    $("refresh-btn").addEventListener("click", function () { void refresh(false); });
    $("history-refresh").addEventListener("click", function () { void refresh(false); });
    $("peers-refresh").addEventListener("click", function () {
      call("peers.refresh").then(function (r) {
        if (r && r.peers && state.status) { state.status.peers = r.peers; renderShell(); }
        toast("已发送发现请求");
      }).catch(function (e) { toast("刷新失败：" + errorText(e), true); });
    });

    $("allow-toggle").addEventListener("change", function (e) { void setAllow(e.target.checked); });
    $("connect-btn").addEventListener("click", function () { void manualConnect(); });
    $("connect-password").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); void manualConnect(); }
    });
    $("connect-code").addEventListener("input", function () {
      var digits = String(this.value || "").replace(/\D/g, "").slice(0, 9);
      if (digits.length > 3) this.value = digits.slice(0, 3) + " " + digits.slice(3, 6) + (digits.length > 6 ? " " + digits.slice(6) : "");
      else this.value = digits;
    });
    Array.prototype.forEach.call(document.querySelectorAll("#auth-mode button"), function (btn) {
      btn.addEventListener("click", function () {
        state.mode = btn.getAttribute("data-mode") === "fixed" ? "fixed" : "temp";
        renderConnectMode();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll("#connect-quality button"), function (btn) {
      btn.addEventListener("click", function () {
        state.quality = btn.getAttribute("data-quality") || "original";
        Array.prototype.forEach.call(document.querySelectorAll("#connect-quality button"), function (b) {
          b.classList.toggle("active", b === btn);
        });
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll("#connect-fps button"), function (btn) {
      btn.addEventListener("click", function () {
        state.fps = Number(btn.getAttribute("data-fps")) || 60;
        Array.prototype.forEach.call(document.querySelectorAll("#connect-fps button"), function (b) {
          b.classList.toggle("active", b === btn);
        });
      });
    });
    $("password-eye").addEventListener("click", function () {
      var input = $("connect-password");
      input.type = input.type === "password" ? "text" : "password";
    });

    $("settings-save").addEventListener("click", function () { void saveSettings(); });
    ["set-name", "set-service", "set-allow", "set-listen-port", "set-udp-port", "set-rotate", "set-quality", "set-fps"].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener("input", function () { state.settingsDirty = true; });
      el.addEventListener("change", function () { state.settingsDirty = true; });
    });

    app.addEventListener("click", function (e) {
      var target = e.target.closest ? e.target.closest("[data-action],[data-copy],[data-history-id]") : null;
      if (!target) return;
      var action = target.getAttribute("data-action");
      var copy = target.getAttribute("data-copy");
      if (copy) {
        var ctl = currentControl();
        copyText(copy === "code" ? (ctl && ctl.codeFormatted) : (ctl && ctl.tempPasswordFormatted), target);
      }
      if (action === "rotate-temp") { void rotateTemp(); return; }
      if (action === "set-fixed") { void setFixedPassword(); return; }
      if (action === "regen-code") { void regenerateCode(); return; }
      if (action === "open-session") { void openActiveSession(); return; }
      if (action === "disconnect-active") { void disconnectActive(); return; }
      if (action === "disconnect-all") { void disconnectAll(); return; }
      if (action === "disconnect-peer") {
        void disconnectSession(target.getAttribute("data-session"));
        return;
      }
      if (action === "history-remove") {
        var hid = target.closest("[data-history-id]");
        if (hid) void removeHistory(hid.getAttribute("data-history-id"));
        return;
      }
      if (action === "history-connect") {
        var row = target.closest("[data-history-id]");
        if (row) void connectHistory(row.getAttribute("data-history-id"));
        return;
      }
      if (action === "peer-connect") {
        var peer = target.closest("[data-peer-id]");
        var p = (state.status && state.status.peers || []).find(function (x) { return x.id === (peer && peer.getAttribute("data-peer-id")); });
        if (!p) return;
        state.page = "home";
        renderPage();
        $("connect-host").value = p.host || "";
        $("connect-port").value = String(p.port || 45931);
        $("connect-code").value = "";
        $("connect-password").value = "";
        $("connect-code").focus();
        toast("已填入对方 IP，请输入控制码与密码");
      }
    });

    $("history-clear").addEventListener("click", function () {
      if (!window.confirm("清空所有连接历史？固定密码凭据也会一并删除。")) return;
      call("history.clear").then(function () { return refresh(true); }).then(function () { toast("历史已清空"); })
        .catch(function (e) { toast("清空失败：" + errorText(e), true); });
    });
    $("audit-clear").addEventListener("click", function () {
      if (!window.confirm("清空安全日志？")) return;
      call("audit.clear").then(function () { return refresh(true); }).then(function () { toast("日志已清空"); })
        .catch(function (e) { toast("清空失败：" + errorText(e), true); });
    });

    $("modal-close").addEventListener("click", function () { closeModal(null); });
    $("modal-cancel").addEventListener("click", function () { closeModal(null); });
    $("modal-ok").addEventListener("click", submitModal);
    Array.prototype.forEach.call(document.querySelectorAll("#modal-mode button"), function (b) {
      b.addEventListener("click", function () {
        if (!state.modal) return;
        state.modal.mode = b.getAttribute("data-mode") === "fixed" ? "fixed" : "temp";
        renderModalMode();
      });
    });
    $("modal-input").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); submitModal(); }
    });
    $("modal").addEventListener("click", function (e) {
      if (e.target === $("modal")) closeModal(null);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && state.modal) closeModal(null);
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) void refresh(true);
    });
  }

  /* ======================= 启动 ======================= */

  async function boot() {
    if (ms.ui && typeof ms.ui.setHeight === "function") {
      try { ms.ui.setHeight(600); } catch (e) { /* ignore */ }
    }
    bind();
    renderPage();
    try {
      await call("init");
    } catch (e) {
      toast("后台启动失败：" + errorText(e), true);
    }
    await refresh(true);
    subscribe();
    state.pollTimer = setInterval(function () {
      if (!alive()) { cleanup(); return; }
      if (document.hidden || state.busy || state.modal) return;
      void refresh(true);
    }, 12000);
    state.countdownTimer = setInterval(function () {
      if (!alive()) { cleanup(); return; }
      var ctl = currentControl();
      var el = $("temp-countdown");
      if (el && ctl && ctl.tempExpiresAt) el.textContent = countdownText(ctl.tempExpiresAt);
    }, 1000);
    // 宿主销毁会话时调用（inlay 摘除 DOM 不会触发 pagehide，旧脚本必须能被回收，
    // 否则它的 1 秒定时器会一直往新挂载的同一个元素里写旧状态）。
    if (host && typeof host === "object") {
      try { host.__msPluginCleanup = cleanup; } catch (e) { /* ignore */ }
    }
    window.addEventListener("pagehide", cleanup, { once: true });
  }

  function cleanup() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    state.pollTimer = null;
    state.countdownTimer = null;
    (state.offs || []).forEach(function (off) { try { off(); } catch (e) { /* ignore */ } });
    state.offs = [];
  }

  void boot();
})(ms, env, plugin, host);
