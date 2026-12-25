/** 실제 Chromium에서 앱을 띄워 검증한다 — 가짜 /api 로.
 *  검증: 잠금 화면 → 키 파생 → 샘플 로드 → 표·차트 렌더 → XSS 무해화 → 서버로 나가는 봉투에 평문 없음.
 *  실행: npm run smoke   (PW_CORE=<playwright-core 경로> 로 위치 지정 가능) */
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, extname } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { deriveKey, makeVerifier, open } from "../core/crypto.js";

const require = createRequire(import.meta.url);
const pwPath = process.env.PW_CORE || "playwright-core";
const { chromium } = require(pwPath);
// 최신 Chromium은 --headless=old 를 지원하지 않으므로 headless_shell(구 헤드리스 전용 바이너리)을 우선한다
const exe = process.env.CHROME || [...findChrome("/opt/pw-browsers"), "/opt/pw-browsers/chromium"].find(p => existsSync(p));

function findChrome(root){
  const shells = [], full = [];
  try{ for(const d of readdirSync(root)){
    const hs = join(root, d, "chrome-linux", "headless_shell"); if(existsSync(hs)) shells.push(hs);
    const ch = join(root, d, "chrome-linux", "chrome");         if(existsSync(ch)) full.push(ch);
  } }catch{}
  return [...shells, ...full];
}

/* ── 가짜 API ─────────────────────────────────────────────────────────── */
const state = { version: 0, envelope: null, verifier: null, puts: [], down: false, putDelay: 0, getDelay: 0, getFail: 0, histFrom: [] };
const SALT = "c2FsdHNhbHRzYWx0c2FsdA==";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const body = () => new Promise(r => { let s = ""; req.on("data", c => s += c); req.on("end", () => r(s ? JSON.parse(s) : null)); });
  if(url.pathname.startsWith("/api/")){
    if(state.down){ res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":"서버 점검"}'); return; }
    if(url.pathname === "/api/me") return send(200, { user: { id: "u1", email: "test@example.com", name: "test" },
      households: [{ id: "h1", name: "테스트 가족", role: "owner", kdfSalt: SALT, verifier: state.verifier }] });
    if(url.pathname === "/api/vault" && req.method === "GET"){
      if(state.getDelay) await new Promise(r => setTimeout(r, state.getDelay));
      if(state.getFail){ state.getFail--; return send(500, { error: "일시 오류" }); }
      return send(200, { version: state.version, envelope: state.envelope }); }
    if(url.pathname === "/api/vault" && req.method === "PUT"){ const b = await body(); state.puts.push(b);
      if(b.baseVersion !== state.version) return send(409, { error: "conflict", version: state.version });
      state.version++; state.envelope = b.envelope; const version = state.version;
      if(state.putDelay) await new Promise(r => setTimeout(r, state.putDelay));           // 느린 업로드 흉내
      return send(200, { version }); }
    if(url.pathname === "/api/household/verifier"){ const v = await body();             // worker/sync.js 와 같은 규칙: 한 번만
      if(state.verifier) return send(412, { error: "다른 기기에서 먼저 정했습니다", verifier: state.verifier });
      state.verifier = v; return send(200, { ok: true }); }
    if(url.pathname === "/api/quote") return send(200, { quotes: { "KR:005930": { price: 71000, diff: 500, rate: 0.7 }, "KR:360750": { price: 25500 },
      "US:AAPL": { price: 210 }, FX: { USD: 1380 }, "IDX:KOSPI": { price: 2800, diff: 10, rate: 0.36 } }, errors: { "KR:000660": "시세 없음" } });
    if(url.pathname === "/api/history"){ state.histFrom.push(url.searchParams.get("from")); return send(200, { rows: [["2026-08-01", 70000], ["2026-08-15", 70500], ["2026-09-01", 71000]], cached: false }); }
    if(url.pathname === "/api/rtms") return send(200, { months: ["202609", "202608"], cachedMonths: 1, errors: [], totalDeals: 3,
      deals: [{ date: "2026-08-14", name: "송도더샵", dong: "송도동", area: 84.98, floor: "12", amount: 920e6, unit: 10826 }],
      summary: { value: 925e6, n: 3, outliers: 0, unitMedian: 10880, unitMin: 10700, unitMax: 11000, lastDate: "2026-08-14", lastAmount: 920e6 }, msg: "" });
    return send(404, { error: "no" });
  }
  let p = join("app", url.pathname === "/" ? "index.html" : url.pathname);
  try{ await stat(p); }catch{ p = "app/index.html"; }
  res.writeHead(200, { "content-type": MIME[extname(p)] || "application/octet-stream" });
  res.end(await readFile(p));
});

/* ── 테스트 ───────────────────────────────────────────────────────────── */
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log((ok ? "  ✓ " : "  ✗ ") + name + (detail && !ok ? " — " + detail : "")); };

await new Promise(r => server.listen(0, r));
const port = server.address().port;
console.log("smoke: http://localhost:" + port + "  chromium=" + exe);
const browser = await chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage();
const errors = [];
page.on("pageerror", e => errors.push("pageerror: " + e.message));
// 오프라인 테스트에서 일부러 죽인 서버의 503은 오류로 세지 않는다
page.on("console", m => { if(m.type() === "error" && !(state.down && /503/.test(m.text()))) errors.push("console: " + m.text()); });
page.on("dialog", d => d.accept());                 // 샘플 데이터 confirm → 수락

try{
  await page.goto("http://localhost:" + port + "/", { waitUntil: "load" });
  await page.waitForSelector("#lock:not([hidden])", { timeout: 10000 });
  check("잠금 화면이 먼저 뜬다 (검증기 없음 → 최초 설정)", await page.isVisible("#lockPw2"));
  /* 두 번째 기기도 같은 때 '처음 정하기' 화면에 있다 */
  const page2 = await (await browser.newContext()).newPage();
  page2.on("pageerror", e => errors.push("기기2 pageerror: " + e.message));
  await page2.goto("http://localhost:" + port + "/", { waitUntil: "load" });
  await page2.waitForSelector("#lock:not([hidden])", { timeout: 10000 });
  await page.fill("#lockPw", "family-secret-2026"); await page.fill("#lockPw2", "family-secret-2026");
  await page.click("#lockGo");
  await page.waitForFunction(() => document.querySelector("#lock").hidden, null, { timeout: 30000 });   // PBKDF2 600k
  check("잠금 해제 (브라우저에서 PBKDF2 600,000회)", true);
  check("검증기가 서버에 등록됐다", !!state.verifier && !!state.verifier.ct);

  await page.waitForFunction(() => document.querySelectorAll("#tblAssets tbody tr[data-id]").length > 10, null, { timeout: 15000 });
  const n = await page.$$eval("#tblAssets tbody tr[data-id]", r => r.length);
  check("샘플 자산 " + n + "건 렌더", n > 20);
  check("헤더 총자산 표시", /총자산 \d/.test(await page.textContent("#hdTotal")));
  check("대시보드 도넛 SVG", !!(await page.$("#chPie svg")));
  check("소유자별 누적막대 SVG", !!(await page.$("#chOwner svg")));

  /* 서버로 나간 봉투 검사 — 종단간 암호화 */
  await page.waitForFunction(() => /동기화됨/.test(document.querySelector("#syncMsg").textContent), null, { timeout: 15000 });
  const put = state.puts.at(-1), raw = JSON.stringify(put);
  check("서버에 PUT된 봉투에 ct/iv/kdf가 있다", !!(put && put.envelope && put.envelope.ct && put.envelope.iv && put.envelope.kdf));
  check("봉투에 자산명 평문이 없다", !raw.includes("송도") && !raw.includes("삼성전자"));
  check("봉투에 금액 평문이 없다", !raw.includes("920000000") && !raw.includes("80000000"));
  check("봉투에 잠금 암호가 없다", !raw.includes("family-secret"));
  check("kdf 반복 600,000", put.envelope.kdf.iterations === 600000);
  check("봉투가 gzip 압축된다 (v2)", put.envelope.v === 2 && put.envelope.zip === "gzip",
        "v=" + put.envelope.v + " zip=" + put.envelope.zip);
  check("봉투가 D1 한 칸 한도(2MB) 안", JSON.stringify(put.envelope).length < 1_800_000,
        (JSON.stringify(put.envelope).length / 1e6).toFixed(3) + "MB");

  /* 나중 기기가 다른 암호를 '처음 정해도' 먼저 정한 암호와 금고가 그대로다 (회귀) */
  const firstVerifier = state.verifier;
  const unlock2 = async pw => { await page2.fill("#lockPw", pw); if(await page2.isVisible("#lockPw2")) await page2.fill("#lockPw2", pw);
    await page2.click("#lockGo"); await page2.waitForFunction(() => document.querySelector("#lock").hidden || !document.querySelector("#lockGo").disabled, null, { timeout: 30000 }); };
  await unlock2("other-secret-2026");
  check("먼저 등록된 검증기가 바뀌지 않는다", state.verifier === firstVerifier);
  check("나중 기기는 열리지 않고 기존 암호를 묻는다", !(await page2.$eval("#lock", e => e.hidden)) && !(await page2.isVisible("#lockPw2")), await page2.textContent("#lockErr"));
  await page.waitForFunction(() => /✓ 동기화/.test(document.querySelector("#barStore").textContent), null, { timeout: 15000 });   // 샘플까지 올라간 뒤
  if(!(await page2.$eval("#lock", e => e.hidden))) await unlock2("family-secret-2026");
  await page2.waitForFunction(() => document.querySelectorAll("#tblAssets tbody tr[data-id]").length > 10, null, { timeout: 15000 }).catch(() => {});
  check("먼저 정한 암호로 나중 기기에서 금고가 열린다", (await page2.$$eval("#tblAssets tbody tr[data-id]", r => r.length)) === n);

  /* XSS: 자산명에 페이로드 */
  await page.click("#nav-assets");
  const payload = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>'"`;
  await page.fill("#qa-name", payload); await page.click("#qaAdd");
  await page.waitForTimeout(300);
  const xss = await page.evaluate(() => window.__xss);
  const imgs = await page.$$eval("#tblAssets img, #tblAssets script", e => e.length);
  const cellText = await page.evaluate(p => [...document.querySelectorAll("#tblAssets td")].some(td => td.textContent.includes(p)), payload);
  check("XSS 페이로드가 실행되지 않았다", xss === undefined, "window.__xss=" + xss);
  check("페이로드가 요소로 해석되지 않았다 (img/script 0개)", imgs === 0, imgs + "개");
  check("페이로드가 문자 그대로 표시된다", cellText);

  /* 정렬·인라인 편집·키보드 */
  await page.click("#tblAssets th[data-sort=value]");
  check("머리글 클릭 정렬", !!(await page.$("#tblAssets th.asc, #tblAssets th.desc")));
  const firstRow = await page.$("#tblAssets tbody tr[data-id]");
  await firstRow.focus(); await page.keyboard.press("Enter");
  check("Enter로 인라인 편집 진입", !!(await page.$("#tblAssets td input")));
  await page.keyboard.press("Escape");
  check("Escape로 복원", !(await page.$("#tblAssets td input")));

  /* 메모만 고치거나 Tab 으로 지나가도 소수점 수량이 잘리지 않는다 (회귀) */
  await page.fill("#qa-name", "소수점 코인"); await page.fill("#qa-qty", "0.12345678"); await page.fill("#qa-avg", "1234567.891");
  await page.click("#qaAdd"); await page.waitForTimeout(200);
  const coin = () => page.evaluate(() => new Promise(resolve => { const rq = indexedDB.open("assetmanager");
    rq.onsuccess = () => { const g = rq.result.transaction("kv").objectStore("kv").get("db:h1"); g.onsuccess = () => resolve(g.result.assets.find(a => a.name === "소수점 코인")); }; }));
  await page.click("#tblAssets tr.sel td"); await page.click("#btnEdit");
  await page.fill("#fm-memo", "메모만 수정"); await page.click("#fmSave"); await page.waitForTimeout(200);
  let cn = await coin();
  check("상세 창에서 메모만 고치면 수량이 그대로다", cn.memo === "메모만 수정" && cn.qty === 0.12345678 && cn.avg === 1234567.891, cn.qty + " / " + cn.avg);
  const savedAt = cn.updatedAt;
  await page.dblclick("#tblAssets tr.sel td[data-f=code]");
  for(let i = 0; i < 3; i++){ await page.keyboard.press("Tab"); await page.waitForTimeout(100); }
  await page.keyboard.press("Escape"); await page.waitForTimeout(100); cn = await coin();
  check("표에서 Tab 으로 지나가기만 하면 저장하지 않는다", cn.qty === 0.12345678 && cn.updatedAt === savedAt, String(cn.qty));

  /* 시세 갱신 (가짜 서버 1회 왕복) */
  await page.click("#btnRefresh");
  await page.waitForFunction(() => /시세 갱신 완료/.test(document.querySelector("#status").textContent), null, { timeout: 10000 });
  check("시세 갱신 완료 + 실패 목록 표시", !(await page.$eval("#quoteErrs", e => e.hidden)));
  check("KOSPI 지수 카드", /2,800/.test(await page.textContent("#idxCards")));

  /* 시세이력이 봉투 밖에 있는가 — D1 한 칸 한도 회귀 */
  const idbDump = () => page.evaluate(() => new Promise(resolve => {
    const rq = indexedDB.open("assetmanager");
    rq.onsuccess = () => { const db = rq.result;
      const t = db.transaction(["kv", "mkt"]);
      const kv = t.objectStore("kv").get("db:h1"), mk = t.objectStore("mkt").get("h1");
      t.oncomplete = () => resolve({ histKeys: Object.keys((kv.result || {}).hist || {}), mktKeys: Object.keys(mk.result || {}) }); };
  }));
  await page.waitForFunction(() => /동기화됨/.test(document.querySelector("#syncMsg").textContent), null, { timeout: 15000 });
  const dump = await idbDump();
  check("공개 시세는 봉투용 저장소에 없다", !dump.histKeys.some(k => /^(KR|US|IDX):/.test(k)), dump.histKeys.join(","));
  check("공개 시세는 별도 저장소에 있다", dump.mktKeys.some(k => /^(KR|US|IDX):/.test(k)), dump.mktKeys.join(","));
  check("부동산 이력은 봉투에 남는다", dump.histKeys.some(k => /^RE:/.test(k)), dump.histKeys.join(","));
  check("설정에 금고 크기 표시", /서버 금고/.test(await page.textContent("#storeMsg")));

  /* 추이 */
  await page.click("#nav-trend"); await page.click("#btnTrend");
  await page.waitForSelector("#chTrend1 svg", { timeout: 10000 });
  check("자산 추이 차트 (투입원금 시계열)", true);
  check("추정 구간 안내 표시", /추정/.test(await page.textContent("#trFlags")));

  /* 시세 갱신을 먼저 눌러도 과거 일별 시세를 받는다. 두 번째부터는 이어 받는다 (회귀) */
  const autos = await page.$$eval("#dtSel option", o => o.length);
  const pullAll = async () => { state.histFrom.length = 0; await page.evaluate(() => { document.querySelector("#status").textContent = ""; });
    await page.click("#btnTrendFetch"); await page.waitForFunction(() => /추정 시계열/.test(document.querySelector("#status").textContent), null, { timeout: 10000 }); };
  const daysAgo = iso => (Date.now() - new Date(iso)) / 86400e3;
  await pullAll();
  check("[일괄 수신]이 종목마다 3년 전부터 요청한다", state.histFrom.length === autos && state.histFrom.every(d => daysAgo(d) > 1093),
        "종목 " + autos + "개, 요청 " + state.histFrom.length + "번 " + state.histFrom[0]);
  await pullAll();
  check("다시 누르면 받은 마지막 날부터 이어 받는다", state.histFrom.length === autos && state.histFrom.every(d => d === "2026-09-01"), state.histFrom.join(","));

  /* 부동산 실거래가 */
  await page.click("#nav-re"); await page.click("#tblRe tbody tr[data-id]");
  await page.click("#btnReQuery");
  await page.waitForSelector("#reMsg.ok", { timeout: 10000 });
  check("실거래가 추정 (중위값·이상치) 표시", /추정 시세/.test(await page.textContent("#reMsg")));
  check("부동산 시세 추이 SVG", !!(await page.$("#chRe svg")));

  /* 가계부 */
  await page.click("#nav-ledger");
  await page.waitForSelector("#lq-amt", { timeout: 10000 });
  check("헤더 버전 표시", /^v\d+\.\d+\.\d+$/.test((await page.textContent("#ver")).trim()));
  const lgAdd = async (cat, sub, amt, memo) => { await page.selectOption("#lq-cat", cat); await page.selectOption("#lq-sub", sub);
    await page.fill("#lq-amt", amt); await page.fill("#lq-memo", memo); await page.press("#lq-memo", "Enter"); await page.waitForTimeout(150); };
  await lgAdd("수입", "월급", "350만", "9월 급여");
  await lgAdd("식비", "마트", "40,000", "장보기");
  await lgAdd("저축", "적금", "50만", "청년적금");
  await lgAdd("이체", "카드대금", "1,000,000", "카드값");           // 어느 합계에도 없어야 한다
  await lgAdd("식비", "외식", `<img src=x onerror="window.__xss2=1">`, "");   // 금액 자리에 페이로드 → 거부
  await lgAdd("식비", "외식", "20,000", `<img src=x onerror="window.__xss2=1">`); // 내용에 페이로드 → 텍스트
  const rows = await page.$$eval("#lg-month tbody tr[data-id]", r => r.length);
  check("가계부 항목 4건 렌더 (잘못된 금액 1건은 거부)", rows === 5, rows + "건");
  const cardsTxt = await page.textContent("#lg-month .cards");
  check("수입 350만 · 지출 6만 · 저축 50만", /수입350만원/.test(cardsTxt) && /지출6만원/.test(cardsTxt) && /저축50만원/.test(cardsTxt), cardsTxt.slice(0, 120));
  check("잔여 = 수입 − 지출 − 저축 (이체 제외)", /잔여294만원/.test(cardsTxt), cardsTxt);
  check("가계부 내용 XSS 미실행", (await page.evaluate(() => window.__xss2)) === undefined);
  check("가계부 내용 XSS 텍스트 렌더", await page.evaluate(() => [...document.querySelectorAll("#lg-month td")].some(td => td.textContent.includes("onerror"))) && (await page.$$eval("#lg-month img", e => e.length)) === 0);
  check("대분류별 지출 도넛", !!(await page.$("#lgDonut svg")));
  await page.click("#lgNav button[data-view=year]");
  await page.waitForSelector("#lyCh1 svg", { timeout: 5000 });
  check("연간표 렌더 (총 수입 행)", /총 수입/.test(await page.textContent("#lg-year")));
  await page.click("#lgNav button[data-view=fund]");
  await page.selectOption("#lf-cat", "저축"); await page.fill("#lf-amt", "30만"); await page.press("#lf-amt", "Enter"); await page.waitForTimeout(150);
  await page.selectOption("#lf-cat", "예비비"); await page.selectOption("#lf-sub", "여행"); await page.fill("#lf-amt", "10만"); await page.press("#lf-amt", "Enter"); await page.waitForTimeout(150);
  check("예비비 잔액 20만", /20만원/.test(await page.textContent("#lg-fund .cards")), await page.textContent("#lg-fund .cards"));
  await page.click("#lgNav button[data-view=set]");
  await page.fill("#lr-name", "관리비"); await page.fill("#lr-amt", "15만"); await page.fill("#lr-day", "10"); await page.click("#lrAdd"); await page.waitForTimeout(150);
  await page.click("#lgNav button[data-view=month]"); await page.click("#lgFill"); await page.waitForTimeout(200);
  check("고정지출 규칙 → 이달 항목 생성", /규칙/.test(await page.textContent("#lg-month tbody")));
  check("규칙 채우기 버튼은 채운 뒤 비활성", await page.$eval("#lgFill", b => b.disabled));

  /* 지운 고정지출이 되살아나지 않는다 (회귀) */
  const ruleRow = await page.$("#lg-month tbody tr:has(.badge) button[data-del]");
  await ruleRow.click(); await page.waitForTimeout(300);
  check("규칙 항목 삭제됨", !/규칙/.test(await page.textContent("#lg-month tbody")));
  check("삭제 후에도 채우기는 비활성 (되살아나지 않는다)", await page.$eval("#lgFill", b => b.disabled));

  /* 환불 표시 — 지출과 구별된다 (회귀) */
  await lgAdd("식비", "외식", "-9,000", "카드 취소");
  const refundRow = await page.evaluate(() => {
    const tr = [...document.querySelectorAll("#lg-month tbody tr")].find(r => r.textContent.includes("카드 취소"));
    return tr ? tr.textContent : "";
  });
  check("환불은 [환불] 표시와 + 부호로 보인다", /환불/.test(refundRow) && /\+9,000/.test(refundRow), refundRow);

  /* 사용자별 */
  await page.selectOption("#lq-cat", "식비"); await page.selectOption("#lq-sub", "마트");
  await page.selectOption("#lq-own", "배우자");
  await page.fill("#lq-amt", "11,000"); await page.fill("#lq-memo", "배우자 장보기"); await page.press("#lq-memo", "Enter");
  await page.waitForTimeout(300);
  check("사용자별 표에 배우자 집계", /배우자/.test(await page.textContent("#lg-month")));

  /* 검색 필터 */
  const beforeF = await page.$$eval("#lg-month tbody tr[data-id]", r => r.length);
  await page.fill("#lf-kw", "배우자");
  await page.waitForFunction(n => document.querySelectorAll("#lg-month tbody tr[data-id]").length < n, beforeF, { timeout: 5000 });
  const afterF = await page.$$eval("#lg-month tbody tr[data-id]", r => r.length);
  check("검색으로 목록이 좁혀진다", afterF === 1, beforeF + " → " + afterF);
  check("CSV 내려받기 버튼", /CSV/.test(await page.textContent("#lg-month")));
  await page.click("#lg-month .lgfilter button");           // 조건 지우기
  await page.waitForTimeout(200);
  check("조건 지우기로 복원", (await page.$$eval("#lg-month tbody tr[data-id]", r => r.length)) === beforeF);

  /* 설정 · 세후 토글 · 백업 안내 */
  await page.click("#nav-set");
  check("백업 안내가 뜬다 (한 번도 백업하지 않음)", /백업한 적이 없습니다/.test(await page.textContent("#backupMsg")));
  const before = await page.textContent("#hdTotal");
  await page.click("#setTax"); await page.waitForTimeout(200);
  check("세후 토글이 총자산을 바꾼다", (await page.textContent("#hdTotal")) !== before);

  /* 재로드: 키가 기기에 남아 잠금 없이 열리고, 서버 봉투를 복호화해 병합 */
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.querySelectorAll("#tblAssets tbody tr[data-id]").length > 10, null, { timeout: 15000 });
  check("재로드 후 잠금 화면 없이 복원 (IndexedDB의 CryptoKey)", await page.$eval("#lock", e => e.hidden));
  check("마지막으로 보던 탭이 기억된다", await page.$eval("#nav-set", b => b.classList.contains("on")));
  check("재로드 후 XSS 페이로드 자산도 여전히 텍스트", await page.evaluate(() => window.__xss === undefined));
  await page.click("#nav-ledger"); await page.waitForSelector("#lq-amt", { timeout: 5000 });
  const lgAfter = await page.$$eval("#lg-month tbody tr[data-id]", r => r.length);
  check("재로드 후 가계부 항목 복원 (봉투 v3 왕복)", lgAfter >= 6, lgAfter + "건");
  const rawL = JSON.stringify(state.puts.at(-1));
  check("봉투에 가계부 평문 없음", !rawL.includes("장보기") && !rawL.includes("청년적금"));

  /* 오프라인 부팅 — 로컬 우선 앱은 서버 없이도 열려야 한다 */
  state.down = true;
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => /오프라인/.test(document.querySelector("#status").textContent), null, { timeout: 20000 });
  const offRows = await page.$$eval("#tblAssets tbody tr[data-id]", r => r.length);
  check("서버가 죽어도 앱이 열리고 자산이 보인다", offRows > 10, offRows + "건");
  check("오프라인 상태 표시", /오프라인/.test(await page.textContent("#barStore")));
  check("오프라인에서 잠금 화면이 뜨지 않는다", await page.$eval("#lock", e => e.hidden));

  await page.click("#nav-ledger"); await page.waitForSelector("#lq-amt", { timeout: 5000 });
  await page.selectOption("#lq-cat", "식비"); await page.selectOption("#lq-sub", "마트");
  await page.fill("#lq-amt", "7,000"); await page.fill("#lq-memo", "오프라인 입력"); await page.press("#lq-memo", "Enter");
  await page.waitForTimeout(300);
  check("오프라인에서 가계부 입력이 된다",
        await page.evaluate(() => [...document.querySelectorAll("#lg-month td")].some(td => td.textContent === "오프라인 입력")));

  const putsBefore = state.puts.length;
  state.down = false;
  await page.click("#nav-set");                      // [지금 동기화]는 설정 탭에 있다
  await page.click("#btnSync");
  await page.waitForFunction(n => /동기화됨/.test(document.querySelector("#syncMsg").textContent) &&
                                 !/오프라인/.test(document.querySelector("#barStore").textContent),
                             putsBefore, { timeout: 20000 });
  check("다시 연결되면 오프라인 입력이 서버로 올라간다", state.puts.length > putsBefore,
        putsBefore + " → " + state.puts.length);

  /* 두 기기 — 서로의 입력을 받기 전에 각자 추가한 항목이 모두 남는다 (회귀) */
  const syncNow = async p => { await p.click("#nav-set"); await p.evaluate(() => { document.querySelector("#syncMsg").textContent = ""; });
    await p.click("#btnSync"); await p.waitForFunction(() => /동기화됨/.test(document.querySelector("#syncMsg").textContent), null, { timeout: 20000 }); };
  const memosOf = p => p.$$eval("#lg-month tbody tr[data-id]", r => r.map(x => x.children[3].textContent));
  const lgAddOn = async (p, memo) => { await p.fill("#lq-amt", "1,000"); await p.fill("#lq-memo", memo); await p.press("#lq-memo", "Enter"); await p.waitForTimeout(100); };
  await syncNow(page2);
  await page.click("#nav-ledger"); await page2.click("#nav-ledger");
  for(const m of ["PC-1", "PC-2", "PC-3"]) await lgAddOn(page, m);
  for(const m of ["폰-1", "폰-2", "폰-3"]) await lgAddOn(page2, m);
  await syncNow(page); await syncNow(page2); await syncNow(page);
  await page.click("#nav-ledger"); await page2.click("#nav-ledger");
  const both = ["PC-1", "PC-2", "PC-3", "폰-1", "폰-2", "폰-3"], m1 = await memosOf(page), m2 = await memosOf(page2);
  check("두 기기가 각자 추가한 6건이 양쪽에 모두 있다", both.every(m => m1.includes(m) && m2.includes(m)),
        "PC " + both.filter(m => m1.includes(m)).join(",") + " / 폰 " + both.filter(m => m2.includes(m)).join(","));

  /* 두 기기가 같은 달 [고정지출 채우기]를 각자 눌러도 한 건이고, 먼저 채워 고친 금액이 남는다 (회귀) */
  await page.click("#lgNext"); await page2.click("#lgNext");
  await page2.context().setOffline(true);                       // 폰은 PC 가 채운 것을 아직 모른다
  const pend = [await page.textContent("#lgFill"), await page2.textContent("#lgFill")];
  await page.click("#lgFill"); await page.focus("#lg-month tbody tr[data-id]"); await page.keyboard.press("Enter");
  await page.fill("#le-amt", "162,000"); await page.click("#leSave");
  await syncNow(page);
  await page2.click("#lgFill"); await page2.context().setOffline(false);
  await syncNow(page2); await syncNow(page);
  await page.click("#nav-ledger"); await page2.click("#nav-ledger");
  const ruleRows = p => p.$$eval("#lg-month tbody tr[data-id]", r => r.filter(x => /규칙/.test(x.textContent)).map(x => x.children[4].textContent).join(","));
  const fills = [await ruleRows(page), await ruleRows(page2)];
  check("두 기기가 같은 달 고정지출을 각자 채워도 한 건이고 고친 금액이 남는다", pend.every(t => /1건 미기입/.test(t)) && fills.every(t => t === "−162,000"), pend.join(" / ") + " → " + fills.join(" / "));
  await page.click("#lgPrev");
  await page2.context().close();

  /* 느린 업로드 중에 입력한 항목이 동기화가 끝난 뒤에도 남고, 스스로 다시 올라간다 (회귀) */
  await page.click("#nav-ledger"); state.putDelay = 1200;
  const putsSlow = state.puts.length;
  await lgAddOn(page, "업로드 전");
  while(state.puts.length === putsSlow) await page.waitForTimeout(50);            // 저장 2.5초 뒤 업로드가 시작된다
  await lgAddOn(page, "업로드 중");
  await page.waitForFunction(() => /동기화됨/.test(document.querySelector("#syncMsg").textContent), null, { timeout: 10000 });
  await page.waitForTimeout(200);
  const slow = await memosOf(page);
  check("업로드 중에 입력한 항목이 남는다", slow.includes("업로드 전") && slow.includes("업로드 중"), slow.slice(0, 3).join(","));
  check("아직 안 올라간 것이 있으면 미동기화로 보인다", /미동기화/.test(await page.textContent("#barStore")));
  await page.waitForFunction(() => /✓ 동기화/.test(document.querySelector("#barStore").textContent), null, { timeout: 10000 }).catch(() => {});
  check("업로드 중에 입력한 항목도 스스로 올라간다", state.puts.length === putsSlow + 2, "PUT " + (state.puts.length - putsSlow) + "회");
  state.putDelay = 0;

  /* 좁은 화면 — 폰에서 본문이 가로로 넘치면 안 된다 (표 자체의 스크롤은 허용) */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#nav-ledger"); await page.waitForSelector("#lq-amt", { timeout: 5000 });
  const m = await page.evaluate(() => {
    const W = document.documentElement.clientWidth, bad = [];
    for(const el of document.querySelectorAll("body *")){
      const r = el.getBoundingClientRect();
      if(r.width <= 0 || r.right <= W + 1) continue;
      const p = el.parentElement, pr = p && p.getBoundingClientRect();
      // 부모가 이미 넘치면 부모 탓. 부모는 멀쩡한데 자식이 넘치는 지점만 범인으로 본다.
      if(pr && pr.right > W + 1) continue;
      if(p && getComputedStyle(p).overflowX !== "visible") continue;   // 스크롤 컨테이너 안은 정상
      bad.push((el.tagName + (el.id ? "#" + el.id : "") + (el.className ? "." + String(el.className).split(" ")[0] : "")) + "=" + Math.round(r.right));
    }
    return { bodyOverflow: document.documentElement.scrollWidth - W, bad: bad.slice(0, 6),
      amtW: document.querySelector("#lq-amt").getBoundingClientRect().width,
      rows: new Set([...document.querySelectorAll("#lg-month .qa .field")].map(f => Math.round(f.getBoundingClientRect().top))).size };
  });
  check("폰 너비에서 본문이 가로로 넘치지 않는다", m.bodyOverflow <= 1, m.bodyOverflow + "px 넘침 · 범인: " + (m.bad.join(", ") || "없음"));
  check("입력칸이 화면에 맞게 줄어든다", m.amtW > 80 && m.amtW < 200, Math.round(m.amtW) + "px");
  check("빠른 입력이 여러 줄로 쌓인다", m.rows >= 3, m.rows + "줄");
  await page.setViewportSize({ width: 1280, height: 720 });

  /* 다른 기기가 암호만 등록하고 아직 올리지 못한 가구. 오프라인에서 다른 암호를 정해 둔 기기가 그 빈 금고에 먼저
     올리면 새 기기에서는 어느 암호로도 열 수 없다 (회귀) */
  await page.close();
  Object.assign(state, { version: 0, envelope: null, verifier: null, puts: [] });
  const page3 = await (await browser.newContext()).newPage();
  page3.on("pageerror", e => errors.push("기기3 pageerror: " + e.message)); page3.on("dialog", d => d.dismiss());
  await page3.goto("http://localhost:" + port + "/", { waitUntil: "load" }); await page3.waitForSelector("#lock:not([hidden])", { timeout: 10000 });
  state.down = true;
  await page3.reload({ waitUntil: "load" }); await page3.waitForSelector("#lock:not([hidden])", { timeout: 20000 });
  await page3.fill("#lockPw", "phone-secret-2026"); await page3.fill("#lockPw2", "phone-secret-2026"); await page3.click("#lockGo");
  await page3.waitForFunction(() => document.querySelector("#lock").hidden, null, { timeout: 30000 });
  await page3.click("#nav-ledger"); await lgAddOn(page3, "폰 오프라인"); await page3.click("#nav-set");
  const familyKey = await deriveKey("family-secret-2026", SALT); state.verifier = await makeVerifier(familyKey, SALT);
  state.down = false; state.getDelay = 400;
  await page3.click("#btnSync"); await page3.waitForTimeout(200); await page3.click("#btnSync");     // 키를 확인하는 동안 한 번 더 불린다
  const asked = await page3.waitForSelector("#lock:not([hidden])", { timeout: 5000 }).then(() => true, () => false);
  await page3.waitForTimeout(800);
  check("다시 연결되면 올리기 전에 먼저 정한 암호를 묻는다", asked && !state.puts.length && !(await page3.isVisible("#lockPw2")), "PUT " + state.puts.length + "회");
  state.getDelay = 0; state.getFail = 2;                         // 부팅 때도 첫 동기화 때도 확인에 실패한다
  await page3.reload({ waitUntil: "load" });
  await page3.waitForFunction(() => /동기화됨|실패/.test(document.querySelector("#syncMsg").textContent), null, { timeout: 15000 });
  check("키를 확인하지 못했으면 빈 금고에 올리지 않는다", !state.puts.length && /올리지 않았습니다/.test(await page3.textContent("#syncMsg")), await page3.textContent("#syncMsg"));
  await page3.click("#nav-set"); await page3.click("#btnSync"); await page3.waitForSelector("#lock:not([hidden])", { timeout: 5000 });
  await page3.fill("#lockPw", "family-secret-2026"); await page3.click("#lockGo");
  await page3.waitForFunction(() => /동기화됨/.test(document.querySelector("#syncMsg").textContent), null, { timeout: 30000 });
  const first = await open(familyKey, state.puts[0].envelope).catch(() => null);
  check("그 암호를 넣으면 이 기기의 기록이 그 암호로 잠겨 올라간다", !!first && first.ledger.entries.some(e => e.memo === "폰 오프라인"));

  check("페이지 오류 없음", errors.length === 0, errors.slice(0, 3).join(" | "));
}catch(e){ check("예외 없이 완료", false, e.message); errors.forEach(x => console.log("   ", x)); }

await browser.close(); server.close();
const fail = results.filter(r => !r.ok).length;
console.log(`\nsmoke: ${results.length - fail}/${results.length} passed`);
process.exit(fail ? 1 : 0);
