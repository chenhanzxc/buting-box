'use strict';

// Windows 命令行工具（reg.exe / schtasks.exe / PowerShell 5.1）在中文系统上输出的
// 是 ANSI(GBK) 字节，Node 默认按 UTF-8 解会产生 U+FFFD 替换字符，导致中文乱码。
// 这里集中处理：UTF-8 解出替换字符时自动回退 GBK，取替换字符更少的结果。

function decodeWith(buf, enc) {
  try { return new TextDecoder(enc).decode(buf); } catch (e) { return null; }
}

function countBad(s) {
  return (String(s).match(/\uFFFD/g) || []).length;
}

function decodeWinOutput(input) {
  if (input == null) return '';
  const buf = Buffer.isBuffer(input)
    ? input
    : (typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(String(input)));
  if (!buf.length) return '';
  const utf8 = buf.toString('utf8');
  if (!countBad(utf8)) return utf8;
  const gbk = decodeWith(buf, 'gbk');
  if (gbk == null) return utf8;
  return countBad(gbk) < countBad(utf8) ? gbk : utf8;
}

// 解码 Windows 剪贴板 FileName 格式的字节流。
// 中文 Windows 下该格式是 GBK 单字节串（\0 分隔），少数环境是 UTF-16LE。
// 逐个候选解码，取「能解析出合法路径且替换字符最少」的结果。
function decodeClipboardPaths(buf, isPathLike) {
  if (!Buffer.isBuffer(buf) || !buf.length) return [];
  const candidates = [
    { text: decodeWith(buf, 'gbk') },
    { text: decodeWith(buf, 'utf16le') },
    { text: buf.toString('utf8') }
  ];
  let best = null;
  for (const c of candidates) {
    if (!c.text) continue;
    const paths = c.text.split('\0').map((s) => s.trim()).filter(isPathLike);
    if (!paths.length) continue;
    const bad = countBad(c.text);
    if (!best || bad < best.bad || (bad === best.bad && paths.length > best.paths.length)) {
      best = { paths, bad };
    }
  }
  return best ? best.paths : [];
}

// GBK 编码：把文件路径按 Windows 原生 ANSI 格式写回剪贴板。
// Node 没有内置 GBK 编码器，借 PowerShell 的 Encoding.GetEncoding(936) 转换；
// 纯 ASCII 直接返回 UTF-8 字节（GBK 兼容 ASCII），失败时回退 UTF-8。
function encodeGbk(text) {
  const s = String(text || '');
  if (!/[^\x00-\x7F]/.test(s)) return Buffer.from(s, 'utf8');
  try {
    const { execFileSync } = require('child_process');
    // 用 base64 经环境变量传入：环境变量不能含 NUL，而文件路径列表以 \0 分隔
    const script = "$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:BB_ENCODE_B64)); $enc=[Text.Encoding]::GetEncoding(936); $b=$enc.GetBytes($s); [Convert]::ToBase64String($b)";
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 3000, env: { ...process.env, BB_ENCODE_B64: Buffer.from(s, 'utf8').toString('base64') } }).trim();
    const buf = Buffer.from(out, 'base64');
    if (buf.length) return buf;
  } catch (e) { /* 回退 UTF-8 */ }
  return Buffer.from(s, 'utf8');
}

module.exports = { decodeWinOutput, decodeClipboardPaths, encodeGbk };
