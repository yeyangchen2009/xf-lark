'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DownloadError } = require('../errors');
const { MARKER, Renderer, collectImageIds } = require('./render');

const IMAGE_INTERVAL_MS = 1500;
const MAX_RATE_LIMIT_WAIT_SECONDS = 120;

function safeImageStem(imageId) {
  const id = String(imageId || '');
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(id) && id !== '.' && id !== '..') return id;
  return `img-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

function detectImageExtension(bytes, contentType = '', url = '') {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString('ascii') === 'GIF87a') return '.gif';
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return '.gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';

  const type = String(contentType || '').toLowerCase().split(';', 1)[0].trim();
  const byType = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
  };
  if (byType[type]) return byType[type];

  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  } catch {
    // URL 仅用于辅助判断扩展名，失败时继续报无法识别。
  }
  return null;
}

function responseStatus(response) {
  return typeof response.status === 'function' ? response.status() : response.status;
}

async function responseBody(response) {
  if (typeof response.body === 'function') return Buffer.from(await response.body());
  if (Buffer.isBuffer(response.body)) return response.body;
  if (response.body instanceof ArrayBuffer) return Buffer.from(response.body);
  throw new Error('图片响应缺少 body');
}

async function responseContentType(response) {
  if (typeof response.headers === 'function') {
    const headers = await response.headers();
    return headers['content-type'] || '';
  }
  return response.headers?.['content-type'] || '';
}

function parseWaitSeconds(text) {
  const match = String(text || '').match(/(?:请等待|等待|retry after)\s*(\d+)\s*秒?/i);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

async function existingImages(imagesDir) {
  const result = new Map();
  let entries;
  try {
    entries = await fs.readdir(imagesDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const stem = path.basename(entry.name, path.extname(entry.name));
    if (!result.has(stem)) result.set(stem, entry.name);
  }
  return result;
}

function imageUrlFor(data, imageId) {
  const image = data.readingImages?.[imageId];
  const candidate = image?.original || image?.desktop || image?.mobile;
  if (!candidate) return null;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new DownloadError(`图片地址非法（图片 ID: ${safeImageStem(imageId)}）`);
  }
  if (url.protocol !== 'https:') throw new DownloadError('图片地址不是 HTTPS，已拒绝下载');
  return url.toString();
}

async function fetchImageWithRetry({
  request, url, imageId, timeoutMs, sleep, retryBaseMs,
}) {
  let lastStatus = 0;
  let lastText = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await request.get(url, { timeout: timeoutMs, failOnStatusCode: false });
    const bytes = await responseBody(response);
    const status = responseStatus(response);
    const contentType = await responseContentType(response);
    const ext = detectImageExtension(bytes, contentType, url);
    if (ext && status >= 200 && status < 300) return { bytes, ext };

    lastStatus = status;
    lastText = bytes.subarray(0, 4096).toString('utf8');
    const waitSeconds = parseWaitSeconds(lastText)
      ?? (Number(response.headers?.['retry-after']) || null);
    const rateLimited = status === 429 || waitSeconds !== null || /频繁|频率|too many requests/i.test(lastText);

    if (rateLimited && attempt < 3) {
      if (waitSeconds !== null && waitSeconds > MAX_RATE_LIMIT_WAIT_SECONDS) {
        throw new DownloadError(`图片服务要求等待约 ${waitSeconds} 秒，请稍后重跑；已下载图片会复用`);
      }
      const delay = waitSeconds !== null
        ? (waitSeconds + 5) * 1000
        : Math.min(30_000, retryBaseMs * (2 ** attempt));
      await sleep(delay);
      continue;
    }
    if (status >= 500 && attempt < 3) {
      await sleep(Math.min(30_000, retryBaseMs * (2 ** attempt)));
      continue;
    }
    break;
  }
  throw new DownloadError(
    `图片下载失败（图片 ID: ${safeImageStem(imageId)}，HTTP ${lastStatus || '未知'}）`,
  );
}

async function downloadMissingImages(data, imageIds, imagesDir, options = {}) {
  const request = options.request;
  if (!request) throw new Error('downloadMissingImages 缺少 request');
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const intervalMs = options.intervalMs ?? IMAGE_INTERVAL_MS;
  const retryBaseMs = options.retryBaseMs ?? 1500;
  const timeoutMs = options.timeoutMs || 60_000;
  const signal = options.signal;

  await fs.mkdir(imagesDir, { recursive: true });
  const existing = await existingImages(imagesDir);
  const files = new Map();
  let downloaded = 0;
  let reused = 0;
  let lastNetworkAt = 0;

  for (const imageId of [...new Set(imageIds)]) {
    if (signal?.aborted) throw new DownloadError('下载已取消');
    const stem = safeImageStem(imageId);
    const existingName = existing.get(stem);
    if (existingName) {
      const stat = await fs.stat(path.join(imagesDir, existingName)).catch(() => null);
      if (stat?.size > 0) {
        files.set(imageId, existingName);
        reused += 1;
        continue;
      }
    }

    const url = imageUrlFor(data, imageId);
    if (!url) throw new DownloadError(`官网数据缺少图片地址（图片 ID: ${stem}）`);
    if (lastNetworkAt && intervalMs > 0) {
      const wait = intervalMs - (Date.now() - lastNetworkAt);
      if (wait > 0) await sleep(wait);
    }

    const { bytes, ext } = await fetchImageWithRetry({
      request, url, imageId, timeoutMs, sleep, retryBaseMs,
    });
    const filename = `${stem}${ext}`;
    const target = path.join(imagesDir, filename);
    const temporary = path.join(imagesDir, `.tmp-${process.pid}-${downloaded + 1}`);
    try {
      await fs.writeFile(temporary, bytes, { mode: 0o600 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    files.set(imageId, filename);
    existing.set(stem, filename);
    downloaded += 1;
    lastNetworkAt = Date.now();
    if (options.onProgress) {
      options.onProgress({ downloaded, reused, imageId: stem });
    }
  }

  return { files, downloaded, reused, unique: new Set(imageIds).size };
}

async function assertWritableManual(markdownPath, campId) {
  let old;
  try {
    old = await fs.readFile(markdownPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const prefix = old.slice(0, 1000);
  if (!prefix.includes('native-manual structured markdown; generated')) {
    throw new DownloadError('目标已有非 xfl bkt 生成的 行动手册.md，拒绝覆盖；请用 -o 指定其他目录');
  }
  const match = prefix.match(/<!--\s*campId:\s*([0-9a-f-]+)\s*-->/i);
  if (match && match[1].toLowerCase() !== campId.toLowerCase()) {
    throw new DownloadError('同名目录已包含其他行动营的生成手册，请用 -o 指定不同目录');
  }
}

async function exportManual(data, {
  campId, directory, request, timeoutMs, signal, sleep, intervalMs, retryBaseMs, onProgress,
}) {
  if (!Array.isArray(data?.document?.pages)) {
    throw new DownloadError('官网返回的手册结构缺少 document.pages，可能无权限或接口已改版');
  }
  const imagesDir = path.join(directory, 'images');
  const markdownPath = path.join(directory, '行动手册.md');
  await fs.mkdir(directory, { recursive: true });
  await assertWritableManual(markdownPath, campId);

  const imageIds = collectImageIds(data.document.pages.flatMap(page => page.blocks || []));
  const imageResult = await downloadMissingImages(data, imageIds, imagesDir, {
    request, timeoutMs, signal, sleep, intervalMs, retryBaseMs, onProgress,
  });
  const renderer = new Renderer(data, imageResult.files);
  const markdown = renderer.render(campId);
  if (!markdown.includes(MARKER)) throw new Error('Markdown 生成自检失败');

  const temporary = path.join(directory, `.tmp-${process.pid}-manual.md`);
  try {
    await fs.writeFile(temporary, markdown, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, markdownPath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }

  return {
    markdownPath,
    directory,
    title: data.document.title || '行动手册',
    pages: data.document.pages.length,
    images: imageResult.unique,
    downloadedImages: imageResult.downloaded,
    reusedImages: imageResult.reused,
  };
}

module.exports = {
  safeImageStem,
  detectImageExtension,
  parseWaitSeconds,
  existingImages,
  downloadMissingImages,
  assertWritableManual,
  exportManual,
  IMAGE_INTERVAL_MS,
};
