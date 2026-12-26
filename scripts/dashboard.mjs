import { dashboardServer } from '../src/dashboard/index.ts';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2] ?? 3216);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口范围为 1–65535');
const server = dashboardServer(fileURLToPath(new URL('../', import.meta.url)));
server.listen(port, '127.0.0.1', () => console.log(`QQ Hybrid 本机只读面板  http://127.0.0.1:${port}/`));
