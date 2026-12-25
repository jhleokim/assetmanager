/** 로컬 우선 저장소 + 종단간 암호화 동기화 (docs/DATA-PRIVACY.md §8).
 *
 *  - 원본은 IndexedDB. 서버 없이도 전부 동작한다 (프로토타입의 localStorage 대체 — 용량 한도 해소).
 *  - 잠금 암호에서 파생한 CryptoKey(추출 불가)를 IndexedDB에 보관해 기기당 한 번만 묻는다.
 *  - 동기화는 가구당 봉투 하나. 낙관적 버전 + id·updatedAt 기준 병합. */
import { deriveKey, deriveKeyFor, seal, open, makeVerifier, checkPassphrase } from "./core/crypto.js";
import { defaultSettings } from "./core/ledger.js";
import { splitHist, joinHist, vaultBody, sealFitted, pruneHist, pruneSnaps, VAULT_MAX_BYTES } from "./core/vault.js";

const DB_NAME = "assetmanager", DB_VER = 2;
export const EMPTY = () => ({ v: 3, seq: 1, assets: [], trades: [], hist: {}, snaps: [], set: {}, tomb: {}, ledger: emptyLedger() });
/** 가계부 — 같은 봉투 안에 산다. 서버 스키마는 그대로 (봉투는 불투명 암호문). */
export const emptyLedger = () => ({ settings: defaultSettings(), entries: [], recurring: [], events: [],
  /** 이번 기간에는 이 고정지출 규칙을 만들지 않는다는 표시 { "<ruleId>@<YYYY-MM>": ts } */
  skipped: {} });
const LEDGER_COLLS = ["entries", "recurring", "events"];

function idb(){
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if(!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
      if(!d.objectStoreNames.contains("keys")) d.createObjectStore("keys");
      // 공개 시세이력은 봉투 밖에 둔다 (core/vault.js) — 서버로 가지 않고 여기에만 쌓인다
      if(!d.objectStoreNames.contains("mkt")) d.createObjectStore("mkt");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvGet(store, k){
  const d = await idb();
  return new Promise((res, rej) => {
    const t = d.transaction(store).objectStore(store).get(k);
    t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error);
  });
}
async function kvSet(store, k, v){
  const d = await idb();
  return new Promise((res, rej) => {
    const t = d.transaction(store, "readwrite").objectStore(store).put(v, k);
    t.onsuccess = () => res(); t.onerror = () => rej(t.error);
  });
}
async function kvDel(store, k){
  const d = await idb();
  return new Promise((res, rej) => {
    const t = d.transaction(store, "readwrite").objectStore(store).delete(k);
    t.onsuccess = () => res(); t.onerror = () => rej(t.error);
  });
}

/* ── 로컬 ─────────────────────────────────────────────────────────────── */
/** 개인 데이터(kv)와 공개 시세(mkt)를 따로 읽어 앱이 보는 하나의 db 로 합친다 */
export async function loadLocal(householdId){
  const d = await kvGet("kv", "db:" + householdId);
  if(d){
    const mkt = (await kvGet("mkt", householdId)) || {};
    // 옛 저장본은 db.hist 에 공개 시세가 섞여 있다. join 이 알아서 흡수하고,
    // 다음 saveLocal 에서 갈라 저장되므로 별도 이전 절차가 필요 없다.
    const { personal, market } = splitHist(d.hist);
    return migrate({ ...d, hist: joinHist(personal, joinHist(market, mkt)) });
  }
  // 프로토타입(localStorage) 데이터가 있으면 1회 이전
  try{
    const legacy = localStorage.getItem("familyAssets_v1");
    if(legacy){ const m = migrate(JSON.parse(legacy)); await saveLocal(householdId, m); return m; }
  }catch{}
  return null;
}
export async function saveLocal(householdId, db){
  const { personal, market } = splitHist(db.hist);
  await kvSet("kv", "db:" + householdId, { ...db, hist: personal });
  await kvSet("mkt", householdId, market);
  await setMeta(householdId, { savedAt: Date.now() });
}

/* ── 신원 캐시 — 서버에 닿지 못해도 앱이 열리도록 ─────────────────────── */
/*  kdfSalt 는 공개 정보이고 verifier 는 그 자체가 암호문이라 여기 둬도 안전하다.
    이게 없으면 오프라인에서 어느 가구의 데이터인지조차 알 수 없다. */
export async function saveIdentity(me){ await kvSet("kv", "me", { ...me, cachedAt: Date.now() }); }
export async function loadIdentity(){ return kvGet("kv", "me"); }

/** 여러 가구에 속할 수 있다. 마지막으로 고른 가구를 기억한다. */
export async function getActiveHousehold(){ return kvGet("kv", "hh"); }
export async function setActiveHousehold(id){ return kvSet("kv", "hh", id); }
export async function getMeta(householdId){ return (await kvGet("kv", "meta:" + householdId)) || {}; }
export async function setMeta(householdId, patch){
  await kvSet("kv", "meta:" + householdId, { ...(await getMeta(householdId)), ...patch });
}

/** v1(프로토타입) → v2: 적금을 INSTALLMENT로, updatedAt 부여, 인증키 제거
 *  v2 → v3: 가계부(ledger) 추가. 기존 자산·거래 구조는 손대지 않는다. */
export function migrate(d){
  const out = { ...EMPTY(), ...d };
  if(!out.tomb) out.tomb = {};
  // ledger 는 부분적으로 빠져 있어도 채운다 (구버전 백업·병합 결과 대비)
  const L = out.ledger = { ...emptyLedger(), ...(d.ledger || {}) };
  L.settings = { ...defaultSettings(), ...(L.settings || {}) };
  for(const c of LEDGER_COLLS) if(!Array.isArray(L[c])) L[c] = [];
  if(!L.skipped || typeof L.skipped !== "object") L.skipped = {};
  if((d.v || 1) < 2){
    const t = Date.now();
    out.assets.forEach(a => { if(a.cat === "적금" && a.mode === "RATE"){ a.mode = "INSTALLMENT"; a.monthly = a.monthly || 0; } if(!a.updatedAt) a.updatedAt = t; });
    out.trades.forEach(x => { if(!x.updatedAt) x.updatedAt = t; });
    delete out.set.rtmsKey;          // 인증키는 이제 서버 secret. 클라이언트에 남기지 않는다.
    delete out.set.proxies;
    out.v = 2;
  }
  if(out.v < 3) out.v = 3;
  return out;
}

/* ── 새 항목 id ───────────────────────────────────────────────────────── */
/** 병합은 id 로 같은 항목인지 가린다. 그러므로 기기끼리 상의하지 않고 만들어도 겹치지 않아야 한다.
 *  예전에는 기기마다 seq 를 1씩 올려 썼다 — 두 기기가 따로 추가하면 같은 번호가 나와 한쪽이 통째로 덮였다.
 *
 *  id = 2020-01-01 부터의 초(30비트) × 2^22 + 난수(22비트)
 *   - UUID 문자열이 아니라 정수인 이유: 새로고침하지 않은 옛 화면(v1.3.1 이하)도 같은 봉투를 읽고 쓴다.
 *     옛 코드는 Math.max(...id) + 1 로 다음 번호를 정하므로 문자열이 하나라도 섞이면 seq 가 NaN 이 되어
 *     그 기기에서 새로 넣는 항목이 전부 id NaN 한 건으로 뭉개진다. 화면도 Number(dataset.id) 로 찾는다.
 *   - 2^52 보다 작아 정수 연산이 정확하고, 옛 화면이 그 뒤로 번호를 이어 붙일 자리도 남는다.
 *   - 나중에 만든 것이 더 크다. 가계부의 '같은 날이면 나중에 넣은 것이 위' 정렬이 그대로 맞는다.
 *   - 2^49 아래는 옛 순번, 고정지출 채우기(core/ledger.js stampRecurring), 가져오기 도구(tools/import_dieona.py)의
 *     자리다. 시계가 틀린 기기도 거기 내려가지 않는다. */
const ID_EPOCH = Date.UTC(2020, 0, 1);
let lastId = 0;
export function newId(now = Date.now()){
  const sec = Math.min(2 ** 30 - 1, Math.max(2 ** 27, Math.floor((now - ID_EPOCH) / 1000)));
  const rand = crypto.getRandomValues(new Uint32Array(1))[0] >>> 10;
  // 한꺼번에 여러 건 만들거나 시계가 뒤로 가도 앞의 id 보다 크게 — 순서가 남고 스스로 겹치지 않는다
  lastId = Math.max(sec * 2 ** 22, lastId + 1) + rand;
  return lastId;
}

/* ── 키 ───────────────────────────────────────────────────────────────── */
export async function storedKey(householdId){ return kvGet("keys", householdId); }
export async function forgetKey(householdId){ return kvDel("keys", householdId); }

/** 잠금 암호로 키를 만들어 기기에 보관. 검증기가 있으면 먼저 대조한다.
 *  처음 정하는 암호면 enroll(key) 이 검증기를 등록한다 — 그게 실패했는데 키만 남으면 새로고침 뒤
 *  검증기 없는 채로 금고가 올라가므로, 등록이 끝난 뒤에 보관한다. */
export async function unlock(householdId, passphrase, { kdfSalt, verifier }, enroll){
  if(verifier && !(await checkPassphrase(passphrase, verifier)))
    throw new Error("잠금 암호가 다릅니다");
  const key = verifier ? await deriveKeyFor(passphrase, verifier) : await deriveKey(passphrase, kdfSalt);
  if(!verifier && enroll) await enroll(key);
  await kvSet("keys", householdId, key);
  return key;
}
export async function newVerifier(key, kdfSalt){ return makeVerifier(key, kdfSalt); }
/** 이 키로 열리는 봉투인가 (검증기도 봉투다) */
const opens = (key, envelope) => open(key, envelope).then(() => true, () => false);

/**
 * 이 기기의 키와 가구의 검증기를 맞추고, 가구에 등록된 검증기를 돌려준다. 비어 있으면 등록한다.
 * 검증기와 금고가 서로 다른 암호로 잠기면 새 기기에서는 어느 암호로도 열 수 없다. 그래서 이미 올라간 금고가
 * 있으면 그것을 여는 키만 등록하고, 다른 기기가 먼저 정했으면 그쪽을 따른다 (taken 오류 → 그 암호를 묻는다).
 */
export async function claimVerifier({ api, householdId, key, kdfSalt, verifier }){
  if(verifier && await opens(key, verifier)) return verifier;
  const { envelope } = await api.vault.get(householdId);
  if(envelope ? await opens(key, envelope) : !verifier){
    if(verifier) return verifier;               // 검증기가 나중 암호로 덮어써진 옛 가구 — 금고를 여는 이 키를 버리면 안 된다
    const mine = await makeVerifier(key, kdfSalt);
    try{ await api.household.setVerifier(householdId, mine); return mine; }
    catch(e){
      if(e.status === 403 && envelope) return null;      // 등록은 소유자만 한다. 금고를 여는 키인 것은 확인했다
      verifier = e.status === 412 && e.data && e.data.verifier;
      if(!verifier) throw e;
      if(await opens(key, verifier)) return verifier;    // 앞선 요청의 응답만 잃었거나 같은 암호를 골랐다
    }
  }
  throw Object.assign(new Error(verifier ? "다른 기기에서 먼저 잠금 암호를 정했습니다. 그 암호를 입력하세요"
    : "이 가구에는 이미 다른 암호로 잠근 금고가 있습니다. 처음 정한 암호를 입력하세요"), { taken: true, verifier });
}

/* ── 동기화 ───────────────────────────────────────────────────────────── */
const newer = (a, b) => (a.updatedAt || 0) >= (b.updatedAt || 0) ? a : b;

/** 옛 가져오기 도구(v1.3.1 이하)는 파일마다 10,000,001 번부터 id 를 매겼다. 그때 들어온 항목을 새 도구로
 *  다시 가져오면 id 가 달라 두 번 들어간다. 내용이 같은 옛 항목이 있으면 그 id 를 이어 쓴다. */
export function reuseImportedIds(d, cur){
  const key = x => JSON.stringify([x.date, x.day, x.amount, x.cat, x.sub, x.name || "", x.memo || "", x.method || "", x.tag || ""]);
  for(const coll of ["entries", "recurring"]){
    const old = new Map();
    for(const x of cur.ledger[coll]) if(x.id > 1e7 && x.id < 2 ** 33) old.set(key(x), [...(old.get(key(x)) || []), x.id]);
    for(const x of d.ledger[coll]) if(x.id >= 2 ** 48 && x.id < 2 ** 49) x.id = (old.get(key(x)) || []).shift() ?? x.id;
  }
  return d;
}

/** 두 DB를 병합. id 기준, updatedAt이 최신인 쪽. 삭제는 tomb(묘비)로 전파. */
export function merge(local, remote){
  const out = EMPTY();
  const tomb = { ...(remote.tomb || {}) };          // 같은 것을 두 기기가 지웠으면 나중 시각. 로컬 것을 쓰면 기기마다 달라진다
  for(const k in (local.tomb || {})) tomb[k] = Math.max(tomb[k] || 0, local.tomb[k]);
  for(const coll of ["assets", "trades"]){
    const m = new Map();
    for(const x of (remote[coll] || [])) m.set(x.id, x);
    for(const x of (local[coll] || [])) m.set(x.id, m.has(x.id) ? newer(x, m.get(x.id)) : x);
    out[coll] = [...m.values()].filter(x => !tomb[coll + ":" + x.id] || (x.updatedAt || 0) > tomb[coll + ":" + x.id]);
  }
  // 시세 이력·스냅샷은 합집합
  out.hist = { ...(remote.hist || {}) };
  for(const k in (local.hist || {})) out.hist[k] = { ...(out.hist[k] || {}), ...local.hist[k] };
  //  스냅샷은 하루 1건이다. 저장할 때(main.saveSnapshot)는 날짜로 중복을 걸렀는데
  //  병합은 전체 타임스탬프로 걸러서, 기기 두 대가 같은 날 다른 시각에 저장하면 둘 다 남았다.
  //  같은 날이면 나중 것 하나만 남긴다.
  const snapDay = s => String(s.ts).slice(0, 10);
  const sm = new Map();
  for(const s of [...(remote.snaps || []), ...(local.snaps || [])]){
    const d = snapDay(s), prev = sm.get(d);
    if(!prev || String(s.ts) >= String(prev.ts)) sm.set(d, s);
  }
  out.snaps = [...sm.values()].sort((a, b) => a.ts < b.ts ? -1 : 1);
  out.set = { ...(remote.set || {}), ...(local.set || {}) };
  // 가계부: 항목·규칙·이벤트는 id 기준 병합, 설정은 updatedAt이 최신인 쪽 (같으면 로컬)
  const lL = local.ledger || emptyLedger(), rL = remote.ledger || emptyLedger();
  out.ledger = emptyLedger();
  for(const coll of LEDGER_COLLS){
    const m = new Map();
    for(const x of (rL[coll] || [])) m.set(x.id, x);
    for(const x of (lL[coll] || [])) m.set(x.id, m.has(x.id) ? newer(x, m.get(x.id)) : x);
    const tk = "ledger." + coll + ":";
    out.ledger[coll] = [...m.values()].filter(x => !tomb[tk + x.id] || (x.updatedAt || 0) > tomb[tk + x.id]);
  }
  out.ledger.settings = (rL.settings && (rL.settings.updatedAt || 0) > ((lL.settings || {}).updatedAt || 0)) ? rL.settings : (lL.settings || rL.settings || defaultSettings());
  out.ledger.skipped = { ...(rL.skipped || {}), ...(lL.skipped || {}) };   // 건너뛰기는 합집합 — 한쪽이 지웠으면 지운 것이다
  out.tomb = tomb;
  // 새 id 는 newId() 가 만든다. seq 는 아직 순번을 쓰는 옛 화면을 위해 남겨둔다
  out.seq = Math.max(local.seq || 1, remote.seq || 1,
    ...out.assets.map(a => a.id || 0), ...out.trades.map(t => t.id || 0),
    ...LEDGER_COLLS.flatMap(c => out.ledger[c].map(x => x.id || 0))) + 1;
  out.v = 3;
  return out;
}

/**
 * 서버와 동기화. 반환: {db, version, pushed, pulled, bytes, pruned}
 *  1) 서버 봉투 가져와 복호화
 *  2) 로컬과 병합
 *  3) 봉투가 D1 한 칸 한도에 맞는지 실제로 재고, 넘으면 오래된 시세를 솎아 다시 잰다
 *  4) 서버와 다르면 올림 (409면 다시 병합해 재시도)
 *
 *  빈 금고에 처음 올리는 봉투는 그 가구의 암호를 굳힌다. 그래서 서버에 등록된 검증기(verifier)를 여는 것으로 확인된
 *  키가 아니면 올리지 않는다. 확인하지 못한 채 올리면 검증기와 금고가 서로 다른 암호로 잠겨 새 기기에서는 아무도
 *  못 연다. 이미 봉투가 있으면 그것을 열어야 병합할 수 있으므로 따로 볼 것이 없다.
 *
 *  공개 시세는 봉투에 넣지 않는다 (core/vault.vaultBody). 서버에서 다시 받을 수 있는 데이터가
 *  한도를 잡아먹어 정작 복구 불가능한 가계부·자산이 안 올라가는 일을 막는다.
 */
export async function sync({ api, householdId, key, kdfSalt, verifier, local, today }){
  const remote = await api.vault.get(householdId);
  if(!remote.envelope && !(verifier && await opens(key, verifier)))
    throw new Error("잠금 암호가 이 가구의 것인지 확인하지 못해 올리지 않았습니다. 기록은 이 기기에 그대로 있습니다 — "
      + "잠시 뒤 [지금 동기화]를 다시 누르세요. 소유자가 아직 암호를 정하지 않은 가구라면 소유자가 먼저 정해야 합니다");
  let base = remote.version, remoteDb = null;
  if(remote.envelope) remoteDb = migrate(await open(key, remote.envelope));

  let merged = remoteDb ? merge(local, remoteDb) : local;
  const same = remoteDb && JSON.stringify(strip(merged)) === JSON.stringify(strip(remoteDb));
  let pushed = false, bytes = 0, pruned = false;

  if(!same){
    const sealFn = body => seal(key, body, { salt: kdfSalt });
    for(let attempt = 0; attempt < 3; attempt++){
      const fit = await sealFitted(merged, sealFn, { today });
      merged = fit.db; bytes = fit.bytes; pruned = pruned || fit.pruned;
      if(fit.over)
        throw new Error("금고가 한도(" + Math.round(VAULT_MAX_BYTES / 1e6 * 10) / 10 + "MB)를 넘어 올리지 못했습니다 — 현재 "
          + (bytes / 1e6).toFixed(2) + "MB. 로컬 데이터는 그대로입니다. [JSON 백업]으로 내려받은 뒤 오래된 기록을 정리하세요.");

      const r = await api.vault.put(householdId, base, fit.env);
      if(r.status === 200){ base = r.version; pushed = true; break; }
      if(r.status === 409){
        const again = await api.vault.get(householdId);
        base = again.version;
        if(again.envelope) merged = merge(merged, migrate(await open(key, again.envelope)));
        continue;
      }
      throw new Error(r.error || "동기화 실패");
    }
  }
  await setMeta(householdId, { syncedAt: Date.now(), version: base, bytes: bytes || undefined });
  return { db: merged, version: base, pushed, pulled: !!remoteDb, bytes, pruned };
}
/** 동기화 결과를 화면의 현재 상태에 반영한다.
 *  봉인·업로드가 도는 동안에도 입력은 계속되고, 그 변경은 결과(r.db)에 없다. 통째로 바꾸면 그대로 사라진다.
 *  솎기가 있었다면 병합이 솎아낸 것을 현재 상태에서 되살리지 않도록 같은 규칙으로 한 번 더 솎는다. */
export function applySync(current, r, { today }){
  const db = merge(current, r.db);
  return r.pruned ? { ...db, hist: pruneHist(db.hist, { today }), snaps: pruneSnaps(db.snaps, { today }) } : db;
}
/** 서버에 올릴 내용이 실제로 달라졌는지 — 공개 시세 차이로 헛푸시하지 않는다 */
const strip = d => { const v = vaultBody(d);
  return { a: v.assets, t: v.trades, h: v.hist, s: v.snaps, set: v.set, tomb: v.tomb, l: v.ledger }; };
