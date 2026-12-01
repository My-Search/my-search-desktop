/**
 * 局域网互传 —— 前端入口脚本
 *
 * 宿主以 new Function("ms","onSubKeyword",...,code) 注入执行；
 * ms / ms.backend.call / ms.backend.onNotification 都是宿主运行时提供的。
 *
 * 数据流：后端是唯一权威。界面只做三件事：
 *   1. 展示 status 快照（设备、进行中、历史、服务状态）；
 *   2. 把用户操作转成 RPC（发送 / 接收确认 / 设置 / 信任）；
 *   3. 订阅后端通知做实时刷新，另用 5s 轮询兜底。
 */
(function (ms, env, plugin, host, keyword, inputValue, onSubKeyword, md2html, openExternal) {
  "use strict";

  var appEl = document.getElementById("app");
  if (!appEl) return;

  /* ======================= DOM ======================= */

  var dom = {};
  [
    "lt-badge", "lt-device-line", "lt-refresh", "lt-banner",
    "lt-drop-overlay",
    "lt-pending", "lt-pending-meta", "lt-pending-empty", "lt-pick-files", "lt-pick-folder", "lt-clear-pending",
    "lt-peers", "lt-peers-meta", "lt-peers-empty", "lt-peers-refresh", "lt-manual-addr", "lt-manual-add",
    "lt-active-wrap", "lt-active", "lt-active-meta",
    "lt-history", "lt-history-meta", "lt-history-empty", "lt-history-clear",
    "lt-settings", "lt-settings-meta", "lt-settings-status",
    "lt-name", "lt-policy", "lt-dir", "lt-dir-pick", "lt-dir-open",
    "lt-enc", "lt-pass", "lt-pass-toggle", "lt-service", "lt-discovery",
    "lt-http-port", "lt-udp-port", "lt-save",
    "lt-offer", "lt-offer-sub", "lt-offer-files", "lt-offer-dir-line", "lt-offer-countdown",
    "lt-offer-reject", "lt-offer-trust", "lt-offer-accept"
  ].forEach(function (id) {
    dom[id] = document.getElementById(id);
  });

  function alive() {
    return document.body && document.body.contains(appEl);
  }

  /* ======================= 状态 ======================= */

  var state = {
    status: null,
    settings: null,
    peers: [],
    /** @type {Array<{path:string,name:string,isDir:boolean}>} */
    pending: [],
    transfers: [],
    history: [],
    offers: [],
    offerBusy: false,
    /** 已见过的搜索框附件 key（路径小写），避免重复事件把同一项反复加回待发送 */
    attachmentKeys: {},
    bannerTimer: null,
    pollTimer: null,
    tickTimer: null,
    settingsLoaded: false,
    offs: []
  };

  /* ======================= 工具 ======================= */

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;";
    });
  }

  function errorText(e) {
    if (!e) return "未知错误";
    return String(e.message || e);
  }

  function formatBytes(n) {
    var v = Number(n) || 0;
    if (v < 1024) return v + " B";
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + " MB";
    return (v / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function formatTime(ts) {
    var n = Number(ts);
    if (!n) return "";
    var d = new Date(n);
    if (isNaN(d.getTime())) return "";
    return (d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function baseName(p) {
    var s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
    var i = s.lastIndexOf("/");
    return i >= 0 ? s.slice(i + 1) : s;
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

  function showBanner(text, kind, sticky) {
    if (!dom["lt-banner"]) return;
    if (state.bannerTimer) {
      clearTimeout(state.bannerTimer);
      state.bannerTimer = null;
    }
    if (!text) {
      dom["lt-banner"].hidden = true;
      dom["lt-banner"].textContent = "";
      dom["lt-banner"].className = "lt-banner";
      return;
    }
    dom["lt-banner"].hidden = false;
    dom["lt-banner"].textContent = String(text);
    dom["lt-banner"].className = "lt-banner" + (kind ? " " + kind : "");
    if (!sticky && kind !== "error") {
      state.bannerTimer = setTimeout(function () {
        state.bannerTimer = null;
        if (!alive()) return;
        showBanner("", "", true);
      }, 4500);
    }
  }

  function isTrusted(peer) {
    if (!peer) return false;
    // 设置里的信任列表是权威：trust.add/remove 后服务端 peer 列表可能还没刷新
    if (peer.id && state.settings && Array.isArray(state.settings.trusted)) {
      return state.settings.trusted.some(function (t) {
        return t.id && t.id === peer.id;
      });
    }
    return Boolean(peer.trusted);
  }

  /* ======================= 状态应用 ======================= */

  function applyStatus(payload) {
    if (!payload || typeof payload !== "object") return;
    state.status = payload;
    state.peers = Array.isArray(payload.peers) ? payload.peers : [];
    state.transfers = Array.isArray(payload.transfers) ? payload.transfers : [];
    state.history = Array.isArray(payload.history) ? payload.history : [];
    if (state.settings && Array.isArray(payload.trusted)) state.settings.trusted = payload.trusted;
    syncOffers(payload.pending || []);
    renderHeader();
    renderPeers();
    renderActive();
    renderHistory();
    renderOffers();
    renderSettingsMeta();
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== "object") return;
    state.settings = settings;
    state.settingsLoaded = true;

    dom["lt-name"].value = settings.deviceName || "";
    dom["lt-policy"].value = settings.receivePolicy || "trusted";
    dom["lt-dir"].value = settings.receiveDir || "";
    dom["lt-enc"].checked = settings.encryption === true;
    dom["lt-pass"].value = settings.passphrase || "";
    dom["lt-service"].checked = settings.serviceEnabled !== false;
    dom["lt-discovery"].checked = settings.discovery !== false;
    dom["lt-http-port"].value = String(settings.httpPort == null ? 45921 : settings.httpPort);
    dom["lt-udp-port"].value = String(settings.udpPort == null ? 45920 : settings.udpPort);
    updatePassState();
    renderSettingsMeta();
    renderPeers();
    renderOffers();
  }

  function updatePassState() {
    var on = dom["lt-enc"].checked;
    dom["lt-pass"].disabled = !on;
    dom["lt-pass-toggle"].disabled = !on;
    if (!on) dom["lt-pass"].type = "password";
  }

  /* ======================= 头部 / 设置状态 ======================= */

  function renderHeader() {
    var s = state.status;
    if (!s) return;
    var svc = s.service || {};
    var device = s.device || {};
    var badge = dom["lt-badge"];
    var cls = "lt-badge";
    var text = "连接中";
    if (svc.error) {
      cls += " err";
      text = "服务异常";
    } else if (svc.enabled === false) {
      text = "已停止";
    } else if (svc.running) {
      cls += " ok";
      text = "运行中";
    } else {
      cls += " warn";
      text = "启动中";
    }
    badge.className = cls;
    badge.textContent = text;

    var parts = [device.name || "本机"];
    var addrs = Array.isArray(device.addresses) ? device.addresses : [];
    if (svc.running && svc.httpPort) {
      if (addrs.length > 0) {
        parts.push("本机 " + addrs.slice(0, 2).join(" / ") + ":" + svc.httpPort);
      } else {
        parts.push("端口 " + svc.httpPort);
      }
    }
    if (svc.enabled === false) parts.push("接收服务已关闭");
    else if (!svc.running) parts.push("接收服务未运行");
    else if (svc.discoveryEnabled) parts.push(svc.discoveryOk ? "自动发现已开启" : "自动发现异常");
    else parts.push("自动发现已关闭");
    if (svc.error) parts.push(svc.error);
    dom["lt-device-line"].textContent = parts.join(" · ");
  }

  function renderSettingsMeta() {
    if (!state.settings) return;
    var s = state.settings;
    var svc = (state.status && state.status.service) || {};
    var device = (state.status && state.status.device) || {};
    var addrs = Array.isArray(device.addresses) ? device.addresses : [];
    var meta = [];
    meta.push("本机名：" + (s.deviceName || "-"));
    if (addrs.length > 0 && svc.httpPort) meta.push("地址 " + addrs[0] + ":" + svc.httpPort);
    else if (svc.httpPort) meta.push("端口 " + svc.httpPort);
    dom["lt-settings-meta"].textContent = meta.join(" · ");
  }

  /* ======================= 待发送 ======================= */

  function normalizePicked(item) {
    if (typeof item === "string") {
      var s = item.trim();
      return s ? { path: s, name: baseName(s), isDir: false } : null;
    }
    if (!item || typeof item !== "object") return null;
    var p = String(item.path || "").trim();
    if (!p) return null;
    return {
      path: p,
      name: String(item.name || baseName(p)),
      isDir: item.isDir === true || item.kind === "folder" || item.kind === "dir"
    };
  }

  function addPending(items) {
    var seen = {};
    state.pending.forEach(function (p) { seen[p.path] = true; });
    var added = 0;
    (items || []).forEach(function (item) {
      var p = normalizePicked(item);
      if (!p || seen[p.path]) return;
      seen[p.path] = true;
      state.pending.push(p);
      added++;
    });
    if (added > 0) renderPending();
    return added;
  }

  function renderPending() {
    var box = dom["lt-pending"];
    var total = state.pending.length;
    dom["lt-pending-meta"].textContent = total > 0 ? "已选 " + total + " 项" : "";
    dom["lt-pending-empty"].hidden = total > 0;
    dom["lt-clear-pending"].hidden = total === 0;

    var html = "";
    var shown = Math.min(total, 6);
    for (var i = 0; i < shown; i++) {
      var p = state.pending[i];
      html += '<span class="lt-chip" title="' + escapeHtml(p.path) + '">' +
        '<span class="lt-chip-icon" aria-hidden="true">' + (p.isDir ? "📁" : "📄") + '</span>' +
        '<span class="lt-chip-name">' + escapeHtml(p.name) + '</span>' +
        '<button class="lt-chip-x" type="button" data-act="unpick" data-idx="' + i + '" title="移除">✕</button>' +
        '</span>';
    }
    if (total > shown) html += '<span class="lt-chip-more">还有 ' + (total - shown) + ' 项</span>';
    box.innerHTML = html;
  }

  function pickFiles() {
    if (!ms.input || typeof ms.input.pickFiles !== "function") {
      showBanner("当前宿主不支持文件选择（需要 file.read 权限）", "error", true);
      return Promise.resolve(0);
    }
    return Promise.resolve(ms.input.pickFiles({ title: "选择要发送的文件", multiple: true }))
      .then(function (paths) {
        return addPending(paths || []);
      })
      .catch(function (e) {
        showBanner("选择文件失败：" + errorText(e), "error", true);
        return 0;
      });
  }

  function pickFolder() {
    if (ms.ui && typeof ms.ui.pickFolder === "function") {
      return Promise.resolve(ms.ui.pickFolder({ title: "选择要发送的文件夹" }))
        .then(function (dir) {
          if (!dir) return 0;
          return addPending([{ path: dir, name: baseName(dir), isDir: true }]);
        })
        .catch(function (e) {
          showBanner("选择文件夹失败：" + errorText(e), "error", true);
          return 0;
        });
    }
    if (ms.input && typeof ms.input.pickFolders === "function") {
      return Promise.resolve(ms.input.pickFolders({ title: "选择要发送的文件夹", multiple: false }))
        .then(function (dirs) {
          return addPending(dirs || []);
        })
        .catch(function (e) {
          showBanner("选择文件夹失败：" + errorText(e), "error", true);
          return 0;
        });
    }
    showBanner("当前宿主不支持选择文件夹", "error", true);
    return Promise.resolve(0);
  }

  function attachmentKey(item) {
    return String((item && item.path) || "").replace(/\\/g, "/").toLowerCase();
  }

  /**
   * 读取搜索框附件并加入待发送。
   *
   * 只添加「本次新出现」的路径，不重复添加已经见过的附件：这样用户把某个
   * chip 从待发送移除后，附件变化事件不会立刻把它加回来；如果用户真的把
   * 附件从搜索框移除后再重新粘贴同一路径，上一轮 key 已经消失，会重新加入。
   *
   * @param {{notify?: boolean}} [opts] notify=true 时对新增项弹提示（初始化时不要弹）
   */
  function loadAttachments(opts) {
    if (!ms.input || typeof ms.input.attachments !== "function") return Promise.resolve(0);
    var notify = Boolean(opts && opts.notify);
    var read;
    try {
      read = ms.input.attachments();
    } catch (e) {
      return Promise.resolve(0);
    }
    return Promise.resolve(read)
      .then(function (list) {
        list = Array.isArray(list) ? list : [];
        var next = {};
        var fresh = [];
        list.forEach(function (item) {
          var key = attachmentKey(item);
          if (!key) return;
          next[key] = true;
          if (!state.attachmentKeys[key]) fresh.push(item);
        });
        state.attachmentKeys = next;
        var added = addPending(fresh);
        if (added > 0 && notify) {
          showBanner("已从搜索框添加 " + added + " 项到待发送", "success");
        }
        return added;
      })
      .catch(function () { /* 没有附件很正常 */ return 0; });
  }

  function setDropActive(active) {
    var overlay = dom["lt-drop-overlay"];
    if (!overlay) return;
    overlay.hidden = !active;
  }

  function hasFileDrag(e) {
    var dt = e && e.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    var types = dt.types;
    if (!types) return false;
    for (var i = 0; i < types.length; i++) {
      if (String(types[i]).toLowerCase() === "files") return true;
    }
    return false;
  }

  /**
   * 拖入路径的两个来源：
   *   - 真实应用：宿主原生拖放吃掉 HTML5 事件，统一派发 ms-dropped-paths；
   *   - 浏览器预览/旧宿主：退化为 HTML5 drop（能拿到 file.path 时也接收）。
   *
   * entries 里的 isDir 由宿主提供，文件夹可以直接加入待发送；不污染搜索框附件。
   */
  function ingestDroppedPaths(detail) {
    if (!detail) return 0;
    var entries = detail.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
      entries = (Array.isArray(detail.paths) ? detail.paths : []).map(function (p) {
        return { path: p, isDir: false };
      });
    }
    var added = addPending(entries);
    if (added > 0) {
      showBanner("已添加 " + added + " 项到待发送，点设备上的「发送」开始传输", "success");
    }
    return added;
  }

  function bindDragAndDrop() {
    if (!appEl) return;

    document.addEventListener("ms-attachments-changed", function () {
      if (!alive()) return;
      loadAttachments({ notify: true });
    });

    document.addEventListener("ms-dropped-paths", function (e) {
      if (!alive()) return;
      setDropActive(false);
      ingestDroppedPaths(e && e.detail);
    });

    document.addEventListener("ms-drop-hover", function (e) {
      if (!alive()) return;
      setDropActive(Boolean(e && e.detail && e.detail.active));
    });

    // 原生拖放不可用时的兜底；Tauri 主窗口通常由上面的 ms-dropped-paths 接管。
    var depth = 0;
    appEl.addEventListener("dragenter", function (e) {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      depth++;
      setDropActive(true);
    });
    appEl.addEventListener("dragover", function (e) {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setDropActive(true);
    });
    appEl.addEventListener("dragleave", function (e) {
      if (!hasFileDrag(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropActive(false);
    });
    appEl.addEventListener("drop", function (e) {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      depth = 0;
      setDropActive(false);
      var files = e.dataTransfer && e.dataTransfer.files;
      var paths = [];
      for (var i = 0; files && i < files.length; i++) {
        var f = files[i];
        if (f && f.path) paths.push({ path: f.path, name: f.name || baseName(f.path), isDir: false });
      }
      if (paths.length > 0) ingestDroppedPaths({ entries: paths });
      else showBanner("没有拿到文件路径；请在应用窗口内拖入，或改用「选文件 / 选文件夹」", "error", true);
    });
  }

  /* ======================= 设备 ======================= */

  function peerEncTag(peer) {
    if (peer.enc === true) return '<span class="lt-tag enc">已加密</span>';
    if (peer.enc === false) return '<span class="lt-tag plain">明文</span>';
    return '<span class="lt-tag">加密未知</span>';
  }

  function renderPeers() {
    var peers = state.peers || [];
    var online = peers.filter(function (p) { return p.online; }).length;
    dom["lt-peers-meta"].textContent = peers.length > 0
      ? online + " 台在线 / 共 " + peers.length + " 台"
      : "";
    dom["lt-peers-empty"].hidden = peers.length > 0;

    var html = "";
    peers.forEach(function (peer, idx) {
      var trusted = isTrusted(peer);
      var offline = !peer.online;
      var mismatch = Boolean(
        state.settings &&
        (peer.enc === true || peer.enc === false) &&
        peer.enc !== state.settings.encryption
      );
      var name = peer.name || peer.host || "未知设备";
      var initial = String(name).slice(0, 1) || "?";
      var addr = (peer.host || "") + (peer.port ? ":" + peer.port : "");
      html += '<article class="lt-peer' + (offline ? " offline" : "") + '" data-id="' + escapeHtml(peer.id || peer.key || "") + '">' +
        '<div class="lt-peer-top">' +
          '<div class="lt-avatar' + (offline ? " offline" : "") + '" aria-hidden="true">' + escapeHtml(initial) +
            '<span class="lt-presence"></span></div>' +
          '<div class="lt-peer-main">' +
            '<p class="lt-peer-name" title="' + escapeHtml(name) + '">' + escapeHtml(name) + '</p>' +
            '<p class="lt-peer-addr">' + escapeHtml(addr || "地址未知") + '</p>' +
            '<div class="lt-tags">' + peerEncTag(peer) +
              (mismatch ? '<span class="lt-tag plain">设置不一致</span>' : "") +
              (trusted ? '<span class="lt-tag trust">已信任</span>' : "") +
              (peer.manual ? '<span class="lt-tag">手动添加</span>' : "") +
              (offline ? '<span class="lt-tag offline">离线</span>' : "") +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="lt-peer-actions">' +
          '<button class="lt-btn lt-btn-sm lt-btn-primary" type="button" data-act="send" data-idx="' + idx + '"' +
            (offline || !peer.id ? " disabled" : "") + '>发送</button>' +
          (peer.id
            ? '<button class="lt-btn lt-btn-sm" type="button" data-act="trust" data-idx="' + idx + '">' +
              (trusted ? "取消信任" : "信任此设备") + '</button>'
            : "") +
          (peer.manual
            ? '<button class="lt-btn lt-btn-sm lt-btn-danger" type="button" data-act="remove" data-idx="' + idx + '">移除</button>'
            : "") +
        '</div>' +
        '</article>';
    });
    dom["lt-peers"].innerHTML = html;
  }

  function peerByIndex(idx) {
    return state.peers[Number(idx)] || null;
  }

  function sendToPeer(peer) {
    if (!peer) return;
    if (!peer.online) {
      showBanner("设备已离线，请刷新后重试", "error", true);
      return;
    }
    var settings = state.settings || {};
    if (settings.encryption && peer.enc === false) {
      showBanner("对方未开启加密；请让对方开启加密并使用相同口令", "error", true);
      return;
    }
    if (!settings.encryption && peer.enc === true) {
      showBanner("对方已开启加密；请先在本机设置里开启加密并填写相同口令", "error", true);
      return;
    }
    if (settings.encryption && !settings.passphrase) {
      showBanner("请先在设置里填写传输口令", "error", true);
      return;
    }

    var start = function () {
      if (state.pending.length === 0) {
        showBanner("请先选择要发送的文件或文件夹", "error", true);
        return;
      }
      var paths = state.pending.map(function (p) { return p.path; });
      call("send", { peerId: peer.id, paths: paths }).then(function (res) {
        state.pending = [];
        renderPending();
        if (res && Array.isArray(res.peers)) {
          state.peers = res.peers;
          renderPeers();
        }
        showBanner("已开始发送到 " + (peer.name || "对方") + "…", "success");
      }).catch(function (e) {
        showBanner("发送失败：" + errorText(e), "error", true);
      });
    };

    if (state.pending.length === 0) {
      pickFiles().then(function (n) {
        if (n > 0) start();
      });
      return;
    }
    start();
  }

  function toggleTrust(peer) {
    if (!peer || !peer.id) return;
    var trusted = isTrusted(peer);
    call(trusted ? "trust.remove" : "trust.add", { id: peer.id, name: peer.name || "" })
      .then(function (res) {
        if (state.settings) state.settings.trusted = (res && res.trusted) || [];
        if (state.status) state.status.trusted = state.settings ? state.settings.trusted : [];
        renderPeers();
        showBanner(trusted ? "已取消信任" : "已信任 " + (peer.name || "该设备"), "success");
      })
      .catch(function (e) {
        showBanner("操作失败：" + errorText(e), "error", true);
      });
  }

  function removeManualPeer(peer) {
    if (!peer || !peer.manual) return;
    call("peers.remove", { id: peer.id || peer.key })
      .then(function (res) {
        if (res && Array.isArray(res.peers)) state.peers = res.peers;
        renderPeers();
        showBanner("已移除手动设备", "success");
      })
      .catch(function (e) {
        showBanner("移除失败：" + errorText(e), "error", true);
      });
  }

  function addManualPeer() {
    var value = String(dom["lt-manual-addr"].value || "").trim();
    if (!value) {
      showBanner("请输入对方 IP 或 IP:端口", "error", true);
      return;
    }
    dom["lt-manual-add"].disabled = true;
    call("peers.add", { address: value })
      .then(function (res) {
        dom["lt-manual-addr"].value = "";
        if (res && Array.isArray(res.peers)) state.peers = res.peers;
        renderPeers();
        showBanner("已添加设备", "success");
      })
      .catch(function (e) {
        showBanner("添加失败：" + errorText(e), "error", true);
      })
      .then(function () {
        dom["lt-manual-add"].disabled = false;
      });
  }

  /* ======================= 进行中 ======================= */

  function findTransfer(id) {
    for (var i = 0; i < state.transfers.length; i++) {
      if (state.transfers[i].transferId === id || state.transfers[i].id === id) return state.transfers[i];
    }
    return null;
  }

  function upsertTransfer(evt) {
    if (!evt || !evt.transferId) return null;
    var t = findTransfer(evt.transferId);
    if (!t) {
      t = {
        transferId: evt.transferId,
        direction: evt.direction,
        peerName: evt.peerName,
        phase: evt.phase,
        files: evt.files || [],
        bytesTotal: evt.bytesTotal || 0,
        bytesDone: evt.bytesDone || 0,
        current: null
      };
      state.transfers.push(t);
    }
    if (evt.direction) t.direction = evt.direction;
    if (evt.peerName) t.peerName = evt.peerName;
    if (evt.phase) t.phase = evt.phase;
    if (evt.files && evt.files.length) t.files = evt.files;
    if (evt.bytesTotal != null && evt.bytesTotal > 0) t.bytesTotal = evt.bytesTotal;
    if (evt.bytesDone != null) t.bytesDone = evt.bytesDone;
    if (evt.bytesDone === 0 && evt.phase === "file") t.bytesDone = 0;
    if (evt.phase === "file") {
      t.current = { idx: evt.idx, rel: evt.rel, name: evt.name, size: evt.size, received: evt.received };
    }
    return t;
  }

  function renderActive() {
    var list = state.transfers || [];
    dom["lt-active-wrap"].hidden = list.length === 0;
    dom["lt-active-meta"].textContent = list.length > 0 ? list.length + " 个任务" : "";
    if (list.length === 0) {
      dom["lt-active"].innerHTML = "";
      return;
    }

    var html = "";
    list.forEach(function (t) {
      var out = t.direction === "out";
      var total = Number(t.bytesTotal) || 0;
      var done = Number(t.bytesDone) || 0;
      var pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : 0;
      var fileCount = (t.files || []).length;
      var idx = t.current ? Number(t.current.idx) : -1;
      var currentName = t.current && (t.current.name || baseName(t.current.rel));
      if (!currentName && idx >= 0 && t.files && t.files[idx]) currentName = t.files[idx].name || baseName(t.files[idx].rel);
      var sub = [];
      sub.push(out ? "发送给 " + (t.peerName || "对方") : "接收自 " + (t.peerName || "对方"));
      if (t.phase === "offer" || t.phase === "offering") sub.push("等待对方确认…");
      else if (currentName && idx >= 0 && fileCount > 0) sub.push("第 " + (idx + 1) + "/" + fileCount + " 个：" + currentName);
      else if (fileCount > 0) sub.push(fileCount + " 个文件");
      sub.push(formatBytes(done) + " / " + (total > 0 ? formatBytes(total) : "计算中"));
      html += '<div class="lt-transfer">' +
        '<div class="lt-transfer-top">' +
          '<span class="lt-dir" aria-hidden="true">' + (out ? "↑" : "↓") + '</span>' +
          '<div class="lt-transfer-main">' +
            '<div class="lt-transfer-name">' + escapeHtml(out ? "正在发送" : "正在接收") + '</div>' +
            '<div class="lt-transfer-sub">' + escapeHtml(sub.join(" · ")) + '</div>' +
          '</div>' +
          '<button class="lt-btn lt-btn-sm lt-btn-danger" type="button" data-act="cancel" data-id="' +
            escapeHtml(t.transferId) + '">取消</button>' +
        '</div>' +
        '<div class="lt-bar"><div class="lt-bar-fill" style="width:' + pct + '%"></div></div>' +
        '</div>';
    });
    dom["lt-active"].innerHTML = html;
  }

  /* ======================= 历史 ======================= */

  function renderHistory() {
    var list = state.history || [];
    dom["lt-history-meta"].textContent = list.length > 0 ? "最近 " + list.length + " 条" : "";
    dom["lt-history-empty"].hidden = list.length > 0;
    dom["lt-history-clear"].disabled = list.length === 0;
    if (list.length === 0) {
      dom["lt-history"].innerHTML = "";
      return;
    }

    var html = "";
    list.forEach(function (h, i) {
      var out = h.direction === "out";
      var names = (h.files || []).slice(0, 2).map(function (f) {
        return f.name || baseName(f.rel);
      }).join("、");
      if ((h.files || []).length > 2) names += " 等";
      var title = (out ? "发送给 " : "接收自 ") + (h.peerName || "对方") + (names ? "：" + names : "");
      var sub = [];
      sub.push((h.fileCount || (h.files || []).length || 0) + " 个文件");
      sub.push(formatBytes(h.bytes));
      if (h.endedAt || h.startedAt) sub.push(formatTime(h.endedAt || h.startedAt));
      if (h.status === "failed" && h.error) sub.push("失败：" + h.error);
      else if (h.status === "canceled") sub.push("已取消");
      html += '<div class="lt-hist ' + (out ? "out" : "in") + '">' +
        '<span class="lt-status-dot ' + escapeHtml(h.status || "done") + '"></span>' +
        '<div class="lt-transfer-main">' +
          '<div class="lt-hist-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</div>' +
          '<div class="lt-hist-sub">' + escapeHtml(sub.join(" · ")) + '</div>' +
        '</div>' +
        (h.direction === "in" && h.savedTo && h.status === "done"
          ? '<button class="lt-btn lt-btn-sm" type="button" data-act="open-hist" data-idx="' + i + '">打开</button>'
          : "") +
        '</div>';
    });
    dom["lt-history"].innerHTML = html;
  }

  function refreshHistory() {
    return call("history.list").then(function (res) {
      if (res && Array.isArray(res.history)) {
        state.history = res.history;
        renderHistory();
      }
    }).catch(function () { /* 历史刷新失败不打断界面 */ });
  }

  /* ======================= 接收确认 ======================= */

  function syncOffers(list) {
    var current = {};
    state.offers.forEach(function (o) { current[o.id] = o; });
    var next = [];
    (list || []).forEach(function (o) {
      if (!o || !o.id) return;
      var item = current[o.id] || o;
      if (!item.expiresAt) {
        item.expiresAt = (Number(item.startedAt) || Date.now()) + 115000;
      }
      next.push(item);
    });
    state.offers = next;
  }

  function renderOffers() {
    var offer = state.offers[0];
    if (!offer || !alive()) {
      dom["lt-offer"].hidden = true;
      return;
    }
    dom["lt-offer"].hidden = false;

    var from = offer.peer || offer.from || {};
    var files = Array.isArray(offer.files) ? offer.files : [];
    var total = Number(offer.totalBytes) || files.reduce(function (n, f) { return n + (Number(f.size) || 0); }, 0);
    dom["lt-offer-sub"].innerHTML = '<b>' + escapeHtml(from.name || "对方") + '</b>' +
      (from.os ? '（' + escapeHtml(from.os) + '）' : '') +
      ' 想向你发送 ' + files.length + ' 个文件，共 ' + escapeHtml(formatBytes(total)) +
      (offer.enc ? '，已加密' : '，<b>未加密</b>') + '。';

    var html = "";
    var shown = Math.min(files.length, 60);
    for (var i = 0; i < shown; i++) {
      var f = files[i];
      html += '<div class="lt-offer-file"><span title="' + escapeHtml(f.rel || f.name) + '">' +
        escapeHtml(f.rel || f.name) + '</span><span>' + escapeHtml(formatBytes(f.size)) + '</span></div>';
    }
    if (files.length > shown) {
      html += '<div class="lt-offer-file"><span>还有 ' + (files.length - shown) + ' 个文件…</span><span></span></div>';
    }
    dom["lt-offer-files"].innerHTML = html;

    var dir = (state.settings && state.settings.receiveDir) || (state.status && state.status.receiveDir) || "";
    dom["lt-offer-dir-line"].textContent = dir ? "将保存到：" + dir : "";
    dom["lt-offer-dir-line"].hidden = !dir;

    var trusted = isTrusted(from);
    dom["lt-offer-trust"].hidden = !from.id || trusted;
    dom["lt-offer-trust"].textContent = "接收并信任 " + (from.name || "对方");
    dom["lt-offer-accept"].disabled = state.offerBusy;
    dom["lt-offer-reject"].disabled = state.offerBusy;
    dom["lt-offer-trust"].disabled = state.offerBusy;
    updateOfferCountdown();
  }

  function updateOfferCountdown() {
    var offer = state.offers[0];
    if (!offer || dom["lt-offer"].hidden) {
      dom["lt-offer-countdown"].textContent = "";
      return;
    }
    var expiresAt = Number(offer.expiresAt) || (Date.now() + 1000);
    var left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    dom["lt-offer-countdown"].textContent = left > 0
      ? "请在 " + left + " 秒内确认，超时会自动拒绝"
      : "已超时，等待对方重试";
  }

  function respondOffer(accept, trust) {
    var offer = state.offers[0];
    if (!offer || state.offerBusy) return;
    state.offerBusy = true;
    renderOffers();
    call("respond", { transferId: offer.id, accept: accept === true, trust: trust === true, reason: accept ? "" : "已拒绝接收" })
      .then(function () {
        state.offers = state.offers.filter(function (o) { return o.id !== offer.id; });
        state.offerBusy = false;
        renderOffers();
        showBanner(accept ? "已接收，正在准备接收文件…" : "已拒绝本次接收", accept ? "success" : "info");
        if (accept && trust) {
          refreshStatus();
        }
      })
      .catch(function (e) {
        state.offerBusy = false;
        renderOffers();
        showBanner("确认失败：" + errorText(e), "error", true);
      });
  }

  function refreshStatus() {
    return call("status").then(function (res) {
      applyStatus(res);
    }).catch(function () {
      /* 轮询失败不打扰用户：下一次成功会补上快照 */
    });
  }

  /* ======================= 设置 ======================= */

  function chooseReceiveDir() {
    if (!ms.ui || typeof ms.ui.pickFolder !== "function") {
      showBanner("当前宿主不支持选择目录", "error", true);
      return;
    }
    Promise.resolve(ms.ui.pickFolder({ title: "选择接收文件保存的目录" }))
      .then(function (dir) {
        if (!dir) return;
        dom["lt-dir"].value = dir;
        return call("settings.set", { receiveDir: dir }).then(function (res) {
          if (res && res.settings) applySettings(res.settings);
          if (res && res.status) applyStatus(res.status);
          showBanner("接收目录已改为：" + dir, "success");
        });
      })
      .catch(function (e) {
        showBanner("设置接收目录失败：" + errorText(e), "error", true);
      });
  }

  function openReceiveDir() {
    var dir = dom["lt-dir"].value.trim();
    if (!dir) return;
    call("openPath", { path: dir }).catch(function (e) {
      showBanner("打开目录失败：" + errorText(e), "error", true);
    });
  }

  function saveSettings() {
    var name = dom["lt-name"].value.trim();
    var policy = dom["lt-policy"].value;
    var dir = dom["lt-dir"].value.trim();
    var enc = dom["lt-enc"].checked;
    var pass = dom["lt-pass"].value;
    var httpPort = Number(dom["lt-http-port"].value);
    var udpPort = Number(dom["lt-udp-port"].value);
    if (!dir) {
      showBanner("请填写接收目录", "error", true);
      return;
    }
    if (enc && String(pass).length < 6) {
      showBanner("开启加密后，传输口令至少 6 位", "error", true);
      return;
    }
    if (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65535) {
      showBanner("HTTP 端口必须是 0-65535 的整数", "error", true);
      return;
    }
    if (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) {
      showBanner("发现端口必须是 1-65535 的整数", "error", true);
      return;
    }

    dom["lt-save"].disabled = true;
    dom["lt-settings-status"].textContent = "正在保存…";
    call("settings.set", {
      deviceName: name,
      serviceEnabled: dom["lt-service"].checked,
      discovery: dom["lt-discovery"].checked,
      httpPort: httpPort,
      udpPort: udpPort,
      receivePolicy: policy,
      receiveDir: dir,
      encryption: enc,
      passphrase: pass
    }).then(function (res) {
      if (res && res.settings) applySettings(res.settings);
      if (res && res.status) applyStatus(res.status);
      dom["lt-settings-status"].textContent = "已保存";
      showBanner("设置已保存", "success");
    }).catch(function (e) {
      dom["lt-settings-status"].textContent = "";
      showBanner("保存失败：" + errorText(e), "error", true);
    }).then(function () {
      dom["lt-save"].disabled = false;
    });
  }

  /* ======================= 事件绑定 ======================= */

  function bind() {
    dom["lt-refresh"].addEventListener("click", function () {
      dom["lt-refresh"].disabled = true;
      showBanner("正在重新发现设备…", "info");
      Promise.all([call("peers.refresh"), call("status")])
        .then(function (rs) {
          if (rs[0] && Array.isArray(rs[0].peers)) state.peers = rs[0].peers;
          applyStatus(rs[1]);
          if (state.peers.length === 0) showBanner("没有发现设备；可让对方检查防火墙，或手动添加 IP。", "info");
        })
        .catch(function (e) { showBanner("刷新失败：" + errorText(e), "error", true); })
        .then(function () { dom["lt-refresh"].disabled = false; });
    });

    dom["lt-peers-refresh"].addEventListener("click", function () {
      dom["lt-peers-refresh"].disabled = true;
      call("peers.refresh").then(function (res) {
        if (res && Array.isArray(res.peers)) {
          state.peers = res.peers;
          renderPeers();
        }
      }).catch(function (e) {
        showBanner("重新发现失败：" + errorText(e), "error", true);
      }).then(function () {
        dom["lt-peers-refresh"].disabled = false;
      });
    });

    dom["lt-pick-files"].addEventListener("click", pickFiles);
    dom["lt-pick-folder"].addEventListener("click", pickFolder);
    dom["lt-clear-pending"].addEventListener("click", function () {
      state.pending = [];
      renderPending();
    });

    dom["lt-pending"].addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-act='unpick']") : null;
      if (!btn) return;
      var idx = Number(btn.getAttribute("data-idx"));
      if (idx >= 0 && idx < state.pending.length) state.pending.splice(idx, 1);
      renderPending();
    });

    dom["lt-peers"].addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
      if (!btn) return;
      var peer = peerByIndex(btn.getAttribute("data-idx"));
      var act = btn.getAttribute("data-act");
      if (act === "send") sendToPeer(peer);
      else if (act === "trust") toggleTrust(peer);
      else if (act === "remove") removeManualPeer(peer);
    });

    dom["lt-active"].addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-act='cancel']") : null;
      if (!btn) return;
      var id = btn.getAttribute("data-id");
      btn.disabled = true;
      call("cancel", { transferId: id }).catch(function (err) {
        btn.disabled = false;
        showBanner("取消失败：" + errorText(err), "error", true);
      });
    });

    dom["lt-history"].addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-act='open-hist']") : null;
      if (!btn) return;
      var h = state.history[Number(btn.getAttribute("data-idx"))];
      if (!h || !h.savedTo) return;
      call("openPath", { path: h.savedTo }).catch(function (err) {
        showBanner("打开失败：" + errorText(err), "error", true);
      });
    });

    dom["lt-history-clear"].addEventListener("click", function () {
      var ask = "清空全部传输记录？";
      var run = function () {
        call("history.clear").then(function () {
          state.history = [];
          renderHistory();
          showBanner("传输记录已清空", "success");
        }).catch(function (e) {
          showBanner("清空失败：" + errorText(e), "error", true);
        });
      };
      if (ms.ui && typeof ms.ui.confirm === "function") {
        Promise.resolve(ms.ui.confirm(ask)).then(function (ok) {
          if (ok) run();
        });
      } else if (window.confirm(ask)) {
        run();
      }
    });

    dom["lt-manual-add"].addEventListener("click", addManualPeer);
    dom["lt-manual-addr"].addEventListener("keydown", function (e) {
      if (e.key === "Enter") addManualPeer();
    });

    dom["lt-enc"].addEventListener("change", function () {
      updatePassState();
      renderPeers();
    });
    dom["lt-pass-toggle"].addEventListener("click", function () {
      var pass = dom["lt-pass"];
      pass.type = pass.type === "password" ? "text" : "password";
      dom["lt-pass-toggle"].textContent = pass.type === "password" ? "显示" : "隐藏";
    });

    dom["lt-dir-pick"].addEventListener("click", chooseReceiveDir);
    dom["lt-dir-open"].addEventListener("click", openReceiveDir);
    dom["lt-save"].addEventListener("click", saveSettings);

    dom["lt-offer-reject"].addEventListener("click", function () { respondOffer(false, false); });
    dom["lt-offer-accept"].addEventListener("click", function () { respondOffer(true, false); });
    dom["lt-offer-trust"].addEventListener("click", function () { respondOffer(true, true); });

    window.addEventListener("beforeunload", stopTimers);
  }

  /* ======================= 通知 ======================= */

  function subscribe() {
    if (!ms.backend || typeof ms.backend.onNotification !== "function") return;

    function on(name, fn) {
      try {
        var off = ms.backend.onNotification(name, fn);
        if (typeof off === "function") state.offs.push(off);
      } catch (e) {
        /* 某个通知订阅失败不影响其它 */
      }
    }

    on("status", function (payload) {
      if (!alive()) return;
      applyStatus(payload);
    });

    on("peers-changed", function (payload) {
      if (!alive() || !payload) return;
      state.peers = Array.isArray(payload.peers) ? payload.peers : [];
      renderPeers();
      renderSettingsMeta();
    });

    on("offer", function (offer) {
      if (!alive() || !offer || !offer.id) return;
      if (!state.offers.some(function (o) { return o.id === offer.id; })) {
        state.offers.push(offer);
      }
      renderOffers();
    });

    on("offer-ended", function (payload) {
      if (!alive() || !payload) return;
      state.offers = state.offers.filter(function (o) { return o.id !== payload.id; });
      state.offerBusy = false;
      renderOffers();
    });

    on("progress", function (evt) {
      if (!alive() || !evt) return;
      upsertTransfer(evt);
      renderActive();
    });

    on("transfer", function (evt) {
      if (!alive() || !evt) return;
      if (evt.phase === "started") {
        upsertTransfer(evt);
        renderActive();
        return;
      }
      // done / failed / canceled：先让卡片停留一瞬间再移除，避免进度条突然消失
      upsertTransfer(evt);
      renderActive();
      setTimeout(function () {
        state.transfers = state.transfers.filter(function (t) { return t.transferId !== evt.transferId; });
        if (alive()) renderActive();
      }, 700);
      refreshHistory();
      if (evt.phase === "failed") showBanner("传输失败：" + (evt.error || "未知错误"), "error", true);
      else if (evt.phase === "done") refreshStatus();
    });

    on("toast", function (payload) {
      if (!alive() || !payload || !payload.message) return;
      showBanner(payload.message, payload.kind === "error" ? "error" : payload.kind === "success" ? "success" : "info");
    });
  }

  /* ======================= 启动 / 清理 ======================= */

  function stopTimers() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
    if (state.bannerTimer) { clearTimeout(state.bannerTimer); state.bannerTimer = null; }
  }

  function boot() {
    bind();
    subscribe();
    bindDragAndDrop();
    renderPending();
    // 不依赖后台握手：先读一次搜索框附件。会话被保活后重新打开时，
    // 这一调用也能接住之前粘贴进来的文件；之后的附件变化靠广播继续补。
    loadAttachments();

    Promise.all([call("status"), call("settings.get")]).then(function (rs) {
      if (!alive()) return;
      if (rs[1] && rs[1].settings) applySettings(rs[1].settings);
      if (rs[1] && rs[1].status) applyStatus(rs[1].status);
      if (rs[0]) applyStatus(rs[0]);
      loadAttachments();
    }).catch(function (e) {
      showBanner("初始化失败：" + errorText(e), "error", true);
    });

    state.pollTimer = setInterval(function () {
      if (!alive()) { stopTimers(); return; }
      if (document.hidden) return;
      refreshStatus();
    }, 5000);

    state.tickTimer = setInterval(function () {
      if (!alive()) { stopTimers(); return; }
      updateOfferCountdown();
    }, 1000);
  }

  boot();
})(ms, env, plugin, host, keyword, inputValue, onSubKeyword, md2html, openExternal);
