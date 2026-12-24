'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { scanMusicFiles, buildTargetFile, joinArtists, normRel } = require('../src/services/downloader');

function makeMusicDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lx-music-'));
}

function writeAudio(dir, rel, header = Buffer.from([0x49, 0x44, 0x33, 0x03])) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.concat([header, Buffer.alloc(512)]));
  return p;
}

test('buildTargetFile: A-Z / 艺人 / 专辑 / 歌名.mp3 结构', () => {
  const rel = buildTargetFile({ artist: joinArtists(['周杰伦']), album: '范特西', name: '安静' });
  assert.strictEqual(rel, path.join('Z', '周杰伦', '范特西', '安静.mp3'));
});

test('scanMusicFiles: 收集非空文件，忽略 .part 与 .meta 伴随文件', async () => {
  const dir = makeMusicDir();
  writeAudio(dir, path.join('Z', '周杰伦', '范特西', '安静.mp3'));
  writeAudio(dir, path.join('A', 'Artist', 'Album', 'Song.mp3'));
  fs.writeFileSync(path.join(dir, 'broken.mp3.part'), Buffer.alloc(10));
  fs.writeFileSync(path.join(dir, 'x.mp3.meta.json'), '{}');

  const map = await scanMusicFiles(dir);
  assert.strictEqual(map.size, 2);
  assert.ok(map.has(normRel(path.join('Z', '周杰伦', '范特西', '安静.mp3'))));
  assert.ok(map.has(normRel(path.join('A', 'Artist', 'Album', 'Song.mp3'))));
  for (const k of map.keys()) {
    assert.ok(!k.endsWith('.part'), '不应包含 .part');
    assert.ok(!k.includes('.meta.'), '不应包含 .meta 伴随文件');
  }
});

test('scanMusicFiles: 空文件不计入（视为未下载）', async () => {
  const dir = makeMusicDir();
  fs.mkdirSync(path.join(dir, 'X'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'X', 'empty.mp3'), Buffer.alloc(0));
  const map = await scanMusicFiles(dir);
  assert.strictEqual(map.size, 0);
});
