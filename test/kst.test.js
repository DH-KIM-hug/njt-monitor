'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const kst = require('../src/kst');

test('recentDays: 오늘 포함 최근 7일 (한국시간 기준)', () => {
  const days = kst.recentDays(7, new Date('2026-12-01T03:00:00Z')); // KST 12:00
  assert.deepEqual(days, ['20261125', '20261126', '20261127', '20261128', '20261129', '20261130', '20261201']);
});

test('recentDays: 한국시간 자정 직후에는 날짜가 넘어간다', () => {
  const days = kst.recentDays(1, new Date('2026-11-30T15:30:00Z')); // KST 2026-12-01 00:30
  assert.deepEqual(days, ['20261201']);
});

test('splitByMonth: docs/SPEC.md §10.1 표와 같은 월 경계 분할', () => {
  assert.deepEqual(kst.splitByMonth('20261101', '20270301'), [
    { start: '20261101', end: '20261130' },
    { start: '20261201', end: '20261231' },
    { start: '20270101', end: '20270131' },
    { start: '20270201', end: '20270228' },
    { start: '20270301', end: '20270301' },
  ]);
});

test('splitByMonth: 같은 달 안의 짧은 구간은 한 덩어리', () => {
  assert.deepEqual(kst.splitByMonth('20260305', '20260310'), [{ start: '20260305', end: '20260310' }]);
});

test('splitByMonth: 시작이 종료보다 늦으면 오류', () => {
  assert.throws(() => kst.splitByMonth('20261201', '20261101'), RangeError);
});

test('orderPlanWindow: 오늘 - 30일 ~ 오늘 + 90일', () => {
  assert.deepEqual(kst.orderPlanWindow(new Date('2026-12-01T03:00:00Z')), {
    start: '20261101',
    end: '20270301',
  });
});

test('timeBounds: 시작 0000, 종료 2359', () => {
  assert.deepEqual(kst.timeBounds('20261201', '20261201'), { bgn: '202612010000', end: '202612012359' });
});

test('kstToIso: 한국시간으로 해석해 UTC ISO로 변환', () => {
  assert.equal(kst.kstToIso('2026-12-01 10:30:00'), '2026-12-01T01:30:00.000Z');
  assert.equal(kst.kstToIso('202612011030'), '2026-12-01T01:30:00.000Z');
  assert.equal(kst.kstToIso('2026/12/01 1030'), '2026-12-01T01:30:00.000Z');
  assert.equal(kst.kstToIso('20261201'), '2026-11-30T15:00:00.000Z');
});

test('kstToIso: 해석할 수 없는 값은 null', () => {
  assert.equal(kst.kstToIso(''), null);
  assert.equal(kst.kstToIso(null), null);
  assert.equal(kst.kstToIso('abc'), null);
  assert.equal(kst.kstToIso('2026-02-30'), null); // 존재하지 않는 날짜
  assert.equal(kst.kstToIso('2026-12-01 25:00'), null);
});
