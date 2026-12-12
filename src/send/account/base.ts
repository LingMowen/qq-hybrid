/**
 * 账号操作的基础设施：一次 action 调用 + 失败记录。
 *
 * 为什么单独一层：下面 8 个领域类（群、成员、审核、文件、消息、发送、
 * 资料、媒体）每个都要发 action、都要记录失败。这些逻辑只写在这里一份。
 *
 * 各领域类通过 `extends AccountBase` 拿到 `call()`，不重复实现。
 *
 * 注意：本项目的运行方式是 `node --experimental-strip-types`，那是 **strip-only**
 * 模式——只删类型、不做任何代码转换。因此这里**不能**用构造函数参数属性
 * （`constructor(protected readonly x: T)`），它会报
 * `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX: TypeScript parameter property is not supported
 * in strip-only mode`。必须显式声明字段再在构造函数里赋值。
 * 同理，`enum`、`namespace`、装饰器参数元数据在这个模式下也都不可用。
 */

import type { ActionResult, ActionTransport } from './types.ts';

/** 一次失败调用的记录。 */
export interface AccountError {
  /** OneBot action 名，如 `get_group_list`。 */
  action: string;
  /** 中文短名，排查时比 action 名好认。 */
  label: string;
  error: string;
  /** 毫秒时间戳。 */
  at: number;
}

/**
 * 共享的失败记录槽。
 *
 * 8 个领域类必须拿到**同一个** sink 对象，而不是各自继承出一个私有字段。
 * 继承私有字段的写法看起来一样、跑起来也「有值」，但 `clearLastError()`
 * 只能清掉当前领域自己那份：插件先调群接口失败、再清一次、再调资料接口，
 * 查到的会是群那次留下的旧错误——排查时比没有这个字段更误导。
 */
export interface ErrorSink {
  lastError: AccountError | null;
}

/** 新建一个空的失败记录槽。门面构造时建一次，传给全部领域类。 */
export function createErrorSink(): ErrorSink {
  return { lastError: null };
}

/**
 * 所有账号领域类的基类。
 *
 * `transport` 与 `sink` 都由构造注入：transport 是所有领域共用的同一条连接，
 * sink 是上面说的共享失败槽。领域类自己不持有任何可变状态。
 */
export class AccountBase {
  protected readonly transport: ActionTransport;

  protected readonly sink: ErrorSink;

  constructor(transport: ActionTransport, sink: ErrorSink = createErrorSink()) {
    this.transport = transport;
    this.sink = sink;
  }

  /**
   * 最近一次失败的调用；没有失败过则为 null。
   *
   * 这个字段存在的理由：绝大多数方法失败时返回 `undefined` 或 `[]`，
   * 和「真的没有数据」在返回值上完全一致。想区分就得能问一句。
   */
  getLastError(): AccountError | null {
    return this.sink.lastError;
  }

  /** 清掉失败记录。轮询类调用方在每轮开始前清一次，就能判断本轮有没有踩到错。 */
  clearLastError(): void {
    this.sink.lastError = null;
  }

  /**
   * 所有 action 调用的统一入口。
   *
   * 这里**不打日志**：各方法自己的 warn 保留原样，文案更贴合具体场景
   * （有的带 messageId、有的带 userId）。想统一查错，用 `getLastError()`。
   *
   * 成功时不清 sink：调用方可能想「这一批里有几次失败」，逐次清掉就看不到了。
   * 只在真的失败时覆盖成最新那条。
   *
   * @param action  OneBot action 名，如 `get_group_list`
   * @param label   中文短名，只用于 lastError 诊断；省略就用 action 名
   */
  protected async call<T>(
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
    label = action
  ): Promise<ActionResult<T>> {
    const r = await this.transport.callAction<T>(action, params, timeoutMs);
    if (!r.ok) {
      this.sink.lastError = {
        action,
        label,
        error: r.error ?? '未知错误',
        at: Date.now(),
      };
    }
    return r;
  }
}
