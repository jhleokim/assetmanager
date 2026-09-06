/** store.js 의 순수 부분(merge·migrate) 테스트. IndexedDB 를 건드리는 함수는 스모크 테스트가 본다.
 *  app/core/* 는 tools/build.js 가 core/ 에서 복사하므로 npm test 가 먼저 build 를 돌린다. */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { merge, migrate, EMPTY, emptyLedger } from "./store.js";

const base = (o = {}) => ({ ...EMPTY(), ...o });
const snap = (ts, v) => ({ ts, asset: v, debt: 0, net: v, basis: v, detail: {} });

describe("스냅샷 병합 — 기기 두 대가 같은 날 저장 (회귀)", () => {
  test("같은 날은 나중 것 하나만 남는다", () => {
    const a = base({ snaps: [snap("2026-09-06T10:00:00", 100)] });
    const b = base({ snaps: [snap("2026-09-06T15:30:00", 200)] });
    const out = merge(a, b).snaps;
    // 예전에는 전체 타임스탬프로 구분해 둘 다 남았고, 추이 차트에 하루치 점이 둘 찍혔다
    assert.equal(out.length, 1, "하루 1건이어야 한다");
    assert.equal(out[0].asset, 200, "나중에 찍은 것이 그날의 값");
  });
  test("다른 날은 둘 다 남고 날짜순으로 정렬된다", () => {
    const a = base({ snaps: [snap("2026-09-06T10:00:00", 100), snap("2026-09-04T10:00:00", 50)] });
    const b = base({ snaps: [snap("2026-09-05T10:00:00", 80)] });
    const out = merge(a, b).snaps;
    assert.deepEqual(out.map(s => s.ts.slice(0, 10)), ["2026-09-04", "2026-09-05", "2026-09-06"]);
  });
  test("어느 쪽이 로컬이든 결과가 같다", () => {
    const a = base({ snaps: [snap("2026-09-06T10:00:00", 100)] });
    const b = base({ snaps: [snap("2026-09-06T15:30:00", 200)] });
    assert.deepEqual(merge(a, b).snaps, merge(b, a).snaps);
  });
  test("빈 쪽과 병합해도 잃지 않는다", () => {
    const a = base({ snaps: [snap("2026-09-06T10:00:00", 100)] });
    assert.equal(merge(a, base()).snaps.length, 1);
    assert.equal(merge(base(), a).snaps.length, 1);
  });
});

describe("병합 — id·updatedAt 기준, 삭제는 묘비로", () => {
  test("최신 쪽이 이긴다", () => {
    const a = base({ assets: [{ id: 1, name: "로컬", updatedAt: 200 }] });
    const b = base({ assets: [{ id: 1, name: "서버", updatedAt: 100 }] });
    assert.equal(merge(a, b).assets[0].name, "로컬");
    assert.equal(merge(b, a).assets[0].name, "로컬");
  });
  test("묘비보다 오래된 항목은 되살아나지 않는다", () => {
    const a = base({ tomb: { "assets:1": 300 } });
    const b = base({ assets: [{ id: 1, name: "지운 것", updatedAt: 200 }] });
    assert.equal(merge(a, b).assets.length, 0);
  });
  test("묘비 이후에 다시 만든 항목은 살아난다", () => {
    const a = base({ tomb: { "assets:1": 300 } });
    const b = base({ assets: [{ id: 1, name: "다시 만듦", updatedAt: 400 }] });
    assert.equal(merge(a, b).assets.length, 1);
  });
  test("가계부도 같은 규칙을 따른다", () => {
    const e = (id, memo, t) => ({ id, date: "2026-01-01", amount: 1000, kind: "expense",
      cat: "식비", sub: "마트", memo, updatedAt: t });
    const a = base({ ledger: { ...emptyLedger(), entries: [e(1, "로컬", 200)] },
                     tomb: { "ledger.entries:2": 300 } });
    const b = base({ ledger: { ...emptyLedger(), entries: [e(1, "서버", 100), e(2, "지운 것", 200)] } });
    const out = merge(a, b).ledger.entries;
    assert.equal(out.length, 1);
    assert.equal(out[0].memo, "로컬");
  });
  test("가계부 설정은 updatedAt 이 최신인 쪽", () => {
    const a = base({ ledger: { ...emptyLedger(), settings: { startDay: 25, updatedAt: 200 } } });
    const b = base({ ledger: { ...emptyLedger(), settings: { startDay: 1, updatedAt: 100 } } });
    assert.equal(merge(a, b).ledger.settings.startDay, 25);
    assert.equal(merge(b, a).ledger.settings.startDay, 25);
  });
  test("seq 는 양쪽 최대 id 보다 크다", () => {
    const a = base({ seq: 2, assets: [{ id: 5, updatedAt: 1 }] });
    const b = base({ seq: 9, ledger: { ...emptyLedger(), entries: [{ id: 40, updatedAt: 1 }] } });
    assert.ok(merge(a, b).seq > 40, "id 가 겹치면 병합이 데이터를 덮어쓴다");
  });
  test("시세이력은 합집합", () => {
    const a = base({ hist: { "KR:005930": { "2026-09-01": 71000 } } });
    const b = base({ hist: { "KR:005930": { "2026-08-01": 70000 }, "RE:1": { "2026-01-01": 9e8 } } });
    const out = merge(a, b).hist;
    assert.deepEqual(Object.keys(out["KR:005930"]).sort(), ["2026-08-01", "2026-09-01"]);
    assert.ok(out["RE:1"]);
  });
});

describe("migrate — 옛 백업을 계속 읽는다", () => {
  test("v1(프로토타입): 적금을 INSTALLMENT 로, 인증키 제거", () => {
    const d = migrate({ v: 1, assets: [{ id: 1, cat: "적금", mode: "RATE" }], trades: [],
                        set: { rtmsKey: "비밀", proxies: [] } });
    assert.equal(d.assets[0].mode, "INSTALLMENT");
    assert.equal(d.set.rtmsKey, undefined, "인증키는 이제 서버 secret 이다");
    assert.ok(d.assets[0].updatedAt > 0);
    assert.equal(d.v, 3);
  });
  test("v2: 가계부 자리를 채운다", () => {
    const d = migrate({ v: 2, assets: [], trades: [] });
    assert.equal(d.v, 3);
    assert.ok(Array.isArray(d.ledger.entries) && d.ledger.settings.cats.length > 0);
  });
  test("ledger 가 반쯤 빈 백업도 견딘다", () => {
    const d = migrate({ v: 3, assets: [], ledger: { entries: [{ id: 1 }] } });
    assert.equal(d.ledger.entries.length, 1);
    assert.ok(Array.isArray(d.ledger.recurring) && Array.isArray(d.ledger.events));
    assert.ok(d.ledger.settings.startDay >= 1, "설정이 없으면 기본값으로 채운다");
  });
  test("빈 객체", () => {
    const d = migrate({});
    assert.deepEqual(d.assets, []); assert.equal(d.v, 3);
  });
});
