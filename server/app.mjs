import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, stat, unlink, rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { imageSize } from 'image-size';
import { MODELS, ALL_MODELS, IMAGE_MODELS, AUDIO_MODELS, MODEL_3D_MODELS, HITEM3D_FILEFORMAT_CODES, IMAGE_SIZES, DEFAULT_MODEL, DEFAULT_AUDIO_MODEL, DUBBING_LANGUAGES, getModel } from '../public/models.js';
import { defaultTosEndpoint, isTosConfigured, normalizeTosConfig, putFileToTos, resolveTosAccessUrlAsync, testTosConnection } from './tos.mjs';
import { defaultCosEndpoint, isCosConfigured, normalizeCosConfig, putFileToCos, resolveCosAccessUrl, testCosConnection } from './cos.mjs';
import { defaultOssEndpoint, isOssConfigured, normalizeOssConfig, normalizeOssRegion, putFileToOss, resolveOssAccessUrl, testOssConnection } from './oss.mjs';
import { createEditorService } from './editor.mjs';
import { extractZipBuffer, isGlbBuffer, isZipBuffer, pickPrimary3dModel } from './zip.mjs';

export const MODEL = DEFAULT_MODEL;
const API_BASE = 'https://ark.cn-beijing.volces.com/api/v3';
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const MB = 1024 * 1024;
const ACTIVE = new Set(['submitting', 'queued', 'running']);
const REMOTE_STATES = new Set(['queued', 'running', 'succeeded', 'failed', 'expired', 'cancelled']);
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const AUDIO_UPLOAD_TYPES = { 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3' };
const AUDIO_OUTPUT_FORMATS = new Set(['wav', 'mp3', 'pcm', 'ogg_opus']);
const AUDIO_OUTPUT_EXT = { wav: 'wav', mp3: 'mp3', pcm: 'pcm', ogg_opus: 'ogg' };
const AUDIO_SAMPLE_RATES = new Set([8000, 16000, 24000, 32000, 44100, 48000]);
const AUDIO_TASK_TYPES = new Set(['generate', 'separate', 'dubbing']);
const DIALOGUE_ENHANCEMENTS = new Set(['off', 'low', 'medium', 'high']);
const DUBBING_LANGUAGE_CODES = new Set(DUBBING_LANGUAGES.map(item => item.code));
const OMNI_TASK_TYPES = new Set(['reference', 'edit', 'extend', 'auto']);
const MODEL_3D_SUBDIVISIONS = new Set(['low', 'medium', 'high']);
const HYPER3D_MATERIALS = new Set(['PBR', 'Shaded', 'All', 'None']);
const HYPER3D_MESH_MODES = new Set(['Quad', 'Raw']);
const HITEM3D_RESOLUTIONS = new Set(['1536', '1536pro']);
const MODEL_3D_EXTENSIONS = new Set(['glb', 'gltf', 'obj', 'stl', 'fbx', 'usd', 'usdz']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.tga': 'image/x-tga',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.pcm': 'application/octet-stream',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.srt': 'text/plain; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.zip': 'application/zip',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.stl': 'model/stl',
  '.fbx': 'application/octet-stream',
  '.usd': 'application/octet-stream',
  '.usdz': 'model/vnd.usdz+zip',
  '.bin': 'application/octet-stream',
};

class AppError extends Error {
  constructor(status, message, code = '') { super(message); this.status = status; this.code = code; }
}
// 提取可读错误码，避免把 DOMException 的数字 code（如 TimeoutError 的 23）直接暴露给前端。
function errorCodeFor(error, fallback) {
  if (typeof error?.code === 'string' && error.code.trim()) return error.code.trim();
  if (typeof error?.name === 'string' && error.name && error.name !== 'Error') return error.name;
  return fallback;
}
function assert(condition, message, status = 400) { if (!condition) throw new AppError(status, message); }
async function loadJSON(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error(`无法读取 ${path}，请先检查或备份该文件。`, { cause: error }); }
}
async function atomicJSON(path, value) {
  await writeFile(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}
async function body(req, limit) {
  assert(!req.headers['content-length'] || Number(req.headers['content-length']) <= limit, '文件或请求体过大。', 413);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, '文件或请求体过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function jsonBody(req) {
  assert(req.headers['content-type']?.split(';')[0] === 'application/json', '请使用 JSON 请求。', 415);
  let value;
  try { value = JSON.parse((await body(req, MB)).toString()); }
  catch (error) { if (error instanceof AppError) throw error; throw new AppError(400, 'JSON 格式不正确。'); }
  assert(value && typeof value === 'object' && !Array.isArray(value), '请求格式不正确。');
  return value;
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function detectedImage(bytes) {
  if (bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length > 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length > 10 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  return null;
}
// 校验 MP4 / MOV 容器头部（ISO BMFF / QuickTime 常见顶层 box 标识）。
function detectedVideo(bytes) {
  if (bytes.length < 12) return false;
  const boxType = bytes.toString('ascii', 4, 8);
  return ['ftyp', 'moov', 'wide', 'mdat', 'free', 'skip', 'pnot'].includes(boxType);
}
// 校验 WAV / MP3 音频文件头魔数。
function detectedAudio(bytes) {
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (bytes.length >= 3 && bytes.toString('ascii', 0, 3) === 'ID3') return 'audio/mpeg';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return null;
}
function isValidVoiceUri(uri) {
  return typeof uri === 'string' && /^(speaker|file):\/\/[a-zA-Z0-9._-]{1,160}$/.test(uri);
}
// 检查历史视频的方舟临时链接是否仍在有效期内且可访问（距过期保留至少 30 分钟安全余量）。
function parseSignedUrlExpiryMs(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const params = parsed.searchParams;
    const tosDate = params.get('X-Tos-Date') || params.get('X-Amz-Date') || params.get('x-oss-date');
    const tosExpires = params.get('X-Tos-Expires') || params.get('X-Amz-Expires') || params.get('x-oss-expires');
    if (tosDate && tosExpires) {
      const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(tosDate);
      const seconds = Number(tosExpires);
      if (m && Number.isFinite(seconds) && seconds > 0) {
        const startMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
        return startMs + seconds * 1000;
      }
    }
    const unixExpires = params.get('Expires') || params.get('expires') || params.get('x-expires');
    if (unixExpires && /^\d{9,13}$/.test(unixExpires)) {
      const num = Number(unixExpires);
      return unixExpires.length > 10 ? num : num * 1000;
    }
    const cosSignTime = params.get('q-sign-time');
    if (cosSignTime) {
      const parts = cosSignTime.split(';');
      const endSec = Number(parts[1]);
      if (Number.isFinite(endSec) && endSec > 0) return endSec * 1000;
    }
  } catch { /* 非法 URL 按过期处理 */ }
  return null;
}
function isAllowedRemoteProtocol(rawUrl, apiBase) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || (apiBase !== API_BASE && parsed.protocol === 'http:');
  } catch {
    return false;
  }
}
function parseOptionalNumber(raw, min, max) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) return undefined;
  return value;
}
function validateTosInput(input, fallback = {}) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'TOS 配置格式不正确。');
  const next = { ...fallback };
  if (input.authMode !== undefined) {
    assert(['aksk', 've'].includes(input.authMode), 'TOS 鉴权模式仅支持 ve（火山引擎 CLI 登录）或 aksk。');
    next.authMode = input.authMode;
  }
  if (input.veProfile !== undefined) {
    assert(typeof input.veProfile === 'string' && input.veProfile.length <= 64, 've Profile 名称过长。');
    const profile = input.veProfile.trim();
    assert(!profile || /^[a-zA-Z0-9._-]+$/.test(profile), 've Profile 名称格式不正确。');
    if (profile) next.veProfile = profile;
    else delete next.veProfile;
  }
  for (const field of ['accessKeyId', 'secretAccessKey', 'securityToken']) {
    if (input[field] !== undefined) {
      assert(typeof input[field] === 'string' && input[field].length <= 4096, `TOS ${field} 格式不正确。`);
      const value = input[field].trim();
      if (value) {
        assert(!/\s/.test(value), `TOS ${field} 不能包含空白字符。`);
        next[field] = value;
      } else if (field === 'securityToken') {
        delete next[field];
      }
    }
  }
  if (input.bucket !== undefined) {
    assert(typeof input.bucket === 'string', 'TOS Bucket 必须是字符串。');
    const bucket = input.bucket.trim();
    assert(!bucket || /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), 'TOS Bucket 名称需为 3–63 位小写字母、数字或短横线。');
    next.bucket = bucket;
  }
  if (input.region !== undefined) {
    assert(typeof input.region === 'string', 'TOS Region 必须是字符串。');
    const region = input.region.trim();
    assert(!region || /^[a-z0-9-]{2,40}$/.test(region), 'TOS Region 格式不正确（例如 cn-beijing）。');
    next.region = region || 'cn-beijing';
  }
  if (input.endpoint !== undefined) {
    assert(typeof input.endpoint === 'string', 'TOS Endpoint 必须是字符串。');
    const endpoint = input.endpoint.trim();
    if (endpoint) {
      let parsed;
      try { parsed = new URL(/^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`); }
      catch { throw new AppError(400, 'TOS Endpoint 格式不正确。'); }
      assert(['https:', 'http:'].includes(parsed.protocol) && Boolean(parsed.hostname), 'TOS Endpoint 格式不正确。');
      next.endpoint = endpoint;
    } else {
      next.endpoint = defaultTosEndpoint(next.region || 'cn-beijing');
    }
  }
  if (input.prefix !== undefined) {
    assert(typeof input.prefix === 'string' && input.prefix.length <= 200, 'TOS 路径前缀长度不能超过 200 个字符。');
    const prefix = input.prefix.trim().replace(/^\/+|\/+$/g, '');
    assert(!prefix || !prefix.includes('..'), 'TOS 路径前缀不能包含 .. 。');
    next.prefix = prefix || 'seedance-refs';
  }
  if (input.publicBaseUrl !== undefined) {
    assert(typeof input.publicBaseUrl === 'string' && input.publicBaseUrl.length <= 500, '自定义访问域名格式不正确。');
    const publicBaseUrl = input.publicBaseUrl.trim().replace(/\/+$/, '');
    if (publicBaseUrl) {
      let parsed;
      try { parsed = new URL(publicBaseUrl); }
      catch { throw new AppError(400, '自定义访问域名需填写完整的 https:// 地址。'); }
      assert(['https:', 'http:'].includes(parsed.protocol), '自定义访问域名需使用 http:// 或 https:// 协议。');
    }
    next.publicBaseUrl = publicBaseUrl;
  }
  if (input.urlExpires !== undefined && input.urlExpires !== '') {
    const expires = Number(input.urlExpires);
    assert(Number.isInteger(expires) && expires >= 60 && expires <= 604800, '预签名链接有效期应为 60–604800 秒（最长 7 天）。');
    next.urlExpires = expires;
  }
  return next;
}
function validateCosInput(input, fallback = {}) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '腾讯云 COS 配置格式不正确。');
  const next = { ...fallback };
  for (const field of ['secretId', 'secretKey', 'securityToken']) {
    if (input[field] !== undefined) {
      assert(typeof input[field] === 'string' && input[field].length <= 4096, `COS ${field} 格式不正确。`);
      const value = input[field].trim();
      if (value) {
        assert(!/\s/.test(value), `COS ${field} 不能包含空白字符。`);
        next[field] = value;
      } else if (field === 'securityToken') {
        delete next[field];
      }
    }
  }
  if (input.bucket !== undefined) {
    assert(typeof input.bucket === 'string', 'COS Bucket 必须是字符串。');
    const bucket = input.bucket.trim();
    assert(!bucket || /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), 'COS Bucket 名称需为 3–63 位小写字母、数字或短横线（通常包含 -APPID 后缀）。');
    next.bucket = bucket;
  }
  if (input.region !== undefined) {
    assert(typeof input.region === 'string', 'COS Region 必须是字符串。');
    const region = input.region.trim();
    assert(!region || /^[a-z0-9-]{2,40}$/.test(region), 'COS Region 格式不正确（例如 ap-beijing）。');
    next.region = region || 'ap-beijing';
  }
  if (input.endpoint !== undefined) {
    assert(typeof input.endpoint === 'string', 'COS Endpoint 必须是字符串。');
    const endpoint = input.endpoint.trim();
    if (endpoint) {
      let parsed;
      try { parsed = new URL(/^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`); }
      catch { throw new AppError(400, 'COS Endpoint 格式不正确。'); }
      assert(['https:', 'http:'].includes(parsed.protocol) && Boolean(parsed.hostname), 'COS Endpoint 格式不正确。');
      next.endpoint = endpoint;
    } else {
      next.endpoint = defaultCosEndpoint(next.region || 'ap-beijing');
    }
  }
  if (input.prefix !== undefined) {
    assert(typeof input.prefix === 'string' && input.prefix.length <= 200, 'COS 路径前缀长度不能超过 200 个字符。');
    const prefix = input.prefix.trim().replace(/^\/+|\/+$/g, '');
    assert(!prefix || !prefix.includes('..'), 'COS 路径前缀不能包含 .. 。');
    next.prefix = prefix || 'seedance-refs';
  }
  if (input.publicBaseUrl !== undefined) {
    assert(typeof input.publicBaseUrl === 'string' && input.publicBaseUrl.length <= 500, '自定义访问域名格式不正确。');
    const publicBaseUrl = input.publicBaseUrl.trim().replace(/\/+$/, '');
    if (publicBaseUrl) {
      let parsed;
      try { parsed = new URL(publicBaseUrl); }
      catch { throw new AppError(400, '自定义访问域名需填写完整的 https:// 地址。'); }
      assert(['https:', 'http:'].includes(parsed.protocol), '自定义访问域名需使用 http:// 或 https:// 协议。');
    }
    next.publicBaseUrl = publicBaseUrl;
  }
  if (input.urlExpires !== undefined && input.urlExpires !== '') {
    const expires = Number(input.urlExpires);
    assert(Number.isInteger(expires) && expires >= 60 && expires <= 604800, '预签名链接有效期应为 60–604800 秒（最长 7 天）。');
    next.urlExpires = expires;
  }
  return next;
}
function validateOssInput(input, fallback = {}) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '阿里云 OSS 配置格式不正确。');
  const next = { ...fallback };
  for (const field of ['accessKeyId', 'accessKeySecret', 'securityToken']) {
    if (input[field] !== undefined) {
      assert(typeof input[field] === 'string' && input[field].length <= 4096, `OSS ${field} 格式不正确。`);
      const value = input[field].trim();
      if (value) {
        assert(!/\s/.test(value), `OSS ${field} 不能包含空白字符。`);
        next[field] = value;
      } else if (field === 'securityToken') {
        delete next[field];
      }
    }
  }
  if (input.bucket !== undefined) {
    assert(typeof input.bucket === 'string', 'OSS Bucket 必须是字符串。');
    const bucket = input.bucket.trim();
    assert(!bucket || /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), 'OSS Bucket 名称需为 3–63 位小写字母、数字或短横线。');
    next.bucket = bucket;
  }
  if (input.region !== undefined) {
    assert(typeof input.region === 'string', 'OSS Region 必须是字符串。');
    const rawRegion = input.region.trim();
    const region = rawRegion ? normalizeOssRegion(rawRegion) : '';
    assert(!region || /^[a-z0-9-]{2,40}$/.test(region), 'OSS Region 格式不正确（例如 cn-hangzhou）。');
    next.region = region || 'cn-hangzhou';
  }
  if (input.endpoint !== undefined) {
    assert(typeof input.endpoint === 'string', 'OSS Endpoint 必须是字符串。');
    const endpoint = input.endpoint.trim();
    if (endpoint) {
      let parsed;
      try { parsed = new URL(/^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`); }
      catch { throw new AppError(400, 'OSS Endpoint 格式不正确。'); }
      assert(['https:', 'http:'].includes(parsed.protocol) && Boolean(parsed.hostname), 'OSS Endpoint 格式不正确。');
      next.endpoint = endpoint;
    } else {
      next.endpoint = defaultOssEndpoint(next.region || 'cn-hangzhou');
    }
  }
  if (input.prefix !== undefined) {
    assert(typeof input.prefix === 'string' && input.prefix.length <= 200, 'OSS 路径前缀长度不能超过 200 个字符。');
    const prefix = input.prefix.trim().replace(/^\/+|\/+$/g, '');
    assert(!prefix || !prefix.includes('..'), 'OSS 路径前缀不能包含 .. 。');
    next.prefix = prefix || 'seedance-refs';
  }
  if (input.publicBaseUrl !== undefined) {
    assert(typeof input.publicBaseUrl === 'string' && input.publicBaseUrl.length <= 500, '自定义访问域名格式不正确。');
    const publicBaseUrl = input.publicBaseUrl.trim().replace(/\/+$/, '');
    if (publicBaseUrl) {
      let parsed;
      try { parsed = new URL(publicBaseUrl); }
      catch { throw new AppError(400, '自定义访问域名需填写完整的 https:// 地址。'); }
      assert(['https:', 'http:'].includes(parsed.protocol), '自定义访问域名需使用 http:// 或 https:// 协议。');
    }
    next.publicBaseUrl = publicBaseUrl;
  }
  if (input.urlExpires !== undefined && input.urlExpires !== '') {
    const expires = Number(input.urlExpires);
    assert(Number.isInteger(expires) && expires >= 60 && expires <= 604800, '预签名链接有效期应为 60–604800 秒（最长 7 天）。');
    next.urlExpires = expires;
  }
  return next;
}
function dimensions(bytes) {
  try { const { width, height } = imageSize(bytes); assert(width > 0 && height > 0, '图片尺寸无效。'); return { width, height }; }
  catch { throw new AppError(400, '无法读取图片尺寸，请选择有效图片。'); }
}
function validateAssetDimensions(assets, image = false) {
  for (const { width: w, height: h } of assets) {
    if (!w || !h) continue; // Older uploaded assets predate dimension metadata.
    assert(image ? Math.min(w, h) > 14 && w * h <= 36000000 && w / h >= 1 / 16 && w / h <= 16 : Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && w / h >= .4 && w / h <= 2.5,
      image ? '生图参考图片宽高需大于 14px、总像素不超过 3600 万、宽高比为 1:16–16:1。' : '视频参考图片宽高需为 300–6000px、宽高比为 0.4–2.5。');
  }
}

export function validateImageGeneration(input, uploads, spec = IMAGE_MODELS[0]) {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  assert(prompt.length > 0 && prompt.length <= 10000, '图片生成需要提示词，请输入 1–10,000 个字符。');
  const ids = input.assetIds ?? [];
  assert(Array.isArray(ids) && ids.length <= spec.maxReferences && ids.every(id => typeof id === 'string'), `${spec.name} 最多支持 ${spec.maxReferences} 张参考图片。`);
  const assets = ids.map(id => uploads.find(item => item.id === id));
  assert(assets.every(Boolean), '部分参考图片不存在，请重新上传。');
  assert(assets.every(item => !item.kind || item.kind === 'image'), '图片生成仅支持参考图片，请先移除视频、音频或音色素材。');
  validateAssetDimensions(assets, true);
  const p = input.parameters ?? {};
  assert(p && typeof p === 'object' && !Array.isArray(p), '生成参数格式不正确。');
  const resolution = p.resolution ?? '2K', ratio = p.ratio ?? 'auto';
  assert(spec.resolutions.includes(resolution), 'Seedream 5.5 支持 1K、1.5K、2K 分辨率。');
  assert(ratio === 'auto' || Object.hasOwn(IMAGE_SIZES[resolution], ratio), '不支持的图片比例。');
  const output_format = p.output_format ?? 'png', background = p.background ?? 'auto';
  assert(['png', 'jpeg'].includes(output_format), '图片格式应为 PNG 或 JPEG。');
  assert(['auto', 'transparent', 'opaque'].includes(background), '不支持的图片背景类型。');
  assert(!(output_format === 'jpeg' && background === 'transparent'), '透明背景需要使用 PNG 格式。');
  assert(p.watermark === undefined || typeof p.watermark === 'boolean', 'watermark 必须是布尔值。');
  assert(assets.reduce((n, a) => n + Math.ceil(a.size / 3) * 4, 0) + Buffer.byteLength(prompt) + 10000 < 64 * MB, '参考图片合计过大，请压缩图片；本地请求上限为 64MB。');
  return { prompt, assets, parameters: { resolution, ratio, output_format, background, watermark: p.watermark ?? false } };
}

// Model-specific constraints come from one table shared with the UI.
export function validateGeneration(input, uploads, spec = MODELS[0], { storageConfigured = false } = {}) {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  assert(prompt.length <= 10000, '提示词过长，请控制在 10,000 字以内。');
  const ids = input.assetIds ?? [];
  const maxImages = Math.max(spec.maxReferences, spec.frameImages);
  const maxVideos = spec.maxVideoReferences ?? 0;
  const maxAudios = spec.maxAudioReferences ?? 0;
  assert(Array.isArray(ids) && ids.length <= maxImages + maxVideos + maxAudios && ids.every(id => typeof id === 'string'), `${spec.name} 最多支持 ${maxImages + maxVideos + maxAudios} 个参考素材。`);
  const assets = ids.map(id => uploads.find(item => item.id === id));
  assert(assets.every(Boolean), '部分参考素材不存在，请重新上传。');
  assert(assets.every(item => !item.kind || item.kind === 'image' || item.kind === 'video' || item.kind === 'audio'), '视频生成仅支持参考图片、参考视频和参考音频，请先移除音色素材。');
  const imageAssets = assets.filter(asset => !asset.kind || asset.kind === 'image');
  const videoAssets = assets.filter(asset => asset.kind === 'video');
  const audioAssets = assets.filter(asset => asset.kind === 'audio');
  validateAssetDimensions(imageAssets);
  assert(prompt || assets.length, '请输入提示词或添加参考素材。');
  const p = input.parameters ?? {};
  assert(p && typeof p === 'object' && !Array.isArray(p), '生成参数格式不正确。');
  const mode = p.mode ?? 'reference';
  assert(['reference', 'frames'].includes(mode), '请选择有效的生成模式。');
  if (mode === 'frames') {
    assert(videoAssets.length === 0, '首尾帧模式不支持参考视频，请切换到多模态参考模式。');
    assert(audioAssets.length === 0, '首尾帧模式不支持参考音频，请切换到多模态参考模式。');
    assert(imageAssets.length >= 1 && imageAssets.length <= spec.frameImages, `此模型的首帧模式需要 1–${spec.frameImages} 张图片。`);
  } else {
    assert(imageAssets.length <= spec.maxReferences, spec.maxReferences ? `${spec.name} 最多支持 ${spec.maxReferences} 张参考图。` : '该模型不支持多图参考，请使用首帧或首尾帧模式。');
    if (videoAssets.length > 0) {
      assert(maxVideos > 0, `${spec.name} 不支持参考视频。`);
      assert(videoAssets.length <= maxVideos, `${spec.name} 最多支持 ${maxVideos} 个参考视频。`);
    }
    if (audioAssets.length > 0) {
      assert(maxAudios > 0, `${spec.name} 不支持参考音频。`);
      assert(audioAssets.length <= maxAudios, `${spec.name} 最多支持 ${maxAudios} 段参考音频。`);
      assert(spec.audioOnlyReference || imageAssets.length > 0 || videoAssets.length > 0, `${spec.name} 不支持单独输入参考音频，请至少添加 1 张参考图片或 1 段参考视频。`);
    }
  }
  const requestedOmni = p.omniTaskType ?? 'reference';
  assert(OMNI_TASK_TYPES.has(requestedOmni), '不支持的参考任务类型。');
  const omniTaskType = spec.omniType && mode === 'reference' && videoAssets.length > 0 ? requestedOmni : undefined;
  if (videoAssets.length > 0) {
    const minDur = omniTaskType === 'edit' ? 4 : (spec.minVideoDuration || 2);
    const maxDur = spec.maxVideoDuration || 30;
    const maxTotalDur = spec.maxTotalVideoDuration || maxDur;
    const maxVideoBytes = (spec.maxVideoSizeMB || 200) * MB;
    let totalDuration = 0;
    for (const asset of videoAssets) {
      assert(typeof asset.remoteUrl === 'string' && /^https?:\/\//i.test(asset.remoteUrl), '参考视频缺少有效的对象存储访问链接，请重新上传。');
      assert(asset.size <= maxVideoBytes, `${spec.name} 单个参考视频不能超过 ${spec.maxVideoSizeMB || 200}MB。`);
      if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
        assert(asset.duration >= minDur && asset.duration <= maxDur, `${spec.name}${omniTaskType === 'edit' ? '视频编辑' : '参考视频'}单段时长需为 ${minDur}–${maxDur} 秒。`);
        totalDuration += asset.duration;
      }
    }
    assert(totalDuration <= maxTotalDur + 0.2, `${spec.name} 参考视频总时长不能超过 ${maxTotalDur} 秒。`);
  }
  if (audioAssets.length > 0) {
    const minAudioDur = spec.minAudioDuration || 2;
    const maxAudioDur = spec.maxAudioDuration || 30;
    const maxTotalAudioDur = spec.maxTotalAudioDuration || maxAudioDur;
    const maxAudioBytes = (spec.maxAudioSizeMB || 15) * MB;
    let totalAudioDuration = 0;
    for (const asset of audioAssets) {
      assert(asset.size <= maxAudioBytes, `${spec.name} 单段参考音频不能超过 ${spec.maxAudioSizeMB || 15}MB。`);
      if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
        assert(asset.duration >= minAudioDur && asset.duration <= maxAudioDur, `${spec.name} 参考音频单段时长需为 ${minAudioDur}–${maxAudioDur} 秒。`);
        totalAudioDuration += asset.duration;
      }
    }
    assert(totalAudioDuration <= maxTotalAudioDur + 0.2, `${spec.name} 参考音频总时长不能超过 ${maxTotalAudioDur} 秒。`);
  }
  const forceAdaptive = (mode === 'frames' && spec.forceAdaptiveFrames) || omniTaskType === 'edit' || omniTaskType === 'extend';
  const ratio = forceAdaptive ? 'adaptive' : (p.ratio ?? '16:9');
  assert(['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'].includes(ratio), '不支持的画面比例。');
  assert(spec.autoDuration || assets.length || ratio !== 'adaptive', 'Seedance 1.0 文生视频不支持自动比例，请选择具体比例。');
  const resolution = p.resolution ?? '720p';
  assert(spec.resolutions.includes(resolution), `${spec.name} 仅支持 ${spec.resolutions.join('、')}。`);
  const duration = omniTaskType === 'edit' ? -1 : (p.duration ?? 5);
  assert(Number.isInteger(duration) && ((spec.autoDuration && duration === -1) || (duration >= spec.minDuration && duration <= spec.maxDuration)), `${spec.name} 视频时长应为 ${spec.minDuration}–${spec.maxDuration} 秒${spec.autoDuration ? '，或选择自动' : ''}。`);
  const supportedFormats = Array.isArray(spec.outputFormats) && spec.outputFormats.length ? spec.outputFormats : ['mp4'];
  const output_format = p.output_format ?? 'mp4';
  assert(typeof output_format === 'string' && supportedFormats.includes(output_format), `${spec.name} 仅支持 ${supportedFormats.map(f => f.toUpperCase()).join('、')} 输出格式。`);
  for (const key of ['generate_audio', 'watermark', 'return_last_frame', 'web_search']) assert(p[key] === undefined || typeof p[key] === 'boolean', `${key} 必须是布尔值。`);
  const return_last_frame = Boolean(p.return_last_frame);
  if (return_last_frame) assert(spec.supportsReturnLastFrame, `${spec.name} 不支持返回尾帧图像。`);
  const web_search = Boolean(p.web_search);
  if (web_search) assert(spec.supportsWebSearch, `${spec.name} 不支持联网搜索工具。`);
  const inlineAssets = [
    ...(storageConfigured ? [] : imageAssets),
    ...audioAssets.filter(asset => !asset.remoteUrl),
  ];
  assert(inlineAssets.reduce((n, a) => n + Math.ceil((a.size || 0) / 3) * 4, 0) + Buffer.byteLength(prompt) + 10000 < 64 * MB, '参考图片与音频合计过大，Base64 请求不能超过 64MB，请减少素材、压缩图片或在设置中配置对象存储。');
  return {
    prompt,
    assets,
    parameters: {
      mode,
      ...(omniTaskType ? { omniTaskType } : {}),
      ratio,
      resolution,
      duration,
      generate_audio: spec.audio ? (p.generate_audio ?? true) : false,
      watermark: p.watermark ?? false,
      ...(output_format !== 'mp4' ? { output_format } : {}),
      ...(return_last_frame ? { return_last_frame: true } : {}),
      ...(web_search ? { web_search: true } : {}),
    },
  };
}

// 校验 Seed Audio 1.5 四类任务（文生音频 / 多模态参考生音频 / 音频分轨 / 视频翻配）的参数与素材约束。
export function validateAudioGeneration(input, uploads, spec = AUDIO_MODELS[0], { allowHttpUrl = false } = {}) {
  const p = input.parameters ?? {};
  assert(p && typeof p === 'object' && !Array.isArray(p), '音频生成参数格式不正确。');
  const taskType = p.taskType ?? 'generate';
  assert(AUDIO_TASK_TYPES.has(taskType), '音频任务类型仅支持音频生成（generate）、音频分轨（separate）或视频翻配（dubbing）。');
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  assert(prompt.length <= 10000, '提示词过长，请控制在 10,000 个字符以内。');
  if (taskType === 'dubbing') {
    assert(!prompt, '视频翻配任务不支持传入文本提示词，请清空提示词。');
  } else {
    assert(prompt.length > 0, taskType === 'separate' ? '音频分轨需要填写拆分要求提示词。' : '音频生成需要填写包含具体台词的提示词（暂不支持纯音乐）。');
  }

  const ids = input.assetIds ?? [];
  assert(Array.isArray(ids) && ids.length <= 8 && ids.every(id => typeof id === 'string'), '参考素材列表格式不正确。');
  const assets = ids.map(id => uploads.find(item => item.id === id));
  assert(assets.every(Boolean), '部分参考素材不存在，请重新上传。');
  const imageAssets = assets.filter(asset => !asset.kind || asset.kind === 'image');
  const videoAssets = assets.filter(asset => asset.kind === 'video');
  const audioAssets = assets.filter(asset => asset.kind === 'audio');
  const voiceAssets = assets.filter(asset => asset.kind === 'voice');
  for (const voice of voiceAssets) {
    assert(isValidVoiceUri(voice.voiceUri), '参考音色 ID 格式无效，请使用 speaker:// 或 file:// 前缀。');
  }

  const validateAudioVideoAsset = asset => {
    const validUrl = typeof asset.remoteUrl === 'string' && (/^https:\/\//i.test(asset.remoteUrl) || /^tos:\/\//i.test(asset.remoteUrl) || (allowHttpUrl && /^http:\/\//i.test(asset.remoteUrl)));
    assert(validUrl, '视频素材缺少有效的公网 HTTPS 或 TOS 访问链接，请重新上传。');
    const maxVideoBytes = (spec.maxVideoSizeMB || 200) * MB;
    if (!/^tos:\/\//i.test(asset.remoteUrl)) {
      assert(asset.size <= maxVideoBytes, `${spec.name} 单个视频文件不能超过 ${spec.maxVideoSizeMB || 200}MB。`);
    }
    if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
      assert(asset.duration >= (spec.minVideoDuration || 4) && asset.duration <= (spec.maxVideoDuration || 360), `${spec.name} 视频时长需在 ${spec.minVideoDuration || 4}–${spec.maxVideoDuration || 360} 秒之间。`);
    }
    if (asset.width && asset.height) {
      const w = asset.width, h = asset.height;
      const ratio = w / h, pixels = w * h;
      assert(Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && ratio >= 0.4 && ratio <= 2.5 && pixels >= 172800 && pixels <= 2086876,
        `${spec.name} 视频尺寸需为 300–6000px、宽高比 0.4–2.5、总像素 172,800–2,086,876。`);
    }
  };

  if (taskType === 'generate') {
    assert(imageAssets.length === 0, '音频生成不支持参考图片，请先移除参考图片。');
    assert(videoAssets.length <= (spec.maxVideoReferences || 1), `${spec.name} 最多支持 ${spec.maxVideoReferences || 1} 段参考视频。`);
    assert(audioAssets.length + voiceAssets.length <= (spec.maxAudioReferences || 6), `${spec.name} 最多支持 ${spec.maxAudioReferences || 6} 段参考音频（含预置/注册音色）。`);
    for (const vid of videoAssets) validateAudioVideoAsset(vid);
    const maxAudioBytes = (spec.maxAudioSizeMB || 15) * MB;
    let totalAudioDuration = 0;
    for (const audio of audioAssets) {
      assert(audio.size <= maxAudioBytes, `${spec.name} 单段参考音频不能超过 ${spec.maxAudioSizeMB || 15}MB。`);
      if (typeof audio.duration === 'number' && Number.isFinite(audio.duration)) {
        assert(audio.duration >= (spec.minAudioDuration || 2) && audio.duration <= (spec.maxAudioDuration || 30), `${spec.name} 单段参考音频时长需在 ${spec.minAudioDuration || 2}–${spec.maxAudioDuration || 30} 秒之间。`);
        totalAudioDuration += audio.duration;
      }
    }
    assert(totalAudioDuration <= (spec.maxTotalAudioDuration || 180) + 0.2, `${spec.name} 参考音频总时长不能超过 ${spec.maxTotalAudioDuration || 180} 秒。`);
  } else if (taskType === 'separate') {
    assert(imageAssets.length === 0 && videoAssets.length === 0 && voiceAssets.length === 0, '音频分轨仅支持输入 1 段待分轨音频，不支持图片、视频或音色 ID。');
    assert(audioAssets.length === 1, '音频分轨需要上传 1 段待分轨音频（WAV / MP3）。');
    const audio = audioAssets[0];
    const maxSeparateBytes = (spec.maxSeparateAudioSizeMB || 90) * MB;
    assert(audio.size <= maxSeparateBytes, `音频分轨单段音频不能超过 ${spec.maxSeparateAudioSizeMB || 90}MB。`);
    if (typeof audio.duration === 'number' && Number.isFinite(audio.duration)) {
      assert(audio.duration >= (spec.minAudioDuration || 2) && audio.duration <= (spec.maxSeparateAudioDuration || 360), `音频分轨输入时长需在 ${spec.minAudioDuration || 2}–${spec.maxSeparateAudioDuration || 360} 秒之间。`);
    }
  } else if (taskType === 'dubbing') {
    assert(imageAssets.length === 0 && audioAssets.length === 0 && voiceAssets.length === 0, '视频翻配仅支持输入 1 段待翻配视频，不支持图片、音频或音色。');
    assert(videoAssets.length === 1, '视频翻配需要上传或引用 1 段待翻配视频（MP4 / MOV）。');
    validateAudioVideoAsset(videoAssets[0]);
  }

  const output_format = p.output_format ?? 'wav';
  assert(AUDIO_OUTPUT_FORMATS.has(output_format), '输出音频格式仅支持 wav、mp3、pcm 或 ogg_opus。');
  const defaultSampleRate = output_format === 'ogg_opus' ? 48000 : 44100;
  const sample_rate = p.sample_rate ?? defaultSampleRate;
  if (output_format === 'ogg_opus') {
    assert(sample_rate === 48000, 'ogg_opus 格式仅支持 48000 Hz 采样率。');
  } else {
    assert(AUDIO_SAMPLE_RATES.has(sample_rate), '采样率仅支持 8000、16000、24000、32000、44100 或 48000 Hz。');
  }

  const speech_rate = p.speech_rate ?? 0;
  const loudness_rate = p.loudness_rate ?? 0;
  const pitch_rate = p.pitch_rate ?? 0;
  assert(Number.isInteger(speech_rate) && speech_rate >= -50 && speech_rate <= 100, '语速 speech_rate 应为 -50 到 100 之间的整数。');
  assert(Number.isInteger(loudness_rate) && loudness_rate >= -50 && loudness_rate <= 100, '音量 loudness_rate 应为 -50 到 100 之间的整数。');
  assert(Number.isInteger(pitch_rate) && pitch_rate >= -12 && pitch_rate <= 12, '音调 pitch_rate 应为 -12 到 12 之间的整数。');
  if (taskType !== 'generate') {
    assert(speech_rate === 0 && loudness_rate === 0 && pitch_rate === 0, '音频分轨与视频翻配任务不支持调节语速、音量或音调。');
  }

  for (const flag of ['include_video', 'include_subtitles_srt', 'include_subtitles_jsonl', 'include_subtitles_source_srt', 'include_subtitles_source_jsonl', 'watermark']) {
    assert(p[flag] === undefined || typeof p[flag] === 'boolean', `${flag} 必须是布尔值。`);
  }
  const hasVideo = videoAssets.length > 0;
  const include_video = p.include_video ?? (taskType === 'dubbing');
  const include_subtitles_srt = p.include_subtitles_srt ?? false;
  const include_subtitles_jsonl = p.include_subtitles_jsonl ?? false;
  const include_subtitles_source_srt = p.include_subtitles_source_srt ?? false;
  const include_subtitles_source_jsonl = p.include_subtitles_source_jsonl ?? false;
  const watermark = p.watermark ?? false;

  if (include_video) {
    assert(taskType === 'dubbing' || (taskType === 'generate' && hasVideo), '仅包含参考视频的音频生成或视频翻配任务支持输出成品视频。');
  }
  if (taskType === 'generate' && hasVideo && include_video) {
    assert(speech_rate === 0, '输出成品视频时不支持调整语速（speech_rate），否则会导致音画不同步。');
  }
  if (taskType === 'separate') {
    assert(!include_subtitles_srt && !include_subtitles_jsonl && !include_subtitles_source_srt && !include_subtitles_source_jsonl && !include_video, '音频分轨任务不支持输出字幕或视频产物。');
  }
  if (taskType !== 'dubbing') {
    assert(!include_subtitles_source_srt && !include_subtitles_source_jsonl, '仅视频翻配任务支持输出源语言字幕。');
  }

  const target_language = taskType === 'dubbing' ? (typeof p.target_language === 'string' ? p.target_language.trim() : '') : (typeof p.target_language === 'string' && DUBBING_LANGUAGE_CODES.has(p.target_language) ? p.target_language : 'en');
  const dialogue_enhancement = p.dialogue_enhancement ?? 'off';
  assert(DIALOGUE_ENHANCEMENTS.has(dialogue_enhancement), '人声增强档位仅支持 off、low、medium 或 high。');
  let glossaries = [];
  let custom_subtitle_url = '';
  if (taskType === 'dubbing') {
    assert(DUBBING_LANGUAGE_CODES.has(target_language), '请选择视频翻配支持的目标语言。');
    const rawGlossaries = p.glossaries ?? [];
    assert(Array.isArray(rawGlossaries) && rawGlossaries.length <= 20, '术语词或热词列表最多支持 20 个词对。');
    glossaries = rawGlossaries
      .map(item => {
        assert(item && typeof item === 'object' && !Array.isArray(item), '术语词条目格式不正确。');
        const source = typeof item.source === 'string' ? item.source.trim() : '';
        const target = typeof item.target === 'string' ? item.target.trim() : '';
        if (!source && !target) return null;
        assert(source.length > 0 && source.length <= 50, '术语词 / 热词的源词长度需为 1–50 个字符。');
        assert(target.length <= 50, '术语词的目标译法长度不能超过 50 个字符。');
        return target ? { source, target } : { source };
      })
      .filter(Boolean);
    custom_subtitle_url = typeof p.custom_subtitle_url === 'string' ? p.custom_subtitle_url.trim() : '';
    if (custom_subtitle_url) {
      const validSubUrl = /^https:\/\//i.test(custom_subtitle_url) || /^tos:\/\//i.test(custom_subtitle_url) || (allowHttpUrl && /^http:\/\//i.test(custom_subtitle_url));
      assert(validSubUrl, '外部 SRT 字幕地址需为公网 HTTPS URL 或 tos:// URI。');
    }
    assert(!(glossaries.length > 0 && custom_subtitle_url), '外部字幕（custom_subtitle）与术语词/热词（glossaries）互斥，不能同时配置。');
  }

  // 校验通过 Base64 内联提交的本地图片/音频总请求体不超过方舟 128MB 上限。
  const inlineBase64Bytes = assets
    .filter(asset => (asset.kind === 'audio' && !asset.remoteUrl) || (!asset.kind || asset.kind === 'image'))
    .reduce((sum, asset) => sum + Math.ceil((asset.size || 0) / 3) * 4, 0);
  assert(inlineBase64Bytes + Buffer.byteLength(prompt) + 16384 < 124 * MB, '参考素材 Base64 编码后超过方舟 128MB 请求体上限，请配置对象存储或减小素材体积。');

  return {
    prompt,
    assets,
    parameters: {
      taskType,
      output_format,
      sample_rate,
      speech_rate: taskType === 'generate' ? speech_rate : 0,
      loudness_rate: taskType === 'generate' ? loudness_rate : 0,
      pitch_rate: taskType === 'generate' ? pitch_rate : 0,
      include_video,
      include_subtitles_srt: taskType === 'separate' ? false : include_subtitles_srt,
      include_subtitles_jsonl: taskType === 'separate' ? false : include_subtitles_jsonl,
      include_subtitles_source_srt: taskType === 'dubbing' ? include_subtitles_source_srt : false,
      include_subtitles_source_jsonl: taskType === 'dubbing' ? include_subtitles_source_jsonl : false,
      watermark,
      target_language,
      dialogue_enhancement,
      glossaries,
      custom_subtitle_url,
    },
  };
}

// 解析 Hyper3D 的 bbox_condition（接受 "[100,100,100]" 或 "100, 100, 100"）。
function normalizeBboxCondition(raw) {
  if (raw === undefined || raw === null) return '';
  assert(typeof raw === 'string', '模型边界（bbox_condition）格式不正确。');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const cleaned = trimmed.replace(/^\[/, '').replace(/\]$/, '').trim();
  const parts = cleaned.split(/[\s,，]+/).filter(Boolean);
  assert(parts.length === 3, '模型边界（bbox_condition）需填写 3 个正整数，例如 100,100,100。');
  const nums = parts.map(part => Number(part));
  assert(nums.every(n => Number.isInteger(n) && n > 0 && n <= 100000), '模型边界（bbox_condition）的宽、高、长需为 1–100000 的正整数。');
  return `[${nums.join(',')}]`;
}

// 校验 3D 生成三类官方模型（Seed3D 2.0 / Hyper3D Gen2 / Hitem3D 2.0）的素材约束与产物参数。
export function validateModel3dGeneration(input, uploads, spec = MODEL_3D_MODELS[0]) {
  const provider = spec.provider || 'seed3d';
  const p = input.parameters ?? {};
  assert(p && typeof p === 'object' && !Array.isArray(p), '3D 生成参数格式不正确。');

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (spec.supportsTextPrompt) {
    const maxLen = spec.maxPromptLength || 400;
    assert(prompt.length <= maxLen, `${spec.name} 提示词长度不能超过 ${maxLen} 个字符。`);
  } else {
    assert(!prompt, `${spec.name} 仅支持图生 3D，不支持文本提示词，请清空提示词。`);
  }

  const ids = input.assetIds ?? [];
  assert(Array.isArray(ids) && ids.length <= spec.maxReferences && ids.every(id => typeof id === 'string'), `${spec.name} 最多支持 ${spec.maxReferences} 张参考图片。`);
  const assets = ids.map(id => uploads.find(item => item.id === id));
  assert(assets.every(Boolean), '部分参考图片不存在，请重新上传。');
  assert(assets.every(item => !item.kind || item.kind === 'image'), '3D 生成仅支持参考图片，请先移除视频、音频或音色素材。');

  if (spec.supportsTextTo3d) {
    assert(prompt.length > 0 || assets.length > 0, `请填写英文提示词，或上传 1–${spec.maxReferences} 张参考图片。`);
  } else {
    assert(assets.length >= (spec.minImages || 1), `${spec.name} 至少需要上传 ${spec.minImages || 1} 张参考图片。`);
  }

  const allowedFormats = Array.isArray(spec.imageFormats) && spec.imageFormats.length ? spec.imageFormats : Object.keys(IMAGE_TYPES);
  const maxImageBytes = (spec.maxImageSizeMB || 30) * MB;
  for (const asset of assets) {
    if (asset.mime) {
      assert(allowedFormats.includes(asset.mime), `${spec.name} 仅支持 ${allowedFormats.map(m => m.split('/')[1].toUpperCase()).join(' / ')} 格式图片。`);
    }
    if (typeof asset.size === 'number') {
      assert(provider === 'seed3d' ? asset.size < maxImageBytes : asset.size <= maxImageBytes, `${spec.name} 单张参考图片不能超过 ${spec.maxImageSizeMB || 30}MB。`);
    }
    if (asset.width && asset.height) {
      const w = asset.width;
      const h = asset.height;
      if (spec.imageDimensionRule === 'seed3d') {
        assert(Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && w / h >= 0.4 && w / h <= 2.5,
          `${spec.name} 参考图片宽高需为 300–6000px，宽高比需在 0.4–2.5 之间。`);
      } else {
        assert(w * h < 4096 * 4096, `${spec.name} 参考图片总像素需小于 4096 × 4096。`);
      }
    }
  }

  const fileformat = p.fileformat ?? spec.defaultFileFormat ?? 'glb';
  assert(spec.fileFormats.includes(fileformat), `${spec.name} 仅支持 ${spec.fileFormats.map(f => f.toUpperCase()).join('、')} 格式输出。`);

  const subdivisionlevel = p.subdivisionlevel ?? spec.defaultSubdivisionLevel ?? 'medium';
  assert(MODEL_3D_SUBDIVISIONS.has(subdivisionlevel), '多边形面数等级仅支持 low、medium 或 high。');

  const material = p.material ?? 'PBR';
  assert(HYPER3D_MATERIALS.has(material), '材质类型仅支持 PBR、Shaded、All 或 None。');

  const mesh_mode = p.mesh_mode ?? 'Quad';
  assert(HYPER3D_MESH_MODES.has(mesh_mode), '网格形状仅支持 Quad（四边面）或 Raw（三角面）。');

  let quality_override = null;
  if (p.quality_override !== undefined && p.quality_override !== null && p.quality_override !== '') {
    const val = Number(p.quality_override);
    if (provider === 'hyper3d') {
      const minFaces = mesh_mode === 'Raw' ? 500 : 1000;
      const maxFaces = mesh_mode === 'Raw' ? 1000000 : 200000;
      assert(Number.isInteger(val) && val >= minFaces && val <= maxFaces, `${mesh_mode === 'Raw' ? '三角面（Raw）' : '四边面（Quad）'}自定义面数范围为 ${minFaces.toLocaleString()}–${maxFaces.toLocaleString()}。`);
      quality_override = val;
    }
  }

  const addons = p.addons ?? '';
  assert(addons === '' || addons === 'HighPack', '纹理增强仅支持默认（2K）或 HighPack（4K）。');

  for (const flag of ['hd_texture', 'use_original_alpha', 'TAPose']) {
    assert(p[flag] === undefined || typeof p[flag] === 'boolean', `${flag} 必须是布尔值。`);
  }
  const hd_texture = p.hd_texture ?? false;
  const use_original_alpha = p.use_original_alpha ?? false;
  const TAPose = p.TAPose ?? false;

  let seed = null;
  if (p.seed !== undefined && p.seed !== null && p.seed !== '') {
    const val = Number(p.seed);
    if (provider === 'hyper3d') {
      assert(Number.isInteger(val) && val >= 0 && val <= 65535, '随机种子（seed）应为 0–65535 之间的整数。');
      seed = val;
    }
  }

  const bbox_condition = provider === 'hyper3d' ? normalizeBboxCondition(p.bbox_condition) : '';

  const resolution = p.resolution ?? '1536';
  assert(HITEM3D_RESOLUTIONS.has(resolution), 'Hitem3D 分辨率仅支持 1536 或 1536pro。');

  const face = p.face !== undefined && p.face !== null && p.face !== '' ? Number(p.face) : 2000000;
  if (provider === 'hitem3d') {
    assert(Number.isInteger(face) && face >= 100000 && face <= 2000000, 'Hitem3D 模型面数需为 100,000–2,000,000 之间的整数。');
  }

  const request_type = p.request_type !== undefined ? Number(p.request_type) : 3;
  assert(request_type === 1 || request_type === 3, 'Hitem3D 请求类型仅支持 1（纯几何白模）或 3（几何与纹理）。');

  const rawMultiBit = typeof p.multi_images_bit === 'string' ? p.multi_images_bit.trim() : '';
  let multi_images_bit = '';
  if (provider === 'hitem3d' && rawMultiBit) {
    assert(/^[01]{4}$/.test(rawMultiBit), '多视图位图标识（multi_images_bit）应为 4 位 0/1 字符串（依次表示前、后、左、右视图）。');
    const ones = [...rawMultiBit].filter(ch => ch === '1').length;
    assert(ones === assets.length, `多视图位图标识中有 ${ones} 个视图位为 1，但当前上传了 ${assets.length} 张图片，两者数量必须一致。`);
    multi_images_bit = rawMultiBit;
  }

  // 非对象存储模式下，内联 Base64 总请求体需小于 64MB。
  const inlineBase64Bytes = assets.reduce((sum, asset) => sum + Math.ceil((asset.size || 0) / 3) * 4, 0);
  assert(inlineBase64Bytes + Buffer.byteLength(prompt) + 16384 < 64 * MB, '参考图片合计体积过大，请压缩图片；Base64 请求上限为 64MB。');

  return {
    prompt,
    assets,
    parameters: {
      fileformat,
      subdivisionlevel,
      material,
      mesh_mode,
      quality_override,
      addons,
      hd_texture,
      use_original_alpha,
      TAPose,
      seed,
      bbox_condition,
      resolution,
      face: provider === 'hitem3d' ? face : 2000000,
      request_type: provider === 'hitem3d' ? request_type : 3,
      multi_images_bit,
    },
  };
}

export async function createApp({ dataDir, apiBase = API_BASE, apiKey = '', model = MODEL, modelProfile = MODEL, storageProvider = '', tos = {}, cos = {}, oss = {}, veBin = '', pollInterval = 4000, videoSubmitTimeout = 180000, imageTimeout = 300000, audioTimeout = 900000 } = {}) {
  for (const dir of [dataDir, join(dataDir, 'uploads'), join(dataDir, 'videos'), join(dataDir, 'images'), join(dataDir, 'audios'), join(dataDir, 'models3d'), join(dataDir, 'voice-previews')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, 'history.json');
  const settingsPath = join(dataDir, 'settings.json');
  const db = await loadJSON(dbPath, { conversations: [], uploads: [], folders: [], voices: [] });
  db.folders ??= []; // 旧版 history.json 没有 folders 键
  db.voices ??= []; // 旧版 history.json 没有 voices 键
  // 丢弃指向已不存在文件夹的引用（手工编辑或部分恢复的文件仍可加载）
  for (const conversation of db.conversations)
    if (conversation.folderId != null && !db.folders.some(f => f.id === conversation.folderId)) delete conversation.folderId;
  let settings = await loadJSON(settingsPath, {});
  const envTos = normalizeTosConfig(tos);
  const envCos = normalizeCosConfig(cos);
  const envOss = normalizeOssConfig(oss);
  const envStorageProvider = ['tos', 'cos', 'oss'].includes(storageProvider) ? storageProvider : '';
  const listeners = new Set();
  const operations = new Set();
  const polling = new Set();
  const downloading = new Set();
  const cancelling = new Set();
  const cancellingTasks = new Map();
  const runControllers = new Map();
  const runOperations = new Map();
  const pollControllers = new Map();
  const referencingImages = new Map();
  const referencingVideos = new Map();
  const referencingAudios = new Map();
  const uploadingStorageImages = new Map();
  const previewingVoices = new Map();
  const nextPoll = new Map();
  const pollFailures = new Map();
  const abort = new AbortController();
  const USER_CANCEL = new AppError(499, '已手动中断生成。', 'UserCancelled');
  let closing = false;
  let saveQueue = Promise.resolve();
  let settingsQueue = Promise.resolve();
  const key = () => settings.apiKey || apiKey;
  const modelId = () => settings.model || model;
  const effectiveTos = () => {
    const saved = settings.tos || {};
    return normalizeTosConfig({
      authMode: saved.authMode || envTos.authMode,
      veProfile: saved.veProfile !== undefined ? saved.veProfile : envTos.veProfile,
      accessKeyId: saved.accessKeyId || envTos.accessKeyId,
      secretAccessKey: saved.secretAccessKey || envTos.secretAccessKey,
      securityToken: saved.securityToken ?? envTos.securityToken,
      bucket: saved.bucket || envTos.bucket,
      region: saved.region || envTos.region,
      endpoint: saved.endpoint || (saved.region ? defaultTosEndpoint(saved.region) : envTos.endpoint),
      prefix: saved.prefix || envTos.prefix,
      publicBaseUrl: saved.publicBaseUrl !== undefined ? saved.publicBaseUrl : envTos.publicBaseUrl,
      urlExpires: saved.urlExpires ?? envTos.urlExpires,
    });
  };
  const effectiveCos = () => {
    const saved = settings.cos || {};
    return normalizeCosConfig({
      secretId: saved.secretId || envCos.secretId,
      secretKey: saved.secretKey || envCos.secretKey,
      securityToken: saved.securityToken ?? envCos.securityToken,
      bucket: saved.bucket || envCos.bucket,
      region: saved.region || envCos.region,
      endpoint: saved.endpoint || (saved.region ? defaultCosEndpoint(saved.region) : envCos.endpoint),
      prefix: saved.prefix || envCos.prefix,
      publicBaseUrl: saved.publicBaseUrl !== undefined ? saved.publicBaseUrl : envCos.publicBaseUrl,
      urlExpires: saved.urlExpires ?? envCos.urlExpires,
    });
  };
  const effectiveOss = () => {
    const saved = settings.oss || {};
    return normalizeOssConfig({
      accessKeyId: saved.accessKeyId || envOss.accessKeyId,
      accessKeySecret: saved.accessKeySecret || envOss.accessKeySecret,
      securityToken: saved.securityToken ?? envOss.securityToken,
      bucket: saved.bucket || envOss.bucket,
      region: saved.region || envOss.region,
      endpoint: saved.endpoint || (saved.region ? defaultOssEndpoint(saved.region) : envOss.endpoint),
      prefix: saved.prefix || envOss.prefix,
      publicBaseUrl: saved.publicBaseUrl !== undefined ? saved.publicBaseUrl : envOss.publicBaseUrl,
      urlExpires: saved.urlExpires ?? envOss.urlExpires,
    });
  };
  const activeStorage = () => {
    const currentTos = effectiveTos();
    const currentCos = effectiveCos();
    const currentOss = effectiveOss();
    const tosReady = isTosConfigured(currentTos);
    const cosReady = isCosConfigured(currentCos);
    const ossReady = isOssConfigured(currentOss);
    const provider = ['tos', 'cos', 'oss'].includes(settings.storageProvider)
      ? settings.storageProvider
      : envStorageProvider || (tosReady ? 'tos' : cosReady ? 'cos' : ossReady ? 'oss' : 'tos');
    const configured = provider === 'cos' ? cosReady : provider === 'oss' ? ossReady : tosReady;
    const label = provider === 'cos' ? '腾讯云 COS' : provider === 'oss' ? '阿里云 OSS' : '火山引擎 TOS';
    const config = provider === 'cos' ? currentCos : provider === 'oss' ? currentOss : currentTos;
    return { provider, configured, label, config };
  };
  const tosPublicConfig = () => {
    const current = effectiveTos();
    const hasSaved = Boolean(settings.tos && Object.keys(settings.tos).length);
    const hasEnv = isTosConfigured(envTos) || Boolean(envTos.accessKeyId || envTos.secretAccessKey || envTos.bucket);
    return {
      configured: isTosConfigured(current),
      authMode: current.authMode,
      veProfile: current.veProfile,
      source: hasSaved ? 'settings' : hasEnv ? 'environment' : null,
      hasAccessKey: Boolean(current.accessKeyId),
      hasSecretKey: Boolean(current.secretAccessKey),
      bucket: current.bucket,
      region: current.region,
      endpoint: current.endpoint,
      prefix: current.prefix,
      publicBaseUrl: current.publicBaseUrl,
      urlExpires: current.urlExpires,
    };
  };
  const cosPublicConfig = () => {
    const current = effectiveCos();
    const hasSaved = Boolean(settings.cos && Object.keys(settings.cos).length);
    const hasEnv = isCosConfigured(envCos) || Boolean(envCos.secretId || envCos.secretKey || envCos.bucket);
    return {
      configured: isCosConfigured(current),
      source: hasSaved ? 'settings' : hasEnv ? 'environment' : null,
      hasSecretId: Boolean(current.secretId),
      hasSecretKey: Boolean(current.secretKey),
      bucket: current.bucket,
      region: current.region,
      endpoint: current.endpoint,
      prefix: current.prefix,
      publicBaseUrl: current.publicBaseUrl,
      urlExpires: current.urlExpires,
    };
  };
  const ossPublicConfig = () => {
    const current = effectiveOss();
    const hasSaved = Boolean(settings.oss && Object.keys(settings.oss).length);
    const hasEnv = isOssConfigured(envOss) || Boolean(envOss.accessKeyId || envOss.accessKeySecret || envOss.bucket);
    return {
      configured: isOssConfigured(current),
      source: hasSaved ? 'settings' : hasEnv ? 'environment' : null,
      hasAccessKeyId: Boolean(current.accessKeyId),
      hasAccessKeySecret: Boolean(current.accessKeySecret),
      bucket: current.bucket,
      region: current.region,
      endpoint: current.endpoint,
      prefix: current.prefix,
      publicBaseUrl: current.publicBaseUrl,
      urlExpires: current.urlExpires,
    };
  };
  const clean = value => {
    let message = String(value ?? '未知错误').slice(0, 2000);
    const currentTos = effectiveTos();
    const currentCos = effectiveCos();
    const currentOss = effectiveOss();
    for (const secret of [
      key(), apiKey,
      currentTos.accessKeyId, currentTos.secretAccessKey, currentTos.securityToken, envTos.accessKeyId, envTos.secretAccessKey,
      currentCos.secretId, currentCos.secretKey, currentCos.securityToken, envCos.secretId, envCos.secretKey,
      currentOss.accessKeyId, currentOss.accessKeySecret, currentOss.securityToken, envOss.accessKeyId, envOss.accessKeySecret,
    ]) {
      if (secret) message = message.split(secret).join('[已隐藏]');
    }
    return message;
  };
  const configuredProfile = () => settings.modelProfile || modelProfile;
  const modelOptions = () => {
    const configured = modelId();
    const profile = getModel(configuredProfile()) || MODELS[0];
    return configured.startsWith('ep-') ? [...ALL_MODELS, { ...profile, id: configured, profileId: profile.id, name: `自定义接入点 · ${profile.name}`, tag: 'CUSTOM' }] : ALL_MODELS;
  };
  const config = () => {
    const storage = activeStorage();
    return {
      hasApiKey: Boolean(key()),
      keySource: settings.apiKey ? 'settings' : apiKey ? 'environment' : null,
      model: modelId(),
      modelProfile: configuredProfile(),
      models: modelOptions(),
      apiBase: API_BASE,
      storage: { provider: storage.provider, configured: storage.configured, label: storage.label },
      tos: tosPublicConfig(),
      cos: cosPublicConfig(),
      oss: ossPublicConfig(),
    };
  };
  const snapshot = () => ({ conversations: db.conversations, folders: db.folders, voices: db.voices, config: config() });
  function save() {
    const serialized = JSON.stringify(db);
    const operation = saveQueue.catch(() => {}).then(() => atomicJSON(dbPath, JSON.parse(serialized)));
    saveQueue = operation;
    return operation;
  }
  function emit() {
    const packet = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
    for (const response of listeners) if (!response.destroyed) response.write(packet);
  }
  function emitEditor(payload) {
    const packet = `event: editor\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const response of listeners) if (!response.destroyed) response.write(packet);
  }
  async function changed() { await save(); emit(); }
  function background(fn) {
    const operation = Promise.resolve().then(fn).catch(error => console.error('后台操作失败:', clean(error.message))).finally(() => operations.delete(operation));
    operations.add(operation);
    return operation;
  }
  function allRuns() { return db.conversations.flatMap(c => c.runs); }
  function runById(id) { const run = allRuns().find(r => r.id === id); assert(run, '没有找到这个任务。', 404); return run; }
  const voicePreviewBaseName = uri => `voice-${createHash('sha256').update(uri).digest('hex').slice(0, 24)}`;
  async function findCachedVoicePreview(uri) {
    const base = voicePreviewBaseName(uri);
    for (const ext of ['mp3', 'wav']) {
      const filename = `${base}.${ext}`;
      try {
        const info = await stat(join(dataDir, 'voice-previews', filename));
        if (info.size > 0) return { filename, url: `/media/voice-previews/${filename}` };
      } catch { /* 继续检查 */ }
    }
    return null;
  }
  async function getOrCreateVoicePreview(uri) {
    assert(isValidVoiceUri(uri), '音色 ID 格式不正确，仅支持 speaker:// 或 file:// 音色试听。');
    const cached = await findCachedVoicePreview(uri);
    if (cached) return { uri, url: cached.url, cached: true };
    assert(key(), '首次试听该音色需要生成约 2 秒音频样本，请先在工作台设置中填写 ARK API Key。', 401);
    const inflight = previewingVoices.get(uri);
    if (inflight) return inflight;
    const task = (async () => {
      const again = await findCachedVoicePreview(uri);
      if (again) return { uri, url: again.url, cached: true };
      const isEnglish = /^speaker:\/\/en_/i.test(uri);
      const sampleText = isEnglish
        ? '请使用@音频1的音色自然朗读：Hello, welcome to Studio. This is how my voice sounds.'
        : '请使用@音频1的音色自然流畅地朗读：你好，欢迎使用即刻工作台，这是我的声音效果。';
      const payload = {
        model: DEFAULT_AUDIO_MODEL,
        content: [
          { type: 'text', text: sampleText },
          { type: 'audio_url', audio_url: { url: uri }, role: 'reference_audio' },
        ],
        output_format: 'mp3',
        audio_config: { sample_rate: 24000 },
        watermark: false,
      };
      const result = await ark('/contents/generations', 'POST', payload, Math.min(audioTimeout, 120000));
      if (result.error) {
        throw new AppError(422, clean(result.error.message || '音色试听生成失败。'), result.error.code || 'VoicePreviewFailed');
      }
      const remoteUrl = result.content?.audios?.find(a => typeof a?.url === 'string')?.url;
      assert(remoteUrl && isAllowedRemoteProtocol(remoteUrl, apiBase), '方舟未返回有效的试听音频地址。', 502);
      const base = voicePreviewBaseName(uri);
      const tempPath = join(dataDir, 'voice-previews', `${base}.download`);
      try {
        await downloadRemoteFile(remoteUrl, tempPath, 20 * MB, '音色试听样本');
        const head = (await readFile(tempPath)).subarray(0, 32);
        const actualMime = detectedAudio(head);
        const ext = actualMime === 'audio/wav' ? 'wav' : 'mp3';
        const filename = `${base}.${ext}`;
        const finalPath = join(dataDir, 'voice-previews', filename);
        await rename(tempPath, finalPath);
        return { uri, url: `/media/voice-previews/${filename}`, cached: false };
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
    })();
    previewingVoices.set(uri, task);
    try { return await task; }
    finally { previewingVoices.delete(uri); }
  }
  async function ark(path, method = 'GET', payload, timeout = 60000, signal) {
    assert(key(), '请先在设置中填写 ARK API Key。');
    const timeoutSignal = AbortSignal.timeout(timeout);
    const signals = [abort.signal, timeoutSignal];
    if (signal) signals.push(signal);
    let response;
    let raw;
    try {
      response = await fetch(`${apiBase}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.any(signals),
      });
      raw = await response.text();
    } catch (error) {
      if (timeoutSignal.aborted && !abort.signal.aborted && !signal?.aborted) {
        const waitLabel = timeout >= 1000 ? `${Math.round(timeout / 1000)} 秒` : `${timeout} 毫秒`;
        throw new AppError(504, `请求方舟超时（已等待 ${waitLabel}未收到响应），请检查网络或减少单次提交素材体积。`, 'RequestTimeout');
      }
      throw error;
    }
    if (response.ok && !raw.trim()) return {};
    let data;
    try { data = JSON.parse(raw); }
    catch { throw new AppError(502, `方舟返回了非 JSON 响应（HTTP ${response.status}）。`, 'InvalidResponse'); }
    if (!response.ok) throw new AppError(response.status, clean(data.error?.message || data.message || `方舟请求失败（HTTP ${response.status}）。`), data.error?.code || `HTTP_${response.status}`);
    return data;
  }
  async function probeRemoteVideoUrl(rawUrl, createdAt, extraSignal) {
    if (typeof rawUrl !== 'string' || !isAllowedRemoteProtocol(rawUrl, apiBase)) return { ok: false };
    const marginMs = 30 * 60 * 1000; // 距过期不足 30 分钟视为即将过期，避免任务排队中途失效
    const signedExpiry = parseSignedUrlExpiryMs(rawUrl);
    if (signedExpiry !== null) {
      if (signedExpiry - Date.now() <= marginMs) return { ok: false };
    } else if (createdAt) {
      const createdMs = Date.parse(createdAt);
      if (Number.isFinite(createdMs) && Date.now() - createdMs >= 23 * 60 * 60 * 1000) return { ok: false };
    }
    try {
      const signals = [abort.signal, AbortSignal.timeout(5000)];
      if (extraSignal) signals.push(extraSignal);
      const signal = AbortSignal.any(signals);
      let response = await fetch(rawUrl, { method: 'HEAD', signal });
      if (response.status === 405) {
        response = await fetch(rawUrl, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal });
        await response.body?.cancel().catch(() => {});
      }
      if (!response.ok) return { ok: false };
      const lengthHeader = response.headers.get('content-length');
      const rangeHeader = response.headers.get('content-range');
      const totalFromRange = rangeHeader ? Number(rangeHeader.split('/')[1]) : NaN;
      const contentLength = Number.isFinite(totalFromRange) && totalFromRange > 0
        ? totalFromRange
        : (lengthHeader && Number(lengthHeader) > 0 ? Number(lengthHeader) : undefined);
      return { ok: true, contentLength };
    } catch {
      return { ok: false };
    }
  }
  async function uploadLocalVideoAssetToStorage(asset, sourcePath, storage, extraSignal) {
    let sourceStat;
    try { sourceStat = await stat(sourcePath); }
    catch { throw new AppError(409, '本机视频文件不存在，请先点击「重新保存」。'); }
    assert(sourceStat.size > 0 && sourceStat.size <= 200 * MB, '该视频超过参考视频 200MB 上限，无法上传。');
    const filename = asset.filename || `${asset.id}.mp4`;
    const targetPath = join(dataDir, 'uploads', filename);
    const hash = createHash('sha256');
    if (sourcePath !== targetPath) {
      const tempPath = `${targetPath}.part`;
      try {
        const hasher = new Transform({
          transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk); },
        });
        await pipeline(createReadStream(sourcePath), hasher, createWriteStream(tempPath, { mode: 0o600 }));
        await rename(tempPath, targetPath);
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
    } else if (storage.provider === 'tos') {
      for await (const chunk of createReadStream(targetPath)) hash.update(chunk);
    }
    const dateFolder = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const objectKey = `${storage.config.prefix}/${dateFolder}/${filename}`;
    const signal = AbortSignal.any([abort.signal, ...(extraSignal ? [extraSignal] : []), AbortSignal.timeout(300000)]);
    const uploaded = storage.provider === 'cos'
      ? await putFileToCos({
        config: storage.config,
        key: objectKey,
        filePath: targetPath,
        contentType: asset.mime || 'video/mp4',
        contentLength: sourceStat.size,
        signal,
      })
      : storage.provider === 'oss'
        ? await putFileToOss({
          config: storage.config,
          key: objectKey,
          filePath: targetPath,
          contentType: asset.mime || 'video/mp4',
          contentLength: sourceStat.size,
          signal,
        })
        : await putFileToTos({
          config: storage.config,
          key: objectKey,
          filePath: targetPath,
          contentType: asset.mime || 'video/mp4',
          contentLength: sourceStat.size,
          sha256: hash.digest('hex'),
          signal,
          veBin,
        });
    const meta = {
      bucket: storage.config.bucket,
      region: storage.config.region,
      endpoint: storage.config.endpoint,
      key: uploaded.key,
      ...(storage.config.publicBaseUrl ? { publicBaseUrl: storage.config.publicBaseUrl } : {}),
    };
    const next = {
      ...asset,
      filename,
      size: sourceStat.size,
      url: `/media/uploads/${filename}`,
      remoteUrl: uploaded.url,
      remoteSource: storage.provider,
      uploadedAt: new Date().toISOString(),
    };
    delete next.tos;
    delete next.cos;
    delete next.oss;
    next[storage.provider] = meta;
    return next;
  }
  async function resolveVideoReferenceUrl(asset, signal) {
    const currentTos = effectiveTos();
    const currentCos = effectiveCos();
    const currentOss = effectiveOss();
    // 复用意图或较晚提交时，若对象仍匹配当前已配置的 OSS / COS / TOS，动态刷新预签名链接。
    if (asset.oss?.key && isOssConfigured(currentOss) && currentOss.bucket === asset.oss.bucket) {
      return resolveOssAccessUrl({
        ...currentOss,
        region: asset.oss.region || currentOss.region,
        endpoint: asset.oss.endpoint || currentOss.endpoint,
        publicBaseUrl: asset.oss.publicBaseUrl ?? currentOss.publicBaseUrl,
      }, asset.oss.key);
    }
    if (asset.cos?.key && isCosConfigured(currentCos) && currentCos.bucket === asset.cos.bucket) {
      return resolveCosAccessUrl({
        ...currentCos,
        region: asset.cos.region || currentCos.region,
        endpoint: asset.cos.endpoint || currentCos.endpoint,
        publicBaseUrl: asset.cos.publicBaseUrl ?? currentCos.publicBaseUrl,
      }, asset.cos.key);
    }
    if (asset.tos?.key && isTosConfigured(currentTos) && currentTos.bucket === asset.tos.bucket) {
      return await resolveTosAccessUrlAsync({
        ...currentTos,
        region: asset.tos.region || currentTos.region,
        endpoint: asset.tos.endpoint || currentTos.endpoint,
        publicBaseUrl: asset.tos.publicBaseUrl ?? currentTos.publicBaseUrl,
      }, asset.tos.key, { signal: AbortSignal.any([abort.signal, ...(signal ? [signal] : []), AbortSignal.timeout(30000)]), veBin });
    }
    // 历史视频直用方舟 24 小时临时链接时，提交前再校验一次；若已过期则自动补传本机副本到当前对象存储。
    if (asset.remoteSource === 'ark') {
      const probe = await probeRemoteVideoUrl(asset.remoteUrl, asset.sourceCreatedAt, signal);
      if (probe.ok) return asset.remoteUrl;
      if (signal?.aborted) throw signal.reason;
      const storage = activeStorage();
      assert(storage.configured, '参考视频的方舟临时链接已过期，请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS）后重试。', 400);
      assert(asset.filename, '参考视频的方舟临时链接已过期且缺少本机副本，请重新上传。', 409);
      const localPath = join(dataDir, 'uploads', asset.filename);
      const upgraded = await uploadLocalVideoAssetToStorage(asset, localPath, storage, signal);
      Object.assign(asset, upgraded);
      const uploadEntry = db.uploads.find(a => a.id === asset.id);
      if (uploadEntry && uploadEntry !== asset) Object.assign(uploadEntry, upgraded);
      await save();
      return upgraded.remoteUrl;
    }
    return asset.remoteUrl;
  }
  async function resolveOrUploadImageUrlForStorage(asset, storage, extraSignal, { persist = true, onUploaded } = {}) {
    if (extraSignal?.aborted) throw extraSignal.reason;
    const syncStorageMeta = (entry, url, meta) => {
      entry.remoteUrl = url;
      entry.remoteSource = storage.provider;
      delete entry.tos;
      delete entry.cos;
      delete entry.oss;
      entry[storage.provider] = meta;
    };
    const existingUpload = db.uploads.find(a => a.id === asset.id);
    const cachedSource = asset[storage.provider]?.key && storage.config.bucket === asset[storage.provider]?.bucket
      ? asset
      : (existingUpload?.[storage.provider]?.key && storage.config.bucket === existingUpload[storage.provider]?.bucket ? existingUpload : null);
    // 若该图片已上传至当前配置的对象存储桶，直接刷新预签名链接避免重复上传。
    if (cachedSource) {
      const storedMeta = cachedSource[storage.provider];
      let url;
      if (storage.provider === 'oss') {
        url = resolveOssAccessUrl({
          ...storage.config,
          region: storedMeta.region || storage.config.region,
          endpoint: storedMeta.endpoint || storage.config.endpoint,
          publicBaseUrl: storedMeta.publicBaseUrl ?? storage.config.publicBaseUrl,
        }, storedMeta.key);
      } else if (storage.provider === 'cos') {
        url = resolveCosAccessUrl({
          ...storage.config,
          region: storedMeta.region || storage.config.region,
          endpoint: storedMeta.endpoint || storage.config.endpoint,
          publicBaseUrl: storedMeta.publicBaseUrl ?? storage.config.publicBaseUrl,
        }, storedMeta.key);
      } else {
        url = await resolveTosAccessUrlAsync({
          ...storage.config,
          region: storedMeta.region || storage.config.region,
          endpoint: storedMeta.endpoint || storage.config.endpoint,
          publicBaseUrl: storedMeta.publicBaseUrl ?? storage.config.publicBaseUrl,
        }, storedMeta.key, { signal: AbortSignal.any([abort.signal, ...(extraSignal ? [extraSignal] : []), AbortSignal.timeout(30000)]), veBin });
      }
      if (cachedSource !== asset) syncStorageMeta(asset, url, { ...storedMeta });
      return url;
    }
    // 同一存储桶下对相同素材的并发上传去重，避免重复 PUT（如首尾帧同图或并发提交）。
    const cacheKey = `${storage.provider}:${storage.config.bucket}:${asset.id}`;
    let inflight = uploadingStorageImages.get(cacheKey);
    if (!inflight) {
      const uploadController = new AbortController();
      const promise = (async () => {
        const targetPath = join(dataDir, 'uploads', asset.filename);
        const fileStat = await stat(targetPath);
        const hash = createHash('sha256');
        if (storage.provider === 'tos') {
          for await (const chunk of createReadStream(targetPath)) hash.update(chunk);
        }
        const dateFolder = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const objectKey = `${storage.config.prefix}/${dateFolder}/${asset.filename}`;
        const timeoutSignal = AbortSignal.timeout(120000);
        const signal = AbortSignal.any([abort.signal, uploadController.signal, timeoutSignal]);
        const contentType = asset.mime || 'image/png';
        let uploaded;
        try {
          uploaded = storage.provider === 'cos'
            ? await putFileToCos({ config: storage.config, key: objectKey, filePath: targetPath, contentType, contentLength: fileStat.size, signal })
            : storage.provider === 'oss'
              ? await putFileToOss({ config: storage.config, key: objectKey, filePath: targetPath, contentType, contentLength: fileStat.size, signal })
              : await putFileToTos({ config: storage.config, key: objectKey, filePath: targetPath, contentType, contentLength: fileStat.size, sha256: hash.digest('hex'), signal, veBin });
        } catch (error) {
          if (timeoutSignal.aborted && !abort.signal.aborted && !uploadController.signal.aborted) {
            throw new AppError(504, `上传参考图片到${storage.label}超时，请检查网络连接。`, 'StorageUploadTimeout');
          }
          throw error;
        }
        const meta = {
          bucket: storage.config.bucket,
          region: storage.config.region,
          endpoint: storage.config.endpoint,
          key: uploaded.key,
          ...(storage.config.publicBaseUrl ? { publicBaseUrl: storage.config.publicBaseUrl } : {}),
        };
        return { url: uploaded.url, meta };
      })().finally(() => {
        if (uploadingStorageImages.get(cacheKey) === inflight) uploadingStorageImages.delete(cacheKey);
      });
      promise.catch(() => {});
      inflight = { controller: uploadController, waiters: 0, promise };
      uploadingStorageImages.set(cacheKey, inflight);
    }
    inflight.waiters++;
    let result;
    try {
      if (extraSignal) {
        result = await new Promise((resolve, reject) => {
          const onAbort = () => reject(extraSignal.reason);
          if (extraSignal.aborted) { onAbort(); return; }
          extraSignal.addEventListener('abort', onAbort, { once: true });
          inflight.promise.then(
            value => { extraSignal.removeEventListener('abort', onAbort); resolve(value); },
            err => { extraSignal.removeEventListener('abort', onAbort); reject(err); },
          );
        });
      } else {
        result = await inflight.promise;
      }
    } catch (error) {
      inflight.waiters--;
      if (extraSignal?.aborted && inflight.waiters <= 0) inflight.controller.abort(extraSignal.reason);
      throw error;
    }
    inflight.waiters--;
    syncStorageMeta(asset, result.url, { ...result.meta });
    const latestUpload = db.uploads.find(a => a.id === asset.id);
    if (latestUpload && latestUpload !== asset) syncStorageMeta(latestUpload, result.url, { ...result.meta });
    if (onUploaded) onUploaded();
    if (persist) await save();
    return result.url;
  }
  async function model3dPayloadFor(run, signal) {
    const spec = getModel(run.modelProfile || run.model) || MODEL_3D_MODELS[0];
    const provider = spec.provider || 'seed3d';
    const p = run.parameters;
    const storage = activeStorage();
    const imageUrls = [];
    for (const asset of run.assets) {
      if (signal?.aborted) throw signal.reason;
      if (provider === 'hitem3d' && storage.configured) {
        imageUrls.push(await resolveOrUploadImageUrlForStorage(asset, storage, signal));
      } else {
        const bytes = await readFile(join(dataDir, 'uploads', asset.filename), signal ? { signal } : undefined);
        imageUrls.push(`data:${asset.mime};base64,${bytes.toString('base64')}`);
      }
    }
    if (provider === 'hyper3d') {
      const flags = [
        `--fileformat ${p.fileformat || 'glb'}`,
        `--material ${p.material || 'PBR'}`,
        `--mesh_mode ${p.mesh_mode || 'Quad'}`,
      ];
      if (typeof p.quality_override === 'number') {
        flags.push(`--quality_override ${p.quality_override}`);
      } else {
        flags.push(`--subdivisionlevel ${p.subdivisionlevel || 'medium'}`);
      }
      if (p.hd_texture) flags.push('--hd_texture true');
      if (p.addons === 'HighPack') flags.push('--addons HighPack');
      if (p.use_original_alpha) flags.push('--use_original_alpha true');
      if (p.TAPose) flags.push('--TAPose true');
      if (p.bbox_condition) flags.push(`--bbox_condition ${p.bbox_condition}`);
      const text = [run.prompt, flags.join(' ')].filter(Boolean).join(' ');
      const content = [
        { type: 'text', text },
        ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } })),
      ];
      return {
        model: run.model,
        content,
        ...(typeof p.seed === 'number' ? { seed: p.seed } : {}),
      };
    }
    if (provider === 'hitem3d') {
      const ffCode = HITEM3D_FILEFORMAT_CODES[p.fileformat || 'glb'] || 2;
      const flags = [
        `--resolution ${p.resolution || '1536'}`,
        `--request_type ${p.request_type === 1 ? 1 : 3}`,
        `--ff ${ffCode}`,
        `--face ${typeof p.face === 'number' ? p.face : 2000000}`,
      ];
      if (p.multi_images_bit) flags.push(`--multi_images_bit ${p.multi_images_bit}`);
      const content = [
        { type: 'text', text: flags.join(' ') },
        ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } })),
      ];
      return { model: run.model, content };
    }
    // 默认：Doubao Seed3D 2.0
    const text = `--subdivisionlevel ${p.subdivisionlevel || 'medium'} --fileformat ${p.fileformat || 'glb'}`;
    const content = [
      { type: 'text', text },
      ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } })),
    ];
    return { model: run.model, content };
  }
  function videoExtFor(run, remoteUrl = '') {
    const fmt = run.result?.output_format || run.parameters?.output_format;
    if (fmt === 'mov') return 'mov';
    if (typeof remoteUrl === 'string' && remoteUrl) {
      try {
        if (new URL(remoteUrl).pathname.toLowerCase().endsWith('.mov')) return 'mov';
      } catch { /* 默认 mp4 */ }
    }
    return 'mp4';
  }
  function videoFilenameFor(run) {
    if (typeof run.result?.filename === 'string' && /^[\w.-]{1,200}$/.test(run.result.filename) && !run.result.filename.startsWith('.')) {
      return run.result.filename;
    }
    if (typeof run.result?.localUrl === 'string' && run.result.localUrl.startsWith('/media/videos/')) {
      const fromUrl = run.result.localUrl.slice('/media/videos/'.length);
      if (/^[\w.-]{1,200}$/.test(fromUrl) && !fromUrl.startsWith('.')) return fromUrl;
    }
    return `${run.id}.${videoExtFor(run, run.result?.remoteUrl)}`;
  }
  function buildVideoResult(remote, run) {
    const lastFrameRemoteUrl = typeof remote.content?.last_frame_url === 'string' && isAllowedRemoteProtocol(remote.content.last_frame_url, apiBase)
      ? remote.content.last_frame_url
      : undefined;
    const output_format = remote.output_format === 'mov' || remote.output_format === 'mp4'
      ? remote.output_format
      : (run.parameters?.output_format === 'mov' ? 'mov' : 'mp4');
    return {
      remoteUrl: remote.content.video_url,
      output_format,
      resolution: remote.resolution,
      ratio: remote.ratio,
      duration: remote.duration,
      seed: remote.seed,
      usage: remote.usage,
      ...(lastFrameRemoteUrl ? { lastFrameRemoteUrl } : {}),
      cacheStatus: 'pending',
    };
  }
  async function payloadFor(run, signal) {
    const storage = activeStorage();
    const imageAssets = run.assets.filter(a => !a.kind || a.kind === 'image');
    const inlineAudioBytes = run.assets
      .filter(a => a.kind === 'audio' && !a.remoteUrl)
      .reduce((sum, a) => sum + Math.ceil((a.size || 0) / 3) * 4, 0);
    const totalImageBase64Bytes = imageAssets.reduce((sum, a) => sum + Math.ceil((a.size || 0) / 3) * 4, 0);
    // 仅在总内联体积较小（< 16MB）时允许对象存储异常后回退 Base64；大体积多图直接报错避免大包上传超时。
    const canFallbackImageBase64 = totalImageBase64Bytes + inlineAudioBytes + Buffer.byteLength(run.prompt || '') + 10000 < 16 * MB;
    let nextImageIndex = 0;
    const jobs = run.assets.map((asset, index) => ({
      index,
      asset,
      imageRole: (!asset.kind || asset.kind === 'image')
        ? (run.parameters.mode === 'frames' ? (nextImageIndex++ ? 'last_frame' : 'first_frame') : 'reference_image')
        : null,
    }));
    const resolved = new Array(jobs.length);
    const batchController = new AbortController();
    const onOuterAbort = () => batchController.abort(signal.reason);
    if (signal) {
      if (signal.aborted) throw signal.reason;
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    let metadataChanged = false;
    let cursor = 0;
    const readImageBase64 = async asset => {
      const bytes = await readFile(join(dataDir, 'uploads', asset.filename), { signal: batchController.signal });
      return `data:${asset.mime};base64,${bytes.toString('base64')}`;
    };
    const worker = async () => {
      while (true) {
        if (batchController.signal.aborted) return;
        const jobIndex = cursor++;
        if (jobIndex >= jobs.length) return;
        const { index, asset, imageRole } = jobs[jobIndex];
        try {
          if (asset.kind === 'video') {
            const videoUrl = await resolveVideoReferenceUrl(asset, batchController.signal);
            assert(typeof videoUrl === 'string' && /^https?:\/\//i.test(videoUrl), '参考视频访问链接无效，请重新上传。');
            resolved[index] = { type: 'video_url', video_url: { url: videoUrl }, role: 'reference_video' };
          } else if (asset.kind === 'audio') {
            let audioUrl;
            if (asset.remoteUrl) {
              audioUrl = await resolveVideoReferenceUrl(asset, batchController.signal);
            } else {
              const bytes = await readFile(join(dataDir, 'uploads', asset.filename), { signal: batchController.signal });
              const format = asset.mime === 'audio/mpeg' || asset.mime === 'audio/mp3' || asset.filename.endsWith('.mp3') ? 'mp3' : 'wav';
              audioUrl = `data:audio/${format};base64,${bytes.toString('base64')}`;
            }
            resolved[index] = { type: 'audio_url', audio_url: { url: audioUrl }, role: 'reference_audio' };
          } else {
            let imageUrl;
            if (storage.configured) {
              try {
                imageUrl = await resolveOrUploadImageUrlForStorage(asset, storage, batchController.signal, {
                  persist: false,
                  onUploaded: () => { metadataChanged = true; },
                });
              } catch (error) {
                if (signal?.aborted || abort.signal.aborted || batchController.signal.aborted) throw error;
                if (!canFallbackImageBase64) {
                  const detail = clean(error.message);
                  const message = detail.startsWith('上传') ? detail : `上传参考图片到${storage.label}失败：${detail}`;
                  throw error instanceof AppError
                    ? error
                    : new AppError(error.status || 502, message, errorCodeFor(error, 'StorageUploadFailed'));
                }
                console.warn(`参考图片上传 ${storage.label} 失败，已回退为 Base64 提交:`, clean(error.message));
                imageUrl = await readImageBase64(asset);
              }
            } else {
              imageUrl = await readImageBase64(asset);
            }
            resolved[index] = { type: 'image_url', image_url: { url: imageUrl }, role: imageRole };
          }
        } catch (error) {
          if (!batchController.signal.aborted) batchController.abort(error);
          throw error;
        }
      }
    };
    try {
      const concurrency = Math.max(1, Math.min(4, jobs.length));
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (signal?.aborted) throw signal.reason;
    } finally {
      if (signal) signal.removeEventListener('abort', onOuterAbort);
      if (metadataChanged) await save();
    }
    const content = [
      ...(run.prompt ? [{ type: 'text', text: run.prompt }] : []),
      ...resolved,
    ];
    const { mode, omniTaskType, output_format, return_last_frame, web_search, ...parameters } = run.parameters;
    const spec = getModel(run.modelProfile || run.model) || MODELS[0];
    if (!spec.audio) delete parameters.generate_audio;
    return {
      model: run.model,
      content,
      ...parameters,
      ...(spec.omniType && mode === 'reference' && run.assets.length ? { omni_reference_task_type: omniTaskType || 'reference' } : {}),
      ...(output_format === 'mov' && spec.outputFormats?.includes('mov') ? { output_format: 'mov' } : {}),
      ...(return_last_frame && spec.supportsReturnLastFrame ? { return_last_frame: true } : {}),
      ...(web_search && spec.supportsWebSearch ? { tools: [{ type: 'web_search' }] } : {}),
    };
  }
  function cancelMessageFor(run, mode, detail = '') {
    if (run.kind === 'image') {
      if (mode === 'before_submit') return '已在发送请求前手动中断，未调用方舟图片生成接口，不会产生计费。';
      return '已断开本地生图请求连接。方舟图片生成接口为同步请求，暂不支持云端取消；若云端已完成推理，仍可能产生计费。';
    }
    if (run.kind === 'audio') {
      if (mode === 'before_submit') return '已在发送请求前手动中断，未调用方舟音频生成接口，不会产生计费。';
      return '已断开本地音频请求连接。方舟音频生成接口为同步请求，暂不支持云端取消；若云端已完成推理，仍可能产生计费。';
    }
    const taskLabel = run.kind === '3d' ? '3D 生成' : '视频生成';
    if (mode === 'before_submit') return `已在提交前手动中断，未向方舟创建${taskLabel}任务，不会产生计费。`;
    if (mode === 'local_submit') return '已中止本地提交等待。请求可能已到达方舟，请留意方舟控制台任务列表；若已创建任务，可用任务 ID 恢复追踪。';
    if (mode === 'remote') return `已取消方舟云端排队中的${taskLabel}任务，不会进入生成或计费。`;
    if (detail) return `无法取消方舟云端任务（${detail}），已停止本地等待与轮询。云端任务仍可能继续执行并计费，如需获取结果可点击「继续追踪」。`;
    return `方舟 API 仅支持取消排队中的任务，暂不支持取消已进入生成中的${taskLabel}任务。已停止本地等待与轮询，云端任务仍可能继续执行并计费；如需获取结果可点击「继续追踪」。`;
  }
  function markCancelled(run, mode, detail = '') {
    run.status = 'cancelled';
    run.cancelMode = mode;
    run.cancelMessage = cancelMessageFor(run, mode, detail);
    delete run.error;
    delete run.pollError;
    pollFailures.delete(run.id);
    nextPoll.delete(run.id);
    run.updatedAt = new Date().toISOString();
  }
  function clearRunSubmission(runId, controller) {
    if (runControllers.get(runId) === controller) runControllers.delete(runId);
    if (runOperations.get(runId)?.controller === controller) runOperations.delete(runId);
  }
  async function cancelQueuedVideoTask(run) {
    if (!run.taskId) {
      markCancelled(run, 'local_submit');
      await changed();
      return run;
    }
    // 方舟 DELETE 接口仅支持取消 queued 状态；对 succeeded 等终态调用 DELETE 会删除云端记录，
    // 对 running 状态调用 DELETE 会被方舟拒绝。先查询最新状态可避免误删刚完成的视频。
    let remote;
    try {
      remote = await ark(`/contents/generations/tasks/${encodeURIComponent(run.taskId)}`, 'GET', undefined, 15000);
      assert(REMOTE_STATES.has(remote.status), '方舟返回了未知任务状态。', 502);
    } catch (error) {
      markCancelled(run, 'local', `查询状态失败：${clean(error.message)}`);
      await changed();
      return run;
    }
    if (run.kind === '3d' && remote.status === 'succeeded' && typeof remote.content?.file_url === 'string') {
      run.status = 'succeeded';
      delete run.error;
      delete run.pollError;
      delete run.cancelMode;
      delete run.cancelMessage;
      pollFailures.delete(run.id);
      nextPoll.delete(run.id);
      run.result = {
        remoteUrl: remote.content.file_url,
        fileformat: remote.fileformat || run.parameters?.fileformat || 'glb',
        ...(remote.subdivisionlevel ? { subdivisionlevel: remote.subdivisionlevel } : {}),
        usage: remote.usage,
        cacheStatus: 'pending',
      };
      run.updatedAt = new Date().toISOString();
      await changed();
      background(() => cacheModel3d(run));
      return run;
    }
    if (run.kind !== '3d' && remote.status === 'succeeded' && typeof remote.content?.video_url === 'string') {
      run.status = 'succeeded';
      delete run.error;
      delete run.pollError;
      delete run.cancelMode;
      delete run.cancelMessage;
      pollFailures.delete(run.id);
      nextPoll.delete(run.id);
      run.result = buildVideoResult(remote, run);
      run.updatedAt = new Date().toISOString();
      await changed();
      background(() => cacheVideo(run));
      return run;
    }
    if (remote.status === 'cancelled') {
      markCancelled(run, 'remote');
      await changed();
      return run;
    }
    if (remote.status === 'failed' || remote.status === 'expired') {
      run.status = remote.status;
      delete run.pollError;
      delete run.cancelMode;
      delete run.cancelMessage;
      pollFailures.delete(run.id);
      nextPoll.delete(run.id);
      if (remote.error) run.error = { code: clean(remote.error.code), message: clean(remote.error.message) };
      run.updatedAt = new Date().toISOString();
      await changed();
      return run;
    }
    if (remote.status === 'running') {
      markCancelled(run, 'local');
      await changed();
      return run;
    }
    if (remote.status !== 'queued') {
      markCancelled(run, 'local', '方舟返回了未就绪的结果状态');
      await changed();
      return run;
    }
    try {
      await ark(`/contents/generations/tasks/${encodeURIComponent(run.taskId)}`, 'DELETE', undefined, 15000);
      markCancelled(run, 'remote');
      await changed();
      return run;
    } catch (error) {
      // 若在 GET 与 DELETE 的极短间隔内进入 running 或遇到网络异常，保留 taskId 并降级为本地停止。
      markCancelled(run, 'local', clean(error.message));
      await changed();
      return run;
    }
  }
  async function submit(run, controller = new AbortController()) {
    let sent = false;
    try {
      const payload = run.kind === '3d' ? await model3dPayloadFor(run, controller.signal) : await payloadFor(run, controller.signal);
      if (controller.signal.aborted || cancelling.has(run.id)) {
        markCancelled(run, 'before_submit');
        await changed();
        return;
      }
      sent = true;
      const result = await ark('/contents/generations/tasks', 'POST', payload, videoSubmitTimeout, controller.signal);
      assert(typeof result.id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(result.id), '方舟未返回有效的任务 ID。', 502);
      run.taskId = result.id;
      if (controller.signal.aborted || cancelling.has(run.id)) {
        await cancelQueuedVideoTask(run);
        return;
      }
      run.status = 'queued';
      run.updatedAt = new Date().toISOString();
      clearRunSubmission(run.id, controller);
      await changed();
      if (cancelling.has(run.id) || run.status !== 'queued') return;
      await poll(run);
    } catch (error) {
      if (controller.signal.aborted) {
        markCancelled(run, sent ? 'local_submit' : 'before_submit');
        await changed();
        return;
      }
      // An ambiguous POST must never be silently retried: it may already be billable.
      run.status = !sent || (error instanceof AppError && error.status >= 400 && error.status < 500) ? 'failed' : 'unknown';
      run.error = { message: clean(error.message), code: errorCodeFor(error, sent ? 'SubmissionUncertain' : 'SubmissionPreparationFailed') };
      run.updatedAt = new Date().toISOString();
      await changed();
    } finally {
      clearRunSubmission(run.id, controller);
    }
  }
  async function submitImage(run, controller = new AbortController()) {
    let sent = false;
    try {
      const images = [];
      for (const asset of run.assets) {
        if (controller.signal.aborted) throw controller.signal.reason;
        const bytes = await readFile(join(dataDir, 'uploads', asset.filename), { signal: controller.signal });
        images.push(`data:${asset.mime};base64,${bytes.toString('base64')}`);
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      const { resolution, ratio, output_format, background: imageBackground, watermark } = run.parameters;
      const payload = {
        model: run.model, prompt: run.prompt,
        size: ratio === 'auto' ? resolution : IMAGE_SIZES[resolution][ratio],
        output_format, background: imageBackground, watermark, response_format: 'url',
        ...(images.length ? { image: images.length === 1 ? images[0] : images } : {}),
      };
      run.status = 'running';
      run.updatedAt = new Date().toISOString();
      await changed();
      if (controller.signal.aborted) throw controller.signal.reason;
      sent = true;
      // Seedream 5.5 returns the finished image in this response. It has no
      // video-style task ID, polling endpoint or stream of partial images.
      const result = await ark('/images/generations', 'POST', payload, imageTimeout, controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      if (result.error || result.data?.[0]?.error) {
        const error = result.error || result.data[0].error;
        throw new AppError(422, clean(error.message), error.code || 'ImageGenerationFailed');
      }
      const item = result.data?.[0];
      assert(typeof item?.url === 'string', '方舟未返回有效的图片地址。', 502);
      const remote = new URL(item.url);
      assert(remote.protocol === 'https:' || (apiBase !== API_BASE && remote.protocol === 'http:'), '图片地址协议不受支持。', 502);
      if (controller.signal.aborted) throw controller.signal.reason;
      run.result = { remoteUrl: item.url, size: item.size, output_format: item.output_format || output_format, background: item.background || imageBackground, usage: result.usage, cacheStatus: 'pending' };
      run.status = 'succeeded';
      run.updatedAt = new Date().toISOString();
      clearRunSubmission(run.id, controller);
      await changed();
      await cacheImage(run);
    } catch (error) {
      if (controller.signal.aborted) {
        markCancelled(run, sent ? 'local' : 'before_submit');
        await changed();
        return;
      }
      run.status = !sent || (error instanceof AppError && error.status >= 400 && error.status < 500) ? 'failed' : 'unknown';
      run.error = { message: clean(error.message), code: errorCodeFor(error, sent ? 'ImageResultUncertain' : 'ImagePreparationFailed') };
      run.updatedAt = new Date().toISOString();
      await changed();
    } finally {
      clearRunSubmission(run.id, controller);
    }
  }
  async function downloadRemoteFile(remoteUrl, targetPath, maxBytes, label) {
    const remote = new URL(remoteUrl);
    assert(remote.protocol === 'https:' || (apiBase !== API_BASE && remote.protocol === 'http:'), `${label}地址协议不受支持。`);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]);
    const response = await fetch(remote, { signal });
    assert(response.ok && response.body, `${label}保存失败（HTTP ${response.status}）。`, 502);
    assert(!response.headers.get('content-length') || Number(response.headers.get('content-length')) <= maxBytes, `${label}超过本地保存大小上限。`);
    let length = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        length += chunk.length;
        callback(length > maxBytes ? new Error(`${label}超过本地保存大小上限。`) : null, chunk);
      },
    });
    const temporary = `${targetPath}.part`;
    try {
      await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(temporary, { mode: 0o600 }), { signal });
      assert(length > 0, `${label}文件为空。`, 502);
      await rename(temporary, targetPath);
      return { size: length, contentType: response.headers.get('content-type') || '' };
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
  async function audioPayloadFor(run, signal) {
    const p = run.parameters;
    const taskType = p.taskType || 'generate';
    const content = [];
    if (taskType !== 'dubbing' && run.prompt) {
      content.push({ type: 'text', text: run.prompt });
    }
    let hasVideo = false;
    for (const asset of run.assets) {
      if (signal?.aborted) throw signal.reason;
      if (asset.kind === 'voice') {
        assert(isValidVoiceUri(asset.voiceUri), '参考音色 ID 格式无效。');
        content.push({ type: 'audio_url', audio_url: { url: asset.voiceUri }, role: 'reference_audio' });
      } else if (asset.kind === 'audio') {
        let url;
        if (asset.remoteUrl) {
          url = await resolveVideoReferenceUrl(asset, signal);
        } else {
          const bytes = await readFile(join(dataDir, 'uploads', asset.filename), signal ? { signal } : undefined);
          const format = asset.mime === 'audio/mpeg' || asset.mime === 'audio/mp3' || asset.filename.endsWith('.mp3') ? 'mp3' : 'wav';
          url = `data:audio/${format};base64,${bytes.toString('base64')}`;
        }
        content.push({ type: 'audio_url', audio_url: { url }, role: taskType === 'separate' ? 'separate_audio' : 'reference_audio' });
      } else if (asset.kind === 'video') {
        hasVideo = true;
        const videoUrl = await resolveVideoReferenceUrl(asset, signal);
        assert(typeof videoUrl === 'string' && (/^https?:\/\//i.test(videoUrl) || /^tos:\/\//i.test(videoUrl)), '视频访问链接无效，请重新上传。');
        content.push({ type: 'video_url', video_url: { url: videoUrl }, role: taskType === 'dubbing' ? 'dubbing_video' : 'reference_video' });
      } else {
        throw new AppError(400, '音频生成不支持参考图片，请先移除参考图片。');
      }
    }
    const audio_config = { sample_rate: p.sample_rate };
    if (taskType === 'generate') {
      // 输出成品视频时，官方文档明确要求不要传 speech_rate，避免音画不同步。
      if (!(p.include_video && hasVideo) && p.speech_rate !== 0) audio_config.speech_rate = p.speech_rate;
      if (p.loudness_rate !== 0) audio_config.loudness_rate = p.loudness_rate;
      if (p.pitch_rate !== 0) audio_config.pitch_rate = p.pitch_rate;
    }
    const include = [];
    if (p.include_video && (taskType === 'dubbing' || hasVideo)) include.push('video_url');
    if (taskType !== 'separate') {
      if (p.include_subtitles_srt) include.push('subtitles.srt');
      if (p.include_subtitles_jsonl) include.push('subtitles.jsonl');
    }
    if (taskType === 'dubbing') {
      if (p.include_subtitles_source_srt) include.push('subtitles_source.srt');
      if (p.include_subtitles_source_jsonl) include.push('subtitles_source.jsonl');
    }
    const payload = {
      model: run.model,
      content,
      output_format: p.output_format || 'wav',
      audio_config,
      watermark: Boolean(p.watermark),
      ...(include.length ? { include } : {}),
    };
    if (taskType === 'dubbing') {
      payload.dubbing_config = {
        target_language: p.target_language,
        ...(p.dialogue_enhancement && p.dialogue_enhancement !== 'off' ? { dialogue_enhancement: p.dialogue_enhancement } : {}),
        ...(p.custom_subtitle_url ? { custom_subtitle: { format: 'srt', url: p.custom_subtitle_url } } : {}),
        ...(p.glossaries?.length ? { glossaries: p.glossaries } : {}),
      };
    }
    return payload;
  }
  async function submitAudio(run, controller = new AbortController()) {
    let sent = false;
    try {
      const payload = await audioPayloadFor(run, controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      run.status = 'running';
      run.updatedAt = new Date().toISOString();
      await changed();
      if (controller.signal.aborted) throw controller.signal.reason;
      sent = true;
      // Seed Audio 1.5 使用同步 Content Generation 接口，无任务轮询 ID；视频翻配最长可能达 10 分钟级。
      const result = await ark('/contents/generations', 'POST', payload, audioTimeout, controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      if (result.error) {
        throw new AppError(422, clean(result.error.message), result.error.code || 'AudioGenerationFailed');
      }
      const rawAudios = Array.isArray(result.content?.audios) ? result.content.audios : [];
      const audios = [];
      for (const item of rawAudios) {
        if (typeof item?.url !== 'string') continue;
        assert(isAllowedRemoteProtocol(item.url, apiBase), '音频下载地址协议不受支持。', 502);
        audios.push({
          remoteUrl: item.url,
          ...(item.type ? { type: item.type } : {}),
          ...(item.description ? { description: clean(item.description) } : {}),
        });
      }
      const videoRemoteUrl = typeof result.content?.video_url === 'string' ? result.content.video_url : undefined;
      if (videoRemoteUrl) assert(isAllowedRemoteProtocol(videoRemoteUrl, apiBase), '生成视频下载地址协议不受支持。', 502);
      assert(audios.length > 0 || Boolean(videoRemoteUrl), '方舟未返回有效的音频或视频产物地址。', 502);
      const parseSubtitles = list => {
        if (!Array.isArray(list)) return [];
        const items = [];
        for (const item of list) {
          if (typeof item?.url !== 'string' || !['srt', 'jsonl'].includes(item.format)) continue;
          assert(isAllowedRemoteProtocol(item.url, apiBase), '字幕下载地址协议不受支持。', 502);
          items.push({ format: item.format, remoteUrl: item.url });
        }
        return items;
      };
      const subtitles = parseSubtitles(result.content?.subtitles);
      const subtitlesSource = parseSubtitles(result.content?.subtitles_source);
      const output_format = AUDIO_OUTPUT_FORMATS.has(result.output_format) ? result.output_format : (run.parameters.output_format || 'wav');
      if (controller.signal.aborted) throw controller.signal.reason;
      run.result = {
        ...(result.id ? { responseId: String(result.id) } : {}),
        audios,
        ...(videoRemoteUrl ? { videoRemoteUrl } : {}),
        ...(subtitles.length ? { subtitles } : {}),
        ...(subtitlesSource.length ? { subtitlesSource } : {}),
        output_format,
        audio_config: result.audio_config,
        ...(result.dubbing_config ? { dubbing_config: result.dubbing_config } : {}),
        usage: result.usage,
        cacheStatus: 'pending',
      };
      run.status = 'succeeded';
      run.updatedAt = new Date().toISOString();
      clearRunSubmission(run.id, controller);
      await changed();
      await cacheAudio(run);
    } catch (error) {
      if (controller.signal.aborted) {
        markCancelled(run, sent ? 'local' : 'before_submit');
        await changed();
        return;
      }
      run.status = !sent || (error instanceof AppError && error.status >= 400 && error.status < 500) ? 'failed' : 'unknown';
      run.error = { message: clean(error.message), code: errorCodeFor(error, sent ? 'AudioResultUncertain' : 'AudioPreparationFailed') };
      run.updatedAt = new Date().toISOString();
      await changed();
    } finally {
      clearRunSubmission(run.id, controller);
    }
  }
  async function cacheAudio(run) {
    if (!run.result || downloading.has(run.id)) return;
    const hasUnfinished = (run.result.audios || []).some(a => a.remoteUrl && !a.localUrl)
      || Boolean(run.result.videoRemoteUrl && !run.result.videoLocalUrl)
      || (run.result.subtitles || []).some(s => s.remoteUrl && !s.localUrl)
      || (run.result.subtitlesSource || []).some(s => s.remoteUrl && !s.localUrl);
    if (!hasUnfinished) {
      if (run.result.cacheStatus !== 'saved') {
        run.result.cacheStatus = 'saved';
        await changed();
      }
      return;
    }
    downloading.add(run.id);
    run.result.cacheStatus = 'saving';
    delete run.result.cacheError;
    await changed();
    const errors = [];
    const audioExt = AUDIO_OUTPUT_EXT[run.result.output_format] || 'wav';
    try {
      for (let i = 0; i < (run.result.audios || []).length; i++) {
        const track = run.result.audios[i];
        if (!track.remoteUrl || track.localUrl) continue;
        const filename = `${run.id}-track-${i}.${audioExt}`;
        try {
          await downloadRemoteFile(track.remoteUrl, join(dataDir, 'audios', filename), 200 * MB, `音轨 ${i + 1}`);
          track.filename = filename;
          track.localUrl = `/media/audios/${filename}`;
        } catch (error) {
          errors.push(clean(error.message));
        }
      }
      if (run.result.videoRemoteUrl && !run.result.videoLocalUrl) {
        let videoExt = 'mp4';
        try {
          const pathname = new URL(run.result.videoRemoteUrl).pathname.toLowerCase();
          if (pathname.endsWith('.mov')) videoExt = 'mov';
        } catch { /* 默认 mp4 */ }
        const filename = `${run.id}-video.${videoExt}`;
        try {
          await downloadRemoteFile(run.result.videoRemoteUrl, join(dataDir, 'audios', filename), 500 * MB, '配音视频');
          run.result.videoFilename = filename;
          run.result.videoLocalUrl = `/media/audios/${filename}`;
        } catch (error) {
          errors.push(clean(error.message));
        }
      }
      for (const [list, prefix] of [[run.result.subtitles || [], 'sub'], [run.result.subtitlesSource || [], 'src']]) {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (!item.remoteUrl || item.localUrl) continue;
          const filename = `${run.id}-${prefix}-${i}.${item.format}`;
          try {
            await downloadRemoteFile(item.remoteUrl, join(dataDir, 'audios', filename), 20 * MB, '字幕文件');
            item.filename = filename;
            item.localUrl = `/media/audios/${filename}`;
          } catch (error) {
            errors.push(clean(error.message));
          }
        }
      }
      const primaryLocal = run.result.audios?.find(a => a.localUrl)?.localUrl || run.result.videoLocalUrl;
      if (primaryLocal) run.result.localUrl = primaryLocal;
      if (errors.length) {
        run.result.cacheStatus = 'failed';
        run.result.cacheError = errors[0];
      } else {
        run.result.cacheStatus = 'saved';
      }
    } finally {
      downloading.delete(run.id);
      await changed();
    }
  }
  async function referenceFromAudio(run, options = {}) {
    assert(run.kind === 'audio' && run.status === 'succeeded' && run.result, '音频生成完成后才能作为参考素材引用。', 409);
    if (options.kind === 'video') {
      assert(run.result.videoRemoteUrl || run.result.videoLocalUrl, '该音频任务未输出成品视频。', 409);
      const id = `generated-audio-video-${run.id}`;
      const inflight = referencingVideos.get(id);
      if (inflight) return inflight;
      const task = (async () => {
        const storage = activeStorage();
        const existing = db.uploads.find(a => a.id === id);
        const duration = typeof run.result.usage?.final_duration_ms === 'number'
          ? Math.round((run.result.usage.final_duration_ms / 1000) * 100) / 100
          : (typeof run.result.usage?.duration_ms === 'number' ? Math.round((run.result.usage.duration_ms / 1000) * 100) / 100 : undefined);
        const sourceCreatedAt = run.updatedAt || run.createdAt;
        const probe = run.result.videoRemoteUrl ? await probeRemoteVideoUrl(run.result.videoRemoteUrl, sourceCreatedAt) : { ok: false };
        if (probe.ok) {
          let filename = existing?.filename || '';
          let size = probe.contentLength || existing?.size || 0;
          let previewUrl = run.result.videoRemoteUrl;
          if (run.result.videoFilename) {
            const sourcePath = join(dataDir, 'audios', run.result.videoFilename);
            const ext = extname(run.result.videoFilename).slice(1) || 'mp4';
            const targetName = `${id}.${ext}`;
            const targetPath = join(dataDir, 'uploads', targetName);
            try {
              const sourceStat = await stat(sourcePath);
              size = sourceStat.size;
              if (!existing?.filename) {
                const tempPath = `${targetPath}.part`;
                await pipeline(createReadStream(sourcePath), createWriteStream(tempPath, { mode: 0o600 }));
                await rename(tempPath, targetPath);
              }
              filename = targetName;
              previewUrl = `/media/uploads/${targetName}`;
            } catch { /* 继续使用远程地址预览 */ }
          }
          const asset = {
            id,
            kind: 'video',
            filename,
            name: `配音视频-${run.id.slice(0, 8)}.mp4`,
            mime: run.result.videoFilename?.endsWith('.mov') ? 'video/quicktime' : 'video/mp4',
            size,
            ...(duration !== undefined ? { duration } : {}),
            url: previewUrl,
            remoteUrl: run.result.videoRemoteUrl,
            remoteSource: 'ark',
            sourceCreatedAt,
            uploadedAt: existing?.uploadedAt || new Date().toISOString(),
          };
          const idx = db.uploads.findIndex(a => a.id === id);
          if (idx >= 0) db.uploads[idx] = asset;
          else db.uploads.push(asset);
          await save();
          return asset;
        }
        assert(run.result.videoFilename, '该配音视频的方舟临时链接已过期且未保存到本机，请先点击「重新保存」。', 409);
        assert(storage.configured, '该配音视频的方舟临时链接已过期，请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS）后重试。', 400);
        const sourcePath = join(dataDir, 'audios', run.result.videoFilename);
        const ext = extname(run.result.videoFilename).slice(1) || 'mp4';
        const asset = await uploadLocalVideoAssetToStorage({
          id,
          kind: 'video',
          filename: `${id}.${ext}`,
          name: `配音视频-${run.id.slice(0, 8)}.${ext}`,
          mime: ext === 'mov' ? 'video/quicktime' : 'video/mp4',
          ...(duration !== undefined ? { duration } : {}),
        }, sourcePath, storage);
        const idx = db.uploads.findIndex(a => a.id === id);
        if (idx >= 0) db.uploads[idx] = asset;
        else db.uploads.push(asset);
        await save();
        return asset;
      })();
      referencingVideos.set(id, task);
      try { return await task; }
      finally { referencingVideos.delete(id); }
    }
    const trackIndex = Number.isInteger(options.trackIndex) && options.trackIndex >= 0 ? options.trackIndex : 0;
    const track = run.result.audios?.[trackIndex];
    assert(track && track.localUrl && track.filename, '音频保存到本机后才能作为参考音频使用，请稍候或重新保存。', 409);
    const fmt = run.result.output_format || 'wav';
    assert(fmt === 'wav' || fmt === 'mp3', '仅 WAV 和 MP3 格式的生成音频可直接作为参考音频（当前为 ' + fmt.toUpperCase() + '）。', 400);
    const id = `generated-audio-${run.id}-${trackIndex}`;
    const inflight = referencingAudios.get(id);
    if (inflight) return inflight;
    const task = (async () => {
      const existing = db.uploads.find(a => a.id === id);
      if (existing?.filename) {
        try {
          await stat(join(dataDir, 'uploads', existing.filename));
          return existing;
        } catch { /* 本地引用副本缺失时重新复制 */ }
      }
      const sourcePath = join(dataDir, 'audios', track.filename);
      let sourceStat;
      try { sourceStat = await stat(sourcePath); }
      catch { throw new AppError(409, '本机音频文件不存在，请先点击「重新保存」。'); }
      assert(sourceStat.size <= 90 * MB, '该音频超过最大 90MB 参考音频限制。');
      const filename = `${id}.${fmt}`;
      const targetPath = join(dataDir, 'uploads', filename);
      const tempPath = `${targetPath}.part`;
      try {
        await pipeline(createReadStream(sourcePath), createWriteStream(tempPath, { mode: 0o600 }));
        await rename(tempPath, targetPath);
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
      const duration = run.parameters?.taskType === 'separate'
        ? undefined
        : (typeof run.result.usage?.final_duration_ms === 'number'
          ? Math.round((run.result.usage.final_duration_ms / 1000) * 100) / 100
          : (typeof run.result.usage?.duration_ms === 'number' ? Math.round((run.result.usage.duration_ms / 1000) * 100) / 100 : undefined));
      const trackLabel = track.description ? `${track.description.slice(0, 16)}` : `生成音频-${run.id.slice(0, 8)}${run.result.audios.length > 1 ? `-轨${trackIndex + 1}` : ''}`;
      const asset = {
        id,
        kind: 'audio',
        filename,
        name: `${trackLabel}.${fmt}`,
        mime: fmt === 'mp3' ? 'audio/mpeg' : 'audio/wav',
        size: sourceStat.size,
        ...(duration !== undefined ? { duration } : {}),
        url: `/media/uploads/${filename}`,
        uploadedAt: existing?.uploadedAt || new Date().toISOString(),
      };
      const idx = db.uploads.findIndex(a => a.id === id);
      if (idx >= 0) db.uploads[idx] = asset;
      else db.uploads.push(asset);
      await save();
      return asset;
    })();
    referencingAudios.set(id, task);
    try { return await task; }
    finally { referencingAudios.delete(id); }
  }
  async function cacheImage(run) {
    if (!run.result?.remoteUrl || run.result.localUrl || downloading.has(run.id)) return;
    downloading.add(run.id);
    run.result.cacheStatus = 'saving';
    delete run.result.cacheError;
    await changed();
    let temporary;
    try {
      const remote = new URL(run.result.remoteUrl);
      assert(remote.protocol === 'https:' || (apiBase !== API_BASE && remote.protocol === 'http:'), '图片地址协议不受支持。');
      const response = await fetch(remote, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]) });
      assert(response.ok && response.body, `图片保存失败（HTTP ${response.status}）。`, 502);
      assert(!response.headers.get('content-length') || Number(response.headers.get('content-length')) <= 50 * MB, '图片超过本地 50MB 保存上限。');
      const chunks = []; let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        assert(length <= 50 * MB, '图片超过本地 50MB 保存上限。');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks), mime = detectedImage(bytes);
      assert(['image/png', 'image/jpeg'].includes(mime), '方舟图片不是有效的 PNG / JPEG 文件。', 502);
      const { width, height } = dimensions(bytes);
      const filename = `${run.id}.${IMAGE_TYPES[mime]}`;
      const target = join(dataDir, 'images', filename);
      temporary = `${target}.part`;
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, target);
      Object.assign(run.result, { localUrl: `/media/images/${filename}`, filename, output_format: mime === 'image/png' ? 'png' : 'jpeg', width, height, size: `${width}x${height}`, cacheStatus: 'saved' });
    } catch (error) {
      if (temporary) await unlink(temporary).catch(() => {});
      run.result.cacheStatus = 'failed';
      run.result.cacheError = clean(error.message);
    } finally { downloading.delete(run.id); await changed(); }
  }
  async function referenceFromImage(run) {
    assert(run.kind === 'image' && run.status === 'succeeded' && run.result?.localUrl, '图片保存到本机后才能作为参考图使用，请稍候或重新保存。', 409);
    const id = `generated-${run.id}`;
    const inflight = referencingImages.get(id);
    if (inflight) return inflight;
    const task = (async () => {
      const existing = db.uploads.find(a => a.id === id);
      if (existing?.filename) {
        try {
          await stat(join(dataDir, 'uploads', existing.filename));
          return existing;
        } catch { /* 本地引用副本缺失时，从 images 目录重新生成 */ }
      }
      let bytes;
      try { bytes = await readFile(join(dataDir, 'images', run.result.filename)); }
      catch { throw new AppError(409, '本机图片文件不存在，请先点击「重新保存」。'); }
      assert(bytes.length < 30 * MB, '该图片超过参考图的 30MB 限制，请压缩后上传。');
      const mime = detectedImage(bytes);
      assert(IMAGE_TYPES[mime], '无法识别该图片格式，请重新保存后再试。', 409);
      const filename = `${id}.${IMAGE_TYPES[mime]}`;
      const asset = {
        id,
        filename,
        mime,
        size: bytes.length,
        ...dimensions(bytes),
        name: `生成图片-${run.id.slice(0, 8)}.${IMAGE_TYPES[mime]}`,
        url: `/media/uploads/${filename}`,
        uploadedAt: existing?.uploadedAt || new Date().toISOString(),
      };
      const target = join(dataDir, 'uploads', filename);
      const temp = `${target}.part`;
      try {
        await writeFile(temp, bytes, { mode: 0o600 });
        await rename(temp, target);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      const existingIndex = db.uploads.findIndex(a => a.id === id);
      if (existingIndex >= 0) db.uploads[existingIndex] = asset;
      else db.uploads.push(asset);
      await save();
      return asset;
    })();
    referencingImages.set(id, task);
    try { return await task; }
    finally { referencingImages.delete(id); }
  }
  async function referenceFromVideo(run, options = {}) {
    assert((!run.kind || run.kind === 'video') && run.status === 'succeeded' && (run.result?.remoteUrl || run.result?.localUrl), '视频生成完成后才能作为参考素材引用。', 409);
    if (options.kind === 'last_frame') {
      assert(run.result.lastFrameLocalUrl || run.result.lastFrameRemoteUrl, '该视频任务未返回尾帧图像。', 409);
      const id = `generated-last-frame-${run.id}`;
      const inflight = referencingImages.get(id);
      if (inflight) return inflight;
      const task = (async () => {
        const existing = db.uploads.find(a => a.id === id);
        if (existing?.filename) {
          try {
            await stat(join(dataDir, 'uploads', existing.filename));
            return existing;
          } catch { /* 本地副本缺失时重新生成 */ }
        }
        if (!run.result.lastFrameFilename && run.result.lastFrameRemoteUrl) {
          await cacheVideo(run);
        }
        assert(run.result.lastFrameFilename, '尾帧图像尚未保存到本机，请稍候或点击「重新保存」。', 409);
        let bytes;
        try { bytes = await readFile(join(dataDir, 'videos', run.result.lastFrameFilename)); }
        catch { throw new AppError(409, '本机尾帧图像不存在，请先点击「重新保存」。'); }
        assert(bytes.length < 30 * MB, '该尾帧图像超过参考图的 30MB 限制。');
        const mime = detectedImage(bytes);
        assert(IMAGE_TYPES[mime], '无法识别该尾帧图像格式，请重新保存后再试。', 409);
        const filename = `${id}.${IMAGE_TYPES[mime]}`;
        const asset = {
          id,
          filename,
          mime,
          size: bytes.length,
          ...dimensions(bytes),
          name: `视频尾帧-${run.id.slice(0, 8)}.${IMAGE_TYPES[mime]}`,
          url: `/media/uploads/${filename}`,
          uploadedAt: existing?.uploadedAt || new Date().toISOString(),
        };
        const target = join(dataDir, 'uploads', filename);
        const temp = `${target}.part`;
        try {
          await writeFile(temp, bytes, { mode: 0o600 });
          await rename(temp, target);
        } catch (error) {
          await unlink(temp).catch(() => {});
          throw error;
        }
        const existingIndex = db.uploads.findIndex(a => a.id === id);
        if (existingIndex >= 0) db.uploads[existingIndex] = asset;
        else db.uploads.push(asset);
        await save();
        return asset;
      })();
      referencingImages.set(id, task);
      try { return await task; }
      finally { referencingImages.delete(id); }
    }
    const id = `generated-video-${run.id}`;
    const inflight = referencingVideos.get(id);
    if (inflight) return inflight;
    const task = (async () => {
      const storage = activeStorage();
      const existing = db.uploads.find(a => a.id === id);
      const duration = typeof run.result.duration === 'number' && Number.isFinite(run.result.duration)
        ? Math.round(run.result.duration * 100) / 100
        : (typeof run.parameters?.duration === 'number' && run.parameters.duration > 0 ? Math.round(run.parameters.duration * 100) / 100 : undefined);
      const sourceCreatedAt = run.updatedAt || run.createdAt;
      const sourceFilename = videoFilenameFor(run);
      const ext = extname(sourceFilename).slice(1) || videoExtFor(run, run.result.remoteUrl);
      const mime = ext === 'mov' ? 'video/quicktime' : 'video/mp4';

      // 1. 若此前已上传过到当前启用的对象存储桶（OSS / COS / TOS），直接刷新预签名链接复用。
      if (storage.configured && storage.provider === 'oss' && existing?.oss?.key && storage.config.bucket === existing.oss.bucket) {
        existing.remoteUrl = resolveOssAccessUrl({
          ...storage.config,
          region: existing.oss.region || storage.config.region,
          endpoint: existing.oss.endpoint || storage.config.endpoint,
          publicBaseUrl: existing.oss.publicBaseUrl ?? storage.config.publicBaseUrl,
        }, existing.oss.key);
        await save();
        return existing;
      }
      if (storage.configured && storage.provider === 'cos' && existing?.cos?.key && storage.config.bucket === existing.cos.bucket) {
        existing.remoteUrl = resolveCosAccessUrl({
          ...storage.config,
          region: existing.cos.region || storage.config.region,
          endpoint: existing.cos.endpoint || storage.config.endpoint,
          publicBaseUrl: existing.cos.publicBaseUrl ?? storage.config.publicBaseUrl,
        }, existing.cos.key);
        await save();
        return existing;
      }
      if (storage.configured && storage.provider === 'tos' && existing?.tos?.key && storage.config.bucket === existing.tos.bucket) {
        existing.remoteUrl = await resolveTosAccessUrlAsync({
          ...storage.config,
          region: existing.tos.region || storage.config.region,
          endpoint: existing.tos.endpoint || storage.config.endpoint,
          publicBaseUrl: existing.tos.publicBaseUrl ?? storage.config.publicBaseUrl,
        }, existing.tos.key, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]), veBin });
        await save();
        return existing;
      }

      // 2. 优先检查方舟原始临时链接是否仍在有效期内：有效则免上传对象存储直接复用。
      const probe = await probeRemoteVideoUrl(run.result.remoteUrl, sourceCreatedAt);
      if (probe.ok) {
        let filename = existing?.filename || '';
        let size = probe.contentLength || existing?.size || 0;
        let previewUrl = run.result.remoteUrl;
        if (run.result.localUrl) {
          const sourcePath = join(dataDir, 'videos', sourceFilename);
          const targetName = `${id}.${ext}`;
          const targetPath = join(dataDir, 'uploads', targetName);
          try {
            const sourceStat = await stat(sourcePath);
            size = sourceStat.size;
            if (!existing?.filename) {
              const tempPath = `${targetPath}.part`;
              await pipeline(createReadStream(sourcePath), createWriteStream(tempPath, { mode: 0o600 }));
              await rename(tempPath, targetPath);
            }
            filename = targetName;
            previewUrl = `/media/uploads/${targetName}`;
          } catch { /* 本地视频尚未就绪时继续用远程地址预览 */ }
        }
        const asset = {
          id,
          kind: 'video',
          filename,
          name: `生成视频-${run.id.slice(0, 8)}.${ext}`,
          mime,
          size,
          ...(duration !== undefined ? { duration } : {}),
          url: previewUrl,
          remoteUrl: run.result.remoteUrl,
          remoteSource: 'ark',
          sourceCreatedAt,
          uploadedAt: existing?.uploadedAt || new Date().toISOString(),
        };
        const existingIndex = db.uploads.findIndex(a => a.id === id);
        if (existingIndex >= 0) db.uploads[existingIndex] = asset;
        else db.uploads.push(asset);
        await save();
        return asset;
      }

      // 3. 方舟 24 小时临时链接已过期或不可访问：自动回退将本机副本上传至当前启用的对象存储。
      assert(run.result.localUrl, '该历史视频的方舟临时链接已过期且未保存到本机，无法作为参考视频引用。', 409);
      if (!storage.configured) {
        throw new AppError(400, '该历史视频的方舟临时链接已过期，请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），以将本机视频上传后引用。', 'TosRequiredForExpiredVideo');
      }
      const sourcePath = join(dataDir, 'videos', sourceFilename);
      const baseAsset = {
        id,
        kind: 'video',
        filename: `${id}.${ext}`,
        name: `生成视频-${run.id.slice(0, 8)}.${ext}`,
        mime,
        ...(duration !== undefined ? { duration } : {}),
      };
      try {
        const asset = await uploadLocalVideoAssetToStorage(baseAsset, sourcePath, storage);
        const existingIndex = db.uploads.findIndex(a => a.id === id);
        if (existingIndex >= 0) db.uploads[existingIndex] = asset;
        else db.uploads.push(asset);
        await save();
        return asset;
      } catch (error) {
        if (!existing) await unlink(join(dataDir, 'uploads', `${id}.${ext}`)).catch(() => {});
        if (error instanceof AppError) throw error;
        throw new AppError(error.status || 502, clean(error.message || `上传历史视频到${storage.label}失败。`), error.code || 'StorageUploadFailed');
      }
    })();
    referencingVideos.set(id, task);
    try { return await task; }
    finally { referencingVideos.delete(id); }
  }
  async function cacheModel3d(run) {
    if (!run.result?.remoteUrl || run.result.localUrl || downloading.has(run.id)) return;
    downloading.add(run.id);
    run.result.cacheStatus = 'saving';
    delete run.result.cacheError;
    await changed();
    const tempPath = join(dataDir, 'models3d', `${run.id}.download`);
    const extractDir = join(dataDir, 'models3d', run.id);
    try {
      const remote = new URL(run.result.remoteUrl);
      assert(remote.protocol === 'https:' || (apiBase !== API_BASE && remote.protocol === 'http:'), '3D 产物地址协议不受支持。');
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]);
      const response = await fetch(remote, { signal });
      assert(response.ok && response.body, `3D 产物保存失败（HTTP ${response.status}）。`, 502);
      const maxBytes = 500 * MB;
      assert(!response.headers.get('content-length') || Number(response.headers.get('content-length')) <= maxBytes, '3D 产物超过本地 500MB 保存上限。');
      let length = 0;
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          length += chunk.length;
          callback(length > maxBytes ? new Error('3D 产物超过本地 500MB 保存上限。') : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(tempPath, { mode: 0o600 }), { signal });
      assert(length > 0, '3D 产物文件为空。', 502);
      const bytes = await readFile(tempPath);
      if (isZipBuffer(bytes)) {
        const filename = `${run.id}.zip`;
        const finalPath = join(dataDir, 'models3d', filename);
        await rename(tempPath, finalPath);
        run.result.filename = filename;
        run.result.localUrl = `/media/models3d/${filename}`;
        run.result.archive = true;
        run.result.fileSize = bytes.length;
        try {
          await rm(extractDir, { recursive: true, force: true });
          const { files } = await extractZipBuffer(bytes, extractDir);
          const listed = files.map(file => ({
            path: file.path,
            size: file.size,
            url: `/media/models3d/${run.id}/${file.path.split('/').map(encodeURIComponent).join('/')}`,
          }));
          run.result.files = listed;
          const primary = pickPrimary3dModel(files);
          if (primary) {
            run.result.previewFile = primary.path;
            run.result.previewFormat = primary.format;
            run.result.previewUrl = `/media/models3d/${run.id}/${primary.path.split('/').map(encodeURIComponent).join('/')}`;
          }
        } catch (extractError) {
          // 即使解压失败也保留原始 .zip 下载，避免丢失已付费生成的 3D 产物。
          await rm(extractDir, { recursive: true, force: true }).catch(() => {});
          run.result.cacheError = `已保存原始压缩包，但自动解压预览失败：${clean(extractError.message)}`;
        }
        run.result.cacheStatus = 'saved';
      } else {
        const detectedExt = isGlbBuffer(bytes)
          ? 'glb'
          : (MODEL_3D_EXTENSIONS.has((run.result.fileformat || run.parameters?.fileformat || '').toLowerCase())
            ? (run.result.fileformat || run.parameters.fileformat).toLowerCase()
            : 'glb');
        const filename = `${run.id}.${detectedExt}`;
        const finalPath = join(dataDir, 'models3d', filename);
        await rename(tempPath, finalPath);
        const localUrl = `/media/models3d/${filename}`;
        run.result.filename = filename;
        run.result.localUrl = localUrl;
        run.result.archive = false;
        run.result.fileSize = bytes.length;
        run.result.previewFile = filename;
        run.result.previewFormat = detectedExt;
        run.result.previewUrl = localUrl;
        run.result.files = [{ path: filename, size: bytes.length, url: localUrl }];
        run.result.cacheStatus = 'saved';
      }
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      run.result.cacheStatus = 'failed';
      run.result.cacheError = clean(error.message);
    } finally {
      downloading.delete(run.id);
      await changed();
    }
  }
  async function cacheVideo(run) {
    if (!run.result?.remoteUrl || downloading.has(run.id)) return;
    const needsVideo = !run.result.localUrl;
    const needsLastFrame = Boolean(run.result.lastFrameRemoteUrl && !run.result.lastFrameLocalUrl);
    if (!needsVideo && !needsLastFrame) {
      if (run.result.cacheStatus !== 'saved') {
        run.result.cacheStatus = 'saved';
        await changed();
      }
      return;
    }
    downloading.add(run.id);
    run.result.cacheStatus = 'saving';
    delete run.result.cacheError;
    await changed();
    const errors = [];
    try {
      if (needsVideo) {
        const ext = videoExtFor(run, run.result.remoteUrl);
        const filename = `${run.id}.${ext}`;
        const target = join(dataDir, 'videos', filename);
        try {
          const remote = new URL(run.result.remoteUrl);
          // The only source is the trusted Ark task response, never a client-supplied URL.
          assert(remote.protocol === 'https:' || (apiBase !== API_BASE && remote.protocol === 'http:'), '视频地址协议不受支持。');
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]);
          const response = await fetch(remote, { signal });
          assert(response.ok && response.body, `视频保存失败（HTTP ${response.status}）。`, 502);
          assert(!response.headers.get('content-length') || Number(response.headers.get('content-length')) <= 500 * MB, '视频超过本地 500MB 保存上限。');
          let length = 0;
          const limiter = new Transform({ transform(chunk, _encoding, callback) {
            length += chunk.length;
            callback(length > 500 * MB ? new Error('视频超过本地 500MB 保存上限。') : null, chunk);
          } });
          await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(`${target}.part`, { mode: 0o600 }), { signal });
          assert(length > 0, '视频文件为空。', 502);
          await rename(`${target}.part`, target);
          run.result.filename = filename;
          run.result.localUrl = `/media/videos/${filename}`;
        } catch (error) {
          await unlink(`${target}.part`).catch(() => {});
          errors.push(clean(error.message));
        }
      }
      if (needsLastFrame) {
        const tempFrame = join(dataDir, 'videos', `${run.id}-last-frame.download`);
        try {
          await downloadRemoteFile(run.result.lastFrameRemoteUrl, tempFrame, 30 * MB, '尾帧图像');
          const bytes = await readFile(tempFrame);
          const mime = detectedImage(bytes);
          assert(IMAGE_TYPES[mime], '尾帧图像不是有效的图片文件。', 502);
          const frameFilename = `${run.id}-last-frame.${IMAGE_TYPES[mime]}`;
          await rename(tempFrame, join(dataDir, 'videos', frameFilename));
          run.result.lastFrameFilename = frameFilename;
          run.result.lastFrameLocalUrl = `/media/videos/${frameFilename}`;
        } catch (error) {
          await unlink(tempFrame).catch(() => {});
          errors.push(clean(error.message));
        }
      }
      if (errors.length) {
        run.result.cacheStatus = 'failed';
        run.result.cacheError = errors[0];
      } else {
        run.result.cacheStatus = 'saved';
      }
    } finally {
      downloading.delete(run.id);
      await changed();
    }
  }
  async function poll(run) {
    if (run.kind === 'image' || run.kind === 'audio' || !run.taskId || !['queued', 'running'].includes(run.status) || polling.has(run.id) || cancelling.has(run.id)) return;
    polling.add(run.id);
    const pollController = new AbortController();
    pollControllers.set(run.id, pollController);
    try {
      const result = await ark(`/contents/generations/tasks/${encodeURIComponent(run.taskId)}`, 'GET', undefined, 60000, pollController.signal);
      if (pollController.signal.aborted || cancelling.has(run.id) || !['queued', 'running'].includes(run.status)) return;
      assert(REMOTE_STATES.has(result.status), '方舟返回了未知任务状态。', 502);
      run.status = result.status;
      run.updatedAt = new Date().toISOString();
      delete run.pollError;
      pollFailures.delete(run.id);
      if (result.error) run.error = { code: clean(result.error.code), message: clean(result.error.message) };
      if (result.status === 'cancelled') {
        run.cancelMode ??= 'remote';
        run.cancelMessage ??= run.kind === '3d' ? '该 3D 生成任务已在方舟云端取消。' : '该视频生成任务已在方舟云端取消。';
      }
      if (result.status === 'succeeded') {
        if (run.kind === '3d') {
          assert(typeof result.content?.file_url === 'string', '任务已完成，但尚未返回 3D 文件地址。', 502);
          assert(isAllowedRemoteProtocol(result.content.file_url, apiBase), '3D 文件下载地址协议不受支持。', 502);
          run.result = {
            remoteUrl: result.content.file_url,
            fileformat: result.fileformat || run.parameters?.fileformat || 'glb',
            ...(result.subdivisionlevel ? { subdivisionlevel: result.subdivisionlevel } : {}),
            usage: result.usage,
            cacheStatus: 'pending',
          };
        } else {
          assert(typeof result.content?.video_url === 'string', '任务已完成，但尚未返回视频地址。', 502);
          run.result = buildVideoResult(result, run);
        }
      }
      await changed();
      if (run.result) background(() => run.kind === '3d' ? cacheModel3d(run) : cacheVideo(run));
      nextPoll.set(run.id, Date.now() + pollInterval);
    } catch (error) {
      if (pollController.signal.aborted || cancelling.has(run.id) || !['queued', 'running'].includes(run.status)) return;
      // A failed status query says nothing about the outcome of the generation.
      if (run.status === 'succeeded' && !run.result) run.status = 'running';
      const failures = (pollFailures.get(run.id) || 0) + 1;
      pollFailures.set(run.id, failures);
      run.pollError = clean(error.message);
      nextPoll.set(run.id, Date.now() + Math.min(pollInterval * 2 ** Math.min(failures, 4), 60000));
      await changed();
    } finally {
      if (pollControllers.get(run.id) === pollController) pollControllers.delete(run.id);
      polling.delete(run.id);
    }
  }
  async function cancelTask(run) {
    const inflight = cancellingTasks.get(run.id);
    if (inflight) return inflight;
    if (run.status === 'cancelled') return run;
    assert(ACTIVE.has(run.status), '该任务已结束，无法中断。', 409);
    const task = (async () => {
      cancelling.add(run.id);
      const pollController = pollControllers.get(run.id);
      if (pollController) pollController.abort(USER_CANCEL);
      try {
        if (run.kind === 'image' || run.kind === 'audio') {
          const controller = runControllers.get(run.id);
          const operation = runOperations.get(run.id)?.promise;
          if (controller) {
            controller.abort(USER_CANCEL);
            if (operation) await operation;
            return run;
          }
          if (ACTIVE.has(run.status)) {
            markCancelled(run, 'local');
            await changed();
          }
          return run;
        }
        // 视频任务：提交阶段中止本地请求；排队阶段调用方舟 DELETE 取消；运行中仅停止本地等待。
        if (run.status === 'submitting') {
          const controller = runControllers.get(run.id);
          const operation = runOperations.get(run.id)?.promise;
          if (controller) {
            controller.abort(USER_CANCEL);
            if (operation) await operation;
            return run;
          }
          if (run.status === 'submitting') {
            markCancelled(run, 'local_submit');
            await changed();
            return run;
          }
        }
        if (run.status === 'queued') {
          return await cancelQueuedVideoTask(run);
        }
        if (run.status === 'running') {
          markCancelled(run, 'local');
          await changed();
          return run;
        }
        return run;
      } finally {
        cancelling.delete(run.id);
      }
    })();
    cancellingTasks.set(run.id, task);
    try { return await task; }
    finally { cancellingTasks.delete(run.id); }
  }

  for (const run of allRuns()) {
    if (run.status === 'submitting' || ((run.kind === 'image' || run.kind === 'audio') && ACTIVE.has(run.status))) {
      run.status = 'unknown';
      run.error = {
        code: 'InterruptedSubmission',
        message: run.kind === 'image'
          ? '上次生成图片时本地服务中断，无法确认生成结果。请在方舟控制台核对请求记录；本地不会自动重复生成。'
          : run.kind === 'audio'
            ? '上次生成音频时本地服务中断，无法确认生成结果。请在方舟控制台核对请求记录；本地不会自动重复生成。'
            : '上次提交时本地服务中断。请先在方舟控制台确认任务是否已创建，再决定是否重新生成。',
      };
    }
    if (run.result?.cacheStatus === 'saving') run.result.cacheStatus = 'pending';
    if (run.status === 'succeeded' && ['pending', undefined].includes(run.result?.cacheStatus)) {
      if (run.kind === 'audio') background(() => cacheAudio(run));
      else if (run.kind === '3d') { if (!run.result?.localUrl) background(() => cacheModel3d(run)); }
      else if (run.kind === 'image') { if (!run.result?.localUrl) background(() => cacheImage(run)); }
      else if (!run.result?.localUrl || (run.result?.lastFrameRemoteUrl && !run.result?.lastFrameLocalUrl)) background(() => cacheVideo(run));
    }
  }
  await save();
  const editor = await createEditorService({
    dataDir,
    ark,
    hasApiKey: () => Boolean(key()),
    downloadRemoteFile,
    runById,
    cacheVideo,
    cacheAudio,
    clean,
    emitEditor,
    abort,
    audioTimeout,
  });
  const timer = setInterval(() => {
    if (closing) return;
    let available = 4 - polling.size;
    for (const run of allRuns()) {
      if (available <= 0) break;
      if (run.kind !== 'image' && run.kind !== 'audio' && ['queued', 'running'].includes(run.status) && Date.now() >= (nextPoll.get(run.id) || 0) && !polling.has(run.id) && !cancelling.has(run.id)) {
        available--;
        nextPoll.set(run.id, Date.now() + pollInterval);
        background(() => poll(run));
      }
    }
  }, Math.min(1000, pollInterval));
  timer.unref();
  const heartbeat = setInterval(() => { for (const res of listeners) res.write(': heartbeat\n\n'); }, 15000);
  heartbeat.unref();

  async function serveFile(req, res, file, download = false) {
    let metadata;
    try { metadata = await stat(file); }
    catch { throw new AppError(404, '文件不存在。'); }
    const headers = { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    if (download) {
      const prefix = file.includes('/editor/exports/')
        ? 'seedance-edit'
        : file.includes('/images/')
          ? 'seedream'
          : file.includes('/audios/')
            ? 'seedaudio'
            : file.includes('/models3d/')
              ? 'seed3d'
              : 'seedance';
      headers['Content-Disposition'] = `attachment; filename="${prefix}-${file.split('/').pop()}"`;
    }
    const range = req.headers.range;
    let start = 0;
    let end = metadata.size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${metadata.size}` }); res.end(); return; }
      if (!match[1]) start = Math.max(0, metadata.size - Number(match[2]));
      else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), end) : end; }
      if (start > end || start >= metadata.size) { res.writeHead(416, { 'Content-Range': `bytes */${metadata.size}` }); res.end(); return; }
      headers['Content-Range'] = `bytes ${start}-${end}/${metadata.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = createReadStream(file, { start, end });
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    try {
      const host = req.headers.host || '';
      const hostname = new URL(`http://${host}`).hostname;
      assert(['localhost', '127.0.0.1', '[::1]'].includes(hostname), '仅允许从本机访问。', 403);
      assert(!req.headers.origin || req.headers.origin === `http://${host}`, '不允许跨站访问本地服务。', 403);
      assert(req.headers['sec-fetch-site'] !== 'cross-site', '不允许跨站访问本地服务。', 403);
      const url = new URL(req.url, `http://${host}`);
      const path = url.pathname;
      if (await editor.handleRequest(req, res, url, { json, jsonBody, serveFile })) return;
      if (path === '/api/state' && req.method === 'GET') return json(res, 200, snapshot());
      if (path === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
        listeners.add(res);
        res.on('close', () => listeners.delete(res));
        return;
      }
      if (path === '/api/settings' && req.method === 'PUT') {
        const input = await jsonBody(req);
        const updated = { ...settings };
        if (input.apiKey !== undefined) {
          assert(typeof input.apiKey === 'string' && input.apiKey.trim().length >= 8 && input.apiKey.length <= 4096 && !/\s/.test(input.apiKey.trim()), '请填写有效的 API Key。');
          updated.apiKey = input.apiKey.trim();
        }
        if (input.clearKey === true) delete updated.apiKey;
        if (input.model !== undefined) {
          assert(typeof input.model === 'string' && (getModel(input.model.trim()) || /^ep-[\w-]{1,140}$/.test(input.model.trim())), '请选择受支持的 Seedance / Seedream / Seed Audio / 3D 生成模型，或填写 ep- 接入点 ID。');
          updated.model = input.model.trim();
        }
        if (input.modelProfile !== undefined) {
          assert(Boolean(getModel(input.modelProfile)), '请选择接入点实际使用的模型。');
          updated.modelProfile = input.modelProfile;
        }
        if (input.storageProvider !== undefined) {
          assert(['tos', 'cos', 'oss'].includes(input.storageProvider), '对象存储服务商仅支持 tos（火山引擎 TOS）、cos（腾讯云 COS）或 oss（阿里云 OSS）。');
          updated.storageProvider = input.storageProvider;
        }
        if (input.clearTos === true) delete updated.tos;
        if (input.tos !== undefined) {
          updated.tos = validateTosInput(input.tos, updated.tos || {});
        }
        if (input.clearCos === true) delete updated.cos;
        if (input.cos !== undefined) {
          updated.cos = validateCosInput(input.cos, updated.cos || {});
        }
        if (input.clearOss === true) delete updated.oss;
        if (input.oss !== undefined) {
          updated.oss = validateOssInput(input.oss, updated.oss || {});
        }
        const operation = settingsQueue.catch(() => {}).then(() => atomicJSON(settingsPath, updated));
        settingsQueue = operation;
        await operation;
        settings = updated;
        nextPoll.clear();
        emit();
        return json(res, 200, config());
      }
      if (path === '/api/tos/test' && req.method === 'POST') {
        const input = await jsonBody(req);
        const current = effectiveTos();
        const candidate = input.tos ? normalizeTosConfig(validateTosInput(input.tos, current)) : current;
        assert(isTosConfigured(candidate), candidate.authMode === 've' ? '请填写 TOS Bucket、Region 和 Endpoint。' : '请填写完整的 TOS Access Key、Secret Key、Bucket 和 Region。');
        const result = await testTosConnection({ config: candidate, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]), veBin });
        return json(res, 200, result);
      }
      if (path === '/api/cos/test' && req.method === 'POST') {
        const input = await jsonBody(req);
        const current = effectiveCos();
        const candidate = input.cos ? normalizeCosConfig(validateCosInput(input.cos, current)) : current;
        assert(isCosConfigured(candidate), '请填写完整的腾讯云 COS SecretId、SecretKey、Bucket 和 Region。');
        const result = await testCosConnection({ config: candidate, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]) });
        return json(res, 200, result);
      }
      if (path === '/api/oss/test' && req.method === 'POST') {
        const input = await jsonBody(req);
        const current = effectiveOss();
        const candidate = input.oss ? normalizeOssConfig(validateOssInput(input.oss, current)) : current;
        assert(isOssConfigured(candidate), '请填写完整的阿里云 OSS AccessKey ID、AccessKey Secret、Bucket 和 Region。');
        const result = await testOssConnection({ config: candidate, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]) });
        return json(res, 200, result);
      }
      if (path === '/api/uploads/video' && req.method === 'POST') {
        const storage = activeStorage();
        assert(storage.configured, `请先在工作台设置中配置对象存储（当前选择：${storage.label}），才能上传参考视频。`);
        const mime = req.headers['content-type']?.split(';')[0];
        assert(VIDEO_TYPES[mime], '参考视频仅支持 MP4、MOV 格式。', 415);
        const maxVideoUpload = 200 * MB;
        assert(!req.headers['content-length'] || Number(req.headers['content-length']) <= maxVideoUpload, '参考视频不能超过 200MB。', 413);
        const id = randomUUID();
        const ext = VIDEO_TYPES[mime];
        const filename = `${id}.${ext}`;
        const target = join(dataDir, 'uploads', filename);
        const temp = `${target}.part`;
        const hash = createHash('sha256');
        let size = 0;
        let headBytes = Buffer.alloc(0);
        try {
          const inspector = new Transform({
            transform(chunk, _encoding, callback) {
              size += chunk.length;
              if (size > maxVideoUpload) { callback(new AppError(413, '参考视频不能超过 200MB。')); return; }
              if (headBytes.length < 64) {
                headBytes = Buffer.concat([headBytes, chunk.subarray(0, 64 - headBytes.length)]);
              }
              hash.update(chunk);
              callback(null, chunk);
            },
          });
          await pipeline(req, inspector, createWriteStream(temp, { mode: 0o600 }));
          assert(size > 0 && detectedVideo(headBytes), '文件内容不是有效的 MP4 / MOV 视频，请检查后重试。');
          await rename(temp, target);
          const dateFolder = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const objectKey = `${storage.config.prefix}/${dateFolder}/${filename}`;
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]);
          const uploaded = storage.provider === 'cos'
            ? await putFileToCos({
              config: storage.config,
              key: objectKey,
              filePath: target,
              contentType: mime,
              contentLength: size,
              signal,
            })
            : storage.provider === 'oss'
              ? await putFileToOss({
                config: storage.config,
                key: objectKey,
                filePath: target,
                contentType: mime,
                contentLength: size,
                signal,
              })
              : await putFileToTos({
                config: storage.config,
                key: objectKey,
                filePath: target,
                contentType: mime,
                contentLength: size,
                sha256: hash.digest('hex'),
                signal,
                veBin,
              });
          let name = `参考视频.${ext}`;
          try { name = decodeURIComponent(req.headers['x-file-name'] || name).slice(0, 200); } catch { /* 使用默认名称 */ }
          const duration = parseOptionalNumber(req.headers['x-video-duration'], 0.1, 600);
          const width = parseOptionalNumber(req.headers['x-video-width'], 1, 16384);
          const height = parseOptionalNumber(req.headers['x-video-height'], 1, 16384);
          const storageMeta = {
            bucket: storage.config.bucket,
            region: storage.config.region,
            endpoint: storage.config.endpoint,
            key: uploaded.key,
            ...(storage.config.publicBaseUrl ? { publicBaseUrl: storage.config.publicBaseUrl } : {}),
          };
          const asset = {
            id,
            kind: 'video',
            filename,
            name,
            mime,
            size,
            ...(duration !== undefined ? { duration: Math.round(duration * 100) / 100 } : {}),
            ...(width !== undefined ? { width: Math.round(width) } : {}),
            ...(height !== undefined ? { height: Math.round(height) } : {}),
            url: `/media/uploads/${filename}`,
            remoteUrl: uploaded.url,
            remoteSource: storage.provider,
            [storage.provider]: storageMeta,
            uploadedAt: new Date().toISOString(),
          };
          db.uploads.push(asset);
          await save();
          return json(res, 201, asset);
        } catch (error) {
          await unlink(temp).catch(() => {});
          await unlink(target).catch(() => {});
          if (error instanceof AppError) throw error;
          throw new AppError(error.status || 502, clean(error.message || `上传参考视频到${storage.label}失败。`), error.code || 'StorageUploadFailed');
        }
      }
      if (path === '/api/uploads/audio' && req.method === 'POST') {
        const mime = req.headers['content-type']?.split(';')[0];
        assert(AUDIO_UPLOAD_TYPES[mime], '音频仅支持 WAV 或 MP3 格式。', 415);
        const maxAudioUpload = 90 * MB;
        assert(!req.headers['content-length'] || Number(req.headers['content-length']) <= maxAudioUpload, '音频文件不能超过 90MB。', 413);
        const id = randomUUID();
        const ext = AUDIO_UPLOAD_TYPES[mime];
        const normalizedMime = ext === 'mp3' ? 'audio/mpeg' : 'audio/wav';
        const filename = `${id}.${ext}`;
        const target = join(dataDir, 'uploads', filename);
        const temp = `${target}.part`;
        const hash = createHash('sha256');
        let size = 0;
        let headBytes = Buffer.alloc(0);
        try {
          const inspector = new Transform({
            transform(chunk, _encoding, callback) {
              size += chunk.length;
              if (size > maxAudioUpload) { callback(new AppError(413, '音频文件不能超过 90MB。')); return; }
              if (headBytes.length < 32) {
                headBytes = Buffer.concat([headBytes, chunk.subarray(0, 32 - headBytes.length)]);
              }
              hash.update(chunk);
              callback(null, chunk);
            },
          });
          await pipeline(req, inspector, createWriteStream(temp, { mode: 0o600 }));
          const actualMime = detectedAudio(headBytes);
          assert(size > 0 && actualMime === normalizedMime, '文件内容与音频格式不匹配，请选择有效的 WAV 或 MP3 文件。');
          await rename(temp, target);
          let name = `参考音频.${ext}`;
          try { name = decodeURIComponent(req.headers['x-file-name'] || name).slice(0, 200); } catch { /* 使用默认名称 */ }
          const duration = parseOptionalNumber(req.headers['x-audio-duration'], 0.1, 600);
          const asset = {
            id,
            kind: 'audio',
            filename,
            name,
            mime: normalizedMime,
            size,
            ...(duration !== undefined ? { duration: Math.round(duration * 100) / 100 } : {}),
            url: `/media/uploads/${filename}`,
            uploadedAt: new Date().toISOString(),
          };
          // 超过 15MB 的音频（如音频分轨大文件）若已配置对象存储，自动上传并返回访问链接，避免超大 Base64 请求体。
          const storage = activeStorage();
          if (size > 15 * MB && storage.configured) {
            const dateFolder = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            const objectKey = `${storage.config.prefix}/${dateFolder}/${filename}`;
            const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]);
            const uploaded = storage.provider === 'cos'
              ? await putFileToCos({ config: storage.config, key: objectKey, filePath: target, contentType: normalizedMime, contentLength: size, signal })
              : storage.provider === 'oss'
                ? await putFileToOss({ config: storage.config, key: objectKey, filePath: target, contentType: normalizedMime, contentLength: size, signal })
                : await putFileToTos({ config: storage.config, key: objectKey, filePath: target, contentType: normalizedMime, contentLength: size, sha256: hash.digest('hex'), signal, veBin });
            asset.remoteUrl = uploaded.url;
            asset.remoteSource = storage.provider;
            asset[storage.provider] = {
              bucket: storage.config.bucket,
              region: storage.config.region,
              endpoint: storage.config.endpoint,
              key: uploaded.key,
              ...(storage.config.publicBaseUrl ? { publicBaseUrl: storage.config.publicBaseUrl } : {}),
            };
          }
          db.uploads.push(asset);
          await save();
          return json(res, 201, asset);
        } catch (error) {
          await unlink(temp).catch(() => {});
          await unlink(target).catch(() => {});
          if (error instanceof AppError) throw error;
          throw new AppError(error.status || 502, clean(error.message || '上传音频失败。'), error.code || 'AudioUploadFailed');
        }
      }
      if (path === '/api/uploads/voice' && req.method === 'POST') {
        const input = await jsonBody(req);
        const uri = typeof input.uri === 'string' ? input.uri.trim() : '';
        assert(isValidVoiceUri(uri), '音色 ID 格式不正确，请使用 speaker:// 或 file:// 前缀。');
        const voiceSource = uri.startsWith('speaker://') ? 'speaker' : 'file';
        const rawId = uri.slice(uri.indexOf('://') + 3);
        const name = (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : rawId).slice(0, 120);
        const description = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '';
        const id = `voice-${createHash('sha256').update(uri).digest('hex').slice(0, 16)}`;
        const asset = {
          id,
          kind: 'voice',
          filename: '',
          name,
          mime: 'audio/x-voice',
          size: 0,
          url: '',
          voiceUri: uri,
          voiceSource,
          ...(description ? { description } : {}),
          uploadedAt: new Date().toISOString(),
        };
        const existingIndex = db.uploads.findIndex(item => item.id === id);
        if (existingIndex >= 0) db.uploads[existingIndex] = asset;
        else db.uploads.push(asset);
        await save();
        return json(res, 201, asset);
      }
      if (path === '/api/uploads/subtitle' && req.method === 'POST') {
        const storage = activeStorage();
        assert(storage.configured, `请先在工作台设置中配置对象存储（当前选择：${storage.label}），才能上传本地 SRT 字幕文件；或直接填写公网 SRT 链接。`);
        const bytes = await body(req, 5 * MB);
        assert(bytes.length > 0, '字幕文件不能为空。');
        const text = bytes.toString('utf8');
        assert(/-->/.test(text), '文件内容不符合 SRT 字幕格式（缺少时间戳分隔符 -->）。');
        const id = randomUUID();
        const filename = `${id}.srt`;
        const target = join(dataDir, 'uploads', filename);
        try {
          await writeFile(target, bytes, { mode: 0o600 });
          const dateFolder = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const objectKey = `${storage.config.prefix}/${dateFolder}/${filename}`;
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]);
          const uploaded = storage.provider === 'cos'
            ? await putFileToCos({ config: storage.config, key: objectKey, filePath: target, contentType: 'text/plain; charset=utf-8', contentLength: bytes.length, signal })
            : storage.provider === 'oss'
              ? await putFileToOss({ config: storage.config, key: objectKey, filePath: target, contentType: 'text/plain; charset=utf-8', contentLength: bytes.length, signal })
              : await putFileToTos({ config: storage.config, key: objectKey, filePath: target, contentType: 'text/plain; charset=utf-8', contentLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), signal, veBin });
          await unlink(target).catch(() => {});
          return json(res, 201, { url: uploaded.url, size: bytes.length, provider: storage.provider });
        } catch (error) {
          await unlink(target).catch(() => {});
          if (error instanceof AppError) throw error;
          throw new AppError(error.status || 502, clean(error.message || `上传字幕文件到${storage.label}失败。`), error.code || 'SubtitleUploadFailed');
        }
      }
      if (path === '/api/voices/register' && req.method === 'POST') {
        assert(key(), '请先在设置中填写 ARK API Key。', 401);
        const mime = req.headers['content-type']?.split(';')[0];
        assert(AUDIO_UPLOAD_TYPES[mime], '音色注册文件仅支持 WAV 或 MP3 格式。', 415);
        const bytes = await body(req, 15 * MB);
        const ext = AUDIO_UPLOAD_TYPES[mime];
        const normalizedMime = ext === 'mp3' ? 'audio/mpeg' : 'audio/wav';
        assert(bytes.length > 0 && detectedAudio(bytes) === normalizedMime, '文件内容与音频格式不匹配，请选择有效的 WAV 或 MP3 音频。');
        const duration = parseOptionalNumber(req.headers['x-audio-duration'], 0.1, 600);
        if (duration !== undefined) {
          assert(duration >= 2 && duration <= 30, '音色注册音频时长需在 2–30 秒之间。');
        }
        let filename = `voice_sample.${ext}`;
        try { filename = decodeURIComponent(req.headers['x-file-name'] || filename).slice(0, 200); } catch { /* 默认名称 */ }
        let description = '';
        try { description = decodeURIComponent(req.headers['x-voice-description'] || '').trim().slice(0, 500); } catch { /* 空描述 */ }
        const requestedModel = typeof req.headers['x-audio-model'] === 'string' && req.headers['x-audio-model'].trim()
          ? req.headers['x-audio-model'].trim()
          : DEFAULT_AUDIO_MODEL;
        const form = new FormData();
        form.append('purpose', 'voice');
        form.append('model', requestedModel);
        form.append('expire_at', '-1');
        if (description) form.append('description', description);
        form.append('file', new Blob([bytes], { type: normalizedMime }), filename);
        const response = await fetch(`${apiBase}/files`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key()}` },
          body: form,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]),
        });
        const raw = await response.text();
        let data;
        try { data = JSON.parse(raw); }
        catch { throw new AppError(502, `方舟 Files API 返回了非 JSON 响应（HTTP ${response.status}）。`, 'InvalidResponse'); }
        if (!response.ok) throw new AppError(response.status, clean(data.error?.message || data.message || `音色注册失败（HTTP ${response.status}）。`), data.error?.code || `HTTP_${response.status}`);
        assert(typeof data.id === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(data.id), '方舟未返回有效的音色文件 ID。', 502);
        const uri = `file://${data.id}`;
        const voice = {
          id: data.id,
          uri,
          filename: data.filename || filename,
          ...(description || data.description ? { description: description || data.description } : {}),
          model: data.model || requestedModel,
          bytes: data.bytes || bytes.length,
          mime_type: data.mime_type || normalizedMime,
          createdAt: new Date().toISOString(),
        };
        const existingVoiceIdx = db.voices.findIndex(v => v.id === voice.id);
        if (existingVoiceIdx >= 0) db.voices[existingVoiceIdx] = voice;
        else db.voices.unshift(voice);
        const assetId = `voice-${createHash('sha256').update(uri).digest('hex').slice(0, 16)}`;
        const asset = {
          id: assetId,
          kind: 'voice',
          filename: '',
          name: description ? description.slice(0, 28) : filename.replace(/\.[^.]+$/, ''),
          mime: 'audio/x-voice',
          size: 0,
          url: '',
          voiceUri: uri,
          voiceSource: 'file',
          ...(voice.description ? { description: voice.description } : {}),
          uploadedAt: voice.createdAt,
        };
        const existingAssetIdx = db.uploads.findIndex(item => item.id === assetId);
        if (existingAssetIdx >= 0) db.uploads[existingAssetIdx] = asset;
        else db.uploads.push(asset);
        // 保存原始人声样本作为本地免费试听缓存，零 API 费用即时播放
        try {
          const previewPath = join(dataDir, 'voice-previews', `${voicePreviewBaseName(uri)}.${ext}`);
          const tempPreview = `${previewPath}.part`;
          await writeFile(tempPreview, bytes, { mode: 0o600 });
          await rename(tempPreview, previewPath);
        } catch { /* 试听缓存写入失败不影响注册主流程 */ }
        await changed();
        return json(res, 201, { voice, asset });
      }
      if (path === '/api/voices/preview' && req.method === 'POST') {
        const input = await jsonBody(req);
        const uri = typeof input.uri === 'string' ? input.uri.trim() : '';
        return json(res, 200, await getOrCreateVoicePreview(uri));
      }
      const voiceDeleteRoute = path.match(/^\/api\/voices\/([a-zA-Z0-9._-]+)$/);
      if (voiceDeleteRoute && req.method === 'DELETE') {
        const voiceId = voiceDeleteRoute[1];
        const index = db.voices.findIndex(v => v.id === voiceId);
        assert(index >= 0, '未找到该注册音色。', 404);
        const removedUri = db.voices[index]?.uri;
        if (key()) {
          try {
            await ark(`/files/${encodeURIComponent(voiceId)}`, 'DELETE', undefined, 30000);
          } catch (error) {
            if (!(error instanceof AppError && error.status === 404)) throw error;
          }
        }
        db.voices.splice(index, 1);
        await changed();
        if (removedUri) {
          const base = voicePreviewBaseName(removedUri);
          await Promise.allSettled(['mp3', 'wav'].map(e => unlink(join(dataDir, 'voice-previews', `${base}.${e}`)).catch(() => {})));
        }
        return json(res, 200, { ok: true, id: voiceId });
      }
      if (path === '/api/uploads' && req.method === 'POST') {
        const mime = req.headers['content-type']?.split(';')[0];
        assert(IMAGE_TYPES[mime], '仅支持 JPG、PNG、WEBP、GIF 图片。', 415);
        const bytes = await body(req, 30 * MB - 1);
        assert(detectedImage(bytes) === mime, '文件内容与图片格式不匹配，请选择有效图片。');
        const id = randomUUID();
        const filename = `${id}.${IMAGE_TYPES[mime]}`;
        let name = '参考图片';
        try { name = decodeURIComponent(req.headers['x-file-name'] || name).slice(0, 200); } catch { /* use default name */ }
        const asset = { id, filename, name, mime, size: bytes.length, ...dimensions(bytes), url: `/media/uploads/${filename}`, uploadedAt: new Date().toISOString() };
        await writeFile(join(dataDir, 'uploads', filename), bytes, { mode: 0o600 });
        db.uploads.push(asset);
        await save();
        return json(res, 201, asset);
      }
      if (path === '/api/generations' && req.method === 'POST') {
        const input = await jsonBody(req);
        assert(typeof input.requestId === 'string' && /^[a-zA-Z0-9-]{16,100}$/.test(input.requestId), '提交标识无效，请刷新页面重试。');
        const duplicateConversation = db.conversations.find(c => c.runs.some(r => r.requestId === input.requestId));
        if (duplicateConversation) return json(res, 200, { conversationId: duplicateConversation.id, run: duplicateConversation.runs.find(r => r.requestId === input.requestId) });
        assert(key(), '请先在设置中填写 ARK API Key。', 401);
        const selectedModel = input.model || modelId();
        const spec = modelOptions().find(m => m.id === selectedModel);
        assert(spec, '请选择受支持的模型，或先在设置中配置接入点。');
        const validated = spec.kind === 'image'
          ? validateImageGeneration(input, db.uploads, spec)
          : spec.kind === 'audio'
            ? validateAudioGeneration(input, db.uploads, spec, { allowHttpUrl: apiBase !== API_BASE })
            : spec.kind === '3d'
              ? validateModel3dGeneration(input, db.uploads, spec)
              : validateGeneration(input, db.uploads, spec, { storageConfigured: activeStorage().configured });
        let conversation = input.conversationId ? db.conversations.find(c => c.id === input.conversationId) : null;
        if (input.conversationId) assert(conversation, '会话不存在，请新建会话。', 404);
        const now = new Date().toISOString();
        const run = { id: randomUUID(), requestId: input.requestId, kind: spec.kind, ...validated, model: selectedModel, modelProfile: spec.profileId || spec.id, modelName: spec.name, status: 'submitting', createdAt: now, updatedAt: now };
        if (!conversation) {
          const fallbackTitle = spec.kind === 'audio'
            ? (validated.parameters.taskType === 'dubbing'
              ? `视频翻配 · ${DUBBING_LANGUAGES.find(l => l.code === validated.parameters.target_language)?.label || validated.parameters.target_language}`
              : validated.parameters.taskType === 'separate' ? '音频分轨创作' : '音频生成创作')
            : spec.kind === '3d'
              ? `3D 生成 · ${validated.assets[0]?.name?.replace(/\.[^.]+$/, '').slice(0, 14) || spec.name}`
              : (validated.assets.some(a => a.kind === 'video') ? '参考视频创作' : validated.assets.some(a => a.kind === 'audio') ? '参考音频创作' : '参考图片创作');
          conversation = { id: randomUUID(), title: validated.prompt.slice(0, 24) || fallbackTitle, createdAt: now, updatedAt: now, runs: [] };
          db.conversations.unshift(conversation);
        }
        conversation.runs.push(run);
        conversation.updatedAt = now;
        await changed();
        const controller = new AbortController();
        runControllers.set(run.id, controller);
        const promise = background(() => run.kind === 'image' ? submitImage(run, controller) : run.kind === 'audio' ? submitAudio(run, controller) : submit(run, controller));
        runOperations.set(run.id, { controller, promise });
        return json(res, 202, { conversationId: conversation.id, run });
      }
      if (path === '/api/conversations' && req.method === 'DELETE') {
        const runs = allRuns();
        assert(!runs.some(r => ACTIVE.has(r.status) || downloading.has(r.id) || cancelling.has(r.id)), '仍有任务在生成或保存，请完成后再清空。', 409);
        const safeName = name => typeof name === 'string' && /^[\w.-]{1,200}$/.test(name) && !name.startsWith('.') ? name : null;
        const files = new Set();
        const dirs = new Set();
        const usedUploads = new Set();
        for (const run of runs) {
          for (const asset of run.assets) {
            const name = safeName(asset?.filename);
            if (name) { usedUploads.add(asset.id); files.add(join(dataDir, 'uploads', name)); }
          }
          if (run.kind === 'image') {
            const name = safeName(run.result?.filename);
            if (name) files.add(join(dataDir, 'images', name));
          } else if (run.kind === 'audio') {
            for (const track of run.result?.audios || []) {
              const name = safeName(track?.filename);
              if (name) files.add(join(dataDir, 'audios', name));
            }
            const videoName = safeName(run.result?.videoFilename);
            if (videoName) files.add(join(dataDir, 'audios', videoName));
            for (const sub of [...(run.result?.subtitles || []), ...(run.result?.subtitlesSource || [])]) {
              const name = safeName(sub?.filename);
              if (name) files.add(join(dataDir, 'audios', name));
            }
          } else if (run.kind === '3d') {
            const name = safeName(run.result?.filename);
            if (name) files.add(join(dataDir, 'models3d', name));
            if (safeName(run.id)) dirs.add(join(dataDir, 'models3d', run.id));
          } else {
            if (run.result?.localUrl) files.add(join(dataDir, 'videos', videoFilenameFor(run)));
            const lastFrameName = safeName(run.result?.lastFrameFilename);
            if (lastFrameName) files.add(join(dataDir, 'videos', lastFrameName));
          }
        }
        const conversations = db.conversations.length;
        db.conversations = [];
        db.folders = [];
        // Uploads referenced only by the cleared runs go with their files;
        // untouched uploads stay usable in the composer draft.
        db.uploads = db.uploads.filter(asset => !usedUploads.has(asset.id));
        await changed();
        // History is persisted before files are removed, so an interrupted
        // cleanup leaves unreferenced files instead of records pointing at
        // deleted media. ENOENT counts as removed; other failures are logged.
        const results = await Promise.allSettled([
          ...[...files].map(file => unlink(file).catch(error => { if (error?.code !== 'ENOENT') throw error; })),
          ...[...dirs].map(dir => rm(dir, { recursive: true, force: true })),
        ]);
        for (const result of results) if (result.status === 'rejected') console.error('清空记录时删除文件失败:', clean(result.reason?.message));
        return json(res, 200, { ok: true, conversations, files: results.slice(0, files.size).filter(r => r.status === 'fulfilled').length });
      }
      if (path === '/api/folders' && req.method === 'POST') {
        const input = await jsonBody(req);
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        assert(name.length > 0 && name.length <= 80, '文件夹名称需为 1–80 个字符。');
        const now = new Date().toISOString();
        const folder = { id: randomUUID(), name, createdAt: now, updatedAt: now };
        db.folders.push(folder);
        await changed();
        return json(res, 201, folder);
      }
      const folderRoute = path.match(/^\/api\/folders\/([\w-]+)$/);
      if (folderRoute) {
        const folder = db.folders.find(f => f.id === folderRoute[1]);
        assert(folder, '文件夹不存在。', 404);
        if (req.method === 'PATCH') {
          const input = await jsonBody(req);
          assert(typeof input.name === 'string' && input.name.trim().length > 0 && input.name.trim().length <= 80, '文件夹名称需为 1–80 个字符。');
          folder.name = input.name.trim();
          folder.updatedAt = new Date().toISOString();
          await changed();
          return json(res, 200, folder);
        }
        if (req.method === 'DELETE') {
          const members = db.conversations.filter(c => c.folderId === folder.id);
          assert(!members.some(c => c.runs.some(r => ACTIVE.has(r.status) || downloading.has(r.id) || cancelling.has(r.id))), '文件夹内仍有任务在生成或保存，请完成后再删除。', 409);
          const survivors = db.conversations.filter(c => c.folderId !== folder.id);
          const stillUsed = new Set(survivors.flatMap(c => c.runs).flatMap(r => r.assets).map(a => a?.id));
          const safeName = name => typeof name === 'string' && /^[\w.-]{1,200}$/.test(name) && !name.startsWith('.') ? name : null;
          const files = new Set();
          const dirs = new Set();
          const usedUploads = new Set();
          for (const run of members.flatMap(c => c.runs)) {
            for (const asset of run.assets) {
              const name = safeName(asset?.filename);
              if (name) { usedUploads.add(asset.id); if (!stillUsed.has(asset.id)) files.add(join(dataDir, 'uploads', name)); }
            }
            if (run.kind === 'image') {
              const name = safeName(run.result?.filename);
              if (name) files.add(join(dataDir, 'images', name));
            } else if (run.kind === 'audio') {
              for (const track of run.result?.audios || []) {
                const name = safeName(track?.filename);
                if (name) files.add(join(dataDir, 'audios', name));
              }
              const videoName = safeName(run.result?.videoFilename);
              if (videoName) files.add(join(dataDir, 'audios', videoName));
              for (const sub of [...(run.result?.subtitles || []), ...(run.result?.subtitlesSource || [])]) {
                const name = safeName(sub?.filename);
                if (name) files.add(join(dataDir, 'audios', name));
              }
            } else if (run.kind === '3d') {
              const name = safeName(run.result?.filename);
              if (name) files.add(join(dataDir, 'models3d', name));
              if (safeName(run.id)) dirs.add(join(dataDir, 'models3d', run.id));
            } else {
              if (run.result?.localUrl) files.add(join(dataDir, 'videos', videoFilenameFor(run)));
              const lastFrameName = safeName(run.result?.lastFrameFilename);
              if (lastFrameName) files.add(join(dataDir, 'videos', lastFrameName));
            }
          }
          db.conversations = db.conversations.filter(c => c.folderId !== folder.id);
          db.folders.splice(db.folders.indexOf(folder), 1);
          // 与「清空全部」不同：上传素材可能被其他会话复用（再次创作会带回素材 ID），
          // 只有幸存会话不再引用的上传才随文件一起删除。
          db.uploads = db.uploads.filter(asset => !usedUploads.has(asset.id) || stillUsed.has(asset.id));
          await changed();
          // 先持久化再删除文件：中断的清理只留下无引用文件，不会留下指向已删除媒体的记录。
          const results = await Promise.allSettled([
            ...[...files].map(file => unlink(file).catch(error => { if (error?.code !== 'ENOENT') throw error; })),
            ...[...dirs].map(dir => rm(dir, { recursive: true, force: true })),
          ]);
          for (const result of results) if (result.status === 'rejected') console.error('删除文件夹时删除文件失败:', clean(result.reason?.message));
          return json(res, 200, { ok: true, conversations: members.length, files: results.slice(0, files.size).filter(r => r.status === 'fulfilled').length });
        }
      }
      const conversationRoute = path.match(/^\/api\/conversations\/([\w-]+)$/);
      if (conversationRoute) {
        const conversation = db.conversations.find(c => c.id === conversationRoute[1]);
        assert(conversation, '会话不存在。', 404);
        if (req.method === 'PATCH') {
          const input = await jsonBody(req);
          assert(input.title !== undefined || input.folderId !== undefined, '请提供要修改的会话名称或所属文件夹。');
          if (input.title !== undefined) {
            assert(typeof input.title === 'string' && input.title.trim().length > 0 && input.title.trim().length <= 80, '会话名称需为 1–80 个字符。');
            conversation.title = input.title.trim();
          }
          if (input.folderId !== undefined) {
            if (input.folderId === null) delete conversation.folderId;
            else {
              assert(typeof input.folderId === 'string' && db.folders.some(f => f.id === input.folderId), '文件夹不存在。', 404);
              conversation.folderId = input.folderId;
            }
            // 移动是元数据，不更新 updatedAt，避免打乱日期分组与组内排序。
          }
          await changed();
          return json(res, 200, conversation);
        }
        if (req.method === 'DELETE') {
          assert(!conversation.runs.some(r => ACTIVE.has(r.status) || downloading.has(r.id) || cancelling.has(r.id)), '该会话仍有任务在生成或保存，请完成后再删除。', 409);
          db.conversations.splice(db.conversations.indexOf(conversation), 1);
          await changed();
          return json(res, 200, { ok: true });
        }
      }
      const taskRoute = path.match(/^\/api\/tasks\/([\w-]+)\/(refresh|cache|recover|reference|cancel)$/);
      if (taskRoute && req.method === 'POST') {
        const run = runById(taskRoute[1]);
        if (taskRoute[2] === 'reference') {
          let options = {};
          if (req.headers['content-type']?.split(';')[0] === 'application/json') {
            const raw = (await body(req, MB)).toString().trim();
            if (raw) {
              try { options = JSON.parse(raw); }
              catch { throw new AppError(400, 'JSON 格式不正确。'); }
              assert(options && typeof options === 'object' && !Array.isArray(options), '请求格式不正确。');
            }
          }
          assert(run.kind !== '3d', '3D 产物文件不能直接作为图片/视频参考素材；可在 3D 预览中截取视角作为参考图。', 400);
          return json(res, 200, await (run.kind === 'image' ? referenceFromImage(run) : run.kind === 'audio' ? referenceFromAudio(run, options) : referenceFromVideo(run, options)));
        }
        if (taskRoute[2] === 'cancel') return json(res, 200, await cancelTask(run));
        if (taskRoute[2] === 'refresh') { assert(run.kind !== 'image' && run.kind !== 'audio', '图片和音频生成为同步接口，没有独立的状态查询接口。'); await poll(run); }
        if (taskRoute[2] === 'cache') {
          if (run.kind === 'audio') {
            assert(Boolean(run.result?.audios?.length || run.result?.videoRemoteUrl), '尚未生成可保存的音频或视频结果。');
            background(() => cacheAudio(run));
          } else if (run.kind === '3d') {
            assert(run.result?.remoteUrl, '尚未生成可保存的 3D 产物。');
            background(() => cacheModel3d(run));
          } else {
            assert(run.result?.remoteUrl, '尚未生成可保存的结果。');
            background(() => run.kind === 'image' ? cacheImage(run) : cacheVideo(run));
          }
        }
        if (taskRoute[2] === 'recover') {
          const canRecover = run.kind !== 'image' && run.kind !== 'audio' && (run.status === 'unknown' || (run.status === 'cancelled' && (run.cancelMode === 'local' || run.cancelMode === 'local_submit')));
          assert(canRecover, '此任务不支持通过任务 ID 恢复。');
          const input = await jsonBody(req);
          const taskId = input.taskId !== undefined ? input.taskId : run.taskId;
          assert(typeof taskId === 'string' && /^cgt-[a-zA-Z0-9_-]{4,180}$/.test(taskId), '请填写方舟控制台中的 cgt- 任务 ID。');
          run.taskId = taskId;
          run.status = 'queued';
          delete run.error;
          delete run.pollError;
          delete run.cancelMode;
          delete run.cancelMessage;
          pollFailures.delete(run.id);
          nextPoll.delete(run.id);
          run.updatedAt = new Date().toISOString();
          await changed();
          background(() => poll(run));
        }
        return json(res, 200, run);
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const upload = db.uploads.find(a => a.url && a.url === path);
        if (upload) return await serveFile(req, res, join(dataDir, 'uploads', upload.filename));
        const image = allRuns().find(r => r.kind === 'image' && r.result?.localUrl === path);
        if (image) return await serveFile(req, res, join(dataDir, 'images', image.result.filename), url.searchParams.has('download'));
        const video = allRuns().find(r => (!r.kind || r.kind === 'video') && r.result?.localUrl === path);
        if (video) return await serveFile(req, res, join(dataDir, 'videos', videoFilenameFor(video)), url.searchParams.has('download'));
        const lastFrame = allRuns().find(r => (!r.kind || r.kind === 'video') && r.result?.lastFrameLocalUrl === path && r.result?.lastFrameFilename);
        if (lastFrame) return await serveFile(req, res, join(dataDir, 'videos', lastFrame.result.lastFrameFilename), url.searchParams.has('download'));
        if (path.startsWith('/media/models3d/')) {
          const model3dDirect = allRuns().find(r => r.kind === '3d' && r.result?.localUrl === path && r.result?.filename);
          if (model3dDirect) return await serveFile(req, res, join(dataDir, 'models3d', model3dDirect.result.filename), url.searchParams.has('download'));
          for (const run of allRuns()) {
            if (run.kind !== '3d' || !Array.isArray(run.result?.files)) continue;
            const matchedFile = run.result.files.find(item => item?.url === path);
            if (matchedFile && typeof matchedFile.path === 'string') {
              const target = run.result.archive
                ? join(dataDir, 'models3d', run.id, ...matchedFile.path.split('/'))
                : join(dataDir, 'models3d', matchedFile.path);
              return await serveFile(req, res, target, url.searchParams.has('download'));
            }
          }
        }
        if (path.startsWith('/media/voice-previews/')) {
          const match = path.match(/^\/media\/voice-previews\/(voice-[a-f0-9]{24}\.(?:mp3|wav))$/);
          if (match) return await serveFile(req, res, join(dataDir, 'voice-previews', match[1]));
        }
        if (path.startsWith('/media/audios/')) {
          const requestedName = path.slice('/media/audios/'.length);
          const matchedAudioFile = allRuns()
            .filter(r => r.kind === 'audio' && r.result)
            .flatMap(r => [
              ...(r.result.audios || []).map(t => t.filename),
              r.result.videoFilename,
              ...(r.result.subtitles || []).map(s => s.filename),
              ...(r.result.subtitlesSource || []).map(s => s.filename),
            ])
            .find(name => name && name === requestedName);
          if (matchedAudioFile) return await serveFile(req, res, join(dataDir, 'audios', matchedAudioFile), url.searchParams.has('download'));
        }
        // Static files are explicitly allowlisted; settings and history are never exposed.
        const staticFiles = new Set(['/index.html', '/build/app.js', '/build/app.css', '/assets/mountains.svg', '/assets/bottle.svg', '/assets/moon.svg', '/assets/mark.svg']);
        const resource = path === '/' ? '/index.html' : path;
        if (staticFiles.has(resource)) return await serveFile(req, res, join(PUBLIC, resource));
        if (/^\/build\/chunks\/[a-zA-Z0-9._-]+\.js$/.test(resource)) return await serveFile(req, res, join(PUBLIC, resource));
      }
      throw new AppError(404, '页面或接口不存在。');
    } catch (error) {
      if (res.headersSent) return res.end();
      const isExpected = error instanceof AppError || (typeof error?.status === 'number' && error.status >= 400 && error.status < 600);
      const status = isExpected ? error.status : 500;
      json(res, status, { error: { message: isExpected ? clean(error.message) : '本地服务发生错误，请查看终端。', code: isExpected ? (error.code || '') : 'LocalError' } });
      if (!isExpected) console.error(clean(error.message));
    }
  });
  server.requestTimeout = 300000;
  return {
    server,
    async close() {
      closing = true;
      clearInterval(timer);
      clearInterval(heartbeat);
      abort.abort();
      for (const listener of listeners) listener.end();
      await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
      await editor.close();
      while (operations.size) await Promise.allSettled([...operations]);
      await saveQueue;
      await settingsQueue;
    },
  };
}
