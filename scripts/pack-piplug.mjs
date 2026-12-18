#!/usr/bin/env node
/**
 * 打包干净的 PI-Desktop .piplug 安装包（store-only 未压缩 ZIP，零第三方依赖）。
 * 自动排除 data/、dist/、.git/、node_modules/、*.sqlite*、.env*，并做二次解包校验与隐私/密钥扫描。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDED_DIRS = new Set(["data", "dist", ".git", "node_modules", ".vscode", ".idea"]);
const EXCLUDED_EXTS = new Set([".sqlite", ".sqlite-wal", ".sqlite-shm", ".db", ".piplug", ".zip", ".png", ".jpg", ".jpeg", ".log"]);
const EXCLUDED_FILES = new Set([".env", ".env.local", "ledger.json"]);

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export function walkCleanFiles(dir, relBase = "") {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      out.push(...walkCleanFiles(abs, rel));
    } else if (ent.isFile()) {
      const lower = ent.name.toLowerCase();
      if (EXCLUDED_FILES.has(lower)) continue;
      if ([...EXCLUDED_EXTS].some((ext) => lower.endsWith(ext))) continue;
      out.push({ abs, rel });
    }
  }
  return out;
}

export function buildStoreOnlyZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of entries) {
    const data = f.buffer ? f.buffer : fs.readFileSync(f.abs);
    const mtime = f.mtime || (f.abs ? fs.statSync(f.abs).mtime : new Date());
    const nameBuf = Buffer.from(f.rel, "utf8");
    const crc = crc32(data);
    const { dosTime, dosDate } = dosDateTime(mtime);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function verifyPiplugArchive(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const entries = [];
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const compSize = buf.readUInt32LE(pos + 18);
    const uncompSize = buf.readUInt32LE(pos + 22);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
    const dataStart = pos + 30 + nameLen + extraLen;
    const content = buf.subarray(dataStart, dataStart + compSize);

    if (method !== 0) throw new Error(`ARCHIVE ERROR: ${name} is compressed (method=${method})`);
    if (compSize !== uncompSize) throw new Error(`ARCHIVE ERROR: size mismatch on ${name}`);
    if (/^(data|dist|\.git|node_modules)\//i.test(name) || /\.(sqlite|db|env)/i.test(name)) {
      throw new Error(`SECURITY ERROR: forbidden entry leaked: ${name}`);
    }
    const text = content.toString("utf8");
    if (/\bsk-[a-zA-Z0-9]{20,}\b/.test(text)) {
      throw new Error(`SECURITY ERROR: hardcoded API key pattern in ${name}`);
    }
    entries.push({ name, size: uncompSize, method });
    pos = dataStart + compSize;
  }
  if (!entries.some((e) => e.name === "manifest.json")) {
    throw new Error("ARCHIVE ERROR: missing manifest.json");
  }
  return entries;
}

export function packPiplug() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const files = walkCleanFiles(ROOT);
  const distDir = path.join(ROOT, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const outFile = path.join(distDir, `${manifest.id}-${manifest.version}.piplug`);
  const zipBuf = buildStoreOnlyZip(files);
  fs.writeFileSync(outFile, zipBuf);
  const verified = verifyPiplugArchive(outFile);
  return {
    ok: true,
    output: outFile,
    version: manifest.version,
    bytes: zipBuf.length,
    entryCount: verified.length,
    allStored: verified.every((e) => e.method === 0),
    entries: verified.map((e) => `${e.name} (${e.size}B)`)
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  console.log(JSON.stringify(packPiplug(), null, 2));
}
