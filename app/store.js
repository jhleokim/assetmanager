/** 로컬 우선 저장소 + 종단간 암호화 동기화 (docs/DATA-PRIVACY.md §8).
 *
 *  - 원본은 IndexedDB. 서버 없이도 전부 동작한다 (프로토타입의 localStorage 대체 — 용량 한도 해소).
 *  - 잠금 암호에서 파생한 CryptoKey(추출 불가)를 IndexedDB에 보관해 기기당 한 번만 묻는다.
 *  - 동기화는 가구당 봉투 하나. 낙관적 버전 + id·updatedAt 기준 병합. */
import { deriveKey, deriveKeyFor, seal, open, makeVerifier, checkPassphrase } from "./core/crypto.js";
import { defaultSettings } from "./core/ledger.js";
import { splitHist, joinHist, vaultBody, sealFitted, VAULT_MAX_BYTES } from "./core/vault.js";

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

/* ── 키 ───────────────────────────────────────────────────────────────── */
export async function storedKey(householdId){ return kvGet("keys", householdId); }
export async function forgetKey(householdId){ return kvDel("keys", householdId); }

/** 잠금 암호로 키를 만들어 기기에 보관. 검증기가 있으면 먼저 대조한다. */
export async function unlock(householdId, passphrase, { kdfSalt, verifier }){
  if(verifier && !(await checkPassphrase(passphrase, verifier)))
    throw new Error("잠금 암호가 다릅니다");
  const key = verifier ? await deriveKeyFor(passphrase, verifier) : await deriveKey(passphrase, kdfSalt);
  await kvSet("keys", householdId, key);
  return key;
}
export async function newVerifier(key, kdfSalt){ return makeVerifier(key, kdfSalt); }

/* ── 동기화 ───────────────────────────────────────────────────────────── */
const newer = (a, b) => (a.updatedAt || 0) >= (b.updatedAt || 0) ? a : b;

/** 두 DB를 병합. id 기준, updatedAt이 최신인 쪽. 삭제는 tomb(묘비)로 전파. */
export function merge(local, remote){
  const out = EMPTY();
  const tomb = { ...(remote.tomb || {}), ...(local.tomb || {}) };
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
 *  공개 시세는 봉투에 넣지 않는다 (core/vault.vaultBody). 서버에서 다시 받을 수 있는 데이터가
 *  한도를 잡아먹어 정작 복구 불가능한 가계부·자산이 안 올라가는 일을 막는다.
 */
export async function sync({ api, householdId, key, kdfSalt, local, today }){
  const remote = await api.vault.get(householdId);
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
/** 서버에 올릴 내용이 실제로 달라졌는지 — 공개 시세 차이로 헛푸시하지 않는다 */
const strip = d => { const v = vaultBody(d);
  return { a: v.assets, t: v.trades, h: v.hist, s: v.snaps, set: v.set, tomb: v.tomb, l: v.ledger }; };
