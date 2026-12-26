import type { MappingStore } from './mapping.ts';
import type { ActionResult, ActionTransport } from '../send/account/types.ts';

export const GROUP_INACTIVE = '官方机器人不在该群或尚未确认在群，本群业务已暂停';

/** 成员关系按 openid 独立记录；旧映射与连接在线都不能证明机器人仍在群。 */
export class GroupAccess {
  private readonly mapping: MappingStore;
  private readonly probe: (openid: string) => Promise<boolean | undefined>;
  private readonly states = new Map<string, { present: boolean; expires: number }>();
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly requests = new Map<string, string>();

  rememberRequest(flag: string, groupId: string): void {
    if (this.requests.size >= 2000) this.requests.delete(this.requests.keys().next().value!);
    this.requests.set(flag, groupId);
  }

  requestGroup(flag: string): string | undefined { return this.requests.get(flag); }

  private readonly versions = new Map<string, number>();

  constructor(mapping: MappingStore, probe: (openid: string) => Promise<boolean | undefined>) {
    this.mapping = mapping;
    this.probe = probe;
  }

  private openid(key: string): string | undefined {
    return this.mapping.byGroupId(key)?.group_openid ??
      (this.mapping.byOpenid(key) ? key : /^[0-9a-f]{32}$/i.test(key) ? key : undefined);
  }

  observe(openid: string, present: boolean): void {
    if (!openid) return;
    this.versions.set(openid, (this.versions.get(openid) ?? 0) + 1);
    this.states.set(openid, { present, expires: Date.now() + (present ? 60_000 : 30_000) });
  }

  async allows(key: string): Promise<boolean> {
    const openid = this.openid(String(key));
    if (!openid) return false;
    const state = this.states.get(openid);
    if (state && state.expires > Date.now()) return state.present;
    const existing = this.pending.get(openid);
    if (existing) return existing;
    const version = this.versions.get(openid) ?? 0;
    const task = (async () => {
      let queried: boolean | undefined;
      try { queried = await this.probe(openid); } catch { /* 查询故障不等于退群 */ }
      // 查询期间若收到退群/入群事件，以事件为准，旧响应不能翻转成员关系。
      if ((this.versions.get(openid) ?? 0) === version) {
        const present = queried ?? state?.present ?? false;
        this.states.set(openid, {
          present,
          expires: Date.now() + (queried === undefined ? 10_000 : present ? 60_000 : 30_000),
        });
      }
      return this.states.get(openid)?.present === true;
    })();
    this.pending.set(openid, task);
    try { return await task; } finally { this.pending.delete(openid); }
  }
}

/** 在账号动作协议出口检查群；只拿 flag/message_id 的动作也必须追溯目标群。 */
export function guardGroupActions(transport: ActionTransport, access: GroupAccess): ActionTransport {
  const remember = (row: Record<string, unknown>) => {
    if (row.flag && row.group_id !== undefined) {
      access.rememberRequest(String(row.flag), String(row.group_id));
    }
  };
  return {
    async callAction<T>(action: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<ActionResult<T>> {
      let group = params.group_id === undefined ? undefined : String(params.group_id);
      if (action === 'set_group_add_request') {
        group = access.requestGroup(String(params.flag));
        if (!group) return { ok: false, error: GROUP_INACTIVE };
      }
      if (action === 'delete_msg' || action === 'set_essence_msg' || action === 'delete_essence_msg' || action === 'get_msg') {
        const msg = await transport.callAction<Record<string, unknown>>('get_msg', { message_id: params.message_id }, timeoutMs);
        if (!msg.ok || !msg.data) return { ok: false, error: msg.error ?? '无法确认消息所在群' };
        if (msg.data.group_id !== undefined) group = String(msg.data.group_id);
        if (!group && msg.data.message_type !== 'private') {
          return { ok: false, error: '无法确认消息所在群' };
        }
        if (group && !(await access.allows(group))) return { ok: false, error: GROUP_INACTIVE };
        if (action === 'get_msg') return msg as ActionResult<T>;
      }
      if (group && !(await access.allows(group))) return { ok: false, error: GROUP_INACTIVE };
      const result = await transport.callAction<T>(action, params, timeoutMs);
      if (!result.ok) return result;
      if (action === 'get_group_list' || action === 'get_group_system_msg') {
        if (Array.isArray(result.data)) {
          const filtered = [];
          for (const item of result.data) {
            if (!item || typeof item !== 'object') continue;
            const row = item as Record<string, unknown>;
            remember(row);
            if (row.group_id !== undefined && await access.allows(String(row.group_id))) filtered.push(item);
          }
          return { ...result, data: filtered as T };
        }
      }
      return result;
    },
  };
}
