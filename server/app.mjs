import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, stat, unlink } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { imageSize } from 'image-size';
import { MODELS, ALL_MODELS, IMAGE_MODELS, IMAGE_SIZES, DEFAULT_MODEL, getModel } from '../public/models.js';
import { defaultTosEndpoint, isTosConfigured, normalizeTosConfig, putFileToTos, resolveTosAccessUrlAsync, testTosConnection } from './tos.mjs';
import { defaultCosEndpoint, isCosConfigured, normalizeCosConfig, putFileToCos, resolveCosAccessUrl, testCosConnection } from './cos.mjs';
import { defaultOssEndpoint, isOssConfigured, normalizeOssConfig, normalizeOssRegion, putFileToOss, resolveOssAccessUrl, testOssConnection } from './oss.mjs';

export const MODEL = DEFAULT_MODEL;
const API_BASE = 'https://ark.cn-beijing.volces.com/api/v3';
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const MB = 1024 * 1024;
const ACTIVE = new Set(['submitting', 'queued', 'running']);
const REMOTE_STATES = new Set(['queued', 'running', 'succeeded', 'failed', 'expired', 'cancelled']);
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const OMNI_TASK_TYPES = new Set(['reference', 'edit', 'extend', 'auto']);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

class AppError extends Error {
  constructor(status, message, code = '') { super(message); this.status = status; this.code = code; }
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
  assert(assets.every(item => item.kind !== 'video'), '图片生成不支持参考视频，请先移除参考视频。');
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
export function validateGeneration(input, uploads, spec = MODELS[0]) {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  assert(prompt.length <= 10000, '提示词过长，请控制在 10,000 字以内。');
  const ids = input.assetIds ?? [];
  const maxImages = Math.max(spec.maxReferences, spec.frameImages);
  const maxVideos = spec.maxVideoReferences ?? 0;
  assert(Array.isArray(ids) && ids.length <= maxImages + maxVideos && ids.every(id => typeof id === 'string'), `${spec.name} 最多支持 ${maxImages + maxVideos} 个参考素材。`);
  const assets = ids.map(id => uploads.find(item => item.id === id));
  assert(assets.every(Boolean), '部分参考素材不存在，请重新上传。');
  const imageAssets = assets.filter(asset => asset.kind !== 'video');
  const videoAssets = assets.filter(asset => asset.kind === 'video');
  validateAssetDimensions(imageAssets);
  assert(prompt || assets.length, '请输入提示词或添加参考素材。');
  const p = input.parameters ?? {};
  assert(p && typeof p === 'object' && !Array.isArray(p), '生成参数格式不正确。');
  const mode = p.mode ?? 'reference';
  assert(['reference', 'frames'].includes(mode), '请选择有效的生成模式。');
  if (mode === 'frames') {
    assert(videoAssets.length === 0, '首尾帧模式不支持参考视频，请切换到多模态参考模式。');
    assert(imageAssets.length >= 1 && imageAssets.length <= spec.frameImages, `此模型的首帧模式需要 1–${spec.frameImages} 张图片。`);
  } else {
    assert(imageAssets.length <= spec.maxReferences, spec.maxReferences ? `${spec.name} 最多支持 ${spec.maxReferences} 张参考图。` : '该模型不支持多图参考，请使用首帧或首尾帧模式。');
    if (videoAssets.length > 0) {
      assert(maxVideos > 0, `${spec.name} 不支持参考视频。`);
      assert(videoAssets.length <= maxVideos, `${spec.name} 最多支持 ${maxVideos} 个参考视频。`);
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
  const forceAdaptive = (mode === 'frames' && spec.forceAdaptiveFrames) || omniTaskType === 'edit' || omniTaskType === 'extend';
  const ratio = forceAdaptive ? 'adaptive' : (p.ratio ?? '16:9');
  assert(['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'].includes(ratio), '不支持的画面比例。');
  assert(spec.autoDuration || assets.length || ratio !== 'adaptive', 'Seedance 1.0 文生视频不支持自动比例，请选择具体比例。');
  const resolution = p.resolution ?? '720p';
  assert(spec.resolutions.includes(resolution), `${spec.name} 仅支持 ${spec.resolutions.join('、')}。`);
  const duration = omniTaskType === 'edit' ? -1 : (p.duration ?? 5);
  assert(Number.isInteger(duration) && ((spec.autoDuration && duration === -1) || (duration >= spec.minDuration && duration <= spec.maxDuration)), `${spec.name} 视频时长应为 ${spec.minDuration}–${spec.maxDuration} 秒${spec.autoDuration ? '，或选择自动' : ''}。`);
  for (const key of ['generate_audio', 'watermark']) assert(p[key] === undefined || typeof p[key] === 'boolean', `${key} 必须是布尔值。`);
  assert(imageAssets.reduce((n, a) => n + Math.ceil(a.size / 3) * 4, 0) + Buffer.byteLength(prompt) + 10000 < 64 * MB, '参考图片合计过大，Base64 请求不能超过 64MB，请减少图片或压缩后上传。');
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
    },
  };
}

export async function createApp({ dataDir, apiBase = API_BASE, apiKey = '', model = MODEL, modelProfile = MODEL, storageProvider = '', tos = {}, cos = {}, oss = {}, veBin = '', pollInterval = 4000, imageTimeout = 300000 } = {}) {
  for (const dir of [dataDir, join(dataDir, 'uploads'), join(dataDir, 'videos'), join(dataDir, 'images')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, 'history.json');
  const settingsPath = join(dataDir, 'settings.json');
  const db = await loadJSON(dbPath, { conversations: [], uploads: [], folders: [] });
  db.folders ??= []; // 旧版 history.json 没有 folders 键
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
  const snapshot = () => ({ conversations: db.conversations, folders: db.folders, config: config() });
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
  async function changed() { await save(); emit(); }
  function background(fn) {
    const operation = Promise.resolve().then(fn).catch(error => console.error('后台操作失败:', clean(error.message))).finally(() => operations.delete(operation));
    operations.add(operation);
    return operation;
  }
  function allRuns() { return db.conversations.flatMap(c => c.runs); }
  function runById(id) { const run = allRuns().find(r => r.id === id); assert(run, '没有找到这个任务。', 404); return run; }
  async function ark(path, method = 'GET', payload, timeout = 60000, signal) {
    assert(key(), '请先在设置中填写 ARK API Key。');
    const signals = [abort.signal, AbortSignal.timeout(timeout)];
    if (signal) signals.push(signal);
    const response = await fetch(`${apiBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.any(signals),
    });
    const raw = await response.text();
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
  async function payloadFor(run, signal) {
    const content = run.prompt ? [{ type: 'text', text: run.prompt }] : [];
    let imageIndex = 0;
    for (const asset of run.assets) {
      if (signal?.aborted) throw signal.reason;
      if (asset.kind === 'video') {
        const videoUrl = await resolveVideoReferenceUrl(asset, signal);
        assert(typeof videoUrl === 'string' && /^https?:\/\//i.test(videoUrl), '参考视频访问链接无效，请重新上传。');
        content.push({ type: 'video_url', video_url: { url: videoUrl }, role: 'reference_video' });
      } else {
        const bytes = await readFile(join(dataDir, 'uploads', asset.filename), signal ? { signal } : undefined);
        content.push({ type: 'image_url', image_url: { url: `data:${asset.mime};base64,${bytes.toString('base64')}` }, role: run.parameters.mode === 'frames' ? (imageIndex ? 'last_frame' : 'first_frame') : 'reference_image' });
        imageIndex++;
      }
    }
    const { mode, omniTaskType, ...parameters } = run.parameters;
    const spec = getModel(run.modelProfile || run.model) || MODELS[0];
    if (!spec.audio) delete parameters.generate_audio;
    return { model: run.model, content, ...parameters, ...(spec.omniType && mode === 'reference' && run.assets.length ? { omni_reference_task_type: omniTaskType || 'reference' } : {}) };
  }
  function cancelMessageFor(run, mode, detail = '') {
    if (run.kind === 'image') {
      if (mode === 'before_submit') return '已在发送请求前手动中断，未调用方舟图片生成接口，不会产生计费。';
      return '已断开本地生图请求连接。方舟图片生成接口为同步请求，暂不支持云端取消；若云端已完成推理，仍可能产生计费。';
    }
    if (mode === 'before_submit') return '已在提交前手动中断，未向方舟创建视频生成任务，不会产生计费。';
    if (mode === 'local_submit') return '已中止本地提交等待。请求可能已到达方舟，请留意方舟控制台任务列表；若已创建任务，可用任务 ID 恢复追踪。';
    if (mode === 'remote') return '已取消方舟云端排队中的视频生成任务，不会进入生成或计费。';
    if (detail) return `无法取消方舟云端任务（${detail}），已停止本地等待与轮询。云端任务仍可能继续执行并计费，如需获取结果可点击「继续追踪」。`;
    return '方舟 API 仅支持取消排队中的任务，暂不支持取消已进入生成中的视频任务。已停止本地等待与轮询，云端任务仍可能继续执行并计费；如需获取结果可点击「继续追踪」。';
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
    if (remote.status === 'succeeded' && typeof remote.content?.video_url === 'string') {
      run.status = 'succeeded';
      delete run.error;
      delete run.pollError;
      delete run.cancelMode;
      delete run.cancelMessage;
      pollFailures.delete(run.id);
      nextPoll.delete(run.id);
      run.result = { remoteUrl: remote.content.video_url, resolution: remote.resolution, ratio: remote.ratio, duration: remote.duration, seed: remote.seed, usage: remote.usage, cacheStatus: 'pending' };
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
      const payload = await payloadFor(run, controller.signal);
      if (controller.signal.aborted || cancelling.has(run.id)) {
        markCancelled(run, 'before_submit');
        await changed();
        return;
      }
      sent = true;
      const result = await ark('/contents/generations/tasks', 'POST', payload, 60000, controller.signal);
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
      run.status = error instanceof AppError && error.status >= 400 && error.status < 500 ? 'failed' : 'unknown';
      run.error = { message: clean(error.message), code: error.code || 'SubmissionUncertain' };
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
      run.error = { message: clean(error.message), code: error.code || (sent ? 'ImageResultUncertain' : 'ImagePreparationFailed') };
      run.updatedAt = new Date().toISOString();
      await changed();
    } finally {
      clearRunSubmission(run.id, controller);
    }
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
  async function referenceFromVideo(run) {
    assert(run.kind !== 'image' && run.status === 'succeeded' && (run.result?.remoteUrl || run.result?.localUrl), '视频生成完成后才能作为参考视频引用。', 409);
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
          const sourcePath = join(dataDir, 'videos', `${run.id}.mp4`);
          const targetName = `${id}.mp4`;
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
          name: `生成视频-${run.id.slice(0, 8)}.mp4`,
          mime: 'video/mp4',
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
      const sourcePath = join(dataDir, 'videos', `${run.id}.mp4`);
      const baseAsset = {
        id,
        kind: 'video',
        filename: `${id}.mp4`,
        name: `生成视频-${run.id.slice(0, 8)}.mp4`,
        mime: 'video/mp4',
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
        if (!existing) await unlink(join(dataDir, 'uploads', `${id}.mp4`)).catch(() => {});
        if (error instanceof AppError) throw error;
        throw new AppError(error.status || 502, clean(error.message || `上传历史视频到${storage.label}失败。`), error.code || 'StorageUploadFailed');
      }
    })();
    referencingVideos.set(id, task);
    try { return await task; }
    finally { referencingVideos.delete(id); }
  }
  async function cacheVideo(run) {
    if (!run.result?.remoteUrl || run.result.localUrl || downloading.has(run.id)) return;
    downloading.add(run.id);
    run.result.cacheStatus = 'saving';
    delete run.result.cacheError;
    await changed();
    const target = join(dataDir, 'videos', `${run.id}.mp4`);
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
      run.result.localUrl = `/media/videos/${run.id}.mp4`;
      run.result.cacheStatus = 'saved';
    } catch (error) {
      await unlink(`${target}.part`).catch(() => {});
      run.result.cacheStatus = 'failed';
      run.result.cacheError = clean(error.message);
    } finally {
      downloading.delete(run.id);
      await changed();
    }
  }
  async function poll(run) {
    if (run.kind === 'image' || !run.taskId || !['queued', 'running'].includes(run.status) || polling.has(run.id) || cancelling.has(run.id)) return;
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
        run.cancelMessage ??= '该视频生成任务已在方舟云端取消。';
      }
      if (result.status === 'succeeded') {
        assert(typeof result.content?.video_url === 'string', '任务已完成，但尚未返回视频地址。', 502);
        run.result = { remoteUrl: result.content.video_url, resolution: result.resolution, ratio: result.ratio, duration: result.duration, seed: result.seed, usage: result.usage, cacheStatus: 'pending' };
      }
      await changed();
      if (run.result) background(() => cacheVideo(run));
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
        if (run.kind === 'image') {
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
    if (run.status === 'submitting' || (run.kind === 'image' && ACTIVE.has(run.status))) {
      run.status = 'unknown';
      run.error = { code: 'InterruptedSubmission', message: run.kind === 'image' ? '上次生成图片时本地服务中断，无法确认生成结果。请在方舟控制台核对请求记录；本地不会自动重复生成。' : '上次提交时本地服务中断。请先在方舟控制台确认任务是否已创建，再决定是否重新生成。' };
    }
    if (run.result?.cacheStatus === 'saving') run.result.cacheStatus = 'pending';
    if (run.status === 'succeeded' && !run.result?.localUrl && ['pending', undefined].includes(run.result?.cacheStatus)) background(() => run.kind === 'image' ? cacheImage(run) : cacheVideo(run));
  }
  await save();
  const timer = setInterval(() => {
    if (closing) return;
    let available = 4 - polling.size;
    for (const run of allRuns()) {
      if (available <= 0) break;
      if (run.kind !== 'image' && ['queued', 'running'].includes(run.status) && Date.now() >= (nextPoll.get(run.id) || 0) && !polling.has(run.id) && !cancelling.has(run.id)) {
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
    if (download) headers['Content-Disposition'] = `attachment; filename="${file.includes('/images/') ? 'seedream' : 'seedance'}-${file.split('/').pop()}"`;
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
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    try {
      const host = req.headers.host || '';
      const hostname = new URL(`http://${host}`).hostname;
      assert(['localhost', '127.0.0.1', '[::1]'].includes(hostname), '仅允许从本机访问。', 403);
      assert(!req.headers.origin || req.headers.origin === `http://${host}`, '不允许跨站访问本地服务。', 403);
      assert(req.headers['sec-fetch-site'] !== 'cross-site', '不允许跨站访问本地服务。', 403);
      const url = new URL(req.url, `http://${host}`);
      const path = url.pathname;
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
          assert(typeof input.model === 'string' && (getModel(input.model.trim()) || /^ep-[\w-]{1,140}$/.test(input.model.trim())), '请选择受支持的 Seedance / Seedream 模型，或填写 ep- 接入点 ID。');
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
        const validated = spec.kind === 'image' ? validateImageGeneration(input, db.uploads, spec) : validateGeneration(input, db.uploads, spec);
        let conversation = input.conversationId ? db.conversations.find(c => c.id === input.conversationId) : null;
        if (input.conversationId) assert(conversation, '会话不存在，请新建会话。', 404);
        const now = new Date().toISOString();
        const run = { id: randomUUID(), requestId: input.requestId, kind: spec.kind, ...validated, model: selectedModel, modelProfile: spec.profileId || spec.id, modelName: spec.name, status: 'submitting', createdAt: now, updatedAt: now };
        if (!conversation) {
          conversation = { id: randomUUID(), title: validated.prompt.slice(0, 24) || (validated.assets.some(a => a.kind === 'video') ? '参考视频创作' : '参考图片创作'), createdAt: now, updatedAt: now, runs: [] };
          db.conversations.unshift(conversation);
        }
        conversation.runs.push(run);
        conversation.updatedAt = now;
        await changed();
        const controller = new AbortController();
        runControllers.set(run.id, controller);
        const promise = background(() => run.kind === 'image' ? submitImage(run, controller) : submit(run, controller));
        runOperations.set(run.id, { controller, promise });
        return json(res, 202, { conversationId: conversation.id, run });
      }
      if (path === '/api/conversations' && req.method === 'DELETE') {
        const runs = allRuns();
        assert(!runs.some(r => ACTIVE.has(r.status) || downloading.has(r.id) || cancelling.has(r.id)), '仍有任务在生成或保存，请完成后再清空。', 409);
        const safeName = name => typeof name === 'string' && /^[\w.-]{1,200}$/.test(name) && !name.startsWith('.') ? name : null;
        const files = new Set();
        const usedUploads = new Set();
        for (const run of runs) {
          for (const asset of run.assets) {
            const name = safeName(asset?.filename);
            if (name) { usedUploads.add(asset.id); files.add(join(dataDir, 'uploads', name)); }
          }
          if (run.kind === 'image') {
            const name = safeName(run.result?.filename);
            if (name) files.add(join(dataDir, 'images', name));
          } else if (run.result?.localUrl) files.add(join(dataDir, 'videos', `${run.id}.mp4`));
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
        const results = await Promise.allSettled([...files].map(file => unlink(file).catch(error => { if (error?.code !== 'ENOENT') throw error; })));
        for (const result of results) if (result.status === 'rejected') console.error('清空记录时删除文件失败:', clean(result.reason?.message));
        return json(res, 200, { ok: true, conversations, files: results.filter(r => r.status === 'fulfilled').length });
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
          const usedUploads = new Set();
          for (const run of members.flatMap(c => c.runs)) {
            for (const asset of run.assets) {
              const name = safeName(asset?.filename);
              if (name) { usedUploads.add(asset.id); if (!stillUsed.has(asset.id)) files.add(join(dataDir, 'uploads', name)); }
            }
            if (run.kind === 'image') {
              const name = safeName(run.result?.filename);
              if (name) files.add(join(dataDir, 'images', name));
            } else if (run.result?.localUrl) files.add(join(dataDir, 'videos', `${run.id}.mp4`));
          }
          db.conversations = db.conversations.filter(c => c.folderId !== folder.id);
          db.folders.splice(db.folders.indexOf(folder), 1);
          // 与「清空全部」不同：上传素材可能被其他会话复用（再次创作会带回素材 ID），
          // 只有幸存会话不再引用的上传才随文件一起删除。
          db.uploads = db.uploads.filter(asset => !usedUploads.has(asset.id) || stillUsed.has(asset.id));
          await changed();
          // 先持久化再删除文件：中断的清理只留下无引用文件，不会留下指向已删除媒体的记录。
          const results = await Promise.allSettled([...files].map(file => unlink(file).catch(error => { if (error?.code !== 'ENOENT') throw error; })));
          for (const result of results) if (result.status === 'rejected') console.error('删除文件夹时删除文件失败:', clean(result.reason?.message));
          return json(res, 200, { ok: true, conversations: members.length, files: results.filter(r => r.status === 'fulfilled').length });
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
        if (taskRoute[2] === 'reference') return json(res, 200, await (run.kind === 'image' ? referenceFromImage(run) : referenceFromVideo(run)));
        if (taskRoute[2] === 'cancel') return json(res, 200, await cancelTask(run));
        if (taskRoute[2] === 'refresh') { assert(run.kind !== 'image', '图片生成没有独立的状态查询接口。'); await poll(run); }
        if (taskRoute[2] === 'cache') {
          assert(run.result?.remoteUrl, '尚未生成可保存的结果。');
          background(() => run.kind === 'image' ? cacheImage(run) : cacheVideo(run));
        }
        if (taskRoute[2] === 'recover') {
          const canRecover = run.kind !== 'image' && (run.status === 'unknown' || (run.status === 'cancelled' && (run.cancelMode === 'local' || run.cancelMode === 'local_submit')));
          assert(canRecover, '此任务不支持通过视频任务 ID 恢复。');
          const input = await jsonBody(req);
          const taskId = input.taskId !== undefined ? input.taskId : run.taskId;
          assert(typeof taskId === 'string' && /^cgt-[a-zA-Z0-9_-]{4,180}$/.test(taskId), '请填写方舟控制台中的 cgt- 视频任务 ID。');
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
        const upload = db.uploads.find(a => a.url === path);
        if (upload) return await serveFile(req, res, join(dataDir, 'uploads', upload.filename));
        const image = allRuns().find(r => r.kind === 'image' && r.result?.localUrl === path);
        if (image) return await serveFile(req, res, join(dataDir, 'images', image.result.filename), url.searchParams.has('download'));
        const video = allRuns().find(r => r.kind !== 'image' && r.result?.localUrl === path);
        if (video) return await serveFile(req, res, join(dataDir, 'videos', `${video.id}.mp4`), url.searchParams.has('download'));
        // Static files are explicitly allowlisted; settings and history are never exposed.
        const staticFiles = new Set(['/index.html', '/build/app.js', '/build/app.css', '/assets/mountains.svg', '/assets/bottle.svg', '/assets/moon.svg', '/assets/mark.svg']);
        const resource = path === '/' ? '/index.html' : path;
        if (staticFiles.has(resource)) return await serveFile(req, res, join(PUBLIC, resource));
      }
      throw new AppError(404, '页面或接口不存在。');
    } catch (error) {
      if (res.headersSent) return res.end();
      const status = error instanceof AppError ? error.status : 500;
      json(res, status, { error: { message: error instanceof AppError ? clean(error.message) : '本地服务发生错误，请查看终端。', code: error instanceof AppError ? error.code : 'LocalError' } });
      if (!(error instanceof AppError)) console.error(clean(error.message));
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
      while (operations.size) await Promise.allSettled([...operations]);
      await saveQueue;
      await settingsQueue;
    },
  };
}
