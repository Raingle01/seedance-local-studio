import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createApp } from './app.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  const env = await readFile(resolve(root, '.env'), 'utf8');
  for (const line of env.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    process.env[match[1]] = value;
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是有效端口号。');
const app = await createApp({
  dataDir: resolve(root, '.data'),
  apiKey: process.env.ARK_API_KEY || '',
  model: process.env.ARK_MODEL,
  modelProfile: process.env.ARK_MODEL_PROFILE,
  storageProvider: process.env.STORAGE_PROVIDER || '',
  tos: {
    authMode: process.env.TOS_AUTH_MODE || '',
    veProfile: process.env.TOS_VE_PROFILE || '',
    accessKeyId: process.env.TOS_ACCESS_KEY || '',
    secretAccessKey: process.env.TOS_SECRET_KEY || '',
    securityToken: process.env.TOS_SECURITY_TOKEN || '',
    bucket: process.env.TOS_BUCKET || '',
    region: process.env.TOS_REGION || '',
    endpoint: process.env.TOS_ENDPOINT || '',
    prefix: process.env.TOS_PREFIX || '',
    publicBaseUrl: process.env.TOS_PUBLIC_BASE_URL || '',
    urlExpires: process.env.TOS_URL_EXPIRES,
  },
  cos: {
    secretId: process.env.COS_SECRET_ID || '',
    secretKey: process.env.COS_SECRET_KEY || '',
    securityToken: process.env.COS_SECURITY_TOKEN || '',
    bucket: process.env.COS_BUCKET || '',
    region: process.env.COS_REGION || '',
    endpoint: process.env.COS_ENDPOINT || '',
    prefix: process.env.COS_PREFIX || '',
    publicBaseUrl: process.env.COS_PUBLIC_BASE_URL || '',
    urlExpires: process.env.COS_URL_EXPIRES,
  },
  oss: {
    accessKeyId: process.env.OSS_ACCESS_KEY_ID || '',
    accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET || '',
    securityToken: process.env.OSS_SECURITY_TOKEN || '',
    bucket: process.env.OSS_BUCKET || '',
    region: process.env.OSS_REGION || '',
    endpoint: process.env.OSS_ENDPOINT || '',
    prefix: process.env.OSS_PREFIX || '',
    publicBaseUrl: process.env.OSS_PUBLIC_BASE_URL || '',
    urlExpires: process.env.OSS_URL_EXPIRES,
  },
});
app.server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。请关闭已运行的实例，或设置 PORT。` : error.message);
  process.exit(1);
});
app.server.listen(port, '127.0.0.1', () => {
  const url = `http://localhost:${port}`;
  console.log(`\n  即刻 · Seedance Studio\n  ${url}\n  按 Ctrl+C 停止服务\n`);
  if (process.argv.includes('--open')) {
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    spawn(command, args, { stdio: 'ignore' }).on('error', () => {});
  }
});
let closing = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (closing) return;
  closing = true;
  await app.close();
  process.exit(0);
});
