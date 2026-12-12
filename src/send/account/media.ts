/**
 * media 领域：getRecord, getImage, getCredentials。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  Credentials,
  FetchedMessage,
  MediaFileResult,
  RawMessage
} from './types.ts';

export class MediaApi extends AccountBase {

  /**
   * 取语音文件。
   *
   * **前提：这个语音必须在协议端的缓存里**。传一个从没收到过的 file id 会报
   * `record not found in cache`——这不是 bug，是 OneBot 的设计（它只转码自己
   * 下载过的文件）。所以正确用法是：先从收到的消息里拿 file id，再立刻调这里。
   *
   * 依赖 ffmpeg：协议端要能把 silk 转成请求的格式，没装会失败。
   *
   * @param file     消息段里的 `file` 字段（不是文件名，是协议端的 file id）
   * @param outFormat 目标格式，默认 mp3
   */
  async getRecord(file: string, outFormat = 'mp3'): Promise<MediaFileResult> {
    if (!file) return { ok: false, error: '缺少 file 参数' };
    const r = await this.call<{ file?: string; base64?: string }>(
      'get_record',
      { file, out_format: outFormat },
      30_000
    );
    if (!r.ok || !r.data) return { ok: false, error: r.error };
    return { ok: true, file: r.data.file, base64: r.data.base64 };
  }

  /**
   * 取图片文件。前提同 getRecord：必须在协议端缓存里。
   *
   * 通常不需要它——消息段里的 `url` 一般能直接下载。
   * 只有在 url 失效（过期）时才需要让协议端重新下载一次。
   */


  /**
   * 取图片文件。前提同 getRecord：必须在协议端缓存里。
   *
   * 通常不需要它——消息段里的 `url` 一般能直接下载。
   * 只有在 url 失效（过期）时才需要让协议端重新下载一次。
   */
  async getImage(file: string): Promise<MediaFileResult> {
    if (!file) return { ok: false, error: '缺少 file 参数' };
    const r = await this.call<{ file?: string; base64?: string }>(
      'get_image',
      { file },
      30_000
    );
    if (!r.ok || !r.data) return { ok: false, error: r.error };
    return { ok: true, file: r.data.file, base64: r.data.base64 };
  }

  /**
   * 取协议端持有的登录凭据（cookie + csrf token）。
   *
   * **这是敏感数据**：拿到 cookie 等价于拿到这个 QQ 号的登录态。
   * 只在确实需要直连腾讯接口时用，别写进日志、别落盘、别传给插件之外的第三方。
   *
   * 官方腿（openid 那套）完全不需要它——那是 appid+secret 换 token 的独立体系。
   */


  /**
   * 取协议端持有的登录凭据（cookie + csrf token）。
   *
   * **这是敏感数据**：拿到 cookie 等价于拿到这个 QQ 号的登录态。
   * 只在确实需要直连腾讯接口时用，别写进日志、别落盘、别传给插件之外的第三方。
   *
   * 官方腿（openid 那套）完全不需要它——那是 appid+secret 换 token 的独立体系。
   */
  async getCredentials(domain?: string): Promise<Credentials | undefined> {
    const params: Record<string, unknown> = {};
    if (domain) params.domain = domain;

    const r = await this.call<{
      cookies?: string;
      token?: string;
      csrf_token?: number;
      cookie_domain?: string;
    }>(
      'get_credentials',
      params,
      10_000
    );
    if (!r.ok || !r.data) {
      log.account.warn('取登录凭据失败', { error: r.error });
      return undefined;
    }
    return {
      cookies: r.data.cookies,
      token: r.data.token,
      csrfToken: r.data.csrf_token,
      cookieDomain: r.data.cookie_domain,
    };
  }

}
