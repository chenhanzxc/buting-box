'use strict';

// 统一的 JSON 状态文件读写：原子写（防写坏）+ 损坏备份（防丢数据）+ 轻量版本迁移。
// 设计约束：
//  1) 原子写先写 <file>.tmp 再 renameSync 覆盖，与 tools.js 的清单保存同一范式；
//  2) 读失败（非 ENOENT）把坏文件改名为 <file>.bad-<时间戳>。该备份放在原文件同目录，
//     文件名带后缀，不匹配 data-backup 的精确 DATA_FILES，也不在 logs 目录，
//     因此既不会进普通备份，也不会进排查包外发（settings 含 qqBotAppSecret 明文，绝不能外泄）；
//  3) version 迁移只对「对象」生效，历史数组形态（如早期 clipboard-phrases.json 为 []）
//     原样返回，由调用方 load 兼容，避免把存量数据判成损坏。

const fs = require('fs');
const path = require('path');
const logger = require('./logger');

// 原子写 JSON。失败返回 false，并清理残留 .tmp（不碰已存在的目标文件）。
function atomicWriteJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    logger.error('[json-store] 写入失败 ' + path.basename(file), e.message);
    try { fs.unlinkSync(file + '.tmp'); } catch (_) { /* tmp 可能不存在 */ }
    return false;
  }
}

// 把损坏文件改名备份（不是删除，用户可找回）。改名后原路径消失，下次写重建干净文件。
function backupCorrupted(file) {
  try {
    const stamp = new Date().toLocaleString('sv-SE', { hour12: false }).replace(/[: ]/g, '-');
    const bak = `${file}.bad-${stamp}`;
    fs.renameSync(file, bak);
    logger.warn('[json-store] 损坏文件已备份：' + path.basename(bak));
    return bak;
  } catch (e) {
    logger.warn('[json-store] 备份损坏文件失败 ' + path.basename(file), e.message);
    return '';
  }
}

// 读 JSON：解析失败备份坏文件并返回 fallback；可选 version/migrate 做一次性迁移。
// opts: { version:number, migrate(d,fromVersion)=>d, label:string }
function readJsonSafe(file, fallback, opts = {}) {
  const targetVersion = Number(opts.version) || 0;
  let data = null;
  let ok = false;
  let errorCode = '';
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok = true;
  } catch (e) {
    errorCode = e.code || '';
    if (errorCode !== 'ENOENT') {
      logger.warn(`[json-store] ${opts.label || path.basename(file)} 读取失败，已备份损坏文件`, e.message);
      backupCorrupted(file);
    }
  }
  let changed = false;
  if (!ok) {
    data = fallback;
    // 文件不存在（新装）不主动落盘，等调用方首次 save；损坏则重建干净文件。
    changed = errorCode !== 'ENOENT';
  } else if (data && typeof data === 'object' && !Array.isArray(data) && targetVersion) {
    const cur = Number(data.version) || 0;
    if (cur < targetVersion) {
      if (typeof opts.migrate === 'function') {
        try { data = opts.migrate(data, cur) || data; }
        catch (e) { logger.warn('[json-store] 迁移失败 ' + path.basename(file), e.message); }
      }
      data.version = targetVersion;
      changed = true;
    }
  }
  if (changed && data !== undefined && data !== null) {
    atomicWriteJson(file, data);
  }
  return data;
}

module.exports = { atomicWriteJson, readJsonSafe, backupCorrupted };
