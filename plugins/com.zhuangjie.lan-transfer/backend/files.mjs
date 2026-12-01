/**
 * 局域网互传 —— 本地文件枚举与落盘布局。
 *
 * 发送端把「用户选中的路径」展开成相对路径清单（文件夹递归），接收端再按
 * 同一份清单在自己的接收目录里重建目录结构。所有路径在两端都要重新校验，
 * 绝不信任对端传来的字符串。
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { Transform } from "node:stream";

import {
  MAX_DEPTH,
  MAX_FILES,
  folderStamp,
  isInsideDir,
  safeStorageName,
  sanitizeRelPath,
  uniquePathSync,
} from "./protocol.mjs";

const EMPTY_SHA256 = createHash("sha256").update(Buffer.alloc(0)).digest("hex");

/**
 * 展开用户选中的路径为传输清单。
 * 返回 { entries: [{ abs, rel, size }], totalBytes, skipped }。
 * 目录里的符号链接一律跳过（避免把链接目标或环带进传输）。
 */
export function collectFiles(paths) {
  const inputs = Array.isArray(paths) ? paths : [paths];
  const roots = [];
  for (const p of inputs) {
    const abs = resolve(String(p ?? ""));
    if (!existsSync(abs)) throw new Error(`路径不存在：${abs}`);
    roots.push(abs);
  }
  if (roots.length === 0) throw new Error("没有选择任何文件");

  const entries = [];
  const skipped = [];
  const total = { bytes: 0 };
  const seenAbs = new Set();

  for (const root of roots) {
    if (seenAbs.has(root)) continue;
    seenAbs.add(root);
    const st = lstatSync(root);
    if (st.isSymbolicLink()) {
      skipped.push({ path: root, reason: "符号链接" });
      continue;
    }
    if (st.isDirectory()) {
      walk(root, safeStorageName(basename(root), "文件夹"), entries, skipped, total, 0);
    } else if (st.isFile()) {
      addFile(root, sanitizeRelPath(basename(root)), entries, total);
    } else {
      skipped.push({ path: root, reason: "不是普通文件或文件夹" });
    }
  }

  if (entries.length === 0) throw new Error("所选路径里没有可传输的文件");

  dedupeRel(entries);
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { entries, totalBytes: total.bytes, skipped };
}

function walk(dir, relBase, entries, skipped, total, depth) {
  if (depth > MAX_DEPTH) {
    skipped.push({ path: dir, reason: "目录层级过深" });
    return;
  }
  let dirents;
  try {
    dirents = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    skipped.push({ path: dir, reason: `无法读取目录：${e?.code || e?.message || e}` });
    return;
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const d of dirents) {
    const abs = join(dir, d.name);
    if (d.isSymbolicLink()) {
      skipped.push({ path: abs, reason: "符号链接" });
      continue;
    }
    let rel;
    try {
      rel = sanitizeRelPath(relBase + "/" + d.name);
    } catch (e) {
      skipped.push({ path: abs, reason: e?.message || String(e) });
      continue;
    }
    if (d.isDirectory()) {
      walk(abs, rel, entries, skipped, total, depth + 1);
    } else if (d.isFile()) {
      try {
        addFile(abs, rel, entries, total);
      } catch (e) {
        skipped.push({ path: abs, reason: e?.message || String(e) });
      }
    } else {
      skipped.push({ path: abs, reason: "不是普通文件" });
    }
  }
}

function addFile(abs, rel, entries, total) {
  if (entries.length >= MAX_FILES) {
    throw new Error(`一次最多发送 ${MAX_FILES} 个文件，请分批发送`);
  }
  const st = statSync(abs);
  if (!st.isFile()) return;
  entries.push({ abs, rel, size: st.size });
  total.bytes += st.size;
}

/** 两个不同目录里的同名文件会撞 rel：后者加 ` (2)`，保持清单唯一 */
function dedupeRel(entries) {
  const used = new Set();
  for (const entry of entries) {
    let rel = entry.rel;
    if (used.has(rel)) {
      const ext = extname(rel);
      const base = ext ? rel.slice(0, -ext.length) : rel;
      let i = 2;
      while (used.has(`${base} (${i})${ext}`)) i++;
      rel = `${base} (${i})${ext}`;
      entry.rel = rel;
    }
    used.add(rel);
  }
}

/**
 * 接收端按清单准备落盘路径：
 *   - 单个顶层文件 → 直接放进 receiveDir，同名自动加 ` (1)`；
 *   - 多文件 / 有子目录 → 新建 `时间-设备名/` 子目录，保留相对结构。
 * 返回 { dir, entries: [{ rel, target, part }] }。
 */
export function prepareTargets({ receiveDir, peerName, files }) {
  mkdirSync(receiveDir, { recursive: true });
  const list = files.map((f) => ({ rel: sanitizeRelPath(f.rel), size: Number(f.size) || 0 }));
  const singleFlat = list.length === 1 && !list[0].rel.includes("/");
  const folder = singleFlat
    ? null
    : uniquePathSync(receiveDir, `${folderStamp()}-${safeStorageName(peerName)}`);

  const entries = [];
  for (const file of list) {
    let target;
    if (folder) {
      target = resolve(folder, file.rel);
      if (!isInsideDir(folder, target)) throw new Error("路径越界：" + file.rel);
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target)) target = uniquePathSync(dirname(target), basename(target));
    } else {
      target = uniquePathSync(receiveDir, basename(file.rel));
    }
    entries.push({ rel: file.rel, size: file.size, target, part: target + ".lt-part" });
  }
  if (folder) mkdirSync(folder, { recursive: true });
  return { dir: folder || receiveDir, entries };
}

/** 清理未完成的半截文件；folderCreated 时顺手删掉空目录 */
export function cleanupParts(transfer) {
  for (const file of transfer.files || transfer.entries || []) {
    try {
      if (existsSync(file.part)) unlinkSync(file.part);
    } catch {
      /* 忽略：文件可能已被用户删掉或仍被占用 */
    }
  }
  if (transfer.folderCreated && transfer.dir) {
    try {
      rmdirSync(transfer.dir);
    } catch {
      /* 非空就不删，宁可留下已完成的文件 */
    }
  }
}

/** 接收端逐字节累加哈希：挂在解密流与写流之间 */
export function createHashTransform() {
  const hash = createHash("sha256");
  let hex = null;
  let bytes = 0;
  const stream = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
    flush(cb) {
      hex = hash.digest("hex");
      cb();
    },
  });
  return {
    stream,
    get hex() {
      return hex;
    },
    get bytes() {
      return bytes;
    },
  };
}

/** 发送端计数：只用来发进度，不改变数据 */
export function createCountTransform(onBytes) {
  let n = 0;
  const stream = new Transform({
    transform(chunk, _enc, cb) {
      n += chunk.length;
      try {
        onBytes(n, chunk.length);
      } catch {
        /* 进度回调不应影响传输 */
      }
      cb(null, chunk);
    },
  });
  return { stream, get bytes() { return n; } };
}

/** 发送端：打开文件读取流（统一出错文案） */
export function openFileStream(abs) {
  const stream = createReadStream(abs);
  return stream;
}

export { EMPTY_SHA256 };
