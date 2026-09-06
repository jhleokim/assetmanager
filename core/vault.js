/** 봉투(서버로 올라가는 암호문)에 무엇을 넣고 무엇을 빼는가.
 *
 *  문제: 시세이력이 봉투를 키운다. 40종목 3년치면 평문 0.6MB, base64로 0.8MB.
 *  가계부·자산까지 더하면 2.25MB가 되어 D1의 한 칸 한도(2MB)를 넘고,
 *  worker의 검사(8MB)는 통과하므로 D1이 거부할 때까지 아무도 모른다.
 *
 *  판단 기준은 "잃으면 복구할 수 있는가":
 *    KR:005930, US:AAPL, IDX:KOSPI  공개 시세다. 서버에서 다시 받으면 된다 → 봉투에서 뺀다(로컬 캐시).
 *    RE:<id>, AS:<id>               내가 적은 내 부동산 평가액이다. 어디에도 없다 → 봉투에 남긴다.
 *
 *  이 파일은 순수 함수만 둔다 (IndexedDB·DOM 없음). 테스트는 core/vault.test.js. */
import { dOf, isoOf, addDays } from "./date.js";

/** D1 문서상 한 칸(문자열/BLOB/행) 최대 크기 */
export const D1_MAX_BYTES = 2_000_000;
/** 봉투 상한. D1 한도에서 다른 칼럼·JSON 오버헤드 몫을 뺀 값 */
export const VAULT_MAX_BYTES = 1_800_000;
/** 이 크기를 넘으면 사용자에게 미리 알린다 */
export const VAULT_WARN_BYTES = 1_200_000;
/** 일별로 보관하는 기간. 그 이전은 주 1점으로 솎는다 */
export const DAILY_DAYS = 400;

/** 공개 시세 키인가 (서버에서 다시 받을 수 있는가) */
export const MARKET_KEY = /^(KR|US|IDX):/;
export const isMarketKey = k => MARKET_KEY.test(String(k));

/** 시세이력을 개인(봉투)과 공개(로컬 전용)로 가른다 */
export function splitHist(hist){
  const personal = {}, market = {};
  for(const k in (hist || {})) (isMarketKey(k) ? market : personal)[k] = hist[k];
  return { personal, market };
}
/** 가른 것을 다시 합친다 (앱은 하나의 hist로 본다) */
export function joinHist(personal, market){
  const out = {};
  for(const k in (personal || {})) out[k] = personal[k];
  for(const k in (market || {})) out[k] = { ...(out[k] || {}), ...market[k] };
  return out;
}

/** 월요일 기준 그 주의 시작일 */
function weekOf(iso){
  const d = dOf(iso), dow = (d.getUTCDay() + 6) % 7;
  return isoOf(new Date(d.getTime() - dow * 86400000));
}

/**
 * 한 종목의 일별 시세를 솎는다. 최근 dailyDays 는 그대로, 그 이전은 주당 마지막 1점.
 * 차트는 연 단위로 보므로 눈에 띄는 손실이 없고, 크기는 3년 기준 절반 아래로 준다.
 */
export function pruneSeries(series, { today, dailyDays = DAILY_DAYS } = {}){
  const keys = Object.keys(series || {}).sort();
  if(!keys.length) return {};
  const cut = addDays(today, -dailyDays);
  const weekly = new Map();
  const recent = [];
  for(const k of keys){
    if(k >= cut) recent.push(k);
    else weekly.set(weekOf(k), k);          // 오름차순이므로 그 주의 마지막이 남는다
  }
  const out = {};
  for(const k of [...weekly.values(), ...recent]) out[k] = series[k];
  return out;
}

export function pruneHist(hist, opts){
  const out = {};
  for(const k in (hist || {})) out[k] = isMarketKey(k) ? pruneSeries(hist[k], opts) : hist[k];
  return out;
}

/** 스냅샷: 최근 dailyDays 는 전부, 그 이전은 달마다 마지막 1건 */
export function pruneSnaps(snaps, { today, dailyDays = DAILY_DAYS } = {}){
  const cut = addDays(today, -dailyDays);
  const sorted = [...(snaps || [])].sort((a, b) => a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0);
  const monthly = new Map(), recent = [];
  for(const s of sorted){
    if(String(s.ts).slice(0, 10) >= cut) recent.push(s);
    else monthly.set(String(s.ts).slice(0, 7), s);
  }
  return [...monthly.values(), ...recent];
}

/** 봉투에 실제로 넣을 것. 공개 시세는 뺀다. */
export function vaultBody(db){
  return { ...db, hist: splitHist(db.hist).personal };
}

const enc = new TextEncoder();
export const byteLength = s => enc.encode(String(s)).length;

/** 실제로 서버에 올라가는 바이트 수 (봉투 JSON 그대로) */
export const envelopeBytes = env => byteLength(JSON.stringify(env));

/**
 * 봉투를 만들되 한도를 넘지 않게 한다.
 * 크기는 추정하지 않는다 — gzip 압축률은 내용에 따라 수십 배까지 달라지므로
 * 실제로 봉인해 보고 재는 것만이 맞다.
 *
 * @param {object} db          앱의 전체 상태 (공개 시세 포함)
 * @param {(body)=>Promise}    sealFn  봉투 만드는 함수 (core/crypto.seal 을 감싼 것)
 * @returns {{env, bytes, db, pruned:boolean, over:boolean}}
 *          db 는 솎기가 일어났으면 솎인 것 — 호출자가 이걸 로컬에도 반영해야 다음에 또 솎지 않는다
 */
export async function sealFitted(db, sealFn, { today, max = VAULT_MAX_BYTES } = {}){
  let env = await sealFn(vaultBody(db));
  let bytes = envelopeBytes(env);
  if(bytes <= max) return { env, bytes, db, pruned: false, over: false };

  const next = { ...db, hist: pruneHist(db.hist, { today }), snaps: pruneSnaps(db.snaps, { today }) };
  env = await sealFn(vaultBody(next));
  bytes = envelopeBytes(env);
  return { env, bytes, db: next, pruned: true, over: bytes > max };
}

/** 마지막으로 잰 봉투 크기로 상태를 판정한다 (설정 화면 표시용) */
export function vaultStatus(bytes){
  const b = Number(bytes) || 0;
  return { bytes: b, pct: b / VAULT_MAX_BYTES,
    level: b > VAULT_MAX_BYTES ? "over" : b > VAULT_WARN_BYTES ? "warn" : "ok" };
}
