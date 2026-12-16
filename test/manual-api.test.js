'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseNativePayload, startUrl } = require('../src/manual/api');

const CAMP = '00000000-0000-4000-8000-000000000002';
const ACTION = '00000000-0000-4000-8000-000000000001';

test('parseNativePayload 只接受带 pages 的手册数据', () => {
  const data = { document: { pages: [] }, readingImages: {} };
  assert.deepEqual(parseNativePayload({ status: 200, text: JSON.stringify({ data }) }), data);

  assert.throws(
    () => parseNativePayload({ status: 200, text: '<html>login</html>' }),
    /不是 JSON/,
  );
  assert.throws(
    () => parseNativePayload({ status: 403, text: '' }),
    /登录已失效或没有.*权限/,
  );
  assert.throws(
    () => parseNativePayload({ status: 500, text: '' }),
    /HTTP 500/,
  );
  assert.throws(
    () => parseNativePayload({ status: 200, text: JSON.stringify({ code: 10010, message: '未开放' }) }),
    /业务码 10010.*未开放/,
  );
});

test('startUrl 优先使用详情页，缺少 actionId 时使用阅读器', () => {
  assert.match(startUrl({ campId: CAMP, actionId: ACTION }), new RegExp(`/details/${ACTION}/${CAMP}$`));
  assert.match(startUrl({ campId: CAMP, actionId: null }), new RegExp(`/manual/${CAMP}\\?kind=formal$`));
});
