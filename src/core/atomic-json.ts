import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function modeOf(file: string): number {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch {
    return 0o666 & ~process.umask();
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = path.join(path.dirname(file), `.qqh-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    // 替换会换掉整个文件，权限要跟着原文件走：config.json 可能含密钥，不能变得更宽。
    if (process.platform !== 'win32') fs.chmodSync(tmp, modeOf(file));
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 保留原始写入错误。 */ }
    throw error;
  }
}
