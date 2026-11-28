import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

// 阿里云对象存储（OSS）Signature Version 4（OSS4-HMAC-SHA256）与对象上传/预签名实现。
// 参考：https://help.aliyun.com/zh/oss/developer-reference/recommend-to-use-signature-version-4

const ALGORITHM = 'OSS4-HMAC-SHA256';
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';
const DEFAULT_REGION = 'cn-hangzhou';
const DEFAULT_PREFIX = 'seedance-refs';
const DEFAULT_EXPIRES = 86400; // 默认预签名有效期 24 小时
const MAX_EXPIRES = 604800;    // OSS V4 预签名最长 7 天

// 兼容用户误填带 oss- 前缀的 Region（例如将 oss-cn-hangzhou 规范化为 cn-hangzhou）。
export function normalizeOssRegion(region = DEFAULT_REGION) {
  const cleaned = String(region || DEFAULT_REGION).trim().replace(/^oss-/i, '');
  return cleaned || DEFAULT_REGION;
}

export function defaultOssEndpoint(region = DEFAULT_REGION) {
  return `oss-${normalizeOssRegion(region)}.aliyuncs.com`;
}

// 按 OSS V4 规范执行 RFC 3986 编码（保留 A-Z a-z 0-9 - _ . ~；路径模式下保留 /）。
export function encodeOssValue(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function encodeOssPath(path) {
  const cleaned = String(path || '').replace(/^\/+/, '');
  if (!cleaned) return '/';
  return `/${cleaned.split('/').map(encodeOssValue).join('/')}`;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hmacSha256(key, value) {
  return createHmac('sha256', key).update(value).digest();
}

function formatOssDate(date = new Date()) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

export function normalizeOssConfig(raw = {}) {
  const accessKeyId = typeof raw.accessKeyId === 'string' ? raw.accessKeyId.trim() : '';
  const accessKeySecret = typeof raw.accessKeySecret === 'string' ? raw.accessKeySecret.trim() : '';
  const securityToken = typeof raw.securityToken === 'string' ? raw.securityToken.trim() : '';
  const bucket = typeof raw.bucket === 'string' ? raw.bucket.trim() : '';
  const region = normalizeOssRegion(typeof raw.region === 'string' && raw.region.trim() ? raw.region : DEFAULT_REGION);
  const endpointInput = typeof raw.endpoint === 'string' && raw.endpoint.trim() ? raw.endpoint.trim() : defaultOssEndpoint(region);
  const prefix = typeof raw.prefix === 'string' ? raw.prefix.trim().replace(/^\/+|\/+$/g, '') : DEFAULT_PREFIX;
  const publicBaseUrl = typeof raw.publicBaseUrl === 'string' ? raw.publicBaseUrl.trim().replace(/\/+$/, '') : '';
  const parsedExpires = Number(raw.urlExpires);
  const urlExpires = Number.isInteger(parsedExpires) && parsedExpires >= 60 && parsedExpires <= MAX_EXPIRES ? parsedExpires : DEFAULT_EXPIRES;
  return { accessKeyId, accessKeySecret, securityToken, bucket, region, endpoint: endpointInput, prefix: prefix || DEFAULT_PREFIX, publicBaseUrl, urlExpires };
}

export function isOssConfigured(config) {
  return Boolean(config?.accessKeyId && config?.accessKeySecret && config?.bucket && config?.region && config?.endpoint);
}

// 生产环境采用虚拟主机风格（<bucket>.oss-<region>.aliyuncs.com/<key>）；
// 本地回环地址或纯 IP 测试服务采用路径风格（http://127.0.0.1:PORT/<bucket>/<key>）。
// 注意：OSS V4 的 CanonicalURI 始终包含桶名前缀（/<bucket>/ 或 /<bucket>/<key>）。
export function resolveOssTarget({ endpoint, bucket, key = '' }) {
  const rawEndpoint = String(endpoint || '').trim();
  const hasScheme = /^https?:\/\//i.test(rawEndpoint);
  const parsed = new URL(hasScheme ? rawEndpoint : `https://${rawEndpoint}`);
  const hostname = parsed.hostname;
  const isLocalOrIp = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
  const cleanKey = String(key || '').replace(/^\/+/, '');
  const canonicalUri = cleanKey
    ? `/${encodeOssValue(bucket)}/${cleanKey.split('/').map(encodeOssValue).join('/')}`
    : `/${encodeOssValue(bucket)}/`;
  if (isLocalOrIp) {
    const basePath = parsed.pathname.replace(/\/+$/, '');
    const requestPath = cleanKey
      ? `${basePath}/${encodeOssValue(bucket)}/${cleanKey.split('/').map(encodeOssValue).join('/')}`
      : `${basePath}/${encodeOssValue(bucket)}/`;
    return { protocol: parsed.protocol, host: parsed.host, requestPath, canonicalUri };
  }
  const host = hostname.startsWith(`${bucket}.`) ? parsed.host : `${bucket}.${parsed.host}`;
  const requestPath = cleanKey ? `/${cleanKey.split('/').map(encodeOssValue).join('/')}` : '/';
  return { protocol: parsed.protocol, host, requestPath, canonicalUri };
}

// 按阿里云 OSS V4 规范派生签名密钥（初始密钥前缀固定为 "aliyun_v4"）。
function deriveOssSigningKey(accessKeySecret, shortDate, region) {
  const kDate = hmacSha256(`aliyun_v4${accessKeySecret}`, shortDate);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 'oss');
  return hmacSha256(kService, 'aliyun_v4_request');
}

function isDefaultSignedHeader(lowerName) {
  return lowerName.startsWith('x-oss-') || lowerName === 'content-type' || lowerName === 'content-md5';
}

// 计算请求头方式的 OSS4-HMAC-SHA256 签名（默认签 content-type 及所有 x-oss-* 头，无额外头）。
export function signOssRequestHeaders({
  method,
  endpoint,
  region,
  bucket,
  key = '',
  accessKeyId,
  accessKeySecret,
  securityToken = '',
  contentType = '',
  date = new Date(),
}) {
  const normalizedRegion = normalizeOssRegion(region);
  const { protocol, host, requestPath, canonicalUri } = resolveOssTarget({ endpoint, bucket, key });
  const xOssDate = formatOssDate(date);
  const shortDate = xOssDate.slice(0, 8);
  const scope = `${shortDate}/${normalizedRegion}/oss/aliyun_v4_request`;

  const headersMap = {
    'x-oss-content-sha256': UNSIGNED_PAYLOAD,
    'x-oss-date': xOssDate,
  };
  if (contentType) headersMap['content-type'] = contentType;
  if (securityToken) headersMap['x-oss-security-token'] = securityToken;

  const canonicalHeaders = Object.entries(headersMap)
    .map(([name, value]) => [name.toLowerCase(), String(value).trim()])
    .filter(([name]) => isDefaultSignedHeader(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}:${value}\n`)
    .join('');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    '',
    canonicalHeaders,
    '',
    UNSIGNED_PAYLOAD,
  ].join('\n');

  const stringToSign = [
    ALGORITHM,
    xOssDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveOssSigningKey(accessKeySecret, shortDate, normalizedRegion);
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const requestHeaders = {
    'x-oss-date': xOssDate,
    'x-oss-content-sha256': UNSIGNED_PAYLOAD,
    Authorization: `${ALGORITHM} Credential=${accessKeyId}/${scope},Signature=${signature}`,
  };
  if (contentType) requestHeaders['Content-Type'] = contentType;
  if (securityToken) requestHeaders['x-oss-security-token'] = securityToken;

  return {
    url: `${protocol}//${host}${requestPath}`,
    headers: requestHeaders,
    canonicalRequest,
    stringToSign,
    signature,
  };
}

// 生成阿里云 OSS V4 Query 预签名 GET 访问链接，兼容私有桶与公有桶。
export function signOssPresignedGetUrl({
  endpoint,
  region,
  bucket,
  key,
  accessKeyId,
  accessKeySecret,
  securityToken = '',
  expires = DEFAULT_EXPIRES,
  date = new Date(),
}) {
  const normalizedRegion = normalizeOssRegion(region);
  const { protocol, host, requestPath, canonicalUri } = resolveOssTarget({ endpoint, bucket, key });
  const xOssDate = formatOssDate(date);
  const shortDate = xOssDate.slice(0, 8);
  const scope = `${shortDate}/${normalizedRegion}/oss/aliyun_v4_request`;
  const clampedExpires = Math.max(60, Math.min(MAX_EXPIRES, Math.floor(Number(expires) || DEFAULT_EXPIRES)));

  const queryParams = {
    'x-oss-credential': `${accessKeyId}/${scope}`,
    'x-oss-date': xOssDate,
    'x-oss-expires': String(clampedExpires),
    'x-oss-signature-version': ALGORITHM,
  };
  if (securityToken) queryParams['x-oss-security-token'] = securityToken;

  const canonicalQuery = Object.entries(queryParams)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeOssValue(k)}=${encodeOssValue(v)}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    '',
    '',
    UNSIGNED_PAYLOAD,
  ].join('\n');

  const stringToSign = [
    ALGORITHM,
    xOssDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveOssSigningKey(accessKeySecret, shortDate, normalizedRegion);
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return `${protocol}//${host}${requestPath}?${canonicalQuery}&x-oss-signature=${signature}`;
}

export function resolveOssAccessUrl(config, key, date = new Date()) {
  const normalized = normalizeOssConfig(config);
  if (normalized.publicBaseUrl) {
    return `${normalized.publicBaseUrl}${encodeOssPath(key)}`;
  }
  return signOssPresignedGetUrl({
    endpoint: normalized.endpoint,
    region: normalized.region,
    bucket: normalized.bucket,
    key,
    accessKeyId: normalized.accessKeyId,
    accessKeySecret: normalized.accessKeySecret,
    securityToken: normalized.securityToken,
    expires: normalized.urlExpires,
    date,
  });
}

function parseOssErrorMessage(status, rawText) {
  const codeMatch = rawText.match(/<Code>([^<]+)<\/Code>/);
  const messageMatch = rawText.match(/<Message>([^<]+)<\/Message>/);
  if (codeMatch || messageMatch) {
    return [codeMatch?.[1], messageMatch?.[1]].filter(Boolean).join(': ');
  }
  return `OSS 请求失败（HTTP ${status}）`;
}

// 流式上传本地视频文件到阿里云 OSS，并返回可访问链接。
export async function putFileToOss({ config, key, filePath, contentType, contentLength, signal }) {
  const normalized = normalizeOssConfig(config);
  const signed = signOssRequestHeaders({
    method: 'PUT',
    endpoint: normalized.endpoint,
    region: normalized.region,
    bucket: normalized.bucket,
    key,
    accessKeyId: normalized.accessKeyId,
    accessKeySecret: normalized.accessKeySecret,
    securityToken: normalized.securityToken,
    contentType,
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
      const error = new Error(`上传到阿里云 OSS 失败：${parseOssErrorMessage(response.status, detail)}`);
      error.status = response.status === 403 ? 403 : 502;
      error.code = `OSS_HTTP_${response.status}`;
      throw error;
    }
    return {
      key,
      etag: response.headers.get('etag') || '',
      url: resolveOssAccessUrl(normalized, key),
    };
  } finally {
    stream.destroy();
  }
}

// 使用 HeadBucket 验证阿里云 OSS AccessKeyId、AccessKeySecret、Region、Endpoint 与 Bucket 是否有效。
export async function testOssConnection({ config, signal }) {
  const normalized = normalizeOssConfig(config);
  const signed = signOssRequestHeaders({
    method: 'HEAD',
    endpoint: normalized.endpoint,
    region: normalized.region,
    bucket: normalized.bucket,
    key: '',
    accessKeyId: normalized.accessKeyId,
    accessKeySecret: normalized.accessKeySecret,
    securityToken: normalized.securityToken,
  });
  const response = await fetch(signed.url, { method: 'HEAD', headers: signed.headers, signal });
  if (!response.ok) {
    const hint = response.status === 403
      ? '鉴权失败或无权访问该 Bucket，请检查 AccessKey ID / Secret 与存储桶权限'
      : response.status === 404
        ? 'Bucket 不存在或所在 Region / Endpoint 不匹配'
        : `HTTP ${response.status}`;
    const error = new Error(`阿里云 OSS 连接测试失败：${hint}`);
    error.status = response.status === 403 || response.status === 404 ? 400 : 502;
    error.code = `OSS_HTTP_${response.status}`;
    throw error;
  }
  return { ok: true, provider: 'oss', bucket: normalized.bucket, region: normalized.region, endpoint: normalized.endpoint };
}
