import test from 'node:test';
import assert from 'node:assert/strict';

import { loadImage } from '../src/openai/images.mjs';
import { collectImages } from '../src/openai/request.mjs';

test('loadImage: 解析 data URL', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const image = await loadImage(`data:image/png;base64,${png.toString('base64')}`);
  assert.equal(image.mime, 'image/png');
  assert.deepEqual(image.buffer, png);
  assert.match(image.name, /\.png$/);
});

test('loadImage: 非图片/空地址报错', async () => {
  await assert.rejects(() => loadImage(''), /image_url 为空/);
  await assert.rejects(() => loadImage('ftp://x/y.png'), /不支持的图片地址/);
});

test('loadImage: http 下载（注入 fetch）', async () => {
  const body = Buffer.from([1, 2, 3]);
  const fakeFetch = async () => new Response(body, { headers: { 'content-type': 'image/webp' } });
  const image = await loadImage('https://example.com/a.webp', { fetchImpl: fakeFetch });
  assert.equal(image.mime, 'image/webp');
  assert.deepEqual(image.buffer, body);
});

test('collectImages: 只收 user 的图片部分', () => {
  const images = collectImages([
    { role: 'system', content: 'x' },
    {
      role: 'user',
      content: [
        { type: 'text', text: '看这两张' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
        { type: 'input_image', image_url: 'https://x/y.jpg' },
      ],
    },
    { role: 'assistant', content: [{ type: 'image_url', image_url: { url: 'ignored' } }] },
  ]);
  assert.equal(images.length, 2);
  assert.equal(images[1].url, 'https://x/y.jpg');
});

/*
 * 历史图片不重复收集。
 *
 * 这是个真实 bug：拼 prompt 时历史图片不进正文（contentToText 丢弃图片块），
 * 但收集时扫的是全部 messages，于是每多一轮就把旧图重新收一遍、重新传一遍。
 * 多轮之后直接撞上 8 张上限，报 400 —— 用户看到的是「一张图都没发，聊久了就报错」。
 */
test('collectImages: 历史轮次的图片不再重复收集（只取最后一条 user 消息）', () => {
  const img = (n) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(n)}` } });

  // 5 轮对话，每轮一张图。修复前这里会收集到 5 张，第 9 轮就会 400
  const messages = [];
  for (let i = 0; i < 5; i += 1) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `第${i}轮` }, img(10)] });
    messages.push({ role: 'assistant', content: `收到${i}` });
  }

  const images = collectImages(messages);
  assert.equal(images.length, 1, '只应收集最后一轮那张图');
  assert.equal(images[0].url, `data:image/png;base64,${'A'.repeat(10)}`);
});

test('collectImages: 没有 user 消息时返回空数组', () => {
  assert.deepEqual(collectImages([]), []);
  assert.deepEqual(collectImages([{ role: 'system', content: 'x' }]), []);
});

test('collectImages: 超限报错要带上诊断（能看出是哪几张、什么类型、多长）', () => {
  const parts = [];
  for (let i = 0; i < 9; i += 1) {
    parts.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${'B'.repeat(100 + i)}` } });
  }
  // 超过 8 张必须报错，且信息里要能定位到具体是哪些图
  assert.throws(
    () => collectImages([{ role: 'user', content: parts }]),
    (err) => {
      assert.match(err.message, /最多 8 张图片/);
      assert.match(err.message, /识别到 9 张/);
      assert.match(err.message, /#1 data-url\(/);
      assert.match(err.message, /#9 data-url\(/);
      return true;
    },
  );
});
