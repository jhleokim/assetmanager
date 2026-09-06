/** 외부 API 일일 사용량 제한.
 *
 *  왜 필요한가: /api/rtms 는 국토교통부 공공데이터 키를 쓴다. 이 키에는 일일 호출 한도가 있고,
 *  Access를 통과한 사람이면 누구나 지역·기간을 바꿔가며 반복 호출할 수 있었다.
 *  한 사람이 하루치 쿼터를 다 쓰면 나머지 가족은 실거래가를 못 본다.
 *
 *  시세(네이버·야후)는 무료이고 엣지 캐시가 60초 막아주므로 여기서 세지 않는다.
 *  세는 대상은 "돈이 걸린 외부 호출", 즉 캐시가 없어 실제로 나가는 실거래가 요청뿐이다.
 *
 *  api_budget 테이블이 아직 없으면(스키마 미적용) 제한 없이 통과시키고 tracked:false 로 알린다.
 *  제한 때문에 앱이 안 되는 것보다, 제한이 없다는 사실이 보이는 편이 낫다. */

/** 공공데이터포털 개발계정 기본 한도는 하루 1,000건. 여유를 둔다. */
export const RTMS_DAILY_CAP = 900;

const NO_TABLE = /no such table|not.*exist/i;

/**
 * 오늘 몫에서 n 만큼 쓴다.
 * @returns {{ok:boolean, used:number, cap:number, tracked:boolean}}
 *          ok=false 면 한도를 넘었다는 뜻 — 호출자가 외부 요청을 하지 않아야 한다.
 */
export async function take(db, { day, kind = "rtms", n = 1, cap = RTMS_DAILY_CAP }){
  try{
    const row = await db.prepare(
      `INSERT INTO api_budget (day, kind, n) VALUES (?, ?, ?)
       ON CONFLICT(day, kind) DO UPDATE SET n = n + excluded.n
       RETURNING n`).bind(day, kind, n).first();
    const used = row ? Number(row.n) : n;
    return { ok: used <= cap, used, cap, tracked: true };
  }catch(e){
    if(NO_TABLE.test(e && e.message || "")) return { ok: true, used: 0, cap, tracked: false };
    throw e;
  }
}

/** 쓰지 않고 현재 사용량만 본다 (화면 표시용) */
export async function usage(db, { day, kind = "rtms", cap = RTMS_DAILY_CAP }){
  try{
    const row = await db.prepare("SELECT n FROM api_budget WHERE day = ? AND kind = ?")
                        .bind(day, kind).first();
    return { used: row ? Number(row.n) : 0, cap, tracked: true };
  }catch(e){
    if(NO_TABLE.test(e && e.message || "")) return { used: 0, cap, tracked: false };
    throw e;
  }
}

/** 지난 날짜의 행을 지운다 (테이블이 무한히 자라지 않게) */
export async function sweep(db, { before }){
  try{ await db.prepare("DELETE FROM api_budget WHERE day < ?").bind(before).run(); }
  catch(e){ if(!NO_TABLE.test(e && e.message || "")) throw e; }
}

/** rtms.js 에 넘길 예산 객체. take 만 있으면 된다. */
export const budgetFor = (db, day, cap = RTMS_DAILY_CAP) => ({
  take: n => take(db, { day, kind: "rtms", n, cap })
});
