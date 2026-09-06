import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isMarketKey, splitHist, joinHist, pruneSeries, pruneHist, pruneSnaps, vaultBody,
         sealFitted, envelopeBytes, vaultStatus, D1_MAX_BYTES, VAULT_MAX_BYTES, DAILY_DAYS } from "./vault.js";
import { addDays } from "./date.js";
import { deriveKey, seal, open, randomSalt } from "./crypto.js";

const TODAY = "2026-09-06";
/** n일치 일별 시세 */
function series(from, n, px = 70000){
  const o = {}; let d = from;
  for(let i = 0; i < n; i++){ o[d] = px + i; d = addDays(d, 1); }
  return o;
}

describe("봉투 경계 — 무엇이 서버로 가는가", () => {
  test("공개 시세 키만 시장 데이터로 본다", () => {
    assert.ok(isMarketKey("KR:005930") && isMarketKey("US:AAPL") && isMarketKey("IDX:KOSPI"));
    assert.ok(!isMarketKey("RE:12"), "부동산 평가액은 내가 적은 값이라 복구 불가");
    assert.ok(!isMarketKey("AS:7"));
  });
  test("splitHist / joinHist 왕복", () => {
    const hist = { "KR:005930": { "2026-09-01": 71000 }, "RE:12": { "2026-08-01": 920e6 } };
    const { personal, market } = splitHist(hist);
    assert.deepEqual(Object.keys(personal), ["RE:12"]);
    assert.deepEqual(Object.keys(market), ["KR:005930"]);
    assert.deepEqual(joinHist(personal, market), hist);
  });
  test("vaultBody 는 공개 시세를 빼고 나머지는 그대로 둔다", () => {
    const db = { assets: [{ id: 1 }], ledger: { entries: [{ id: 9 }] },
      hist: { "KR:005930": { "2026-09-01": 71000 }, "RE:12": { "2026-08-01": 920e6 } } };
    const v = vaultBody(db);
    assert.deepEqual(Object.keys(v.hist), ["RE:12"], "부동산 이력은 반드시 봉투에 남아야 한다");
    assert.deepEqual(v.assets, db.assets);
    assert.deepEqual(v.ledger, db.ledger);
    assert.ok(!JSON.stringify(v).includes("005930"));
  });
  test("원본 db 를 바꾸지 않는다", () => {
    const db = { hist: { "KR:005930": { "2026-09-01": 71000 } } };
    vaultBody(db);
    assert.ok(db.hist["KR:005930"], "앱 화면은 여전히 시세이력을 본다");
  });
});

describe("솎기 — 오래된 일별 시세를 주 1점으로", () => {
  test("최근 구간은 하루도 빠지지 않는다", () => {
    const s = series(addDays(TODAY, -30), 31);
    assert.deepEqual(pruneSeries(s, { today: TODAY }), s);
  });
  test("경계 이전은 주당 1점만, 그 주의 마지막 날이 남는다", () => {
    const from = addDays(TODAY, -DAILY_DAYS - 14);       // 2주치가 경계 밖
    const s = series(from, 14);
    const p = pruneSeries(s, { today: TODAY });
    const keys = Object.keys(p);
    assert.ok(keys.length <= 3 && keys.length >= 2, "2주 → 2~3점: " + keys.length);
    // 남은 날짜의 값이 원본과 같아야 한다 (재계산이 아니라 선택)
    for(const k of keys) assert.equal(p[k], s[k]);
  });
  test("3년치가 절반 아래로 준다", () => {
    const s = series(addDays(TODAY, -1095), 1096);
    const n = Object.keys(pruneSeries(s, { today: TODAY })).length;
    assert.ok(n < 1096 / 2, "1096일 → " + n + "점");
    assert.ok(n > DAILY_DAYS, "최근 " + DAILY_DAYS + "일은 유지: " + n);
  });
  test("결과는 날짜 오름차순이다 (증분 수신이 마지막 날짜를 본다)", () => {
    const p = pruneSeries(series(addDays(TODAY, -800), 800), { today: TODAY });
    const keys = Object.keys(p);
    assert.deepEqual(keys, [...keys].sort());
    assert.equal(keys.at(-1), addDays(TODAY, -1), "마지막 날짜가 보존돼야 증분 수신이 어긋나지 않는다");
  });
  test("빈 이력·없는 키에도 견딘다", () => {
    assert.deepEqual(pruneSeries({}, { today: TODAY }), {});
    assert.deepEqual(pruneHist(undefined, { today: TODAY }), {});
  });
  test("개인 이력은 솎지 않는다", () => {
    const hist = { "RE:12": series("2020-01-01", 500), "KR:005930": series("2020-01-01", 500) };
    const p = pruneHist(hist, { today: TODAY });
    assert.equal(Object.keys(p["RE:12"]).length, 500, "내가 적은 값은 한 점도 버리지 않는다");
    assert.ok(Object.keys(p["KR:005930"]).length < 500);
  });
});

describe("스냅샷 솎기", () => {
  const snap = (d, v) => ({ ts: d + "T09:00:00", asset: v, net: v, basis: v, detail: {} });
  test("최근은 전부, 옛것은 달마다 1건", () => {
    const old = ["2022-01-05", "2022-01-20", "2022-02-10"].map(d => snap(d, 1));
    const recent = [addDays(TODAY, -5), addDays(TODAY, -1)].map(d => snap(d, 2));
    const p = pruneSnaps([...old, ...recent], { today: TODAY });
    assert.equal(p.length, 4, "1월 마지막 1건 + 2월 1건 + 최근 2건");
    assert.ok(p.some(s => s.ts.startsWith("2022-01-20")) && !p.some(s => s.ts.startsWith("2022-01-05")));
  });
  test("빈 배열", () => assert.deepEqual(pruneSnaps([], { today: TODAY }), []));
});

describe("크기 — D1 한도를 넘기지 않는다 (회귀)", () => {
  /** 진단에서 쓴 실제 규모: 40종목 3년 + 가계부 3년(하루 5건) + 자산 60건 */
  function bigDb(){
    const hist = {};
    for(let i = 0; i < 40; i++) hist["KR:" + String(100000 + i)] = series("2023-09-06", 750);
    hist["RE:1"] = { "2024-01-01": 900e6, "2025-01-01": 920e6 };
    const entries = [];
    for(let i = 0; i < 5475; i++) entries.push({ id: 10000000 + i, date: "2026-01-01", amount: 45000 + i,
      kind: "expense", cat: "식비", sub: "마트", memo: "이마트 장보기", method: "신용카드", tag: "소비", fund: false, updatedAt: 1788396672811 });
    const assets = [];
    for(let i = 0; i < 60; i++) assets.push({ id: i, name: "자산" + i, cls: "금융자산", cat: "주식",
      code: "005930", qty: 100, avg: 70000, principal: 7000000, memo: "", updatedAt: 1 });
    return { v: 3, seq: 1, assets, trades: [], hist, snaps: [], set: {}, tomb: {},
      ledger: { settings: {}, entries, recurring: [], events: [] } };
  }
  const salt = randomSalt();
  const sealer = async key => body => seal(key, body, { salt, iterations: 1000 });

  test("예전 구조(공개 시세 포함·무압축)였다면 D1 한도를 넘었다", () => {
    const raw = JSON.stringify(bigDb()).length;
    assert.ok(Math.ceil(raw / 3) * 4 > D1_MAX_BYTES, "예전 봉투: " + (Math.ceil(raw / 3) * 4 / 1e6).toFixed(2) + "MB");
  });

  test("공개 시세를 빼고 압축하면 한도에 한참 못 미친다", async () => {
    const key = await deriveKey("pw", salt, 1000);
    const r = await sealFitted(bigDb(), await sealer(key), { today: TODAY });
    assert.equal(r.pruned, false, "솎을 필요조차 없다");
    assert.ok(r.bytes < VAULT_MAX_BYTES / 4, "새 봉투: " + (r.bytes / 1e6).toFixed(3) + "MB");
  });

  test("봉투를 열면 개인 데이터가 온전하다 (공개 시세만 빠진다)", async () => {
    const key = await deriveKey("pw", salt, 1000);
    const db = bigDb();
    const r = await sealFitted(db, await sealer(key), { today: TODAY });
    const back = await open(key, r.env);
    assert.equal(back.ledger.entries.length, 5475);
    assert.equal(back.assets.length, 60);
    assert.deepEqual(back.hist["RE:1"], db.hist["RE:1"], "부동산 이력은 살아 있어야 한다");
    assert.equal(back.hist["KR:100000"], undefined);
  });

  test("개인 데이터만으로 넘치면 솎고, 그래도 넘치면 알린다", async () => {
    const key = await deriveKey("pw", salt, 1000);
    const db = bigDb();
    // 압축이 안 되는 임의 문자열로 한도를 강제로 넘긴다
    db.assets[0].memo = Array.from({ length: 300000 }, () => Math.random().toString(36)[2]).join("");
    const r = await sealFitted(db, await sealer(key), { today: TODAY, max: 100_000 });
    assert.equal(r.pruned, true);
    assert.equal(r.over, true, "호출자가 사용자에게 알려야 하는 상태");
    assert.ok(r.db !== db, "솎인 db 를 돌려줘 로컬에도 반영하게 한다");
  });

  test("envelopeBytes 는 실제 전송 크기다", async () => {
    const key = await deriveKey("pw", salt, 1000);
    const env = await seal(key, { a: 1 }, { salt, iterations: 1000 });
    assert.equal(envelopeBytes(env), new TextEncoder().encode(JSON.stringify(env)).length);
  });

  test("vaultStatus 단계", () => {
    assert.equal(vaultStatus(1000).level, "ok");
    assert.equal(vaultStatus(1_300_000).level, "warn");
    assert.equal(vaultStatus(1_900_000).level, "over");
  });
});
