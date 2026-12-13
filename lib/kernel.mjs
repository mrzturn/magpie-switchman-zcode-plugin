// 找到网关发布的内核并加载。
//
// magpie 插件把内核模块发布到 <kernelRoot>/<指纹>/，并在 <kernelRoot>/current.json 里指明当前版本
// （见 magpie-switchman 的 switchman.kernel-publish.js）。ZCode 插件装进 ZCode 后在自己的缓存目录里，
// 没法靠相对路径找到源码，所以只能走这个约定位置。位置可用环境变量 SWITCHMAN_KERNEL_DIR 覆盖。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function defaultDataDir() {
  const env = process.env.SWITCHMAN_DATA_DIR;
  return env && env.trim() !== "" ? path.resolve(env.trim()) : path.join(os.homedir(), ".config", "magpie", "switchman");
}

export function kernelRoot() {
  const env = process.env.SWITCHMAN_KERNEL_DIR;
  return env && env.trim() !== "" ? path.resolve(env.trim()) : path.join(defaultDataDir(), "kernel");
}

export function sessionsRoot() {
  const env = process.env.SWITCHMAN_SESSIONS_DIR;
  return env && env.trim() !== "" ? path.resolve(env.trim()) : path.join(defaultDataDir(), "sessions");
}

/** 目标必须落在 root 之内（防路径穿越）；越界返回 null */
export function under(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep) ? t : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

let cache = { fingerprint: null, mod: null };

/**
 * 加载当前发布的内核。返回模块命名空间；内核还没发布（magpie 插件没装或还没处理过请求）返回 null。
 * 同一个指纹只加载一次：进程活着期间内核换了版本，下一次调用自动用新版本。
 */
export async function loadKernel() {
  const root = kernelRoot();
  const current = readJson(path.join(root, "current.json"));
  if (!current || typeof current.fingerprint !== "string" || typeof current.dir !== "string") return null;
  if (cache.fingerprint === current.fingerprint && cache.mod) return cache.mod;
  const dir = under(root, current.dir);
  if (!dir) return null;
  const entry = path.join(dir, "switchman.acp.index.js");
  try {
    fs.accessSync(entry);
  } catch (e) {
    return null;
  }
  const mod = await import(pathToFileURL(entry).href);
  // 形状核对：不是这套内核就当没发布，免得拿别的模块硬跑
  if (typeof mod.processTurn !== "function" || typeof mod.applyCompression !== "function" || typeof mod.sessionKeyOf !== "function") return null;
  cache = { fingerprint: current.fingerprint, mod };
  return mod;
}

/** 测试用：清掉加载缓存 */
export function resetKernelCache() {
  cache = { fingerprint: null, mod: null };
}
