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
function loadDotEnv(f: string): void {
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

/** 内置默认值。真实凭据不写在这里，靠 config.json 或环境变量提供。 */
const DEFAULTS: Config = {
  onebot: {
    url: 'ws://127.0.0.1:3001/',
    token: '',
    selfId: '',
    // 默认关：真实 QQ 号发言看起来就是本人在说话，不是机器人。
    // 关掉不影响 @全体、撤回、禁言、踢人、审核、查询。
    allowSend: false,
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
  // 官方那条腿拿不到群内角色（事件里只有 openid，查角色要走 QQ 号通道）。
  // 名单里点过名的人直接当管理员，插件按 `role` 判定即可。
  // 只放「谁是管理员」这一件事，用户 openid ↔ QQ 号的对照表仍然只有
  // data/group-links.json 里的 users 一份，这里不复制。
  admin: {
    qqs: [],
    openids: [],
  },
  fallback: {
    // 默认关：回退是用**用户自己的 QQ 号**顶着发言，群里看到的是本人而不是
    // 机器人。这个行为必须由运维显式打开，不能因为「官方发不出去」就自动发生。
    enabled: false,
    threshold: 1,
  },
  send: {
    /**
     * 每个群每分钟最多发几条**没人触发**的消息（管理员触发的不计入）。
     *
     * 插件定时推送、普通成员发指令得到的回复走这个闸门。0 表示不限。
     */
  groupPerMinute: 10,
    /**
     * 同一段内容在这个秒数内重复出现就不再发（0 表示关闭）。
     *
     * 典型来源：插件重载后把同一条通知又推一遍、用户连点同一个按钮、
     * 定时任务和手动查询撞在一起。判重按「群 + 内容」算，两条通道共用。
     */
    dedupeSeconds: 60,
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

/** 先检查容器，避免合并、环境覆盖及日志初始化直接访问 null。 */
function sectionErrors(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['配置根节点必须是对象'];
  const sections = value as Record<string, unknown>;
  return Object.keys(DEFAULTS).filter(key => {
    const part = sections[key];
    return part !== undefined && (part === null || typeof part !== 'object' || Array.isArray(part));
  }).map(key => `${key} 必须是对象`);
}

/**
 * 读取配置。
 *
 * @param file 配置文件路径，默认 cwd/config.json
 */
export function loadConfig(file = 'config.json', envFile: string | null = path.resolve(ROOT, '.env')): Config {
  if (cached) return cached;
  // 导入模块不改进程环境。独立入口共用项目根目录的 .env，测试可传 null 隔离。
  if (envFile !== null) loadDotEnv(envFile);

  // 必须深拷贝：`{ ...DEFAULTS }` 只复制顶层，`cfg.official` 仍是 DEFAULTS.official
  // 那个对象本身。下面环境变量覆盖直接写 `cfg.official.clientSecret = ...`，
  // 于是会**永久污染模块级 DEFAULTS**——之后 resetConfig() 再读，拿到的就已经是
  // 上次的值，「重置」根本不干净。这个 bug 在同一个进程里换配置时才显形。
  let cfg: Config = structuredClone(DEFAULTS);

  const abs = path.resolve(file);
  if (fs.existsSync(abs)) {
    try {
      const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
      const errors = sectionErrors(raw);
      if (errors.length) throw new Error(errors.join('，'));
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
 * 校验必填项与取值。在启动前调用，避免跑到一半才发现没 token。
 *
 * 为什么要校验数值和结构：`mapping.queueSize: 0`、`pairWindowMs: 0`、
 * `intents: NaN` 这类错误**不会让进程崩**。它会照常启动、照常打日志，
 * 然后配对/订阅永久静默失效——表现是「所有群都发不出去，但没有任何报错」。
 * 这类问题只在启动时拦得住，所以校验必须落到字段级。
 *
 * 可选项（admin/send/fallback）缺省不报错，兼容旧 config.json；
 * 一旦给了就必须是正确形状，否则同样的静默失效会从另一个入口进来。
 *
 * @returns 问题列表（字段级，带人话说明），空数组表示齐全且合法。
 */
function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export function validateConfig(cfg: Config): string[] {
  const bad = sectionErrors(cfg);
  if (bad.length) return bad;

  // ① 必填字符串。顺序保持不变：启动日志和既有测试都按这个顺序看。
  const filled = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  if (!filled(cfg.onebot?.url)) bad.push('onebot.url');
  if (!filled(cfg.onebot?.token)) bad.push('onebot.token');
  if (!filled(cfg.official?.appId)) bad.push('official.appId');
  if (!filled(cfg.official?.clientSecret)) bad.push('official.clientSecret');

  // ② 数值：有限、整数、在合理范围内
  if (!isInt(cfg.official?.intents) || cfg.official.intents < 0) {
    bad.push('official.intents 必须是 >= 0 的整数（位掩码；NaN/小数/负数会让订阅参数非法）');
  }

  const m = cfg.mapping;
  if (m) {
    if (typeof m.file !== 'string' || !m.file.trim()) {
      bad.push('mapping.file 必须是非空字符串');
    }
    if (!isInt(m.pairWindowMs) || m.pairWindowMs < 1 || m.pairWindowMs > 3_600_000) {
      bad.push('mapping.pairWindowMs 必须是 1..3600000 的整数（毫秒）；0 会让候选全部超窗，永远配不上');
    }
    if (!isInt(m.queueSize) || m.queueSize < 1 || m.queueSize > 100_000) {
      bad.push('mapping.queueSize 必须是 1..100000 的整数；0 会让队列恒空，永远配不上');
    }
  }

  // ③ 结构：给了就别给错形状
  if (cfg.admin !== undefined) {
    if (!Array.isArray(cfg.admin.qqs) || cfg.admin.qqs.some((v) => typeof v !== 'string')) {
      bad.push('admin.qqs 必须是字符串数组');
    }
    if (!Array.isArray(cfg.admin.openids) || cfg.admin.openids.some((v) => typeof v !== 'string')) {
      bad.push('admin.openids 必须是字符串数组');
    }
  }
  if (cfg.send !== undefined) {
    if (!isInt(cfg.send.groupPerMinute) || cfg.send.groupPerMinute < 0) {
      bad.push('send.groupPerMinute 必须是 >= 0 的整数（0 表示不限）');
    }
    if (!isInt(cfg.send.dedupeSeconds) || cfg.send.dedupeSeconds < 0) {
      bad.push('send.dedupeSeconds 必须是 >= 0 的整数（0 表示关闭）');
    }
  }
  if (cfg.fallback !== undefined && (!isInt(cfg.fallback.threshold) || cfg.fallback.threshold < 0)) {
    bad.push('fallback.threshold 必须是 >= 0 的整数');
  }
  if (cfg.onebot && cfg.onebot.allowSend !== undefined && typeof cfg.onebot.allowSend !== 'boolean') {
    bad.push('onebot.allowSend 必须是 true / false');
  }
  if (cfg.log && !(LOG_LEVELS as readonly string[]).includes(cfg.log.level)) {
    bad.push(`log.level 只能是 ${LOG_LEVELS.join('/')}，实际 ${String(cfg.log.level)}`);
  }

  return bad;
}

/** 测试用：清空缓存。 */
export function resetConfig(): void {
  cached = null;
}
