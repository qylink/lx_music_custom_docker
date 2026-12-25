'use strict';

const axios = require('axios');
const { parseStream } = require('music-metadata');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../config');

let pinyin = null;
try { pinyin = require('pinyin').pinyin; } catch (_) { /* optional */ }

function sanitize(name) {
  if (!name) return 'unknown';
  return String(name).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'unknown';
}

function joinArtists(artists, sep = '、') {
  if (!Array.isArray(artists) || artists.length === 0) return 'Unknown Artist';
  return artists.map((a) => sanitize(typeof a === 'string' ? a : a.name)).join(sep);
}

function letterFolder(name) {
  if (!name) return '#';
  const cleaned = String(name).trim();
  const c = cleaned.charAt(0);
  if (/[A-Za-z]/.test(c)) return c.toUpperCase();
  if (/[\u3400-\u9fff]/.test(cleaned)) {
    if (pinyin) {
      try {
        const py = pinyin(cleaned[0], { pattern: 'first', toneType: 'none' })[0]?.[0] || '';
        const f = (py || '').charAt(0).toUpperCase();
        return /[A-Z]/.test(f) ? f : '#';
      } catch (_) { /* fall through */ }
    }
    return '#中';
  }
  if (/[0-9]/.test(c)) return '#';
  return '#';
}

function buildTargetFile({ artist, album, name }) {
  const artistFolder = sanitize(joinArtists([artist]).split(/[&]/)[0]);
  const albumFolder = sanitize(album);
  const fileName = `${sanitize(name)}.mp3`;
  return path.join(
    letterFolder(artistFolder),
    artistFolder,
    albumFolder,
    fileName,
  );
}

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true });
}

/**
 * 下载到目标文件（原子写入）。
 *
 * 先写入 `目标.part` 临时文件，完整下载成功后 rename 成最终文件；
 * 中途失败/超时/断流则删除临时文件，绝不留下半成品。
 *
 * 为什么要这样：队列里有一条「文件已存在 → 跳过下载」的短路逻辑，
 * 如果直接把半截文件写到最终路径，网络中断就会留下一个残缺的 mp3，
 * 之后被当成"已下载完成"而永远不再重下（用户拿到的是坏文件）。
 */
async function downloadToFile(url, targetAbs, opts = {}) {
  const { headers, onProgress, timeout, maxBytes } = opts;
  await ensureDir(path.dirname(targetAbs));
  const partPath = targetAbs + '.part';

  const res = await axios.get(url, {
    responseType: 'stream',
    timeout: timeout || config.downloadTimeout,
    headers: headers || {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
    maxRedirects: 5,
    maxContentLength: maxBytes || 200 * 1024 * 1024,
    validateStatus: (s) => s >= 200 && s < 400,
  });

  const total = Number(res.headers['content-length'] || 0);
  let received = 0;
  const out = fs.createWriteStream(partPath);
  // 停滞看门狗：下载过程中如果 N 秒收不到任何数据，判定连接挂死并主动中断。
  // axios 的 timeout 只覆盖到「响应头到达」，响应体流式传输阶段没有超时保护，
  // 一个卡死的 CDN 连接会让 worker 永久卡住（任务行停在 running，UI 显示「进行中」）。
  const stallMs = opts.stallTimeoutMs || 30000;
  let stallTimer = null;
  let stalled = false;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      try { res.data.destroy(new Error(`download stalled (no data for ${Math.round(stallMs / 1000)}s)`)); } catch (_) { /* noop */ }
      try { out.destroy(); } catch (_) { /* noop */ }
    }, stallMs);
    if (stallTimer.unref) stallTimer.unref();
  };
  armStall();
  try {
    await new Promise((resolve, reject) => {
      res.data.on('data', (chunk) => {
        received += chunk.length;
        armStall();
        if (onProgress) {
          try { onProgress({ received, total }); } catch (_) { /* 进度回调异常不影响下载 */ }
        }
      });
      res.data.on('error', (err) => {
        if (stallTimer) clearTimeout(stallTimer);
        reject(stalled ? new Error(`download stalled (no data for ${Math.round(stallMs / 1000)}s)`) : err);
      });
      out.on('error', (err) => {
        if (stallTimer) clearTimeout(stallTimer);
        reject(err);
      });
      out.on('finish', () => {
        if (stallTimer) clearTimeout(stallTimer);
        resolve();
      });
      res.data.pipe(out);
    });
    // rename 到最终路径（Windows 下目标已存在时 rename 会失败，先删旧的）
    await fsp.unlink(targetAbs).catch(() => {});
    await fsp.rename(partPath, targetAbs);
  } catch (err) {
    if (stallTimer) clearTimeout(stallTimer);
    await fsp.unlink(partPath).catch(() => {});
    throw err;
  }
  return { size: total || received, received };
}

// 清理历史遗留的 .part 半成品（进程崩溃/断电留下的），启动时调用
async function cleanupPartialFiles(dir) {
  let removed = 0;
  const walk = async (d) => {
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.part')) {
        try { await fsp.unlink(p); removed++; } catch (_) { /* noop */ }
      }
    }
  };
  await walk(dir);
  return removed;
}

async function writeId3v2(target, meta) {
  try {
    const stream = fs.createReadStream(target);
    const originalMeta = await parseStream(stream, { duration: true, skipCovers: false });
    stream.close();
    const { title, artist, album, artists, albumArtist } = meta;
    const updated = {
      ...(originalMeta.common || {}),
      title: title || originalMeta.common.title,
      artist: artist || originalMeta.common.artist,
      artists: artists || originalMeta.common.artists,
      album: album || originalMeta.common.album,
      albumartist: albumArtist || originalMeta.common.albumartist,
    };
    fs.writeFileSync(target + '.meta.json', JSON.stringify({ ...updated, metaWroteAt: Date.now() }, null, 2));
  } catch (err) {
    try { fs.writeFileSync(target + '.meta.error.txt', err.message); } catch (_) { /* noop */ }
  }
}

function matches(songName, songArtists, fileKey) {
  const k = String(fileKey || '').toLowerCase();
  if (!k) return false;
  const n = String(songName || '').toLowerCase();
  const ar = Array.isArray(songArtists) ? songArtists.join('-').toLowerCase() : String(songArtists || '').toLowerCase();
  return k.includes(n) && (ar ? k.includes(ar.split(/[& /]/)[0]) : true);
}

function fmtSize(b) {
  if (b == null || isNaN(b)) return '-';
  if (b < 1024) return b + 'B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + 'KB';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(2) + 'MB';
  return (b / 1024 / 1024 / 1024).toFixed(2) + 'GB';
}

/**
 * 粗略判断文件是否是"完整的音频文件"。
 *
 * 用途：早期版本直接写最终路径，网络中断会留下截断的 mp3；
 * 现在改成 .part 原子写入，但历史遗留的坏文件仍在，
 * 若只按"文件存在"就跳过下载，用户永远拿不到完整文件。
 * 这里读文件头判断容器格式，明显不是音频就当作坏文件重新下载。
 *
 * 识别：ID3(mp3) / MPEG 同步帧 / fLaC / OggS / RIFF
 */
function looksLikeAudio(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    const n = fs.readSync(fd, buf, 0, 4, 0);
    if (n < 2) return false;
    if (buf.slice(0, 3).toString('latin1') === 'ID3') return true;
    if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;   // MPEG 帧同步
    const head4 = buf.slice(0, 4).toString('latin1');
    if (head4 === 'fLaC' || head4 === 'OggS' || head4 === 'RIFF' || head4 === 'FORM') return true;
    return false;
  } catch (_) {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* noop */ } }
  }
}

function fmtShortUrl(url, maxLen = 80) {
  if (!url) return '';
  if (url.length <= maxLen) return url;
  const qIdx = url.indexOf('?');
  const base = qIdx >= 0 ? url.slice(0, qIdx) : url;
  return base.slice(0, maxLen) + '…';
}

// 按 source 平台选 UA / Referer / Accept 等请求头。模拟官方 LX 桌面端按平台选头，
// 避免单一 UA + 163 referer 被识别为机器行为。
const PLATFORM_HEADERS = {
  wy:     { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'https://music.163.com/' },
  kg:     { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'https://www.kugou.com/' },
  kw:     { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'http://www.kuwo.cn/' },
  tx:     { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'https://y.qq.com/' },
  mg:     { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'https://music.migu.cn/' },
  netease:{ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'https://music.163.com/' },
  default:{ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', referer: 'https://music.163.com/' },
};

function detectPlatform(sourceLabel, sourceId) {
  const haystack = `${sourceLabel || ''} ${sourceId || ''}`.toLowerCase();
  if (haystack.includes('netease') || haystack.includes('wy') || haystack.includes('网易')) return 'wy';
  if (haystack.includes('kugou') || haystack.includes('kg') || haystack.includes('酷狗')) return 'kg';
  if (haystack.includes('kuwo') || haystack.includes('kw') || haystack.includes('酷我')) return 'kw';
  if (haystack.includes('tencent') || haystack.includes('tx') || haystack.includes('qq') || haystack.includes('腾讯')) return 'tx';
  if (haystack.includes('migu') || haystack.includes('mg') || haystack.includes('咪咕')) return 'mg';
  return 'default';
}

function headersForSource(sourceLabel, sourceId) {
  const platform = detectPlatform(sourceLabel, sourceId);
  const ph = PLATFORM_HEADERS[platform] || PLATFORM_HEADERS.default;
  return {
    'User-Agent': ph.userAgent,
    Accept: '*/*',
    Referer: ph.referer,
  };
}

// 统一相对路径分隔符（DB 里存的是 path.join 结果，Windows 是 \，Linux 是 /）
function normRel(p) {
  return String(p || '').replace(/\\/g, '/');
}

/**
 * 扫描音乐目录，返回 { 相对路径 -> 文件大小 } 映射。
 *
 * 用途：歌单页要标注"哪些歌已下载"，如果每首歌都单独 stat/open，
 * 1900 首的歌单会非常慢。这里一次遍历目录拿到全量清单，再做内存比对。
 */
async function scanMusicFiles(dir) {
  const map = new Map();
  const walk = async (d, rel) => {
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === '.part') continue;
        await walk(p, r);
      } else if (!/\.part$/i.test(e.name) && !/\.meta\.(json|error\.txt)$/i.test(e.name)) {
        const st = await fsp.stat(p).catch(() => null);
        if (st && st.isFile() && st.size > 0) map.set(normRel(r), st.size);
      }
    }
  };
  await walk(dir, '');
  return map;
}

module.exports = {
  sanitize,
  joinArtists,
  letterFolder,
  buildTargetFile,
  downloadToFile,
  cleanupPartialFiles,
  looksLikeAudio,
  scanMusicFiles,
  normRel,
  writeId3v2,
  matches,
  fmtSize,
  fmtShortUrl,
  headersForSource,
  detectPlatform,
};
