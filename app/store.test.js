/** store.js 의 순수 부분(merge·migrate) 테스트. IndexedDB 를 건드리는 함수는 스모크 테스트가 본다.
 *  app/core/* 는 tools/build.js 가 core/ 에서 복사하므로 npm test 가 먼저 build 를 돌린다. */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { merge, migrate, sync, newId, applySync, reuseImportedIds, claimVerifier, newVerifier, EMPTY, emptyLedger } from "./store.js";
import { sample } from "./sample.js";
import { resolveLoanLinks } from "./core/aggregate.js";
import { quantityAt } from "./core/timeseries.js";
import { expandRecurring, stampRecurring, skipKey } from "./core/ledger.js";
import { pruneSeries, pruneSnaps } from "./core/vault.js";
import { deriveKey, seal, open } from "./core/crypto.js";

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
  test("같은 항목을 두 번 지웠으면 나중 묘비가 남는다 — 그 사이 고친 것도 양쪽에서 지워진다 (회귀)", () => {
    // 로컬 묘비를 쓰던 때는 먼저 지운 기기에만 항목이 남고, 두 기기가 서로 자기 묘비로 계속 덮어 올렸다
    const a = base({ tomb: { "assets:1": 300 }, assets: [{ id: 1, name: "그 뒤 고침", updatedAt: 400 }] });
    const b = base({ tomb: { "assets:1": 500 } });
    for(const out of [merge(a, b), merge(b, a)]){ assert.equal(out.assets.length, 0); assert.equal(out.tomb["assets:1"], 500); }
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

describe("동기화 결과 반영 — 업로드가 도는 동안 바뀐 것을 잃지 않는다 (회귀)", () => {
  const entry = (id, memo, t) => ({ id, date: "2026-12-01", amount: 1000, kind: "expense", cat: "식비", sub: "마트", memo, updatedAt: t });
  const memos = d => d.ledger.entries.map(e => e.memo).sort();
  const today = "2026-12-25";
  /** main.syncUp 과 같은 순서: 병합한 것을 올리는 사이에 during() 이 화면 상태를 바꾼다 */
  const run = (local, remote, during, pruned = false) => {
    const r = { db: merge(local, remote), pruned };
    during(local);
    return applySync(local, r, { today });
  };
  const local = () => base({ ledger: { ...emptyLedger(), entries: [entry(1, "처음", 100), entry(2, "지울 것", 100)] } });
  const remote = () => base({ ledger: { ...emptyLedger(), entries: [entry(1, "처음", 100), entry(2, "지울 것", 100), entry(3, "다른 기기", 100)] } });

  test("추가한 항목이 남는다", () => {
    const out = run(local(), remote(), d => d.ledger.entries.push(entry(4, "업로드 중 입력", 200)));
    assert.deepEqual(memos(out), ["다른 기기", "업로드 중 입력", "지울 것", "처음"]);
  });
  test("지운 항목이 되살아나지 않는다", () => {
    const out = run(local(), remote(), d => { d.tomb["ledger.entries:2"] = 200; d.ledger.entries = d.ledger.entries.filter(e => e.id !== 2); });
    assert.deepEqual(memos(out), ["다른 기기", "처음"]);
  });
  test("고친 항목은 고친 대로 남는다 — 서버 쪽이 이겼던 항목이라도", () => {
    const srv = remote(); srv.ledger.entries[0] = entry(1, "다른 기기가 고침", 150);
    const out = run(local(), srv, d => Object.assign(d.ledger.entries[0], { memo: "업로드 중 고침", updatedAt: 200 }));
    assert.deepEqual(memos(out), ["다른 기기", "업로드 중 고침", "지울 것"]);
  });
  test("바뀐 것이 없으면 동기화 결과 그대로다", () => {
    const l = local(), r = remote(), out = run(l, r, () => {});
    assert.deepEqual({ ...out, seq: 0 }, { ...merge(l, r), seq: 0 });
  });
  test("솎아낸 옛 시세·스냅샷은 되살아나지 않고, 그 사이 들어온 것은 남는다", () => {
    const days = Array.from({ length: 28 }, (_, i) => "2024-01-" + String(i + 1).padStart(2, "0"));
    const cur = base({ hist: { "KR:005930": Object.fromEntries(days.map(d => [d, 70000])), "RE:1": Object.fromEntries(days.map(d => [d, 9e8])) },
                       snaps: days.map(d => snap(d + "T10:00:00", 1)) });
    const thin = { ...cur, hist: { ...cur.hist, "KR:005930": pruneSeries(cur.hist["KR:005930"], { today }) }, snaps: pruneSnaps(cur.snaps, { today }) };
    cur.hist["KR:005930"][today] = 71000; cur.snaps.push(snap(today + "T10:00:00", 2));
    const out = applySync(cur, { db: thin, pruned: true }, { today });
    assert.deepEqual(Object.keys(out.hist["KR:005930"]).sort(), [...Object.keys(thin.hist["KR:005930"]), today].sort());
    assert.deepEqual(out.snaps.map(s => s.ts.slice(0, 10)), ["2024-01-28", today]);
    assert.equal(Object.keys(out.hist["RE:1"]).length, 28, "내가 적은 부동산 평가액은 솎지 않는다");
  });
});

describe("새 항목 id — 두 기기가 따로 만들어도 겹치지 않는다 (회귀)", () => {
  const entry = (id, memo, t = 100) => ({ id, date: "2026-12-01", amount: 1000, kind: "expense",
    cat: "식비", sub: "마트", memo, updatedAt: t });
  const led = (entries, o = {}) => base({ ledger: { ...emptyLedger(), entries }, ...o });
  const memos = d => d.ledger.entries.map(e => e.memo).sort();
  const wire = d => migrate(JSON.parse(JSON.stringify(d)));            // 봉투를 거친 것과 같다
  /** v1.3.1 이하 화면이 번호를 매기던 방식 그대로 */
  const oldNextId = db => db.seq++;

  test("동기화 전에 각자 추가한 항목이 양쪽에 모두 남는다", async () => {
    // 예전에는 둘 다 seq 2,3,4 를 받아 병합에서 3건이 조용히 사라졌다. 쿼리를 달리하면 모듈 상태가 기기처럼 나뉜다
    const pc = await import("./store.js?pc"), phone = await import("./store.js?phone");
    const shared = entry(1, "공유"), now = Date.UTC(2026, 11, 1, 3);
    const a = led([shared, ...["월세", "학원비", "장보기"].map(m => entry(pc.newId(now), m))], { seq: 2 });
    const b = led([shared, ...["커피", "택시", "점심"].map(m => entry(phone.newId(now), m))], { seq: 2 });
    const want = ["공유", "월세", "학원비", "장보기", "커피", "택시", "점심"].sort();
    const server = wire(merge(a, wire(b)));
    assert.deepEqual(memos(server), want);
    assert.deepEqual(memos(merge(b, server)), want);
  });
  test("한꺼번에 만들어도 서로 다르고, 나중에 만든 것이 더 크다", () => {
    const ids = Array.from({ length: 5000 }, () => newId());
    assert.ok(ids.every((x, i) => Number.isSafeInteger(x) && (!i || x > ids[i - 1])));
  });
  test("화면의 data-id 문자열과 봉투 JSON 을 오가도 같은 값이다", () => {
    const id = newId();
    assert.equal(Number(String(id)), id);
    assert.equal(JSON.parse(JSON.stringify({ id })).id, id);
  });
  test("시계가 틀린 기기도 옛 순번·가져오기 자리로 내려가지 않고 정수 한계를 넘지 않는다", async () => {
    for(const [q, now] of [["1970", 0], ["2100", Date.UTC(2100, 0, 1)]]){
      const id = (await import("./store.js?clock" + q)).newId(now);
      assert.ok(id >= 2 ** 49 && id < 2 ** 52, q + " → " + id);
    }
  });
  test("옛 정수 id 는 그대로 읽고, 옛 화면도 병합 결과에 번호를 이어 붙일 수 있다", () => {
    // 옛 화면: 순번 seq 로 추가한 항목이 아직 안 올라갔다. 그 사이 새 화면이 서버에 올렸다
    const old = led([entry(1, "옛 항목"), entry(2, "옛 화면이 추가")], { seq: 3 });
    const server = wire(led([entry(1, "옛 항목"), entry(newId(), "새 화면이 추가")], { seq: 2 }));
    const merged = merge(old, server);
    assert.deepEqual(memos(merged), ["새 화면이 추가", "옛 항목", "옛 화면이 추가"]);
    const ids = [oldNextId(merged), oldNextId(merged), oldNextId(merged)];
    assert.ok(ids.every(Number.isSafeInteger), "UUID 를 쓰면 여기서 NaN 이 된다");
    assert.equal(new Set([...ids, ...merged.ledger.entries.map(e => e.id)]).size, 6, "기존 항목과 겹치지 않는다");
  });
  test("대출·거래·부동산 이력·고정지출 연결이 병합 뒤에도 살아 있다", () => {
    const s = sample(newId), rule = newId();
    const made = { ...entry(newId(), "관리비"), rule };
    const phone = base({ assets: s.assets, trades: s.trades, hist: s.hist,
      ledger: { ...emptyLedger(), entries: [made], recurring: [{ id: rule, name: "관리비", amount: 1000, cat: "식비", sub: "마트", day: 1, updatedAt: 1 },
        { id: 7, name: "옛 규칙", amount: 2000, cat: "식비", sub: "마트", day: 1, updatedAt: 1 }], skipped: { [skipKey(7, "2026-12")]: 1 } } });
    // PC 에는 옛 순번으로 연결된 대출이 있다
    const pc = base({ seq: 3, assets: [{ id: 1, cls: "부동산", owner: "공동", name: "옛 집", updatedAt: 1 }, { id: 2, cls: "부채", cat: "주택담보대출", name: "옛 대출", secures: 1, updatedAt: 1 }],
      hist: { "RE:1": { "2026-01-01": 9e8 } } });
    const out = merge(pc, wire(phone)), by = n => out.assets.find(a => a.name === n);
    const links = resolveLoanLinks(out.assets);
    assert.equal(links.get(2).propertyId, 1, "옛 연결");
    assert.equal(links.get(by("자택 주담대").id).propertyId, by("송도 자택 아파트").id, "새 연결");
    assert.ok(out.hist["RE:1"] && out.hist["RE:" + by("송도 자택 아파트").id]);
    assert.equal(quantityAt(by("삼성전자"), "2025-04-01", out.trades).qty, 60, "거래 3건이 그 자산에 붙어 있다");
    assert.deepEqual(expandRecurring(out.ledger.recurring, "2026-12", out.ledger.settings, out.ledger.entries, out.ledger.skipped), [],
      "이미 만든 규칙·건너뛴 옛 규칙을 다시 만들지 않는다");
  });
});

describe("고정지출 채우기 — 두 기기가 같은 달을 따로 채워도 한 건이다 (회귀)", () => {
  const T = Date.UTC(2026, 11, 1), KEY = "2026-12";
  const rule = (id, name, amount, updatedAt = T) => ({ id, name, amount, cat: "고정지출", sub: "주거비", day: 5, method: "", active: true, updatedAt });
  const RULES = [rule(1, "관리비", 150000), rule(2, "보험", 90000), rule(newId(), "통신비", 60000)];
  const wire = d => migrate(JSON.parse(JSON.stringify(d)));
  const device = (o = {}) => wire(base({ ledger: { ...emptyLedger(), recurring: RULES, ...o } }));
  /** app/ledger.js 의 [고정지출 채우기]와 같은 순서 */
  const fill = (db, key = KEY) => { const L = db.ledger, made = expandRecurring(L.recurring, key, L.settings, L.entries, L.skipped);
    made.forEach(e => L.entries.push(stampRecurring(e, key, L, db.tomb))); return made; };
  const edit = (e, patch, t) => Object.assign(e, patch, { updatedAt: t });
  const del = (db, e, t) => { db.tomb["ledger.entries:" + e.id] = t; db.ledger.entries = db.ledger.entries.filter(x => x.id !== e.id); };
  const show = db => db.ledger.entries.map(e => e.date.slice(0, 7) + " " + e.memo + " " + e.amount).sort();
  /** 양쪽에서 병합한 결과가 같아야 한다. 다르면 두 기기가 다른 금액을 보이면서 서로 계속 덮어 올린다 */
  const both = (a, b) => { const x = merge(a, wire(b)), y = merge(b, wire(a)); assert.deepEqual(show(x), show(y)); return x; };

  test("각자 채우고 동기화하면 규칙마다 한 건", () => {
    const a = device(), b = device();
    assert.equal(fill(a).length, 3); fill(b);
    const out = both(a, b);
    assert.deepEqual(show(out), ["2026-12 관리비 150000", "2026-12 보험 90000", "2026-12 통신비 60000"]);
    assert.equal(fill(out).length, 0);
  });
  test("먼저 채우고 고친 금액·날짜를, 아직 모르는 기기에서 나중에 누른 채우기가 덮지 않는다", () => {
    const a = device(), b = device();
    fill(a); edit(a.ledger.entries[0], { amount: 162000 }, T + 1000); edit(a.ledger.entries[1], { date: "2027-01-02" }, T + 1000);
    fill(b);
    assert.deepEqual(show(both(a, b)), ["2026-12 관리비 162000", "2026-12 통신비 60000", "2027-01 보험 90000"]);
  });
  test("지운 항목을, 아직 모르는 기기의 채우기가 되살리지 않는다", () => {
    const a = device(), b = device();
    fill(a); del(a, a.ledger.entries[0], T + 1000);
    fill(b);
    assert.deepEqual(show(both(a, b)), ["2026-12 보험 90000", "2026-12 통신비 60000"]);
  });
  test("지운 것을 다시 채우면 살아 있고, 두 기기가 다시 채워도 한 건이다", () => {
    const a = device(), late = device();
    fill(a); del(a, a.ledger.entries[0], Date.now() + 9e5);        // 시계가 빠른 기기가 지웠어도 다시 채운 것이 사라지지 않는다
    const b = wire(a);
    assert.equal(fill(a).length, 1); assert.equal(fill(b).length, 1); fill(late);
    const out = both(both(a, b), late);
    assert.deepEqual(show(out), ["2026-12 관리비 150000", "2026-12 보험 90000", "2026-12 통신비 60000"]);
  });
  test("다른 달로 옮긴 뒤 그 달을 다시 채워도 옮긴 것이 남는다", () => {
    const a = device();
    fill(a); edit(a.ledger.entries[0], { date: "2027-01-02" }, T + 1000);
    const b = wire(a);
    assert.equal(fill(a).length, 1); fill(b);
    assert.deepEqual(show(both(a, b)).filter(x => x.includes("관리비")), ["2026-12 관리비 150000", "2027-01 관리비 150000"]);
  });
  test("두 기기의 규칙이 다르면 최신 규칙의 금액으로 모인다", () => {
    const a = device(), b = device({ recurring: [rule(1, "관리비", 160000, T + 500), RULES[1], RULES[2]] });
    fill(a); fill(b);
    assert.deepEqual(show(both(a, b)), ["2026-12 관리비 160000", "2026-12 보험 90000", "2026-12 통신비 60000"]);
  });
  test("옛 화면이 순번 id 로 채워 둔 달은 그대로 두고, 옛 화면도 번호를 이어 붙일 수 있다", () => {
    const old = expandRecurring(RULES, KEY, emptyLedger().settings, []).map((e, i) => ({ ...e, id: 57 + i, updatedAt: T }));
    const a = device({ entries: old });
    assert.equal(fill(a).length, 0);
    assert.equal(fill(a, "2027-01").length, 3);
    const out = both(a, device({ entries: old }));
    assert.equal(out.ledger.entries.length, 6);
    assert.ok(Number.isSafeInteger(out.seq) && out.ledger.entries.every(e => e.id < out.seq));
  });
});

describe("디어나 가계부 가져오기 — 옛 도구로 들어온 항목과 이어진다", () => {
  const e = (id, date, memo, o = {}) => ({ id, date, amount: 10000, kind: "expense", cat: "식비", sub: "마트", memo, method: "신용카드", tag: "", fund: false, updatedAt: 1, ...o });
  const rule = (id, amount) => ({ id, name: "관리비", amount, cat: "고정지출", sub: "주거비", day: 10, method: "", memo: "", active: true, updatedAt: 1 });
  const db = (entries, recurring = []) => base({ ledger: { ...emptyLedger(), entries, recurring } });
  const NEW = 2 ** 48;                                     // 새 도구가 매기는 자리
  const load = (d, cur) => merge(reuseImportedIds(migrate(d), cur), cur);

  test("덮어써져 사라졌던 작년 파일을 다시 가져오면 되살아나고, 올해 것은 두 번 들어가지 않는다", () => {
    const cur = db([e(10000001, "2026-01-01", "장보기"), e(10000002, "2026-01-02", "장보기")], [rule(10000003, 160000)]);
    const y26 = db([e(NEW + 1, "2026-01-01", "장보기"), e(NEW + 2, "2026-01-02", "장보기")], [rule(NEW + 3, 160000)]);
    const y25 = db([e(NEW + 4, "2025-01-01", "장보기"), e(NEW + 5, "2025-01-02", "장보기")], [rule(NEW + 6, 150000)]);
    const out = load(y25, load(y26, cur));
    assert.deepEqual(out.ledger.entries.map(x => x.date).sort(), ["2025-01-01", "2025-01-02", "2026-01-01", "2026-01-02"]);
    assert.deepEqual(out.ledger.recurring.map(x => x.amount).sort(), [150000, 160000]);
    assert.equal(load(y25, load(y26, out)).ledger.entries.length, 4, "몇 번을 다시 가져와도 그대로");
  });
  test("똑같은 줄이 둘이면 하나씩 짝짓는다", () => {
    const cur = db([e(10000001, "2026-01-01", "커피"), e(10000002, "2026-01-01", "커피")]);
    const out = load(db([e(NEW + 1, "2026-01-01", "커피"), e(NEW + 2, "2026-01-01", "커피"), e(NEW + 3, "2026-01-01", "커피")]), cur);
    assert.equal(out.ledger.entries.length, 3);
  });
  test("직접 적은 항목이나 보통 백업은 내용이 같아도 합치지 않는다", () => {
    const typed = newId();
    assert.equal(load(db([e(NEW + 1, "2026-01-01", "커피")]), db([e(5, "2026-01-01", "커피"), e(typed, "2026-01-01", "커피")])).ledger.entries.length, 3);
    assert.equal(load(db([e(typed, "2026-01-01", "커피")]), db([e(10000001, "2026-01-01", "커피")])).ledger.entries.length, 2);
  });
});

describe("잠금 암호 검증기 — 금고와 다른 암호로 등록되지 않는다 (회귀)", () => {
  const kdfSalt = "c2FsdHNhbHRzYWx0c2FsdA==";
  const keys = Promise.all(["original-pass-A", "different-pass-B"].map(p => deriveKey(p, kdfSalt, 1000)));
  /** worker/sync.js 와 같은 규칙의 서버: 검증기는 비어 있을 때만 받는다 */
  const server = ({ verifier = null, envelope = null, role = "owner" } = {}) => {
    const st = { verifier, envelope, sets: 0, puts: 0 };
    st.api = { vault: { get: async () => ({ version: st.envelope ? 1 : 0, envelope: st.envelope }),
                        put: async (_, v, env) => { st.puts++; st.envelope = env; return { status: 200, version: v + 1 }; } },
      household: { setVerifier: async (_, v) => { st.sets++;
        if(role !== "owner") throw Object.assign(new Error("권한이 없습니다"), { status: 403 });
        if(st.verifier) throw Object.assign(new Error("먼저 정했습니다"), { status: 412, data: { verifier: st.verifier } });
        st.verifier = v; } } };
    return st;
  };
  const claim = (st, key, verifier = null) => claimVerifier({ api: st.api, householdId: "h", key, kdfSalt, verifier });
  const vault = key => seal(key, { v: 3 }, { salt: kdfSalt });

  test("비어 있으면 등록한다", async () => {
    const [A] = await keys, st = server();
    assert.equal(await claim(st, A), st.verifier);
    assert.equal((await open(A, st.verifier)).check, "assetmanager");
  });
  test("두 기기가 함께 '처음 정하기'에 있었으면 나중 기기는 먼저 정한 암호를 묻게 된다", async () => {
    const [A, B] = await keys, st = server();
    await claim(st, A);
    const first = st.verifier;
    await assert.rejects(claim(st, B), e => e.taken && e.verifier === first && /먼저 잠금 암호를 정했습니다/.test(e.message));
    assert.equal(st.verifier, first);
    assert.equal(await claim(st, A), first, "같은 암호를 고른 기기나 응답만 잃은 재시도는 그대로 통과한다");
  });
  test("검증기 없이 금고만 올라간 가구 — 금고를 여는 키만 등록된다", async () => {
    const [A, B] = await keys, st = server({ envelope: await vault(A) });
    await assert.rejects(claim(st, B), e => e.taken && !e.verifier && /이미 다른 암호로 잠근 금고/.test(e.message));
    assert.equal(st.sets, 0, "틀린 키로는 등록을 시도하지도 않는다");
    await claim(st, A);
    assert.ok(await open(A, st.verifier));
  });
  test("검증기가 이미 나중 암호로 덮어써진 가구 — 금고를 여는 기기의 키를 버리게 하지 않는다", async () => {
    const [A, B] = await keys, wrong = await newVerifier(B, kdfSalt), st = server({ verifier: wrong, envelope: await vault(A) });
    assert.equal(await claim(st, A, wrong), wrong);
  });
  test("금고도 검증기도 열지 못하는 키면 암호를 다시 묻는다", async () => {
    const [A, B] = await keys, v = await newVerifier(A, kdfSalt);
    for(const envelope of [null, await vault(A)])
      await assert.rejects(claim(server({ verifier: v, envelope }), B, v), e => e.taken && e.verifier === v);
  });
  test("소유자가 아니면 등록하지 못한다 — 금고를 여는 암호면 들어올 수는 있다", async () => {
    const [A] = await keys;
    await assert.rejects(claim(server({ role: "editor" }), A), e => e.status === 403);
    assert.equal(await claim(server({ role: "editor", envelope: await vault(A) }), A), null);
  });

  /** 올린 횟수와 오류. IndexedDB 가 없어 업로드 뒤의 기록은 실패한다 — 여기서는 PUT 이 나갔는지만 본다 */
  const upload = async (st, key, verifier) => { const err = await sync({ api: st.api, householdId: "h", key, kdfSalt, verifier,
    local: base({ assets: [{ id: 1, name: "집", updatedAt: 1 }] }), today: "2026-12-25" }).then(() => null, e => e); return { puts: st.puts, err }; };
  test("빈 금고에는 등록된 검증기를 여는 키로만 올린다 — 아니면 어느 암호로도 못 여는 가구가 된다", async () => {
    const [A, B] = await keys, v = await newVerifier(A, kdfSalt);
    for(const [key, verifier] of [[B, v], [B, null], [B, undefined]]){
      const st = server({ verifier: v }), r = await upload(st, key, verifier);
      assert.equal(r.puts, 0, "확인되지 않은 키로 올렸다"); assert.match(r.err.message, /확인하지 못해 올리지 않았습니다/);
    }
    const st = server({ verifier: v });
    assert.equal((await upload(st, A, v)).puts, 1);
    assert.ok(await open(A, st.envelope));
  });
  test("이미 올라간 금고는 그것을 여는 키면 검증기를 몰라도 올리고, 못 여는 키면 올리지 않는다", async () => {
    const [A, B] = await keys;
    assert.equal((await upload(server({ envelope: await vault(A) }), A, null)).puts, 1);
    assert.equal((await upload(server({ envelope: await vault(A) }), B, await newVerifier(B, kdfSalt))).puts, 0);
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
