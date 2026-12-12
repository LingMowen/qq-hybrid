/**
 * file 领域：getGroupRootFiles, getGroupFilesByFolder, getGroupFileSystemInfo。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  GroupFile,
  GroupFileSystemInfo,
  GroupFilesResult,
  GroupFolder,
  RawGroupFile,
  RawGroupFolder
} from './types.ts';
import {
  normalizeFile,
  normalizeFolder
} from './mappers.ts';

export class FileApi extends AccountBase {

  // ── 群文件 ────────────────────────────────────────────
  //
  // 这两个接口是**慢接口**，慢在协议端要现查 QQ 服务器，不在网络：
  // 空群 90ms，14 个文件 128ms，364 个文件 / 5.1GB 实测 3655ms，
  // 647 个文件 / 6.9GB 实测 6261ms，和文件数、总大小近似线性。
  // 默认 10 秒超时对上一千文件的大群会直接掐断，所以固定给 20 秒。
  //
  // 刻意不做缓存、不做轮询：群文件变动不频繁，但真变动时插件必须看到新结果，
  // 缓存只会让「刚上传的文件查不到」。需要列表就用一次查一次，
  // 慢的代价如实暴露给调用方，由插件自己决定要不要在后台异步做。

  /**
   * 查群文件根目录。
   *
   * 返回结构里 **files 和 folders 是两个独立数组**，不是混在一起再带一个类型标记：
   * `{files: GroupFile[], folders: GroupFolder[]}`。两者字段也不同
   * （folder 有 total_file_count / last_uploader，file 有 file_size / busid），
   * 合并会让一半字段永远是 undefined。空目录回两个空数组，不是 null。
   *
   * 大群耗时见上方注释（最长实测 6261ms），超时给 20 秒。
   */
  async getGroupRootFiles(groupId: string): Promise<GroupFilesResult> {
    const r = await this.call<{ files?: RawGroupFile[]; folders?: RawGroupFolder[] }>(
      'get_group_root_files',
      { group_id: Number(groupId) },
      20_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`取群文件根目录失败（群 ${groupId}）`, { error: r.error });
      return { ok: false, error: r.error ?? '返回数据为空' };
    }
    const files = (Array.isArray(r.data.files) ? r.data.files : []).map(normalizeFile);
    const folders = (Array.isArray(r.data.folders) ? r.data.folders : []).map(normalizeFolder);
    log.account.info(`群 ${groupId} 根目录：${files.length} 个文件 / ${folders.length} 个文件夹`);
    return { ok: true, files, folders };
  }

  /**
   * 查群文件某个文件夹的内容。
   *
   * `folderId` 必须是 getGroupRootFiles（或上一次本方法）返回的 `folderId` 原值，
   * 形如 `/14985086-d7c0-4b96-9c25-d0e77700b0bc`，**开头那个斜杠不能去掉**。
   * 实测传一个不存在的 folderId 不会报错，会回 `ok` + 两个空数组——
   * 所以「空文件夹」和「folderId 传错」在返回结果上无法区分，别拿来当目录是否存在的判断。
   *
   * 返回结构和根目录完全一致：同样是 files / folders 两个独立数组。
   */


  /**
   * 查群文件某个文件夹的内容。
   *
   * `folderId` 必须是 getGroupRootFiles（或上一次本方法）返回的 `folderId` 原值，
   * 形如 `/14985086-d7c0-4b96-9c25-d0e77700b0bc`，**开头那个斜杠不能去掉**。
   * 实测传一个不存在的 folderId 不会报错，会回 `ok` + 两个空数组——
   * 所以「空文件夹」和「folderId 传错」在返回结果上无法区分，别拿来当目录是否存在的判断。
   *
   * 返回结构和根目录完全一致：同样是 files / folders 两个独立数组。
   */
  async getGroupFilesByFolder(groupId: string, folderId: string): Promise<GroupFilesResult> {
    const r = await this.call<{ files?: RawGroupFile[]; folders?: RawGroupFolder[] }>(
      'get_group_files_by_folder',
      { group_id: Number(groupId), folder_id: folderId },
      20_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`取群文件夹失败（群 ${groupId} / 文件夹 ${folderId}）`, { error: r.error });
      return { ok: false, error: r.error ?? '返回数据为空' };
    }
    const files = (Array.isArray(r.data.files) ? r.data.files : []).map(normalizeFile);
    const folders = (Array.isArray(r.data.folders) ? r.data.folders : []).map(normalizeFolder);
    return { ok: true, files, folders };
  }

  /**
   * 按消息 ID 查一条消息。
   *
   * 这是「插件只拿到一个 message_id，却要还原那条消息」的唯一一条路——
   * 实时事件里带的是完整消息体，但从数据库/映射表里翻出来的旧 id 就只剩一个数字。
   *
   * 实测 0–1ms，和上面两个群文件接口不是一个量级，用默认超时足够。
   * `message_id` 传数字或字符串都行（两种都实测通过），内部统一转字符串。
   *
   * 查不到（id 不存在 / 已经过期）时协议端回 `retcode:100 "message not found"`，
   * 这里返回 undefined 并记一条 warn——和 getGroupMemberInfo 的口径一致。
   * 需要区分「查失败」和「不存在」的调用方，看日志里的 error 字段。
   */


  /**
   * 群文件系统容量。
   *
   * 只用 107–139ms，比 getGroupRootFiles（3 秒级）快得多——
   * 想判断「文件多不多」先用它，别直接拉全量列表。实测某群 364 文件 / 5.12GB / 10GB。
   */
  async getGroupFileSystemInfo(groupId: string): Promise<GroupFileSystemInfo | undefined> {
    const r = await this.call<{
      file_count?: number;
      limit_count?: number;
      used_space?: number;
      total_space?: number;
    }>('get_group_file_system_info', { group_id: Number(groupId) }, 15_000);
    if (!r.ok || !r.data) {
      log.account.warn(`取群文件容量失败（群 ${groupId}）`, { error: r.error });
      return undefined;
    }
    return {
      fileCount: r.data.file_count ?? 0,
      limitCount: r.data.limit_count ?? 0,
      usedSpace: r.data.used_space ?? 0,
      totalSpace: r.data.total_space ?? 0,
    };
  }

  /**
   * @全体 剩余次数。
   *
   * 想 @全体前先查这个，否则盲目调用会被平台拒绝（每群每天有硬上限）。
   * 实测返回值：群 20 次 / 自己 10 次。
   */
}
