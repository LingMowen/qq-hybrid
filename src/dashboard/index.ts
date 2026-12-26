import { open, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve, extname } from 'node:path';

type Dict = Record<string, unknown>;
function object(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
async function json(file: string, missing?: Dict): Promise<Dict | null> {
  try {
    const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    return object(data) ? data : null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? missing ?? null : null;
  }
}

type Channel = 'onebot' | 'official';
type RecordState = {state: 'connected' | 'disconnected' | 'unknown', time: string | null};
type ChannelStat = RecordState & {inbound5: number, inbound60: number, last: string | null};
async function history(file: string, warnings: string[]) {
  const channels: Record<Channel, ChannelStat> = {
    onebot: {state:'unknown', time:null, inbound5:0, inbound60:0, last:null},
    official: {state:'unknown', time:null, inbound5:0, inbound60:0, last:null},
  };
  const events: (RecordState & {channel: Channel, kind: string})[] = [];
  const inbound: {channel: Channel, sec: number}[] = [];
  let firstSec: number | null = null, lastSec: number | null = null;
  let logUpdated: number | null = null;
  try {
    const handle = await open(file, 'r');
    let lines: string[];
    try {
      const stat = await handle.stat();
      const buffer = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
      const start = stat.size - buffer.length;
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, start);
      lines = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/);
      if (start) lines.shift();
      logUpdated = stat.mtimeMs;
    } finally { await handle.close(); }
    for (const line of lines) {
      const match = /^(\d\d:\d\d:\d\d)\.\d{3} (?:INFO|WARN|ERROR|DEBUG) +\[(ob|off|core)\] (.*)$/.exec(line);
      if (!match) continue;
      const [,time,scope,msg] = match;
      const sec = Number(time.slice(0,2)) * 3600 + Number(time.slice(3,5)) * 60 + Number(time.slice(6,8));
      if (firstSec === null) firstSec = sec;
      lastSec = sec;
      if ((scope === 'ob' && /^收到 /.test(msg)) || (scope === 'off' && /全量 收到/.test(msg))) {
        const channel: Channel = scope === 'ob' ? 'onebot' : 'official';
        inbound.push({channel, sec});
        channels[channel].last = time;
      }
      function add(channel: Channel, up: boolean, kind: string) {
        channels[channel] = {...channels[channel], state:up ? 'connected' : 'disconnected', time};
        events.push({channel, kind, ...channels[channel]});
      }
      if (scope === 'core' && msg.startsWith('状态 ')) {
        try {
          const s = JSON.parse(msg.slice(3));
          if (['connected','disconnected'].includes(s.onebot)) add('onebot',s.onebot === 'connected','定时检查');
          if (['ready','not-ready'].includes(s.official)) add('official',s.official === 'ready','定时检查');
        } catch { /* 轮转或写入中的残行 */ }
      } else if (scope === 'ob') {
        if (msg.startsWith('已连接 ')) add('onebot',true,'建立连接');
        else if (/^(连接失败|仍未连上)/.test(msg)) add('onebot',false,'连接失败');
      } else if (scope === 'off') {
        if (/^READY\b/.test(msg)) add('official',true,'网关就绪');
        else if (/^RESUMED\b/.test(msg)) add('official',true,'恢复会话');
        else if (/^(WS 断开|获取网关失败|心跳已 .*无 ACK|OP[79] )/.test(msg)) add('official',false,'网关中断');
      } else if (/^收到 SIG\w+，正在退出/.test(msg)) {
        add('onebot',false,'服务退出'); add('official',false,'服务退出');
      }
    }
  } catch { warnings.push('无法读取通道日志'); }
  if (lastSec !== null) {
    for (const item of inbound) {
      const ago = (lastSec - item.sec + 86400) % 86400;
      if (ago <= 300) channels[item.channel].inbound5 += 1;
      if (ago <= 3600) channels[item.channel].inbound60 += 1;
    }
  }
  const span = firstSec !== null && lastSec !== null
    ? Math.round(((lastSec - firstSec + 86400) % 86400) / 60) : null;
  return {channels, events:events.slice(-24).reverse(), logUpdated, logSpanMinutes: span};
}

/** 仅投影展示字段。独立进程不加载机器人、环境变量文件或插件入口。 */
export async function snapshot(root: string) {
  const warnings: string[] = [];
  const cfg = await json(join(root,'config.json'));
  const plugin = object(cfg?.plugin) ? cfg.plugin : {};
  const disabled = plugin.disabled ?? [];
  const known = cfg && (cfg.plugin === undefined || object(cfg.plugin)) && Array.isArray(disabled)
    && disabled.every(id => typeof id === 'string');
  if (!known) warnings.push('插件启停配置不可用');
  const dir = resolve(root,text(plugin.dir,'plugins'));
  const plugins = [];
  try {
    for (const item of await readdir(dir,{withFileTypes:true})) {
      if (!item.isDirectory() || /^[._]/.test(item.name)) continue;
      const id = item.name;
      const info = await json(join(dir,id,'plugin.json'));
      if (!info) { warnings.push('有插件清单无法读取'); continue; }
      plugins.push({id, name:text(info.displayName,text(info.name,id)), version:text(info.version),
        description:text(info.description).slice(0,500), enabled:known ? !disabled.includes(id) : null});
    }
  } catch { warnings.push('插件目录不可用'); }
  const map = await json(resolve(root, text(object(cfg?.mapping) && cfg.mapping.file,'data/group-links.json')));
  const settings = await json(join(root,'data/version-monitor-settings.json'), {groups:{}});
  const links = object(map?.groups) ? map.groups : null;
  const prefs = object(settings?.groups) ? settings.groups : null;
  if (!links) warnings.push('群映射不可用');
  if (!prefs) warnings.push('群通知设置不可用');
  const ids = new Set([...Object.keys(links ?? {}), ...Object.keys(prefs ?? {})]);
  const groups = [...ids].filter(id => /^\d{1,20}$/.test(id)).sort().map(id => {
    const link = links?.[id];
    const mapped = object(link) && link.group_id === id && !!text(link.group_openid);
    const level = mapped && /^L[123]$/.test(text(link.capability)) ? text(link.capability) : null;
    const g = prefs && (id in prefs ? prefs[id] : {});
    if (!object(g)) return {id,level,mapped,menu:null,mentionAll:null,mode:null};
    return {id,level,mapped,menu:g.menu !== false,mentionAll:g.mentionAll === true,
      mode:g.renderMode === 'image' ? 'image' : 'text'};
  });
  const log = text(object(cfg?.log) && cfg.log.file,'logs/hybrid.log');
  return {plugins,groups,...await history(resolve(root,log),warnings),warnings:[...new Set(warnings)],readAt:Date.now()};
}

const mime: Record<string,string> = {'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript',
  '.png':'image/png','.svg':'image/svg+xml'};
export function dashboardServer(root: string) {
  return createServer(async (req,res) => {
    const fail = (status: number) => {res.writeHead(status).end();};
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)
      || req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') return fail(403);
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405);
    const path = req.url?.split('?')[0] ?? '';
    try {
      if (path === '/api/snapshot') {
        const data = await snapshot(root);
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data));
        return;
      }
      if (path === '/favicon.ico') {res.writeHead(204).end(); return;}
      const file = path === '/' ? '/index.html' : path;
      if (!['/index.html','/app.js','/style.css'].includes(file)
        && !/^\/assets\/(?:[\w-]+\/)*[\w-]+\.(?:js|svg|png)$/.test(file)) return fail(404);
      const body = await readFile(join(root,'web',file));
      res.writeHead(200,{'Content-Type':mime[extname(file)]}).end(body);
    } catch { fail(path === '/api/snapshot' ? 500 : 404); }
  });
}
