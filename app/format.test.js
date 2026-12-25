/** format.js 의 순수 부분 테스트 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { editNum, pnum } from "./format.js";

describe("editNum — 입력 칸에 채웠다가 되읽어도 같은 수 (회귀)", () => {
  test("소수점 넷째 자리 아래를 잃지 않는다", () => {
    // 예전에는 fmtNum(v, 4) 로 채워서 메모만 고쳐도 0.12345678 이 0.1235 로 저장됐다
    assert.equal(editNum(0.12345678), "0.12345678");
    for(const v of [0.12345678, 1234567.891, 1 / 3, 0.1 + 0.2, 0.000000000000000001, 1.23456789e-15, 5e-324, 123456789012.345, 1e21, -0.00001234, 320000000])
      assert.equal(pnum(editNum(v)), v, String(v));
  });
  test("자릿점은 그대로 넣고, 없거나 0 이면 비운다", () => {
    assert.equal(editNum(320000000), "320,000,000");
    assert.equal(editNum("20147"), "20,147", "옛 저장본의 문자열 숫자");
    for(const v of [0, "", null, undefined, NaN]) assert.equal(editNum(v), "");
  });
});
