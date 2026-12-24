'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseMusicUPool } = require('../src/services/netease');
const { looksLikeAudio } = require('../src/services/downloader');

test('parseMusicUPool: 单个 token', () => {
  assert.deepStrictEqual(parseMusicUPool('abc123'), ['abc123']);
});

test('parseMusicUPool: || 分隔多个 token', () => {
  assert.deepStrictEqual(parseMusicUPool('t1||t2'), ['t1', 't2']);
});

test('parseMusicUPool: 逗号分隔 + 去空白 + 丢空项', () => {
  assert.deepStrictEqual(parseMusicUPool(' t1 , t2 ,, '), ['t1', 't2']);
});

test('parseMusicUPool: 空值返回空数组', () => {
  assert.deepStrictEqual(parseMusicUPool(''), []);
  assert.deepStrictEqual(parseMusicUPool(undefined), []);
  assert.deepStrictEqual(parseMusicUPool(null), []);
});

test('looksLikeAudio: 识别 ID3 / MPEG 帧头 / FLAC / OGG', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-audio-'));
  const cases = [
    ['id3.mp3', Buffer.from([0x49, 0x44, 0x33, 0x03])],   // 'ID3'
    ['mpeg.mp3', Buffer.from([0xff, 0xfb, 0x90, 0x00])],  // MPEG 帧同步
    ['flac.mp3', Buffer.from([0x66, 0x4c, 0x61, 0x43])],  // 'fLaC'
    ['ogg.mp3', Buffer.from([0x4f, 0x67, 0x67, 0x53])],   // 'OggS'
  ];
  for (const [name, buf] of cases) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, buf);
    assert.strictEqual(looksLikeAudio(p), true, `${name} should be recognized as audio`);
  }
});

test('looksLikeAudio: 截断/损坏文件判为非音频', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-audio-'));
  const p = path.join(dir, 'broken.mp3');
  fs.writeFileSync(p, Buffer.from([0x00, 0x01, 0x02, 0x03]));
  assert.strictEqual(looksLikeAudio(p), false);
});

test('looksLikeAudio: 空文件判为非音频', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-audio-'));
  const p = path.join(dir, 'empty.mp3');
  fs.writeFileSync(p, Buffer.alloc(0));
  assert.strictEqual(looksLikeAudio(p), false);
});
