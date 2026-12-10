import fs from 'node:fs';
import path from 'node:path';

import { loadSettings, saveSettings } from './settings-store.mjs';
import { parseEnvText } from './util.mjs';

/**
 * `.env` → `data/settings.json` 的一次性迁移。
 *
 * 背景（技术债 T20）：配置的唯一权威应该是**网页设置**。但老部署的配置都写在
 * `.env` 里，于是出现两种很难自证的状态：
 *
 *   1. 网页「设置」页显示的是 settings.json / 生效值，和 `.env` 里写的不一样，
 *      用户分不清「到底哪个在起作用」；
 *   2. 改了 `.env` 却没反应 —— 因为 settings.json 优先级更高，把它盖住了。
 *
 * 所以这里提供一条明确的迁移路径：把 `.env` 里**网页也能改**的键搬进
 * settings.json，之后 `.env` 只承担两件事：
 *
 *   - 首次启动的引导（token / 端口 / 数据目录）；
 *   - 无人值守部署时由编排系统注入（compose / systemd 的 environment 仍然优先于 .env）。
 *
 * 刻意**不迁移**两类键，原因写在 NOT_MIGRATABLE 里。
 */

export function dotEnvFile(rootDir) {
  return path.join(rootDir, '.env');
}

/**
 * 不参与迁移的键。
 *
 * 判断标准不是「能不能改」，而是「**改了会不会把文件本身搞乱**」：
 * 路径类键决定了 settings.json 在哪、PoW 求解器在哪，迁移进 settings.json
 * 之后如果用户改坏，服务连启动都起不来，而那时控制台也打不开 —— 死锁。
 * token 有独立的「账号」页，重复搬一份只会让两处不一致。
 */
const NOT_MIGRATABLE = new Map([
  ['DATA_DIR', '决定 settings.json 自身的位置，迁移后改坏会读不到配置'],
  ['POW_BIN', '路径类：由部署形态决定，改错会导致启动失败'],
  ['CHROMIUM_EXECUTABLE', '路径类：由部署形态决定，改错会导致 browser 引擎起不来'],
  ['CHROMIUM_DEPS_DIR', '路径类：由部署形态决定'],
  ['CZDSAPI_ROOT', '进程启动参数，由启动方式决定'],
  ['DEEPSEEK_USER_TOKEN', '在控制台「账号」页管理，避免两处不一致'],
  ['DEEPSEEK_USER_TOKENS', '在控制台「账号」页管理，避免两处不一致'],
]);

/**
 * 读取 `.env`（不写回、不修改 process.env）。
 *
 * 与 `config.mjs#loadDotEnv` 的区别：那个负责在启动时**注入**环境变量，
 * 这个只负责**读出来看看有什么**，供控制台展示与迁移用。
 *
 * @returns {{ file: string, exists: boolean, values: Record<string,string>, error?: string }}
 */
export function readDotEnv(file) {
  try {
    return { file, exists: true, values: parseEnvText(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    if (err.code === 'ENOENT') return { file, exists: false, values: {} };
    // 权限不足之类：当成「读不到」而不是抛错 —— 这是控制台的一个提示项，
    // 不该因为它把整个「设置」页打成 500。
    return { file, exists: true, values: {}, error: err.message };
  }
}

/**
 * 算出「哪些键可以搬过去、哪些不搬、为什么不搬」。
 *
 * 纯函数，方便单测，也方便启动告警与控制台按钮共用同一份判断。
 *
 * @param {{ dotEnv?: Record<string,string>, schema?: Array<object>, settings?: Record<string,string> }} input
 * @returns {{ importable: Array<{key: string, value: string}>, skipped: Array<{key: string, reason: string}> }}
 */
export function planEnvMigration({ dotEnv = {}, schema = [], settings = {} } = {}) {
  const byKey = new Map(schema.map((item) => [item.key, item]));
  const importable = [];
  const skipped = [];

  for (const [key, rawValue] of Object.entries(dotEnv)) {
    const value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    // 空值 = 没设置。搬一个空串过去等于「恢复默认」，语义上会反过来，所以跳过。
    if (value === '' || value === undefined || value === null) continue;

    if (NOT_MIGRATABLE.has(key)) {
      skipped.push({ key, reason: NOT_MIGRATABLE.get(key) });
      continue;
    }

    const item = byKey.get(key);
    if (!item) {
      // .env 里常有人留 `FOO=bar` 之类的自定义键，不该当成错误
      skipped.push({ key, reason: '不是网页可改的配置项（可能已废弃或拼错），忽略' });
      continue;
    }

    if (Object.hasOwn(settings, key)) {
      skipped.push({ key, reason: '网页设置里已有值（优先级更高），不覆盖' });
      continue;
    }

    const checked = normalizeForSchema(item, value);
    if (!checked.ok) {
      // 值本身不合法：搬过去只会在下次启动时变成一个错误的生效值，
      // 不如留在 .env 里、在页面上明确告诉用户「这项没搬，因为…」
      skipped.push({ key, reason: checked.reason });
      continue;
    }
    importable.push({ key, value: checked.value });
  }

  return { importable, skipped };
}

/**
 * 把可迁移项写进 settings.json（合并，不覆盖已有键）。
 *
 * 与 `admin/routes.mjs#saveConfig` 的差别只有一处：这里**只增不改** ——
 * 迁移是「把 .env 里的值搬过来」，不该顺手把用户在网页上设过的值改掉。
 */
export function applyEnvMigration(file, importable = []) {
  const current = loadSettings(file).values;
  const next = { ...current };
  const imported = [];

  for (const { key, value } of importable) {
    if (Object.hasOwn(next, key)) continue; // 双保险：plan 已经过滤过
    next[key] = value;
    imported.push(key);
  }

  if (imported.length) saveSettings(file, next);
  return { imported, settingsFile: file };
}

/**
 * 按 schema 的 type 校验并归一化一个 `.env` 值。
 *
 * 为什么不复用 `admin/routes.mjs#validateEnvValue`：那边的失败语义是
 * **抛 ApiError**（页面保存时要把错告诉用户），这里的语义是**跳过并给理由**
 * （迁移不能因为 .env 里有一个坏值就整批失败）。两者共用 schema，不共用控制流。
 */
function normalizeForSchema(item, value) {
  const text = String(value).trim();
  if (item.type === 'boolean') {
    const lower = text.toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(lower)) return { ok: true, value: 'true' };
    if (['false', '0', 'no', 'off'].includes(lower)) return { ok: true, value: 'false' };
    return { ok: false, reason: `值 "${text}" 不是布尔（true/false），没有搬` };
  }
  if (item.type === 'number') {
    const n = Number(text);
    if (!Number.isFinite(n)) return { ok: false, reason: `值 "${text}" 不是数字，没有搬` };
    if (item.min !== undefined && n < item.min) return { ok: false, reason: `值 ${n} 小于下限 ${item.min}，没有搬` };
    if (item.max !== undefined && n > item.max) return { ok: false, reason: `值 ${n} 大于上限 ${item.max}，没有搬` };
    return { ok: true, value: String(Math.trunc(n)) };
  }
  if (item.type === 'select') {
    const options = item.options ?? [];
    if (!options.includes(text)) return { ok: false, reason: `值 "${text}" 不在 ${options.join(' / ')} 里，没有搬` };
    return { ok: true, value: text };
  }
  if (/[\r\n]/.test(text)) return { ok: false, reason: '值里有换行，没有搬' };
  return { ok: true, value: text };
}
