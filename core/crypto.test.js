import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { deriveKey, deriveKeyFor, seal, open, randomSalt, makeVerifier,
         checkPassphrase, KDF } from "./crypto.js";
import { toB64, fromB64, timingSafeEqual } from "./bytes.js";

// 테스트 속도를 위해 반복을 줄인다 — 알고리즘은 동일
const FAST = 1000;

describe("bytes", () => {
  test("base64 왕복", () => {
    const b = new Uint8Array([0, 1, 127, 128, 255]);
    assert.deepEqual(fromB64(toB64(b)), b);
  });
  test("timingSafeEqual", () => {
    assert.ok(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])));
    assert.ok(!timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])));
    assert.ok(!timingSafeEqual(new Uint8Array([1]), new Uint8Array([1, 2])));
  });
});

describe("종단간 암호화", () => {
  const data = { assets: [{ id: 1, name: "송도 자택 아파트", value: 920e6, acct: "****1234" }],
                 trades: [], hist: {} };

  test("암호화 → 복호화 왕복", async () => {
    const salt = randomSalt();
    const key = await deriveKey("가족 잠금 암호 2026", salt, FAST);
    const env = await seal(key, data, { salt, iterations: FAST });
    const back = await open(key, env);
    assert.deepEqual(back, data);
  });

  test("봉투에는 키나 평문이 없다", async () => {
    const salt = randomSalt();
    // 암호는 base64 난수에 우연히 섞이지 않을 만큼 길어야 한다.
    // 짧은 암호("pw")로 검사하면 봉투 크기에 비례해 몇 %씩 헛되이 실패한다.
    const pass = "correct-horse-battery-staple-2026";
    const key = await deriveKey(pass, salt, FAST);
    const env = await seal(key, data, { salt, iterations: FAST });
    const s = JSON.stringify(env);
    assert.ok(!s.includes("송도"), "자산명이 평문으로 남아 있다");
    assert.ok(!s.includes("920000000"), "금액이 평문으로 남아 있다");
    assert.ok(!s.includes(pass), "암호가 들어 있다");
    assert.deepEqual(Object.keys(env).sort(), ["ct", "iv", "kdf", "v", "zip"], "복호화에 필요한 공개 정보만");
  });

  test("다른 기기: 봉투의 kdf 정보만으로 키를 재파생해 연다", async () => {
    const salt = randomSalt();
    const key1 = await deriveKey("secret", salt, FAST);
    const env = await seal(key1, data, { salt, iterations: FAST });
    const key2 = await deriveKeyFor("secret", env);     // salt를 따로 전달하지 않는다
    assert.deepEqual(await open(key2, env), data);
  });

  test("틀린 암호는 복호화에 실패한다 (GCM 태그)", async () => {
    const salt = randomSalt();
    const key = await deriveKey("right", salt, FAST);
    const env = await seal(key, data, { salt, iterations: FAST });
    const wrong = await deriveKeyFor("wrong", env);
    await assert.rejects(open(wrong, env), /복호화 실패/);
  });

  test("암호문이 1바이트라도 바뀌면 열리지 않는다 (무결성)", async () => {
    const salt = randomSalt();
    const key = await deriveKey("pw", salt, FAST);
    const env = await seal(key, data, { salt, iterations: FAST });
    const ct = fromB64(env.ct);
    ct[10] ^= 0x01;
    await assert.rejects(open(key, { ...env, ct: toB64(ct) }), /복호화 실패/);
  });

  test("같은 데이터를 두 번 암호화하면 iv·암호문이 다르다", async () => {
    const salt = randomSalt();
    const key = await deriveKey("pw", salt, FAST);
    const a = await seal(key, data, { salt, iterations: FAST });
    const b = await seal(key, data, { salt, iterations: FAST });
    assert.notEqual(a.iv, b.iv);
    assert.notEqual(a.ct, b.ct);
  });

  test("잠금 암호 검증기", async () => {
    const salt = randomSalt();
    const key = await deriveKey("family", salt, FAST);
    const v = await makeVerifier(key, salt);
    v.kdf.iterations = FAST;
    assert.equal(await checkPassphrase("family", v), true);
    assert.equal(await checkPassphrase("Family", v), false);
  });

  test("기본 반복 횟수는 OWASP 권장치", () => {
    assert.equal(KDF.iterations, 600_000);
  });

  test("빈 암호는 거부", async () => {
    await assert.rejects(deriveKey("", randomSalt(), FAST), /비어/);
  });
});

describe("압축 봉투 (v2) — D1 한 칸 한도 대응", () => {
  const pass = "family-secret-2026", salt = randomSalt();

  test("v2 왕복", async () => {
    const key = await deriveKey(pass, salt, 1000);
    const data = { assets: [{ id: 1, name: "삼성전자" }], ledger: { entries: [{ id: 9, memo: "장보기" }] } };
    const env = await seal(key, data, { salt, iterations: 1000 });
    assert.equal(env.v, 2); assert.equal(env.zip, "gzip");
    assert.deepEqual(await open(key, env), data);
  });

  test("반복이 많은 가계부는 크게 줄어든다", async () => {
    const key = await deriveKey(pass, salt, 1000);
    const entries = Array.from({ length: 3000 }, (_, i) => ({ id: 10000000 + i, date: "2026-01-01",
      amount: 45000, kind: "expense", cat: "식비", sub: "마트", memo: "이마트 장보기", method: "신용카드", fund: false }));
    const plain = new TextEncoder().encode(JSON.stringify({ entries })).length;
    const env = await seal(key, { entries }, { salt, iterations: 1000 });
    assert.ok(env.ct.length < plain / 10, "평문 " + plain + "B → 봉투 ct " + env.ct.length + "B");
  });

  test("검증기는 압축하지 않는다 (본문보다 gzip 헤더가 크다)", async () => {
    const key = await deriveKey(pass, salt, 1000);
    const v = await makeVerifier(key, salt);
    assert.equal(v.v, 1); assert.equal(v.zip, undefined);
    assert.equal(await checkPassphrase(pass, { ...v, kdf: { ...v.kdf, iterations: 1000 } }), true);
  });

  test("구버전(v1) 봉투도 계속 열린다", async () => {
    const key = await deriveKey(pass, salt, 1000);
    const data = { assets: [{ id: 1, name: "예전 데이터" }] };
    const old = await seal(key, data, { salt, iterations: 1000, compress: false });
    assert.equal(old.v, 1); assert.equal(old.zip, undefined);
    assert.deepEqual(await open(key, old), data, "이미 배포된 봉투를 못 열면 데이터를 잃는다");
  });

  test("모르는 압축 방식은 거부한다", async () => {
    const key = await deriveKey(pass, salt, 1000);
    const env = await seal(key, { a: 1 }, { salt, iterations: 1000 });
    await assert.rejects(() => open(key, { ...env, zip: "brotli" }), /지원하지 않는 압축/);
  });

  test("압축해도 변조는 잡힌다 (GCM 태그)", async () => {
    const key = await deriveKey(pass, salt, 1000);
    const env = await seal(key, { a: 1 }, { salt, iterations: 1000 });
    const b = fromB64(env.ct); b[5] ^= 1;
    await assert.rejects(() => open(key, { ...env, ct: toB64(b) }), /복호화 실패/);
  });
});
