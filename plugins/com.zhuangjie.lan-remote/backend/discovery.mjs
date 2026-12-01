/**
 * UDP 局域网发现（远控用，端口与互传分开：45930）。
 * 心跳每 4s；15s 无心跳判离线；启动查询让在线设备立即回应。
 */
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

export const BEACON_MAGIC = "lr1";
export const MULTICAST_ADDR = "239.255.77.89";
export const BEACON_INTERVAL_MS = 4000;
export const PEER_TTL_MS = 15000;

function sanitizeName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 32) || "设备";
}

function buildBeacon({ id, name, port, version, os, query }) {
  return JSON.stringify({
    b: BEACON_MAGIC,
    id,
    name: sanitizeName(name),
    port,
    os: String(os ?? "").slice(0, 16),
    ver: String(version ?? "").slice(0, 24),
    ts: Date.now(),
    q: query ? 1 : 0,
  });
}

function parseBeacon(raw) {
  let obj;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (!obj || obj.b !== BEACON_MAGIC) return null;
  const id = String(obj.id ?? "");
  if (!/^[a-f0-9]{16,64}$/.test(id)) return null;
  const port = Number(obj.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    id,
    name: sanitizeName(obj.name),
    port,
    os: String(obj.os ?? "").slice(0, 16),
    version: String(obj.ver ?? "").slice(0, 24),
    query: obj.q === 1 || obj.q === true,
  };
}

export class Discovery {
  constructor({ udpPort, getSelf, onChange, log }) {
    this.udpPort = udpPort;
    this.getSelf = getSelf;
    this.onChange = onChange || (() => {});
    this.log = log || (() => {});
    this.socket = null;
    this.peers = new Map();
    this.beaconTimer = null;
    this.expireTimer = null;
    this.changeTimer = null;
    this.stopped = true;
  }

  async start() {
    if (!this.stopped) return { ok: true };
    this.stopped = false;
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;
    socket.on("error", (e) => this.log("warn", `UDP 发现错误: ${e?.message || e}`));
    socket.on("message", (msg, rinfo) => this.handleMessage(msg, rinfo));

    try {
      await new Promise((resolve, reject) => {
        socket.once("error", reject);
        socket.bind(this.udpPort, "0.0.0.0", () => {
          socket.removeListener("error", reject);
          resolve();
        });
      });
    } catch (e) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      this.socket = null;
      this.stopped = true;
      return { ok: false, error: `UDP 端口 ${this.udpPort} 绑定失败：${e?.message || e}` };
    }

    try {
      socket.setBroadcast(true);
    } catch {
      /* ignore */
    }
    for (const iface of externalIPv4Interfaces()) {
      try {
        socket.addMembership(MULTICAST_ADDR, iface.address);
      } catch {
        /* 该网卡不支持组播 */
      }
    }
    this.beaconTimer = setInterval(() => this.announce(false), BEACON_INTERVAL_MS);
    this.expireTimer = setInterval(() => this.expire(), 2000);
    setTimeout(() => this.announce(true), 80);
    return { ok: true };
  }

  stop() {
    this.stopped = true;
    clearInterval(this.beaconTimer);
    clearInterval(this.expireTimer);
    clearTimeout(this.changeTimer);
    this.beaconTimer = null;
    this.expireTimer = null;
    this.changeTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    this.peers.clear();
  }

  announce(query) {
    if (!this.socket || this.stopped) return;
    const self = this.getSelf();
    if (!self || !self.port) return;
    const msg = Buffer.from(buildBeacon({ ...self, query }), "utf8");
    for (const iface of externalIPv4Interfaces()) {
      try {
        this.socket.setMulticastInterface(iface.address);
      } catch {
        /* ignore */
      }
      this.send(msg, MULTICAST_ADDR);
      const bcast = broadcastAddress(iface.address, iface.netmask);
      if (bcast) this.send(msg, bcast);
    }
    if (externalIPv4Interfaces().length === 0) this.send(msg, "255.255.255.255");
  }

  send(msg, address) {
    try {
      this.socket.send(msg, 0, msg.length, this.udpPort, address, (err) => {
        if (err && err.code !== "ENETUNREACH" && err.code !== "EHOSTUNREACH") {
          this.log("warn", `发送发现报文失败: ${err.message}`);
        }
      });
    } catch {
      /* ignore */
    }
  }

  handleMessage(raw, rinfo) {
    const info = parseBeacon(raw);
    if (!info) return;
    const self = this.getSelf();
    if (!self || info.id === self.id || !rinfo?.address) return;
    const prev = this.peers.get(info.id);
    this.peers.set(info.id, {
      id: info.id,
      name: info.name,
      host: rinfo.address,
      port: info.port,
      os: info.os,
      version: info.version,
      lastSeen: Date.now(),
      firstSeen: prev?.firstSeen || Date.now(),
    });
    if (info.query) {
      const reply = Buffer.from(buildBeacon({ ...self, query: false }), "utf8");
      this.send(reply, rinfo.address);
    }
    this.scheduleChange();
  }

  expire() {
    let changed = false;
    const now = Date.now();
    for (const [id, peer] of this.peers) {
      if (now - peer.lastSeen > PEER_TTL_MS) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed) this.scheduleChange();
  }

  scheduleChange() {
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (!this.stopped) this.onChange(this.snapshot());
    }, 200);
  }

  snapshot() {
    return [...this.peers.values()].map((p) => ({ ...p, online: true, source: "lan" }));
  }
}

export function externalIPv4Interfaces() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== "IPv4" || item.internal) continue;
      out.push({ address: item.address, netmask: item.netmask });
    }
  }
  return out;
}

export function broadcastAddress(address, netmask) {
  const ip = ipv4ToInt(address);
  const mask = ipv4ToInt(netmask);
  if (ip == null || mask == null) return null;
  return intToIpv4((ip | (~mask >>> 0)) >>> 0);
}

function ipv4ToInt(s) {
  const parts = String(s || "").split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

function intToIpv4(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}
