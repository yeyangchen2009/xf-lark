'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCampTarget, isCampId } = require('../src/manual/url');

const ACTION = '00000000-0000-4000-8000-000000000001';
const CAMP = '00000000-0000-4000-8000-000000000002';

test('parseCampTarget 接受裸 campId、详情页和阅读器链接', () => {
  assert.deepEqual(parseCampTarget(CAMP), { campId: CAMP, actionId: null, source: 'camp-id' });
  assert.deepEqual(
    parseCampTarget(`https://aipoju.com/details/${ACTION}/${CAMP}`),
    { campId: CAMP, actionId: ACTION, source: 'url' },
  );
  assert.equal(
    parseCampTarget(`https://aipoju.com/manual/${CAMP}?kind=formal`).campId,
    CAMP,
  );
  assert.equal(
    parseCampTarget(`https://aipoju.com/other?campId=${CAMP}`).campId,
    CAMP,
  );
  assert.equal(isCampId(CAMP.toUpperCase()), true);
});

test('parseCampTarget 拒绝外站、HTTP、无 UUID 和非法输入', () => {
  for (const input of [
    '',
    'not-a-url',
    'https://evil.example.com/manual/' + CAMP,
    'https://evilaipoju.com/manual/' + CAMP,
    'http://aipoju.com/manual/' + CAMP,
    'https://aipoju.com/manual/not-a-uuid',
  ]) {
    assert.throws(() => parseCampTarget(input), error => error.exitCode === 2);
  }
});
