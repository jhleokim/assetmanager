import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { take, usage, sweep, budgetFor, RTMS_DAILY_CAP } from "./budget.js";

/** D1 흉내 — api_budget 한 테이블만. missing:true 면 테이블이 없는 배포 상태를 흉내낸다. */
function fakeDb({ missing = false } = {}){
  const rows = new Map();                       // "day|kind" → n
  const deleted = [];
  return {
    rows, deleted,
    prepare(sql){
      const self = this;
      return { bind(...args){
        return {
          async first(){
            if(missing) throw new Error("D1_ERROR: no such table: api_budget");
            if(/^INSERT INTO api_budget/.test(sql)){
              const [day, kind, n] = args, k = day + "|" + kind;
              rows.set(k, (rows.get(k) || 0) + Number(n));
              return { n: rows.get(k) };
            }
            if(/^SELECT n FROM api_budget/.test(sql)){
              const [day, kind] = args, v = rows.get(day + "|" + kind);
              return v == null ? null : { n: v };
            }
            throw new Error("예상 못한 SQL: " + sql);
          },
          async run(){
            if(missing) throw new Error("D1_ERROR: no such table: api_budget");
            if(/^DELETE FROM api_budget/.test(sql)){
              deleted.push(args[0]);
              for(const k of [...rows.keys()]) if(k.split("|")[0] < args[0]) rows.delete(k);
              return { meta: { changes: 1 } };
            }
            throw new Error("예상 못한 SQL: " + sql);
          }
        };
      } };
    }
  };
}

const DAY = "2026-09-06";

describe("일일 예산 — 공공데이터 키 쿼터 보호", () => {
  test("쓸수록 쌓이고 한도 안에서는 통과", async () => {
    const db = fakeDb();
    assert.deepEqual(await take(db, { day: DAY, cap: 3 }), { ok: true, used: 1, cap: 3, tracked: true });
    assert.equal((await take(db, { day: DAY, cap: 3 })).used, 2);
    assert.equal((await take(db, { day: DAY, cap: 3 })).ok, true, "딱 한도까지는 통과");
  });
  test("한도를 넘으면 막는다", async () => {
    const db = fakeDb();
    for(let i = 0; i < 3; i++) await take(db, { day: DAY, cap: 3 });
    const r = await take(db, { day: DAY, cap: 3 });
    assert.equal(r.ok, false);
    assert.equal(r.used, 4);
  });
  test("여러 건을 한 번에 쓴다", async () => {
    const db = fakeDb();
    assert.equal((await take(db, { day: DAY, n: 6, cap: 10 })).used, 6);
    assert.equal((await take(db, { day: DAY, n: 6, cap: 10 })).ok, false);
  });
  test("날짜가 바뀌면 처음부터", async () => {
    const db = fakeDb();
    await take(db, { day: DAY, n: 5, cap: 5 });
    assert.equal((await take(db, { day: "2026-09-07", cap: 5 })).used, 1);
  });
  test("종류가 다르면 따로 센다", async () => {
    const db = fakeDb();
    await take(db, { day: DAY, kind: "rtms", n: 5, cap: 5 });
    assert.equal((await take(db, { day: DAY, kind: "other", cap: 5 })).used, 1);
  });
  test("테이블이 없으면 막지 않되 tracked:false 로 알린다", async () => {
    const db = fakeDb({ missing: true });
    const r = await take(db, { day: DAY, cap: 1 });
    assert.equal(r.ok, true, "제한 때문에 앱이 멈추면 안 된다");
    assert.equal(r.tracked, false);
  });
  test("테이블이 없는 것 말고 다른 오류는 그대로 올린다", async () => {
    const db = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1_ERROR: disk full"); } }) }) };
    await assert.rejects(() => take(db, { day: DAY }), /disk full/);
  });
  test("기본 한도는 공공데이터포털 기본치보다 낮다", () => assert.ok(RTMS_DAILY_CAP < 1000));
});

describe("사용량 조회 · 정리", () => {
  test("usage 는 쓰지 않고 읽기만 한다", async () => {
    const db = fakeDb();
    await take(db, { day: DAY, n: 4, cap: 10 });
    assert.deepEqual(await usage(db, { day: DAY, cap: 10 }), { used: 4, cap: 10, tracked: true });
    assert.deepEqual(await usage(db, { day: DAY, cap: 10 }), { used: 4, cap: 10, tracked: true });
  });
  test("기록이 없는 날은 0", async () => assert.equal((await usage(fakeDb(), { day: DAY })).used, 0));
  test("테이블이 없으면 tracked:false", async () =>
    assert.equal((await usage(fakeDb({ missing: true }), { day: DAY })).tracked, false));
  test("sweep 은 지난 날짜만 지운다", async () => {
    const db = fakeDb();
    await take(db, { day: "2026-09-01", cap: 10 });
    await take(db, { day: DAY, cap: 10 });
    await sweep(db, { before: DAY });
    assert.equal((await usage(db, { day: "2026-09-01" })).used, 0);
    assert.equal((await usage(db, { day: DAY })).used, 1);
  });
  test("테이블이 없어도 sweep 은 조용히 넘어간다", async () =>
    await sweep(fakeDb({ missing: true }), { before: DAY }));
});

describe("budgetFor — rtms.js 에 넘기는 모양", () => {
  test("take(n) 만 부르면 된다", async () => {
    const db = fakeDb(), b = budgetFor(db, DAY, 2);
    assert.equal((await b.take(1)).ok, true);
    assert.equal((await b.take(1)).ok, true);
    assert.equal((await b.take(1)).ok, false);
  });
});
