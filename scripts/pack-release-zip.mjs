#!/usr/bin/env node
/**
 * 打包可发给任意用户下载安装的分发版压缩包：
 *   dist/boss-job-hunter-v<version>-universal.zip
 * 内含：
 *   - 完整跨专业源码 + 7 套行业模板 + CLI + 批处理脚本 + README.md
 *   - installer/<id>-<version>.piplug（PI-Desktop 直接导入安装）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packPiplug, walkCleanFiles, buildStoreOnlyZip } from "./pack-piplug.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

const piplug = packPiplug();
const folderPrefix = `boss-job-hunter-v${manifest.version}`;
const files = walkCleanFiles(ROOT).map((f) => ({
  abs: f.abs,
  rel: `${folderPrefix}/${f.rel}`
}));
files.push({
  abs: piplug.output,
  rel: `${folderPrefix}/installer/${path.basename(piplug.output)}`
});

const outZip = path.join(ROOT, "dist", `boss-job-hunter-v${manifest.version}-universal.zip`);
const buf = buildStoreOnlyZip(files);
fs.writeFileSync(outZip, buf);

console.log(JSON.stringify({
  ok: true,
  piplug: piplug.output,
  piplugBytes: piplug.bytes,
  releaseZip: outZip,
  releaseZipBytes: buf.length,
  entryCount: files.length
}, null, 2));
