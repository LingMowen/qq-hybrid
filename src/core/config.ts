/**
 * 配置加载。
 *
 * 优先级：环境变量 > config.json > 内置默认值。
 * 不读命令行参数——配置是长期稳定的东西，不该每次启动都传。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../types/index.ts';

/**
 * 默认订阅的事件。
 *
 * - `1<<24` GROUP_MEMBER_EVENT —— 群成员进出 + **用户申请入群**。
 *   不加这一位，`GROUP_JOIN_REQUEST` 永远收不到，而且表现是「完全没有日志」，
 *   极难排查。代价是每条成员变动都会推过来。
 * - `1<<25` GROUP_AND_C2C_EVENT —— 群/单聊消息。
 * - `1<<26` INTERACTION —— 按钮、快捷菜单等互动。
 *
 * 群管理相关事件（含入群申请）**还要求机器人是群管理员**，只订阅 intent 不够。
 */
const DEFAULT_INTENTS = (1 << 24) | (1 << 25) | (1 << 26);

/**
 * 仓库根目录（src/core/ 往上两层）。
 *
 * 必须用 fileURLToPath 而不是 URL.pathname：项目在中文目录下，
 * pathname 会保留 %E7%BC%96 这种转义，拼出来的路径找不到 .env。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * 极简 .env 读取，避免再引一个依赖。
 *
 * 放在这里而不是 main.ts：任何入口（主程序、诊断脚本、测试）都要能拿到凭据，
 * 否则单独跑一个脚本就会报 appid invalid。
 * 已经存在的环境变量不覆盖——命令行临时传值优先。
 */
function loadDotEnv(): void {
  const f = path.resolve(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

loadDotEnv();

/** 内置默认值。真实凭据不写在这里，靠 config.json 或环境变量提供。 */
const DEFAULTS: Config = {
  onebot: {
    url: 'ws://127.0.0.1:3001/',
    token: '',
    selfId: '',
  },
  official: {
    appId: '',
    clientSecret: '',
    intents: DEFAULT_INTENTS,
    sandbox: false,
  },
  mapping: {
    file: 'data/group-links.json',
    pairWindowMs: 5000,
    queueSize: 200,
  },
  plugin: {
    dir: 'plugins',
    config: {},
  },
  fallback: {
    // 默认开：官方额度耗尽时消息发不出去比「换个号发」更糟
    enabled: true,
    threshold: 1,
  },
  log: {
    level: 'info',
  },
};

/** 深度合并：只覆盖 b 里显式给出的键。 */
function merge<T>(a: T, b: unknown): T {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return a;
  const out = { ...a } as Record<string, unknown>;
  for (const [k, v] of Object.entries(b as Record<string, unknown>)) {
    if (v === undefined) continue;
    const cur = out[k];
    out[k] =
      cur && typeof cur === 'object' && !Array.isArray(cur) && v && typeof v === 'object' && !Array.isArray(v)
        ? merge(cur, v)
        : v;
  }
  return out as T;
}

let cached: Config | null = null;

/**
 * 读取配置。
 *
 * @param file 配置文件路径，默认 cwd/config.json
 */
export function loadConfig(file = 'config.json'): Config {
  if (cached) return cached;

  // 必须深拷贝：`{ ...DEFAULTS }` 只复制顶层，`cfg.official` 仍是 DEFAULTS.official
  // 那个对象本身。下面环境变量覆盖直接写 `cfg.official.clientSecret = ...`，
  // 于是会**永久污染模块级 DEFAULTS**——之后 resetConfig() 再读，拿到的就已经是
  // 上次的值，「重置」根本不干净。这个 bug 在同一个进程里换配置时才显形。
  let cfg: Config = structuredClone(DEFAULTS);

  const abs = path.resolve(file);
  if (fs.existsSync(abs)) {
    try {
      const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
      cfg = merge(cfg, raw);
    } catch (e) {
      throw new Error(`配置文件解析失败 ${abs}: ${(e as Error).message}`);
    }
  }

  // 环境变量覆盖，便于临时换 token 而不改文件
  const env = process.env;
  if (env.QQH_ONEBOT_URL) cfg.onebot.url = env.QQH_ONEBOT_URL;
  if (env.QQH_ONEBOT_TOKEN) cfg.onebot.token = env.QQH_ONEBOT_TOKEN;
  if (env.QQH_ONEBOT_SELF_ID) cfg.onebot.selfId = env.QQH_ONEBOT_SELF_ID;
  if (env.QQH_OFFICIAL_APP_ID) cfg.official.appId = env.QQH_OFFICIAL_APP_ID;
  if (env.QQH_OFFICIAL_SECRET) cfg.official.clientSecret = env.QQH_OFFICIAL_SECRET;
  if (env.QQH_OFFICIAL_INTENTS) cfg.official.intents = Number(env.QQH_OFFICIAL_INTENTS);
  if (env.QQH_LOG_LEVEL) cfg.log.level = env.QQH_LOG_LEVEL as Config['log']['level'];

  cached = cfg;
  return cfg;
}

/**
 * 校验必填项。在启动前调用，避免跑到一半才发现没 token。
 *
 * @returns 缺失的字段名列表，空数组表示齐全。
 */
export function validateConfig(cfg: Config): string[] {
  const missing: string[] = [];
  if (!cfg.onebot.url) missing.push('onebot.url');
  if (!cfg.onebot.token) missing.push('onebot.token');
  if (!cfg.official.appId) missing.push('official.appId');
  if (!cfg.official.clientSecret) missing.push('official.clientSecret');
  return missing;
}

/** 测试用：清空缓存。 */
export function resetConfig(): void {
  cached = null;
}
