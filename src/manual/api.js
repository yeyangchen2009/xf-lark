'use strict';

const { chromium } = require('playwright-core');
const { AIPOJU_ORIGIN, loadStorageState } = require('../storage');
const { DownloadError } = require('../errors');

const NAV_TIMEOUT_MS = 45_000;
const CLOSE_TIMEOUT_MS = 10_000;

async function launchManualContext({ edge, storagePath, signal }) {
  const state = await loadStorageState(storagePath);
  const options = {
    headless: true,
    viewport: { width: 1440, height: 1000 },
    timeout: NAV_TIMEOUT_MS,
  };
  if (edge) options.executablePath = edge;
  else options.channel = 'msedge';
  if (signal) options.signal = signal;

  const browser = await chromium.launch(options);
  const context = await browser.newContext({ storageState: state });
  return { browser, context };
}

async function closeManualContext(browser, context) {
  if (context) await context.close({ timeout: CLOSE_TIMEOUT_MS }).catch(() => {});
  if (browser) await browser.close({ timeout: CLOSE_TIMEOUT_MS }).catch(() => {});
}

function startUrl(target) {
  return target.actionId
    ? `${AIPOJU_ORIGIN}/details/${target.actionId}/${target.campId}`
    : `${AIPOJU_ORIGIN}/manual/${target.campId}?kind=formal`;
}

async function fetchNativeOnce(page, campId, timeoutMs) {
  const url = `${AIPOJU_ORIGIN}/server/native-manual/camps/${campId}?kind=formal`;
  return page.evaluate(async ({ url, timeoutMs }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      return { status: 0, error: error?.name || 'FetchError' };
    } finally {
      clearTimeout(timer);
    }
  }, { url, timeoutMs });
}

function parseNativePayload(result) {
  if (!result) throw new DownloadError('手册接口没有返回结果');
  if (result.status === 0) {
    throw new DownloadError(`手册接口请求失败（${result.error || '网络错误'}），请检查网络后重试`);
  }
  if (result.status === 401 || result.status === 403) {
    throw new DownloadError('登录已失效或没有该行动营手册权限；请确认已报名，并运行 xfl login 重新登录');
  }
  if (result.status < 200 || result.status >= 300) {
    throw new DownloadError(`手册接口请求失败（HTTP ${result.status}），请稍后重试`);
  }

  let payload;
  try {
    payload = JSON.parse(result.text);
  } catch {
    throw new DownloadError('手册接口返回的不是 JSON，登录态可能已失效或官网页面已改版');
  }
  const data = payload?.data;
  if (!Array.isArray(data?.document?.pages)) {
    const code = payload?.code ?? payload?.errorCode;
    const serverMessage = typeof payload?.message === 'string'
      ? payload.message
      : (typeof payload?.msg === 'string' ? payload.msg : '');
    const suffix = serverMessage ? `：${serverMessage.slice(0, 160)}` : '';
    throw new DownloadError(
      `手册数据不完整或无权访问${code !== undefined ? `（业务码 ${String(code).slice(0, 40)}）` : ''}${suffix}`,
    );
  }
  return data;
}

async function fetchNativeManual(page, target, { timeoutMs = 60_000, signal } = {}) {
  if (signal?.aborted) throw new DownloadError('下载已取消');
  await page.goto(startUrl(target), { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  await page.waitForTimeout(1200);
  let result = await fetchNativeOnce(page, target.campId, timeoutMs);

  // SPA 可能在首次请求时静默刷新 token；给页面一次刷新和重试机会。
  if (result.status === 401 || result.status === 403 || result.status === 0) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => {});
    await page.waitForTimeout(2500);
    result = await fetchNativeOnce(page, target.campId, timeoutMs);
  }

  try {
    return parseNativePayload(result);
  } catch (error) {
    const pathname = new URL(page.url()).pathname;
    if (pathname.startsWith('/login')) {
      throw new DownloadError('登录已失效，请先运行 xfl login，再重新执行 bkt');
    }
    throw error;
  }
}

module.exports = {
  launchManualContext,
  closeManualContext,
  fetchNativeManual,
  fetchNativeOnce,
  parseNativePayload,
  startUrl,
};
