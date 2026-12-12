/**
 * 官方 access_token 管理。
 *
 * 规则（来自官方文档与实测）：
 * - POST /app/getAppAccessToken，返回 access_token + expires_in(7200)
 * - 有效期内重复请求**不会**换新的
 * - 只在剩 60 秒内再请求才会换新的，老 token 在这 60 秒内仍有效
 *
 * 所以我们自己缓存，快到期时提前换，避免每条请求都去问一次。
 */

import { log } from './log.ts';
import { fetchWithTimeout } from './http.ts';

const ENDPOINT = 'https://api.bot.qq.com/app/getAppAccessToken';

export class TokenManager {
  private readonly appId: string;
  private readonly clientSecret: string;
  private token = '';
  /** 毫秒时间戳，到这个点就该换了。 */
  private expiresAt = 0;
  /** 并发去重：多个调用同时发现过期，只发一次请求。 */
  private inflight: Promise<string> | null = null;

  constructor(appId: string, clientSecret: string) {
    this.appId = appId;
    this.clientSecret = clientSecret;
  }

  /** 拿一个可用的 token，必要时刷新。 */
  async get(): Promise<string> {
    const now = Date.now();
    // 留 90 秒余量，比官方要求的 60 秒更保守
    if (this.token && now < this.expiresAt - 90_000) {
      return this.token;
    }
    if (this.inflight) return this.inflight;

    this.inflight = this.refresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async refresh(): Promise<string> {
    log.official.debug('刷新 access_token');
    const res = await fetchWithTimeout(ENDPOINT, {
      // 换 token 是关键路径，多给一次重试。
      retries: 2,
      timeoutMs: 15_000,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`getAppAccessToken HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    let data: { access_token?: string; expires_in?: number | string; code?: number; message?: string };
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`getAppAccessToken 返回非 JSON: ${text.slice(0, 200)}`);
    }

    if (!data.access_token) {
      throw new Error(`getAppAccessToken 无 token: code=${data.code} msg=${data.message}`);
    }

    this.token = data.access_token;
    // expires_in 是字符串 "7200" 也见过，统一转数字
    const secs = Number(data.expires_in ?? 7200) || 7200;
    this.expiresAt = Date.now() + secs * 1000;

    log.official.info(`access_token 已刷新，${secs}s 后过期`);
    return this.token;
  }

  /** 鉴权头。 */
  async authHeader(): Promise<string> {
    return `QQBot ${await this.get()}`;
  }

  /** 调试用：当前 token 前 8 位。 */
  peek(): string {
    return this.token ? this.token.slice(0, 8) + '…' : '(空)';
  }
}
