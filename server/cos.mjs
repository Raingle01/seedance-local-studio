import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

// 腾讯云对象存储（COS）XML API V5 签名（q-sign-algorithm=sha1）与对象上传/预签名实现。
// 参考：https://cloud.tencent.com/document/product/436/7778

const DEFAULT_REGION = 'ap-beijing';
const DEFAULT_PREFIX = 'seedance-refs';
const DEFAULT_EXPIRES = 86400; // 默认预签名有效期 24 小时
const MAX_EXPIRES = 604800;    // 最长 7 天

export function defaultCosEndpoint(region = DEFAULT_REGION) {
  const normalized = String(region || DEFAULT_REGION).trim() || DEFAULT_REGION;
  return `cos.${normalized}.myqcloud.com`;
}

// 按腾讯云 COS 规范执行 RFC 3986 URL 编码。
export function encodeCosValue(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function encodeCosPath(key) {
  const cleaned = String(key || '').replace(/^\/+/, '');
  if (!cleaned) return '/';
  return `/${cleaned.split('/').map(encodeCosValue).join('/')}`;
}

function sha1Hex(value) {
  return createHash('sha1').update(value).digest('hex');
}

function hmacSha1Hex(key, value) {
  return createHmac('sha1', key).update(value).digest('hex');
}

export function normalizeCosConfig(raw = {}) {
  const secretId = typeof raw.secretId === 'string' ? raw.secretId.trim() : '';
  const secretKey = typeof raw.secretKey === 'string' ? raw.secretKey.trim() : '';
  const securityToken = typeof raw.securityToken === 'string' ? raw.securityToken.trim() : '';
  const bucket = typeof raw.bucket === 'string' ? raw.bucket.trim() : '';
  const region = typeof raw.region === 'string' && raw.region.trim() ? raw.region.trim() : DEFAULT_REGION;
  const endpointInput = typeof raw.endpoint === 'string' && raw.endpoint.trim() ? raw.endpoint.trim() : defaultCosEndpoint(region);
  const prefix = typeof raw.prefix === 'string' ? raw.prefix.trim().replace(/^\/+|\/+$/g, '') : DEFAULT_PREFIX;
  const publicBaseUrl = typeof raw.publicBaseUrl === 'string' ? raw.publicBaseUrl.trim().replace(/\/+$/, '') : '';
  const parsedExpires = Number(raw.urlExpires);
  const urlExpires = Number.isInteger(parsedExpires) && parsedExpires >= 60 && parsedExpires <= MAX_EXPIRES ? parsedExpires : DEFAULT_EXPIRES;
  return { secretId, secretKey, securityToken, bucket, region, endpoint: endpointInput, prefix: prefix || DEFAULT_PREFIX, publicBaseUrl, urlExpires };
}

export function isCosConfigured(config) {
  return Boolean(config?.secretId && config?.secretKey && config?.bucket && config?.region && config?.endpoint);
}

// 生产环境使用虚拟主机风格（<BucketName-APPID>.cos.<Region>.myqcloud.com/<key>）；
// 本地回环地址或纯 IP 测试服务自动回退路径风格（http://127.0.0.1:PORT/<bucket>/<key>）。
export function resolveCosTarget({ endpoint, bucket, key = '' }) {
  const rawEndpoint = String(endpoint || '').trim();
  const hasScheme = /^https?:\/\//i.test(rawEndpoint);
  const parsed = new URL(hasScheme ? rawEndpoint : `https://${rawEndpoint}`);
  const hostname = parsed.hostname;
  const isLocalOrIp = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
  const rawPath = key ? `/${String(key).replace(/^\/+/, '')}` : '/';
  const encodedPath = encodeCosPath(key);
  if (isLocalOrIp) {
    const basePath = parsed.pathname.replace(/\/+$/, '');
    const rawUri = key ? `${basePath}/${bucket}${rawPath}` : `${basePath}/${bucket}`;
    const encodedUri = key ? `${basePath}/${encodeCosValue(bucket)}${encodedPath}` : `${basePath}/${encodeCosValue(bucket)}`;
    return { protocol: parsed.protocol, host: parsed.host, rawUri, encodedUri };
  }
  const host = hostname.startsWith(`${bucket}.`) ? parsed.host : `${bucket}.${parsed.host}`;
  return { protocol: parsed.protocol, host, rawUri: rawPath, encodedUri: encodedPath };
}

// 按腾讯云 COS XML API V5 规范计算签名串（可用于 Authorization 头或 Query 预签名）。
export function signCosAuthorization({
  method,
  endpoint,
  bucket,
  key = '',
  secretId,
  secretKey,
  headers = {},
  expires = 3600,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const { protocol, host, rawUri, encodedUri } = resolveCosTarget({ endpoint, bucket, key });
  const clampedExpires = Math.max(60, Math.min(MAX_EXPIRES, Math.floor(Number(expires) || 3600)));
  // 起始时间前移 60 秒以容忍客户端轻微时钟偏差。
  const startTime = Math.max(0, Math.floor(nowSec) - 60);
  const endTime = Math.floor(nowSec) + clampedExpires;
  const keyTime = `${startTime};${endTime}`;

  const mergedHeaders = { host, ...headers };
  const normalizedEntries = Object.entries(mergedHeaders)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
    .map(([name, value]) => [encodeCosValue(name.toLowerCase()).toLowerCase(), encodeCosValue(String(value).trim())])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const headerList = normalizedEntries.map(([name]) => name).join(';');
  const httpHeaders = normalizedEntries.map(([name, value]) => `${name}=${value}`).join('&');
  const httpString = `${method.toLowerCase()}\n${rawUri}\n\n${httpHeaders}\n`;
  const signKey = hmacSha1Hex(secretKey, keyTime);
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signature = hmacSha1Hex(signKey, stringToSign);
  const authorization = [
    'q-sign-algorithm=sha1',
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList}`,
    'q-url-param-list=',
    `q-signature=${signature}`,
  ].join('&');

  return {
    url: `${protocol}//${host}${encodedUri}`,
    host,
    keyTime,
    httpString,
    stringToSign,
    signature,
    authorization,
  };
}

// 生成腾讯云 COS 预签名 GET 访问链接，私有桶与公有桶均可供火山方舟拉取参考视频。
export function signCosPresignedGetUrl({
  endpoint,
  bucket,
  key,
  secretId,
  secretKey,
  securityToken = '',
  expires = DEFAULT_EXPIRES,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const signed = signCosAuthorization({
    method: 'GET',
    endpoint,
    bucket,
    key,
    secretId,
    secretKey,
    headers: {},
    expires,
    nowSec,
  });
  const tokenQuery = securityToken ? `&x-cos-security-token=${encodeCosValue(securityToken)}` : '';
  return `${signed.url}?${signed.authorization}${tokenQuery}`;
}

export function resolveCosAccessUrl(config, key, nowSec = Math.floor(Date.now() / 1000)) {
  const normalized = normalizeCosConfig(config);
  if (normalized.publicBaseUrl) {
    return `${normalized.publicBaseUrl}${encodeCosPath(key)}`;
  }
  return signCosPresignedGetUrl({
    endpoint: normalized.endpoint,
    bucket: normalized.bucket,
    key,
    secretId: normalized.secretId,
    secretKey: normalized.secretKey,
    securityToken: normalized.securityToken,
    expires: normalized.urlExpires,
    nowSec,
  });
}

function parseCosErrorMessage(status, rawText) {
  const codeMatch = rawText.match(/<Code>([^<]+)<\/Code>/);
  const messageMatch = rawText.match(/<Message>([^<]+)<\/Message>/);
  if (codeMatch || messageMatch) {
    return [codeMatch?.[1], messageMatch?.[1]].filter(Boolean).join(': ');
  }
  return `COS 请求失败（HTTP ${status}）`;
}

// 流式上传本地视频文件到腾讯云 COS，并返回可访问链接。
export async function putFileToCos({ config, key, filePath, contentType, contentLength, signal }) {
  const normalized = normalizeCosConfig(config);
  const headersToSign = { 'content-type': contentType };
  if (normalized.securityToken) headersToSign['x-cos-security-token'] = normalized.securityToken;
  const signed = signCosAuthorization({
    method: 'PUT',
    endpoint: normalized.endpoint,
    bucket: normalized.bucket,
    key,
    secretId: normalized.secretId,
    secretKey: normalized.secretKey,
    headers: headersToSign,
    expires: 3600,
  });
  const requestHeaders = {
    Authorization: signed.authorization,
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
    ...(normalized.securityToken ? { 'x-cos-security-token': normalized.securityToken } : {}),
  };
  const stream = createReadStream(filePath);
  try {
    const response = await fetch(signed.url, {
      method: 'PUT',
      headers: requestHeaders,
      body: Readable.toWeb(stream),
      duplex: 'half',
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const error = new Error(`上传到腾讯云 COS 失败：${parseCosErrorMessage(response.status, detail)}`);
      error.status = response.status === 403 ? 403 : 502;
      error.code = `COS_HTTP_${response.status}`;
      throw error;
    }
    return {
      key,
      etag: response.headers.get('etag') || '',
      url: resolveCosAccessUrl(normalized, key),
    };
  } finally {
    stream.destroy();
  }
}

// 使用 HeadBucket 验证腾讯云 COS SecretId、SecretKey、Region、Endpoint 与 Bucket 是否有效。
export async function testCosConnection({ config, signal }) {
  const normalized = normalizeCosConfig(config);
  const headersToSign = normalized.securityToken ? { 'x-cos-security-token': normalized.securityToken } : {};
  const signed = signCosAuthorization({
    method: 'HEAD',
    endpoint: normalized.endpoint,
    bucket: normalized.bucket,
    key: '',
    secretId: normalized.secretId,
    secretKey: normalized.secretKey,
    headers: headersToSign,
    expires: 600,
  });
  const requestHeaders = {
    Authorization: signed.authorization,
    ...(normalized.securityToken ? { 'x-cos-security-token': normalized.securityToken } : {}),
  };
  const response = await fetch(signed.url, { method: 'HEAD', headers: requestHeaders, signal });
  if (!response.ok) {
    const hint = response.status === 403
      ? '鉴权失败或无权访问该 Bucket，请检查 SecretId / SecretKey 与存储桶权限'
      : response.status === 404
        ? 'Bucket 不存在或所在 Region / Endpoint 不匹配（注意 COS 桶名需含 -APPID 后缀）'
        : `HTTP ${response.status}`;
    const error = new Error(`腾讯云 COS 连接测试失败：${hint}`);
    error.status = response.status === 403 || response.status === 404 ? 400 : 502;
    error.code = `COS_HTTP_${response.status}`;
    throw error;
  }
  return { ok: true, provider: 'cos', bucket: normalized.bucket, region: normalized.region, endpoint: normalized.endpoint };
}
