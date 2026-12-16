'use strict';

const { UsageError } = require('../errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAMP_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function isCampId(value) {
  return UUID_RE.test(String(value || ''));
}

function invalidTarget() {
  return new UsageError(
    'bkt 需要官方行动营详情页/阅读器链接，或直接传 campId（UUID）；不会向非官方站点发送登录态',
  );
}

// 只接受官网营地链接，避免把带登录态的请求发到任意主机。
function parseCampTarget(input) {
  const raw = String(input || '').trim();
  if (isCampId(raw)) return { campId: raw, actionId: null, source: 'camp-id' };

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalidTarget();
  }
  if (url.protocol !== 'https:' || !['aipoju.com', 'www.aipoju.com'].includes(url.hostname)) {
    throw invalidTarget();
  }

  const segments = url.pathname.split('/').filter(Boolean);
  let campId = null;
  let actionId = null;

  // /details/<actionId>/<campId>
  if (segments[0] === 'details' && isCampId(segments[2])) {
    actionId = isCampId(segments[1]) ? segments[1] : null;
    campId = segments[2];
  } else if (segments[0] === 'manual' && isCampId(segments[1])) {
    // /manual/<campId>?kind=formal
    campId = segments[1];
  } else if (isCampId(url.searchParams.get('campId'))) {
    campId = url.searchParams.get('campId');
  } else {
    // 兼容以后新增的营地路由，但仍只取路径中的 UUID。
    const ids = url.pathname.match(new RegExp(CAMP_ID_RE.source, 'gi')) || [];
    if (ids.length === 1) campId = ids[0];
    if (ids.length >= 2) {
      actionId = ids[0];
      campId = ids[1];
    }
  }

  if (!campId) throw invalidTarget();
  return { campId, actionId, source: 'url' };
}

module.exports = { isCampId, parseCampTarget, CAMP_ID_RE };
