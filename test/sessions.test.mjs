// 会话清单：筛选、排序、按会话 id 找目录。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessions, newestSession, knownSession } from "../lib/sessions.mjs";
import { TURNS_FILE } from "../lib/turns.mjs";

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-sessions-"));
  tmpDirs.push(d);
  return d;
}
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}
function makeSession(root, key, meta, usage) {
  fs.mkdirSync(fileIn(root, key), { recursive: true });
  fs.writeFileSync(fileIn(root, key, "state.json"), '{"v":1}');
  if (meta) fs.writeFileSync(fileIn(root, key, "meta.json"), JSON.stringify(meta));
  if (usage) fs.writeFileSync(fileIn(root, key, "usage.json"), JSON.stringify(usage));
}

test("listSessions：只列有 state.json 的真实目录，最近活跃在前", () => {
  const root = tmpDir();
  fs.writeFileSync(fileIn(root, "loose.json"), "{}");
  makeSession(root, "a", { model: "m1", limit: 1000, protocol: "anthropic", updatedAt: 100 }, { input: 10, output: 1, at: 500 });
  makeSession(root, "b", { model: "m2", updatedAt: 400 }, null);
  // 没有 meta.json：时间退回 state.json 的修改时间（刚写，最新）
  makeSession(root, "c", null, null);
  fs.mkdirSync(fileIn(root, "empty"));
  fs.writeFileSync(fileIn(root, "a", TURNS_FILE), '{"seq":1}\n{"seq":2}\n\n');

  const list = listSessions(root);
  assert.deepEqual(
    list.map((s) => s.key),
    ["c", "a", "b"]
  );
  assert.deepEqual(list[1], {
    key: "a",
    model: "m1",
    limit: 1000,
    protocol: "anthropic",
    updatedAt: 100,
    at: 500,
    input: 10,
    output: 1,
    turns: 2,
  });
  assert.equal(list[2].input, null);
  assert.equal(newestSession(root).key, "c");
  assert.deepEqual(listSessions(fileIn(root, "nope")), []);
  assert.equal(newestSession(fileIn(root, "nope")), null);
});

test("knownSession：按会话 id 换目录名，没数据返回 null", () => {
  const root = tmpDir();
  const kernel = { sessionKeyOf: (id) => "s_" + id };
  makeSession(root, "s_zz", { updatedAt: 1 }, null);
  assert.equal(knownSession("zz", kernel, root).key, "s_zz");
  assert.equal(knownSession("yy", kernel, root), null);
  assert.equal(knownSession("", kernel, root), null);
  assert.equal(knownSession("zz", null, root), null);
});
