import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  applyEnvMigration,
  dotEnvFile,
  planEnvMigration,
  readDotEnv,
} from '../src/env-migration.mjs';
import { loadSettings, overlaySettings, settingsPath } from '../src/settings-store.mjs';

/*
 * `.env` → `data/settings.json` 迁移（技术债 T20）。
 *
 * 目标状态：配置的唯一权威是控制台「设置」页；`.env` 只剩启动引导作用。
 * 这里的用例锁三件事：
 *   1. 只搬「网页也能改」的项（路径类 / token / 未知键都不搬，并给出理由）；
 *   2. 迁移**只增不改** —— 用户在网页上设过的值不会被 .env 覆盖；
 *   3. 坏值不搬（搬过去只会在下次启动时变成一个错误的生效值）。
 */

const SCHEMA = [
  { key: 'ENGINE', type: 'select', options: ['direct', 'browser', 'auto'] },
  { key: 'CONCURRENCY', type: 'number', min: 1 },
  { key: 'WARMUP', type: 'boolean' },
  { key: 'API_KEY', type: 'password' },
  { key: 'LOG_LEVEL', type: 'select', options: ['debug', 'info', 'warn', 'error'] },
];

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-env-'));
}

test('planEnvMigration：只挑网页可改、且网页设置里还没有的项', () => {
  const plan = planEnvMigration({
    dotEnv: { ENGINE: 'browser', CONCURRENCY: '4', WARMUP: 'true' },
    schema: SCHEMA,
    settings: {},
  });

  assert.deepEqual(plan.importable, [
    { key: 'ENGINE', value: 'browser' },
    { key: 'CONCURRENCY', value: '4' },
    { key: 'WARMUP', value: 'true' },
  ]);
  assert.deepEqual(plan.skipped, []);
});

test('planEnvMigration：网页设置里已有的键不覆盖（优先级更高）', () => {
  const plan = planEnvMigration({
    dotEnv: { ENGINE: 'browser', CONCURRENCY: '4' },
    schema: SCHEMA,
    settings: { ENGINE: 'direct' },
  });

  assert.deepEqual(plan.importable, [{ key: 'CONCURRENCY', value: '4' }]);
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].key, 'ENGINE');
  assert.match(plan.skipped[0].reason, /网页设置里已有值/);
});

test('planEnvMigration：路径类与 token 一律不搬，并说明理由', () => {
  const plan = planEnvMigration({
    dotEnv: {
      DATA_DIR: '/data',
      POW_BIN: 'bin/ds-pow',
      CHROMIUM_EXECUTABLE: '/usr/bin/chromium',
      CZDSAPI_ROOT: '/app',
      DEEPSEEK_USER_TOKEN: 'secret-token',
      DEEPSEEK_USER_TOKENS: 'a,b',
      ENGINE: 'direct',
    },
    schema: SCHEMA,
    settings: {},
  });

  assert.deepEqual(plan.importable, [{ key: 'ENGINE', value: 'direct' }]);
  const skipped = new Map(plan.skipped.map((item) => [item.key, item.reason]));
  for (const key of ['DATA_DIR', 'POW_BIN', 'CHROMIUM_EXECUTABLE', 'CZDSAPI_ROOT']) {
    assert.ok(skipped.has(key), `${key} 必须被跳过`);
    assert.match(skipped.get(key), /路径|启动|位置/, `${key} 的跳过理由要说清为什么`);
  }
  assert.match(skipped.get('DEEPSEEK_USER_TOKEN'), /账号/);
  assert.match(skipped.get('DEEPSEEK_USER_TOKENS'), /账号/);
});

test('planEnvMigration：未知键 / 空值不搬，但不算错误', () => {
  const plan = planEnvMigration({
    dotEnv: { SOMETHING_ELSE: 'x', ENGINE: '', WARMUP: '   ' },
    schema: SCHEMA,
    settings: {},
  });

  assert.deepEqual(plan.importable, [], '空值等于「没设置」，搬过去会变成「恢复默认」');
  assert.equal(plan.skipped.length, 1, '未知键只记一条，空值直接忽略');
  assert.equal(plan.skipped[0].key, 'SOMETHING_ELSE');
});

test('planEnvMigration：坏值不搬，理由里带上原因', () => {
  const plan = planEnvMigration({
    dotEnv: { WARMUP: 'yes-please', CONCURRENCY: 'many', ENGINE: 'quantum', API_KEY: 'a\nb' },
    schema: SCHEMA,
    settings: {},
  });

  assert.deepEqual(plan.importable, []);
  const reasons = Object.fromEntries(plan.skipped.map((item) => [item.key, item.reason]));
  assert.match(reasons.WARMUP, /布尔/);
  assert.match(reasons.CONCURRENCY, /数字/);
  assert.match(reasons.ENGINE, /不在/);
  assert.match(reasons.API_KEY, /换行/);
});

test('planEnvMigration：布尔值归一化成 true / false（.env 里常见 1 / yes）', () => {
  const plan = planEnvMigration({
    dotEnv: { WARMUP: 'YES' },
    schema: SCHEMA,
    settings: {},
  });
  assert.deepEqual(plan.importable, [{ key: 'WARMUP', value: 'true' }]);
});

test('applyEnvMigration：写进 settings.json，且不覆盖已有键', () => {
  const dir = tempDir();
  const file = settingsPath(dir);
  // 先放一条「用户在网页上设过」的值
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ENGINE: 'direct' }), 'utf8');

  const result = applyEnvMigration(file, [
    { key: 'ENGINE', value: 'browser' }, // 已有 → 不覆盖
    { key: 'CONCURRENCY', value: '4' },
  ]);

  assert.deepEqual(result.imported, ['CONCURRENCY']);
  assert.deepEqual(loadSettings(file).values, { ENGINE: 'direct', CONCURRENCY: '4' });
});

test('applyEnvMigration：没有可导入项时不写文件', () => {
  const dir = tempDir();
  const file = settingsPath(dir);
  const result = applyEnvMigration(file, []);
  assert.deepEqual(result.imported, []);
  assert.equal(fs.existsSync(file), false, '空迁移不该创建文件');
});

test('readDotEnv：缺失返回 exists=false，存在则解析键值', () => {
  const dir = tempDir();
  const missing = readDotEnv(path.join(dir, '.env'));
  assert.equal(missing.exists, false);
  assert.deepEqual(missing.values, {});

  const file = path.join(dir, '.env');
  fs.writeFileSync(file, '# 注释\nENGINE=browser\nQUOTED="a b"\nEMPTY=\n', 'utf8');
  const found = readDotEnv(file);
  assert.equal(found.exists, true);
  assert.equal(found.values.ENGINE, 'browser');
  assert.equal(found.values.QUOTED, 'a b', '引号要剥掉');
  assert.equal(found.values.EMPTY, '');
});

test('迁移之后：settings.json 的值压过 .env（这就是「网页是唯一权威」）', () => {
  const dir = tempDir();
  const file = settingsPath(dir);
  applyEnvMigration(file, [{ key: 'ENGINE', value: 'browser' }]);

  const merged = overlaySettings({ ENGINE: 'direct', CONCURRENCY: '1' }, loadSettings(file).values);
  assert.equal(merged.ENGINE, 'browser', '网页设置必须压过 .env / 环境变量');
  assert.equal(merged.CONCURRENCY, '1', '没迁移的键继续走环境变量');
});

test('dotEnvFile 指向项目根目录的 .env', () => {
  assert.equal(dotEnvFile('/app').replace(/\\/g, '/'), '/app/.env');
});

test('后台确实暴露了导入接口，且迁移只增不改', () => {
  const source = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src', 'admin', 'routes.mjs'),
    'utf8',
  );
  assert.match(source, /POST \/admin\/api\/config\/import-env/, '要有导入接口');
  assert.match(source, /applyEnvMigration\(/, '导入必须走 applyEnvMigration（只增不改）');
  assert.match(source, /dotenv: buildDotenvReport/, '配置页要带上 .env 的迁移报告');
});
