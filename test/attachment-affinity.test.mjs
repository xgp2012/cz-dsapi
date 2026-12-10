import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DirectEngine } from '../src/direct/client.mjs';
import { resolveExecutable } from '../src/util.mjs';

/**
 * 附件/图片的**账号归属**（上游 fix/e29c3ff）。
 *
 * DeepSeek 的附件是账号私有的：用 A 账号上传、再用 B 账号发请求，
 * `ref_file_ids` 会被**静默忽略** —— 模型只看到「已作为附件上传」的说明却读不到内容，
 * 表现为莫名其妙回一句「我遇到了问题」或者干脆不干活。
 *
 * 多号场景下这个 bug 是系统性的：上传选号和发请求选号是两条独立的轮询路径，
 * 只要池里不止一个号就必然错配。所以必须验证「发请求回到了上传它的那个号」。
 */

const logger = { info() {}, warn() {}, debug() {}, error() {} };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const powBin = resolveExecutable(path.join(root, 'bin', 'ds-pow'));

const TOKEN_A = 'token-a-0123456789abcdef';
const TOKEN_B = 'token-b-0123456789abcdef';

function startFakeDeepSeek(state) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const json = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.url === '/api/v0/chat_session/create') {
        json(200, { data: { biz_data: { chat_session: { id: `sess-${state.sessionSeq++}` } } } });
        return;
      }

      if (req.url === '/api/v0/chat/create_pow_challenge') {
        json(200, {
          data: {
            biz_data: {
              challenge: {
                algorithm: 'DeepSeekHashV1',
                challenge: 'd4a2ea58c89e40887c933484868380c6f803eaa8dc53a3b9df8e431b921a4f09',
                salt: 'testsalt',
                expire_at: 1700000000,
                difficulty: 1000,
                signature: 'sig',
                target_path: '/api/v0/chat/completion',
              },
            },
          },
        });
        return;
      }

      if (req.url === '/api/v0/file/upload_file') {
        // 每个账号的 file id 命名空间是独立的，用 token 后缀区分开，
        // 这样测试里能直接看出"这个 id 是哪个号传的"
        const id = `file-${token === TOKEN_A ? 'A' : 'B'}-${state.uploadSeq++}`;
        state.uploads.push({ token, id });
        json(200, { data: { biz_data: { id } } });
        return;
      }

      if (req.url === '/api/v0/chat/completion') {
        let refFileIds = [];
        try {
          refFileIds = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.ref_file_ids ?? [];
        } catch {
          refFileIds = [];
        }
        state.completions.push({ token, refFileIds });

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ v: { response: { status: 'WIP', fragments: [{ type: 'RESPONSE', content: 'ok' }] } } })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ v: '收到' })}\n\n`);
        res.write(`data: ${JSON.stringify({ p: 'response/status', o: 'SET', v: 'FINISHED' })}\n\n`);
        res.end();
        return;
      }

      json(404, { msg: `未知路径 ${req.url}` });
    });
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function makeConfig(baseUrl, dataDir) {
  return {
    dataDir,
    server: {},
    browser: {},
    deepseek: {
      baseUrl,
      tokens: [TOKEN_A, TOKEN_B],
      deviceProfile: 'chrome-win',
      humanTiming: false,
      coldStart: false,
      search: false,
    },
    direct: { powBin },
    runtime: {
      maxPromptChars: 100_000,
      accountCooldownMs: 60_000,
      rateLimitBackoffMs: 4_000,
      maxCooldownWaitMs: 5_000,
      requestTimeoutMs: 10_000,
    },
  };
}

test('附件归属：带 ref_file_ids 的请求必须回到上传它的那个账号', async (t) => {
  if (!fs.existsSync(powBin)) return t.skip('缺少 bin/ds-pow，先 npm run pow:build');

  const state = { completions: [], uploads: [], uploadSeq: 0, sessionSeq: 0 };
  const server = await startFakeDeepSeek(state);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-affinity-'));
  const config = makeConfig(`http://127.0.0.1:${server.address().port}`, dataDir);
  const engine = new DirectEngine({ config, logger });

  try {
    // 传多份不同内容：按 hash 稳定映射，两份内容很可能落到不同账号上，
    // 这样只要有一条没钉住就会被抓出来
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const [id] = await engine.uploadAttachments([
        { buffer: Buffer.from(`附件内容 #${i}`), mime: 'text/plain', name: `ctx-${i}.txt` },
      ]);
      ids.push(id);
    }

    assert.equal(state.uploads.length, 4, '四次上传都应打到假上游');
    assert.equal(engine.fileOwners.size, 4, '每个 file id 都要记下归属');

    for (const [index, id] of ids.entries()) {
      const uploader = state.uploads[index].token;
      await engine.chat({ prompt: '读一下附件', refFileIds: [id], meta: {} });

      const last = state.completions.at(-1);
      assert.deepEqual(last.refFileIds, [id], 'ref_file_ids 必须原样带上');
      assert.equal(
        last.token,
        uploader,
        `第 ${index + 1} 个附件：上传方和发请求方必须是同一个号（否则附件会被静默忽略）`,
      );
    }
  } finally {
    engine.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('附件归属：同一份内容重复上传命中缓存，不再打上游', async (t) => {
  if (!fs.existsSync(powBin)) return t.skip('缺少 bin/ds-pow，先 npm run pow:build');

  const state = { completions: [], uploads: [], uploadSeq: 0, sessionSeq: 0 };
  const server = await startFakeDeepSeek(state);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-affinity-'));
  const config = makeConfig(`http://127.0.0.1:${server.address().port}`, dataDir);
  const engine = new DirectEngine({ config, logger });

  try {
    const file = [{ buffer: Buffer.from('同一份内容'), mime: 'text/plain', name: 'same.txt' }];
    const [first] = await engine.uploadAttachments(file);
    const [second] = await engine.uploadAttachments(file);

    assert.equal(first, second, '同一份内容应命中缓存，返回同一个 file id');
    assert.equal(state.uploads.length, 1, '第二次上传不该再打上游');
  } finally {
    engine.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
