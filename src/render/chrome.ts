/**
 * 无头浏览器渲染：HTML → PNG（整页长图）。
 *
 * ## 为什么不能只用 `--screenshot`
 *
 * `chrome --screenshot=out.png` 只截**视口**（`--window-size` 那么大），内容比视口
 * 长就下半截直接没了。更新日志动辄几千字，必须截整页。
 *
 * 整页截图有且只有一条正规路：CDP 的 `Page.captureScreenshot` 加
 * `captureBeyondViewport: true`。所以这里起 Chrome 带 `--remote-debugging-port`，
 * 连上去发命令拿 base64。
 *
 * ## 实测参数（2026-12-12）
 *
 * - Chrome `C:/Program Files/Google/Chrome/Application/chrome.exe` 存在，Edge 也有。
 * - 旧的 `--screenshot` 方式出 1440x840（720x420 @2x），能用但只能截视口。
 * - CDP 方式容器高度由内容决定，几千字的日志能一次出完整长图。
 *
 * ## 四个必须注意的点
 *
 *   1. **必须给 `file:///` URL**，Windows 路径要换成正斜杠；直接传 `E:\...`
 *      会被当成 scheme，表现为「命令回 0 但没生成文件」。
 *   2. `--user-data-dir` 指向项目内固定目录。不指定时 Chrome 会把命令转给用户
 *      正在用的实例然后立刻退出，什么都不出。
 *   3. 同一个 user-data-dir 不能被两个 Chrome 同时用 → 这里用串行队列，
 *      **同一时刻只跑一个渲染**。
 *   4. 端口要探测而不是赌：`--remote-debugging-port=0` 的随机端口要读 stderr，
 *      而把 stderr 接进管道（`| head`）会在管道关闭时把 Chrome 带崩。这里用固定
 *      端口 + 从高位往低试探，避开被占用的。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { log } from '../core/log.ts';

/**
 * 项目根目录（`src/render/` 往上两层）。
 *
 * 不用 `process.cwd()`：框架可能被从任意目录启动（计划任务、快捷方式、别的脚本
 * spawn 进来），cwd 变了 tmp/ 就落到别处，渲染 profile 也会跟着漂。
 */
const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');

/** Chrome / Edge 的常见安装位置，按优先级探测。 */
const BROWSER_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

let cachedBrowser: string | null | undefined;

/** 找到可用的浏览器可执行文件；找不到返回 undefined（结果会被缓存）。 */
export function findBrowser(): string | undefined {
  if (cachedBrowser !== undefined) return cachedBrowser ?? undefined;
  for (const p of BROWSER_CANDIDATES) {
    if (existsSync(p)) {
      cachedBrowser = p;
      log.render.info(`渲染使用 ${p}`);
      return p;
    }
  }
  cachedBrowser = null;
  log.render.error('找不到 Chrome / Edge，无法把页面渲染成图片');
  return undefined;
}

export interface RenderOptions {
  /** 视口宽度，默认 720。**整页截图时高度由内容决定，不用给。** */
  width?: number;
  /** 设备像素比，默认 2（两倍图，QQ 里看更清楚）。 */
  scale?: number;
  /** 单次渲染上限，默认 45s（长图 + 冷启动 profile 会比较慢）。 */
  timeoutMs?: number;
  /** 额外等待页内渲染稳定的毫秒数，默认 600。 */
  settleMs?: number;
}

/**
 * 渲染串行队列。
 *
 * Chrome 的 `--user-data-dir` 独占：两个进程同时用同一个目录时，后起的那个会把
 * 命令交给已有实例然后立刻退出，截图不会生成。串行化最省事。
 */
let queue: Promise<unknown> = Promise.resolve();

/** Windows 绝对路径 → `file:///` URL。 */
function toFileUrl(abs: string): string {
  return pathToFileURL(abs).href;
}

/** 每个异步阶段共享截止信号，连响应正文和稳定等待也包含在预算内。 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => { cleanup(); fail(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => { cleanup(); done(value); }, error => { cleanup(); fail(error); });
    if (signal.aborted) onAbort();
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); };
    const onAbort = () => { cleanup(); fail(signal.reason); };
    const timer = setTimeout(() => { cleanup(); done(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/**
 * 把一段 HTML 渲染成 PNG（整页长图），返回图片字节。
 *
 * 失败返回 `undefined` 并打 error 日志（不抛异常，调用方按「这次没图」处理即可）。
 */
export function renderHtmlToPng(
  html: string,
  outFile: string,
  opts: RenderOptions = {}
): Promise<Buffer | undefined> {
  const task = queue.then(() => doRender(html, outFile, opts));
  // 队列本身不能因为一次失败就断掉，否则一次渲染失败会让后续全部卡住
  queue = task.catch(() => undefined);
  return task;
}

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

/** 试探一个可用端口：从 base 往后找第一个连不上的。 */
async function pickPort(signal: AbortSignal, base = 9333, tries = 30): Promise<number> {
  for (let i = 0; i < tries; i++) {
    const port = base + i;
    try {
      const r = await abortable(fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(300)]),
      }), signal);
      // 有响应说明端口已被别的调试实例占用，换下一个
      if (r.ok) continue;
    } catch {
      signal.throwIfAborted();
      return port; // 连不上 = 空闲
    }
  }
  throw new Error(`从 ${base} 起连续 ${tries} 个端口都被占用`);
}

/** 等调试接口就绪，拿到页面 target 的 ws 地址。 */
async function waitForTarget(port: number, timeoutMs: number, pageUrl: string, signal: AbortSignal): Promise<CdpTarget | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await abortable(fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
      }), signal);
      if (r.ok) {
        const list = (await abortable(r.json(), signal)) as CdpTarget[];
        const page = list.find((t) => t.type === 'page' && t.url === pageUrl && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {
      signal.throwIfAborted();
      /* 还没起好，继续等 */
    }
    await delay(Math.min(120, Math.max(0, deadline - Date.now())), signal);
  }
  return undefined;
}

/** 发一条 CDP 命令并等它的结果。 */
function cdpCall(
  ws: WebSocket,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 20_000,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => { cleanup(); fail(signal?.reason); };
    const timer = setTimeout(() => {
      cleanup(); fail(new Error(`CDP ${method} 超时`));
    }, timeoutMs);

    const onMsg = (ev: MessageEvent) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id !== id) return;
      cleanup();
      if (msg.error) fail(new Error(`CDP ${method} 失败：${msg.error.message ?? '未知'}`));
      else done((msg.result ?? {}) as Record<string, unknown>);
    };

    ws.addEventListener('message', onMsg);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (e) { cleanup(); fail(e); }
  });
}

async function doRender(
  html: string,
  outFile: string,
  opts: RenderOptions
): Promise<Buffer | undefined> {
  const width = opts.width ?? 720;
  const scale = opts.scale ?? 2;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const settleMs = opts.settleMs ?? 600;

  let htmlPath: string | undefined;
  let child: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new Error('渲染总超时')), timeoutMs);
  const onChildError = (error: Error) => controller.abort(error);

  try {
    const exe = findBrowser();
    if (!exe) return undefined;
    const pngPath = resolve(PROJECT_ROOT, outFile);
    const workDir = join(PROJECT_ROOT, 'tmp', 'render');
    mkdirSync(workDir, { recursive: true });
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    htmlPath = join(workDir, `${stamp}.html`);
    writeFileSync(htmlPath, html, 'utf8');
    const pageUrl = toFileUrl(htmlPath);
    const port = await pickPort(signal);
    signal.throwIfAborted();
    const args = [
      '--headless',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      // 固定 profile：不指定时 Chrome 可能把命令转给用户已运行的实例，然后不截图
      `--user-data-dir=${join(workDir, 'profile')}`,
      // 视口高度给个小值：整页截图不受它影响，但太大会让一些布局判断走错
      `--window-size=${width},900`,
      `--force-device-scale-factor=${scale}`,
      `--remote-debugging-port=${port}`,
      pageUrl,
    ];
    child = spawn(exe, args, { windowsHide: true, stdio: 'ignore' });
    child.on('error', onChildError);

    const target = await waitForTarget(port, Math.min(timeoutMs, 25_000), pageUrl, signal);
    if (!target?.webSocketDebuggerUrl) {
      log.render.error('浏览器调试接口没起来，无法整页截图');
      return undefined;
    }

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((done, fail) => {
      const socket = ws!;
      const cleanup = () => {
        clearTimeout(t);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        signal.removeEventListener('abort', onAbort);
      };
      const onOpen = () => { cleanup(); done(); };
      const onError = () => { cleanup(); fail(new Error('连接 CDP 失败')); };
      const onAbort = () => { cleanup(); fail(signal.reason); };
      const t = setTimeout(() => { cleanup(); fail(new Error('连接 CDP 超时')); }, 8000);
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });

    // 页面可能在 target 出现时还没排完版，等一下再截
    await delay(settleMs, signal);

    // captureBeyondViewport 是「整页长图」的关键：不加它只截视口
    const result = await cdpCall(ws, 1, 'Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      fromSurface: true,
    }, timeoutMs, signal);
    signal.throwIfAborted();

    const data = result.data;
    if (typeof data !== 'string' || !data) {
      log.render.error('CDP 返回的截图数据是空的');
      return undefined;
    }

    const buf = Buffer.from(data, 'base64');
    // 输出目录可能是第一次用（tmp/cards 被清过），这里自己建，别指望调用方先 mkdir
    mkdirSync(dirname(pngPath), { recursive: true });
    writeFileSync(pngPath, buf);

    // 从 PNG 头(8字节)+IHDR(4字节长度+4字节类型+宽4+高4) 读尺寸，只为了日志
    let dims = '';
    if (buf.byteLength > 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
      dims = ` ${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
    }
    log.render.info(`渲染完成${dims} ${(buf.byteLength / 1024).toFixed(1)}KB`);
    return buf;
  } catch (e) {
    log.render.error('渲染失败', { error: (e as Error)?.message ?? String(e) });
    return undefined;
  } finally {
    clearTimeout(timer);
    try {
      ws?.close();
    } catch {
      /* 已经关了 */
    }
    try {
      child?.kill();
    } catch {
      /* 已经退出 */
    }
    // 临时 HTML 用完就删；渲染 profile 留着，下次省一次初始化
    try {
      if (htmlPath) rmSync(htmlPath, { force: true });
    } catch {
      /* 删不掉不影响结果 */
    }
  }
}
