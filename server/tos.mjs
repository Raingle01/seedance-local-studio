import { createHmac, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, createReadStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';

// 火山引擎对象存储（TOS）V4 签名、直连上传及 ve CLI 统一登录上传实现。
// 参考：https://docs.volcengine.com/docs/torch-object-storage/overview-1?lang=zh

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ALGORITHM = 'TOS4-HMAC-SHA256';
const DEFAULT_REGION = 'cn-beijing';
const DEFAULT_PREFIX = 'seedance-refs';
const DEFAULT_EXPIRES = 86400; // AK/SK 模式默认预签名有效期 24 小时
const VE_MAX_EXPIRES = 3600;   // ve login 临时会话下预签名默认最长 1 小时，提交任务时会自动刷新
const MAX_EXPIRES = 604800;    // TOS V4 预签名最长 7 天

export function resolveVeBinary(customBin = '') {
  if (customBin) return customBin;
  const sibling = join(dirname(process.execPath), process.platform === 'win32' ? 've.cmd' : 've');
  if (existsSync(sibling)) return sibling;
  return 've';
}

function runVeTosCli(args, { region, endpoint, veProfile = '', signal, timeoutMs = 300000, veBin = '' }) {
  return new Promise((resolve, reject) => {
    const bin = resolveVeBinary(veBin);
    const fullArgs = [
      've-tos-cli',
      ...args,
      '--auth-mode', 'unified',
      '--region', region,
      '--endpoint', endpoint,
      ...(veProfile ? ['-P', veProfile] : []),
      '-o', 'json',
    ];
    const child = execFile(
      bin,
      fullArgs,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        env: {
          ...process.env,
          VE_CALLER_TYPE: 'ai_agent',
          VE_CALLER_NAME: 'antigravity',
          VE_SKILL_NAME: 'volcengine-cli',
          NO_COLOR: '1',
        },
      },
      (error, stdout, stderr) => {
        const raw = `${stdout || ''}`.trim();
        let parsed = null;
        if (raw) {
          const jsonStart = raw.indexOf('{');
          if (jsonStart >= 0) {
            try { parsed = JSON.parse(raw.slice(jsonStart)); } catch { /* 按非 JSON 错误兜底 */ }
          }
        }
        if (!error && parsed?.success) {
          resolve(parsed);
          return;
        }
        const detail = parsed?.error?.message || `${stderr || raw || error?.message || 've-tos-cli 执行失败'}`.trim();
        const expired = /refresh session token|re-authenticate|not logged in|session.*expired|credentials not configured/i.test(detail);
        const message = expired
          ? '火山引擎 CLI 登录态已失效，请在终端执行 ve login 或在对话中让我重新发起控制台登录。'
          : detail.includes('ENOENT')
            ? '未找到 ve CLI，请先安装 @volcengine/cli 并完成登录，或改用 AK/SK 模式。'
            : `火山引擎 CLI (ve-tos-cli) 调用失败：${detail}`;
        const wrapped = new Error(message);
        wrapped.status = expired ? 401 : 502;
        wrapped.code = expired ? 'VeSessionExpired' : (parsed?.error?.code || 'VeTosCliFailed');
        reject(wrapped);
      },
    );
    child.on('error', () => { /* 由 execFile 回调统一处理 */ });
  });
}

export function defaultTosEndpoint(region = DEFAULT_REGION) {
  const normalized = String(region || DEFAULT_REGION).trim() || DEFAULT_REGION;
  return `tos-${normalized}.volces.com`;
}

// 按 RFC 3986 编码单个字符串（TOS V4 签名规范要求对 ! ' ( ) * 也做百分号编码）。
export function encodeRFC3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function encodeObjectPath(key) {
  const cleaned = String(key || '').replace(/^\/+/, '');
  if (!cleaned) return '/';
  return `/${cleaned.split('/').map(encodeRFC3986).join('/')}`;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest();
}

function formatTosDate(date = new Date()) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

// 规范化 TOS 配置并推导默认 Endpoint；支持 aksk 直连和 ve CLI 统一登录两种模式。
export function normalizeTosConfig(raw = {}) {
  const authMode = raw.authMode === 've' ? 've' : 'aksk';
  const veProfile = typeof raw.veProfile === 'string' ? raw.veProfile.trim() : '';
  const accessKeyId = typeof raw.accessKeyId === 'string' ? raw.accessKeyId.trim() : '';
  const secretAccessKey = typeof raw.secretAccessKey === 'string' ? raw.secretAccessKey.trim() : '';
  const securityToken = typeof raw.securityToken === 'string' ? raw.securityToken.trim() : '';
  const bucket = typeof raw.bucket === 'string' ? raw.bucket.trim() : '';
  const region = typeof raw.region === 'string' && raw.region.trim() ? raw.region.trim() : DEFAULT_REGION;
  const endpointInput = typeof raw.endpoint === 'string' && raw.endpoint.trim() ? raw.endpoint.trim() : defaultTosEndpoint(region);
  const prefix = typeof raw.prefix === 'string' ? raw.prefix.trim().replace(/^\/+|\/+$/g, '') : DEFAULT_PREFIX;
  const publicBaseUrl = typeof raw.publicBaseUrl === 'string' ? raw.publicBaseUrl.trim().replace(/\/+$/, '') : '';
  const parsedExpires = Number(raw.urlExpires);
  const urlExpires = Number.isInteger(parsedExpires) && parsedExpires >= 60 && parsedExpires <= MAX_EXPIRES ? parsedExpires : DEFAULT_EXPIRES;
  return { authMode, veProfile, accessKeyId, secretAccessKey, securityToken, bucket, region, endpoint: endpointInput, prefix: prefix || DEFAULT_PREFIX, publicBaseUrl, urlExpires };
}

export function isTosConfigured(config) {
  if (!config?.bucket || !config?.region || !config?.endpoint) return false;
  if (config.authMode === 've') return true;
  return Boolean(config.accessKeyId && config.secretAccessKey);
}

// 根据 Endpoint 与 Bucket 计算目标请求的协议、Host 和规范路径。
// 生产环境标准 TOS 域名采用虚拟主机风格（<bucket>.<endpoint>/<key>）；
// 本地回环地址或纯 IP 接入点采用路径风格（<endpoint>/<bucket>/<key>），便于本地模拟测试。
export function resolveTosTarget({ endpoint, bucket, key = '' }) {
  const rawEndpoint = String(endpoint || '').trim();
  const hasScheme = /^https?:\/\//i.test(rawEndpoint);
  const parsed = new URL(hasScheme ? rawEndpoint : `https://${rawEndpoint}`);
  const hostname = parsed.hostname;
  const isLocalOrIp = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
  const encodedKey = key ? encodeObjectPath(key) : '/';
  if (isLocalOrIp) {
    const basePath = parsed.pathname.replace(/\/+$/, '');
    const bucketSegment = encodeRFC3986(bucket);
    const canonicalUri = key ? `${basePath}/${bucketSegment}${encodedKey}` : `${basePath}/${bucketSegment}`;
    return { protocol: parsed.protocol, host: parsed.host, canonicalUri };
  }
  const host = hostname.startsWith(`${bucket}.`) ? parsed.host : `${bucket}.${parsed.host}`;
  return { protocol: parsed.protocol, host, canonicalUri: encodedKey };
}

// 按火山引擎 TOS V4 规范派生签名密钥（注意：TOS 直接使用原始 SecretAccessKey，不加 AWS4 前缀）。
function deriveSigningKey(secretAccessKey, shortDate, region) {
  const kDate = hmac(secretAccessKey, shortDate);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 'tos');
  return hmac(kService, 'request');
}

function buildCanonicalHeaders(headers) {
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), String(value).trim().replace(/\s+/g, ' ')])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = entries.map(([name, value]) => `${name}:${value}\n`).join('');
  const signedHeaders = entries.map(([name]) => name).join(';');
  return { canonicalHeaders, signedHeaders };
}

// 计算请求头方式的 TOS4-HMAC-SHA256 签名。
export function signTosRequestHeaders({
  method,
  endpoint,
  region,
  bucket,
  key = '',
  accessKeyId,
  secretAccessKey,
  securityToken = '',
  contentType = '',
  payloadSha256 = EMPTY_SHA256,
  date = new Date(),
}) {
  const { protocol, host, canonicalUri } = resolveTosTarget({ endpoint, bucket, key });
  const xTosDate = formatTosDate(date);
  const shortDate = xTosDate.slice(0, 8);
  const credentialScope = `${shortDate}/${region}/tos/request`;

  const headersToSign = {
    host,
    'x-tos-content-sha256': payloadSha256,
    'x-tos-date': xTosDate,
  };
  if (contentType) headersToSign['content-type'] = contentType;
  if (securityToken) headersToSign['x-tos-security-token'] = securityToken;

  const { canonicalHeaders, signedHeaders } = buildCanonicalHeaders(headersToSign);
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join('\n');

  const stringToSign = [
    ALGORITHM,
    xTosDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(secretAccessKey, shortDate, region);
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const requestHeaders = {
    'X-Tos-Date': xTosDate,
    'X-Tos-Content-Sha256': payloadSha256,
    Authorization: `${ALGORITHM} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (contentType) requestHeaders['Content-Type'] = contentType;
  if (securityToken) requestHeaders['X-Tos-Security-Token'] = securityToken;

  return {
    url: `${protocol}//${host}${canonicalUri}`,
    headers: requestHeaders,
    canonicalRequest,
    stringToSign,
    signature,
  };
}

// 生成 TOS V4 Query 预签名 GET 访问链接，私有桶与公有桶均可供火山方舟拉取参考视频。
export function signTosPresignedGetUrl({
  endpoint,
  region,
  bucket,
  key,
  accessKeyId,
  secretAccessKey,
  securityToken = '',
  expires = DEFAULT_EXPIRES,
  date = new Date(),
}) {
  const { protocol, host, canonicalUri } = resolveTosTarget({ endpoint, bucket, key });
  const xTosDate = formatTosDate(date);
  const shortDate = xTosDate.slice(0, 8);
  const credentialScope = `${shortDate}/${region}/tos/request`;
  const clampedExpires = Math.max(60, Math.min(MAX_EXPIRES, Math.floor(Number(expires) || DEFAULT_EXPIRES)));

  const queryParams = {
    'X-Tos-Algorithm': ALGORITHM,
    'X-Tos-Credential': `${accessKeyId}/${credentialScope}`,
    'X-Tos-Date': xTosDate,
    'X-Tos-Expires': String(clampedExpires),
    'X-Tos-SignedHeaders': 'host',
  };
  if (securityToken) queryParams['X-Tos-Security-Token'] = securityToken;

  const canonicalQuery = Object.entries(queryParams)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeRFC3986(k)}=${encodeRFC3986(v)}`)
    .join('&');

  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    ALGORITHM,
    xTosDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(secretAccessKey, shortDate, region);
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return `${protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Tos-Signature=${signature}`;
}

// 解析最终返回给前端与方舟的视频访问链接：若配置了自定义公网域名则直拼，否则生成预签名链接。
export function resolveTosAccessUrl(config, key, date = new Date()) {
  const normalized = normalizeTosConfig(config);
  if (normalized.publicBaseUrl) {
    return `${normalized.publicBaseUrl}${encodeObjectPath(key)}`;
  }
  return signTosPresignedGetUrl({
    endpoint: normalized.endpoint,
    region: normalized.region,
    bucket: normalized.bucket,
    key,
    accessKeyId: normalized.accessKeyId,
    secretAccessKey: normalized.secretAccessKey,
    securityToken: normalized.securityToken,
    expires: normalized.urlExpires,
    date,
  });
}

// 异步解析最终访问链接：支持 aksk 同步签名和 ve 统一登录实时预签名。
export async function resolveTosAccessUrlAsync(config, key, { signal, veBin = '' } = {}) {
  const normalized = normalizeTosConfig(config);
  if (normalized.publicBaseUrl) {
    return `${normalized.publicBaseUrl}${encodeObjectPath(key)}`;
  }
  if (normalized.authMode === 've') {
    const expires = Math.max(60, Math.min(VE_MAX_EXPIRES, normalized.urlExpires));
    const result = await runVeTosCli(
      ['presign', `tos://${normalized.bucket}/${key.replace(/^\/+/, '')}`, '--method', 'GET', '--expires', String(expires)],
      { region: normalized.region, endpoint: normalized.endpoint, veProfile: normalized.veProfile, signal, timeoutMs: 30000, veBin },
    );
    const url = result?.data?.url;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('ve-tos-cli 未返回有效的预签名访问链接。');
    }
    return url;
  }
  return resolveTosAccessUrl(normalized, key);
}

function parseTosErrorMessage(status, rawText) {
  const codeMatch = rawText.match(/<Code>([^<]+)<\/Code>/);
  const messageMatch = rawText.match(/<Message>([^<]+)<\/Message>/);
  if (codeMatch || messageMatch) {
    return [codeMatch?.[1], messageMatch?.[1]].filter(Boolean).join(': ');
  }
  try {
    const parsed = JSON.parse(rawText);
    if (parsed?.Code || parsed?.Message) return [parsed.Code, parsed.Message].filter(Boolean).join(': ');
  } catch { /* 非 JSON 响应继续使用状态码提示 */ }
  return `TOS 请求失败（HTTP ${status}）`;
}

// 上传本地视频文件到火山引擎 TOS，并返回可访问链接。
export async function putFileToTos({ config, key, filePath, contentType, contentLength, sha256, signal, veBin = '' }) {
  const normalized = normalizeTosConfig(config);
  if (normalized.authMode === 've') {
    const cleanKey = key.replace(/^\/+/, '');
    const cpResult = await runVeTosCli(
      ['cp', filePath, `tos://${normalized.bucket}/${cleanKey}`, '--content-type', contentType],
      { region: normalized.region, endpoint: normalized.endpoint, veProfile: normalized.veProfile, signal, timeoutMs: 300000, veBin },
    );
    const url = await resolveTosAccessUrlAsync(normalized, cleanKey, { signal, veBin });
    return {
      key: cleanKey,
      etag: cpResult?.data?.etag || '',
      url,
    };
  }
  const signed = signTosRequestHeaders({
    method: 'PUT',
    endpoint: normalized.endpoint,
    region: normalized.region,
    bucket: normalized.bucket,
    key,
    accessKeyId: normalized.accessKeyId,
    secretAccessKey: normalized.secretAccessKey,
    securityToken: normalized.securityToken,
    contentType,
    payloadSha256: sha256 || 'UNSIGNED-PAYLOAD',
  });
  const stream = createReadStream(filePath);
  try {
    const response = await fetch(signed.url, {
      method: 'PUT',
      headers: { ...signed.headers, 'Content-Length': String(contentLength) },
      body: Readable.toWeb(stream),
      duplex: 'half',
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const error = new Error(`上传到火山引擎 TOS 失败：${parseTosErrorMessage(response.status, detail)}`);
      error.status = response.status === 403 ? 403 : 502;
      error.code = `TOS_HTTP_${response.status}`;
      throw error;
    }
    return {
      key,
      etag: response.headers.get('etag') || '',
      url: resolveTosAccessUrl(normalized, key),
    };
  } finally {
    stream.destroy();
  }
}

// 验证 TOS 配置与 Bucket 连通性（支持 ve 统一登录和 AK/SK 两种方式）。
export async function testTosConnection({ config, signal, veBin = '' }) {
  const normalized = normalizeTosConfig(config);
  if (normalized.authMode === 've') {
    await runVeTosCli(
      ['stat', `tos://${normalized.bucket}`],
      { region: normalized.region, endpoint: normalized.endpoint, veProfile: normalized.veProfile, signal, timeoutMs: 20000, veBin },
    );
    return { ok: true, authMode: 've', bucket: normalized.bucket, region: normalized.region, endpoint: normalized.endpoint };
  }
  const signed = signTosRequestHeaders({
    method: 'HEAD',
    endpoint: normalized.endpoint,
    region: normalized.region,
    bucket: normalized.bucket,
    key: '',
    accessKeyId: normalized.accessKeyId,
    secretAccessKey: normalized.secretAccessKey,
    securityToken: normalized.securityToken,
    payloadSha256: EMPTY_SHA256,
  });
  const response = await fetch(signed.url, { method: 'HEAD', headers: signed.headers, signal });
  if (!response.ok) {
    const hint = response.status === 403
      ? '鉴权失败或无权访问该 Bucket，请检查 Access Key / Secret Key 与权限'
      : response.status === 404
        ? 'Bucket 不存在或所在 Region / Endpoint 不匹配'
        : `HTTP ${response.status}`;
    const error = new Error(`TOS 连接测试失败：${hint}`);
    error.status = response.status === 403 || response.status === 404 ? 400 : 502;
    error.code = `TOS_HTTP_${response.status}`;
    throw error;
  }
  return { ok: true, authMode: 'aksk', bucket: normalized.bucket, region: normalized.region, endpoint: normalized.endpoint };
}
