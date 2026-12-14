// 每步明细的读取与整理：坏行、半行、限量、顺序。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTurns, readTurns, stepOf, eventsOf, TURNS_FILE } from "../lib/turns.mjs";

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-turns-"));
  tmpDirs.push(d);
  return d;
}
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}

/** 一条网关写的步记录（字段见 magpie-switchman 的 switchman.turns.js），extra 覆盖 */
function rec(seq, extra) {
  return Object.assign(
    {
      v: 1,
      seq,
      at: 1000 + seq,
      ms: 20,
      gen: "continue",
      model: "zhipu/glm-5.4",
      protocol: "anthropic",
      limit: 200000,
      src: "usage",
      ctx: 100,
      est: { user: 60, toolResult: 40 },
      n: 4,
      estTotal: 100,
      msgs: 4,
      view: 4,
      blocks: [],
      folds: [],
      ccr: [],
      events: [],
      ops: { t1: 0, t2: 0, t3: 0 },
      growth: 10,
      floor: 500,
      thr: { 1: 1000, 2: 1500, 3: 1500 },
      usage: { input: 101, output: 5 },
    },
    extra
  );
}

test("parseTurns：坏行丢弃，只有末行半截才算 partial", () => {
  const text = [JSON.stringify(rec(1)), "{not json", JSON.stringify(rec(2)), '{"v":1,"seq":3,"at":1'].join("\n");
  const out = parseTurns(text);
  assert.deepEqual(out.turns.map((t) => t.seq), [1, 2]);
  assert.equal(out.partial, true);
  assert.deepEqual(parseTurns(JSON.stringify(rec(1)) + "\n"), { turns: [rec(1)], partial: false });
  assert.deepEqual(parseTurns(""), { turns: [], partial: false });
  assert.deepEqual(parseTurns(null), { turns: [], partial: false });
});

test("readTurns：没有明细按缺失处理，不抛错", () => {
  const dir = tmpDir();
  assert.deepEqual(readTurns(dir), { turns: [], partial: false, missing: true });
  assert.deepEqual(readTurns(""), { turns: [], partial: false, missing: true });
  fs.writeFileSync(fileIn(dir, TURNS_FILE), JSON.stringify(rec(1)) + "\n" + JSON.stringify(rec(2)) + "\n");
  const out = readTurns(dir);
  assert.equal(out.missing, false);
  assert.equal(out.partial, false);
  assert.deepEqual(out.turns.map((t) => t.seq), [1, 2]);
});

test("stepOf：只留画时间线要的字段，数组留条数", () => {
  const s = stepOf(rec(7, { ccr: [{ ref: "a" }, { ref: "b" }], folds: [{ ref: "c" }], events: [{ t: "block" }], usage: null, abandoned: true }));
  assert.equal(s.seq, 7);
  assert.equal(s.ccr, 2);
  assert.equal(s.folds, 1);
  assert.deepEqual(s.events, [{ t: "block" }]);
  assert.equal(s.usage, null);
  assert.equal(s.abandoned, true);
  assert.deepEqual(s.est, { user: 60, toolResult: 40 });
  // 缺字段的旧记录也不能炸
  const bare = stepOf({ seq: 1 });
  assert.equal(bare.ccr, 0);
  assert.equal(bare.folds, 0);
  assert.equal(bare.usage, null);
  assert.deepEqual(bare.events, []);
});

test("eventsOf：最新在前，折叠事件限量只留最新，结构性事件全留；块的增减从两步的清单比出来", () => {
  const b1 = { id: "b1", tier: 1, from: "m00001", to: "m00002", n: 2, was: 800, tok: 80, kids: [] };
  const b2 = { id: "b2", tier: 2, from: "m00001", to: "m00002", n: 2, was: 80, tok: 30, kids: ["b1"] };
  const turns = [
    rec(1, { gen: "new", events: [{ t: "start" }], ccr: [{ ref: "f1" }] }),
    // 明细里也记了同一条 block：以清单比出来的为准，不重复
    rec(2, { events: [{ t: "block", id: "b1" }], blocks: [b1], ccr: [{ ref: "f2" }, { ref: "f3" }] }),
    rec(3, { events: [{ t: "nudge", tier: 1 }], blocks: [b2], ccr: [] }),
    rec(4, { blocks: [] }),
  ];
  const limited = eventsOf(turns, { foldLimit: 2 });
  // 最旧的折叠事件 f1 被丢掉；结构性事件（start / block / distill / expand / nudge）不受限量影响
  assert.deepEqual(
    limited.events.map((e) => e.t + (e.ref ? ":" + e.ref : "") + (e.id ? ":" + e.id : "")),
    // 第 4 步清单空了 → b2 被展开；第 3 步 b2 取代了 b1（蒸馏），b1 不算被展开；同一步内按入列顺序的倒序
    ["expand:b2", "distill:b2", "nudge", "fold:f3", "fold:f2", "block:b1", "start"]
  );
  assert.deepEqual({ total: limited.foldTotal, shown: limited.foldShown }, { total: 3, shown: 2 });
  const all = eventsOf(turns);
  assert.equal(all.events.length, 8);
  assert.deepEqual(all.events.map((e) => e.seq), [4, 3, 3, 2, 2, 2, 1, 1]);
  assert.deepEqual({ total: all.foldTotal, shown: all.foldShown }, { total: 3, shown: 3 });
  const block = all.events.find((e) => e.t === "block");
  assert.deepEqual([block.id, block.tier, block.from, block.to, block.n, block.was, block.tok], ["b1", 1, "m00001", "m00002", 2, 800, 80]);
  const distill = all.events.find((e) => e.t === "distill");
  assert.deepEqual([distill.id, distill.tier, distill.kids], ["b2", 2, ["b1"]]);
  // 每条都带上步号和时间，面板能跳回对应的那一步
  const e = all.events[all.events.length - 1];
  assert.equal(e.seq, 1);
  assert.equal(e.at, 1001);
  // 没有明细的第一条记录带着块（老网关留下的会话）：当作基线，不凭空生成事件
  assert.deepEqual(eventsOf([rec(7, { blocks: [b1] })]).events, []);
  assert.deepEqual(eventsOf([]), { events: [], foldTotal: 0, foldShown: 0 });
});
