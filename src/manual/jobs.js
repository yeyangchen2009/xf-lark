'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { UsageError, DownloadError } = require('../errors');
const { publicError } = require('../utils/redact');
const { sanitizeFilename, monthDirName } = require('../utils/filename');
const { parseCampTarget } = require('./url');
const { exportManual } = require('./export');
const {
  launchManualContext,
  closeManualContext,
  fetchNativeManual,
} = require('./api');

async function directoryBelongsToOtherCamp(markdownPath, campId) {
  let old;
  try {
    old = await fs.readFile(markdownPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const prefix = old.slice(0, 1000);
  if (!prefix.includes('native-manual structured markdown; generated')) return false;
  const match = prefix.match(/<!--\s*campId:\s*([0-9a-f-]+)\s*-->/i);
  return Boolean(match && match[1].toLowerCase() !== campId.toLowerCase());
}

async function resolveDirectory(root, title, campId, outputOverride) {
  if (outputOverride) return path.join(root, sanitizeFilename(outputOverride));
  const base = sanitizeFilename(title || `行动手册-${campId.slice(0, 8)}`);
  let directory = path.join(root, base);
  if (await directoryBelongsToOtherCamp(path.join(directory, '行动手册.md'), campId)) {
    directory = path.join(root, `${base}_${campId.slice(0, 8)}`);
  }
  return directory;
}

async function runBkt(inputs, options, deps = {}) {
  if (!inputs.length) throw new UsageError('bkt 至少需要一个行动营链接或 campId');
  if (options.output && inputs.length > 1) throw new UsageError('-o 仅支持单个行动营');

  const targets = inputs.map(parseCampTarget);
  const root = path.resolve(options.outputDir, monthDirName(options.month || 'bkt'));
  const launch = deps.launchContext || launchManualContext;
  const close = deps.closeContext || closeManualContext;
  const fetchManual = deps.fetchManual || fetchNativeManual;
  const exportOne = deps.exportManual || exportManual;

  const { browser, context } = await launch({
    edge: options.edge,
    storagePath: options.storagePath,
    signal: options.signal,
  });
  const page = await context.newPage();
  const results = [];
  const failed = [];

  try {
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      if (options.signal?.aborted) throw new DownloadError('下载已取消');
      const label = options.output || `${target.campId.slice(0, 8)} 行动营`;
      process.stdout.write(`[${index + 1}/${targets.length}] ${label}\n`);
      try {
        const data = await fetchManual(page, target, {
          timeoutMs: options.timeoutMs,
          signal: options.signal,
        });
        const directory = await resolveDirectory(
          root,
          data.document?.title,
          target.campId,
          options.output,
        );
        const result = await exportOne(data, {
          campId: target.campId,
          directory,
          request: context.request,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          onProgress: progress => {
            if (progress.downloaded % 20 === 0) {
              process.stdout.write(`      已下载 ${progress.downloaded} 张新图片…\n`);
            }
          },
        });
        results.push({ status: 'ok', target, result });
        process.stdout.write(
          `      OK → ${result.markdownPath}（${result.pages} 页，${result.images} 图；`
          + `新下载 ${result.downloadedImages}，复用 ${result.reusedImages}）\n`,
        );
      } catch (error) {
        failed.push({ target, reason: publicError(error) });
        results.push({ status: 'failed', target });
        process.stdout.write(`      FAIL: ${publicError(error)}\n`);
      }
    }
  } finally {
    await close(browser, context);
  }

  return { total: targets.length, succeeded: results.filter(item => item.status === 'ok').length, failed, results };
}

module.exports = { runBkt, resolveDirectory, directoryBelongsToOtherCamp };
