/** /api 클라이언트. 같은 오리진이라 CORS·프록시가 없다. Access 쿠키는 브라우저가 자동으로 붙인다. */
import { fetchWithTimeout } from "./core/pool.js";

/** 새로고침으로 로그인을 다시 시도해도 되는가. 5분에 2번까지만. */
const RELOAD_KEY = "auth-reload", RELOAD_WINDOW_MS = 5 * 60_000, RELOAD_MAX = 2;
function reloadAllowed(){
  try{
    const now = Date.now();
    const hits = JSON.parse(sessionStorage.getItem(RELOAD_KEY) || "[]")
      .filter(t => now - t < RELOAD_WINDOW_MS);
    if(hits.length >= RELOAD_MAX){ return false; }
    hits.push(now);
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(hits));
    return true;
  }catch{ return false; }          // sessionStorage 를 못 쓰면 새로고침하지 않는다 (루프가 더 나쁘다)
}

async function call(path, { method = "GET", body, timeoutMs = 20_000 } = {}){
  const res = await fetchWithTimeout(path, { method, timeoutMs, credentials: "same-origin",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined });
  if(res.status === 401 || res.status === 403){
    // Access 세션 만료 → 새로고침하면 Access가 로그인 페이지로 보낸다.
    // 다만 계정이 정책에서 빠진 경우 Access는 계속 HTML 403을 주므로 무한 새로고침이 된다.
    // 짧은 시간 안에 반복되면 멈추고 사람이 읽을 수 있는 오류로 바꾼다.
    if(res.headers.get("content-type")?.includes("text/html")){
      if(reloadAllowed()){ location.reload(); return null; }
      throw Object.assign(new Error("로그인이 거부되었습니다 (HTTP " + res.status +
        "). Cloudflare Access 정책에 이 계정이 허용돼 있는지 확인하세요."), { status: res.status });
    }
  }
  const data = await res.json().catch(() => ({ error: "응답 형식 오류 (" + res.status + ")" }));
  if(!res.ok && res.status !== 409) throw Object.assign(new Error(data.error || ("HTTP " + res.status)), { status: res.status, data });
  return { status: res.status, ...data };
}

export const api = {
  me: () => call("/api/me"),
  vault: {
    get: h => call("/api/vault?h=" + encodeURIComponent(h)),
    put: (h, baseVersion, envelope) => call("/api/vault?h=" + encodeURIComponent(h), { method: "PUT", body: { baseVersion, envelope } })
  },
  household: {
    setVerifier: (h, v) => call("/api/household/verifier?h=" + encodeURIComponent(h), { method: "PUT", body: v }),
    invite: (h, email, role) => call("/api/household/invite?h=" + encodeURIComponent(h), { method: "POST", body: { email, role } })
  },
  quote: ({ kr = [], us = [], fx = true, idx = true } = {}) =>
    call(`/api/quote?kr=${kr.map(encodeURIComponent).join(",")}&us=${us.map(encodeURIComponent).join(",")}${fx ? "&fx=1" : ""}${idx ? "&idx=1" : ""}`,
         { timeoutMs: 30_000 }),
  history: (market, code, from) =>
    call(`/api/history?market=${market}&code=${encodeURIComponent(code)}${from ? "&from=" + from : ""}`, { timeoutMs: 30_000 }),
  rtms: ({ lawd, kind, months, complex, area }) =>
    call(`/api/rtms?lawd=${lawd}&kind=${encodeURIComponent(kind)}&months=${months}` +
         `&complex=${encodeURIComponent(complex || "")}&area=${area || 0}`, { timeoutMs: 60_000 })
};
