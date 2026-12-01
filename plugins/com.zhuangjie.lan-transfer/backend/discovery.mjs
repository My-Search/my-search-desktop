/**
 * 局域网互传 —— UDP 设备发现。
 *
 * 做法：
 *   - 固定 UDP 端口（默认 45920），同时收「组播」与「广播」两种心跳；
 *   - 每 4s 向所有非回环网卡各发一次组播 + 一次定向广播；
 *   - 收到别人的心跳就更新 peer 表，15s 没心跳视为离线；
 *   - 启动时发一个带 q=1 的查询报文，在线设备会单播回应，避免等满一个心跳周期。
 *
 * 为什么不用 mDNS：需要额外依赖或系统服务，Windows/macOS/Linux 行为差异大；
 * 局域网文件互传只需要「同网段能互相看见」，UDP 组播足够且零依赖。
 * 部分企业网络/AP 隔离会封组播，此时退回界面上的「手动 IP」。
 */
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

import {
  BEACON_INTERVAL_MS,
  MULTICAST_ADDR,
  PEER_TTL_MS,
  buildBeacon,
  parseBeacon,
} from "./protocol.mjs";

export class Discovery {
  constructor({ udpPort, getSelf, onChange, log }) {
    this.udpPort = udpPort;
    this.getSelf = getSelf;
    this.onChange = onChange;
    this.log = log || (() => {});
    this.socket = null;
    this.peers = new Map();
    this.joined = [];
    this.error = null;
    this.beaconTimer = null;
    this.expireTimer = null;
    this.changeTimer = null;
    this.stopped = true;
  }

  async start() {
    if (!this.stopped) return { ok: true };
    this.stopped = false;
    this.error = null;
    this.joined = [];
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;
    socket.on("error", (e) => {
      this.error = e?.message || String(e);
      this.log("warn", `UDP 发现错误: ${this.error}`);
    });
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
      this.error = `UDP 端口 ${this.udpPort} 绑定失败：${e?.message || e}`;
      this.log("warn", this.error);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      this.socket = null;
      this.stopped = true;
      return { ok: false, error: this.error };
    }

    try {
      socket.setBroadcast(true);
    } catch {
      /* 某些系统不允许，组播仍可用 */
    }
    this.joinMulticast();
    this.beaconTimer = setInterval(() => this.announce(false), BEACON_INTERVAL_MS);
    this.expireTimer = setInterval(() => this.expire(), 2000);
    // 启动查询：在线设备立即回应，界面打开时不用干等 4s
    setTimeout(() => this.announce(true), 80);
    return { ok: true, joined: this.joined.slice() };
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
        /* 已关闭 */
      }
    }
    this.peers.clear();
  }

  joinMulticast() {
    const ifaces = externalIPv4Interfaces();
    for (const iface of ifaces) {
      try {
        this.socket.addMembership(MULTICAST_ADDR, iface.address);
        this.joined.push(iface.address);
      } catch (e) {
        this.log("warn", `网卡 ${iface.address} 加入组播失败: ${e?.message || e}`);
      }
    }
    if (this.joined.length === 0) {
      this.log("warn", "没有可加入组播的 IPv4 网卡，自动发现可能不可用（可用手动 IP）");
    }
  }

  /** 广播心跳；query=true 时请在线设备立即回应 */
  announce(query) {
    if (!this.socket || this.stopped) return;
    const self = this.getSelf();
    if (!self || !self.id) return;
    // 传输服务没起来时端口是 0，此时广播出去只会让对端解析失败
    if (!Number.isInteger(self.port) || self.port < 1 || self.port > 65535) return;
    const msg = Buffer.from(
      buildBeacon({
        id: self.id,
        name: self.name,
        port: self.port,
        enc: self.enc,
        version: self.version,
        os: self.os,
        query: Boolean(query),
      }),
      "utf8"
    );
    const ifaces = externalIPv4Interfaces();
    for (const iface of ifaces) {
      try {
        this.socket.setMulticastInterface(iface.address);
      } catch {
        /* 某些网卡不支持指定出口，跳过组播仍可发广播 */
      }
      this.send(msg, MULTICAST_ADDR);
      const bcast = broadcastAddress(iface.address, iface.netmask);
      if (bcast) this.send(msg, bcast);
    }
    if (ifaces.length === 0) {
      this.send(msg, "255.255.255.255");
    }
  }

  send(msg, address) {
    try {
      this.socket.send(msg, 0, msg.length, this.udpPort, address, (err) => {
        if (err && err.code !== "ENETUNREACH" && err.code !== "EHOSTUNREACH") {
          this.log("warn", `发送发现报文到 ${address} 失败: ${err.message}`);
        }
      });
    } catch (e) {
      this.log("warn", `发送发现报文失败: ${e?.message || e}`);
    }
  }

  handleMessage(raw, rinfo) {
    const info = parseBeacon(raw);
    if (!info) return;
    const self = this.getSelf();
    if (!self || info.id === self.id) return;
    if (!rinfo || !rinfo.address) return;

    const now = Date.now();
    const prev = this.peers.get(info.id);
    const peer = {
      id: info.id,
      name: info.name,
      host: rinfo.address,
      port: info.port,
      os: info.os,
      enc: info.enc,
      version: info.version,
      lastSeen: now,
      firstSeen: prev ? prev.firstSeen : now,
    };
    this.peers.set(info.id, peer);
    if (
      !prev ||
      prev.host !== peer.host ||
      prev.port !== peer.port ||
      prev.name !== peer.name ||
      prev.enc !== peer.enc
    ) {
      this.log("info", `发现设备 ${peer.name} (${peer.host}:${peer.port})`);
      this.scheduleChange();
    }
    if (info.query) {
      const self2 = this.getSelf();
      if (!self2) return;
      const reply = Buffer.from(
        buildBeacon({
          id: self2.id,
          name: self2.name,
          port: self2.port,
          enc: self2.enc,
          version: self2.version,
          os: self2.os,
          query: false,
        }),
        "utf8"
      );
      this.send(reply, rinfo.address);
    }
  }

  expire() {
    const now = Date.now();
    let changed = false;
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
      if (!this.stopped && this.onChange) this.onChange(this.snapshot());
    }, 300);
  }

  snapshot() {
    return [...this.peers.values()].map((p) => ({ ...p, source: "lan", online: true }));
  }
}

/** 非回环 IPv4 网卡（组播要在每张网卡上各加入一次） */
export function externalIPv4Interfaces() {
  const out = [];
  const ifaces = networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family !== "IPv4" || item.internal) continue;
      out.push({ name, address: item.address, netmask: item.netmask });
    }
  }
  return out;
}

/** 由 IP + 掩码算定向广播地址；算不出返回 null */
export function broadcastAddress(address, netmask) {
  const ip = ipv4ToInt(address);
  const mask = ipv4ToInt(netmask);
  if (ip == null || mask == null) return null;
  const broadcast = (ip | (~mask >>> 0)) >>> 0;
  return intToIpv4(broadcast);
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
