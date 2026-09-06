import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { dOf, isoOf, addDays, addMonths, daysBetween, monthsBetween, minISO, todayISO,
         todayKST, nowKST, KST_OFFSET_MS } from "./date.js";

describe("UTC 기준 달력 날짜", () => {
  test("dOf / isoOf 왕복", () => {
    assert.equal(isoOf(dOf("2026-09-06")), "2026-09-06");
    assert.equal(dOf("2026-09-06").getUTCHours(), 0, "UTC 자정이어야 시간대 영향을 안 받는다");
  });
  test("addDays 는 월·연 경계를 넘는다", () => {
    assert.equal(addDays("2026-01-31", 1), "2026-02-01");
    assert.equal(addDays("2026-01-01", -1), "2025-12-31");
    assert.equal(addDays("2024-02-28", 1), "2024-02-29", "윤년");
  });
  test("addMonths 는 말일을 보정한다", () => {
    assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
    assert.equal(addMonths("2026-03-31", -1), "2026-02-28");
    assert.equal(addMonths("2026-01-15", 12), "2027-01-15");
  });
  test("daysBetween / monthsBetween", () => {
    assert.equal(daysBetween("2026-01-01", "2026-01-31"), 30);
    assert.equal(daysBetween("2026-01-31", "2026-01-01"), -30);
    assert.equal(monthsBetween("2026-01-15", "2026-03-14"), 1, "채운 개월만 센다");
    assert.equal(monthsBetween("2026-01-15", "2026-03-15"), 2);
  });
  test("minISO 는 null 을 견딘다", () => {
    assert.equal(minISO("2026-01-01", "2026-02-01"), "2026-01-01");
    assert.equal(minISO(null, "2026-02-01"), "2026-02-01");
    assert.equal(minISO("2026-01-01", null), "2026-01-01");
  });
  test("todayISO 는 지역 달력 날짜다", () => {
    assert.match(todayISO(), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(todayISO(new Date(2026, 8, 6, 23, 30)), "2026-09-06");
  });
});

describe("KST — Worker가 UTC로 도는 데서 오는 하루 밀림 (회귀)", () => {
  test("KST 새벽은 UTC로는 전날이다", () => {
    // 2026-09-06 01:30 KST = 2026-09-05 16:30 UTC
    const t = new Date("2026-09-05T16:30:00Z");
    assert.equal(t.toISOString().slice(0, 10), "2026-09-05", "예전 방식(worker)은 전날로 계산했다");
    assert.equal(todayKST(t), "2026-09-06");
  });
  test("자정 경계", () => {
    assert.equal(todayKST(new Date("2026-09-06T14:59:59Z")), "2026-09-06");  // 23:59:59 KST
    assert.equal(todayKST(new Date("2026-09-06T15:00:00Z")), "2026-09-07");  // 00:00:00 KST
  });
  test("월·연 경계도 넘어간다", () => {
    assert.equal(todayKST(new Date("2025-12-31T15:00:00Z")), "2026-01-01");
    assert.equal(todayKST(new Date("2026-01-31T16:00:00Z")), "2026-02-01");
  });
  test("nowKST 는 초까지 KST", () => {
    assert.equal(nowKST(new Date("2026-09-05T16:30:45Z")), "2026-09-06T01:30:45");
  });
  test("KST 는 서머타임이 없어 고정 오프셋이다", () => {
    assert.equal(KST_OFFSET_MS, 9 * 3600_000);
    assert.equal(todayKST(new Date("2026-06-05T16:00:00Z")), "2026-06-06");  // 여름
    assert.equal(todayKST(new Date("2026-12-05T16:00:00Z")), "2026-12-06");  // 겨울
  });
});
