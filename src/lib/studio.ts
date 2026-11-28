import { DEFAULT_MODEL, ALL_MODELS, IMAGE_SIZES } from '../../public/models.js';
import { detectImageMime, makeImageFileName, transcodeImageToPng } from '@/lib/clipboard';
import type { Asset, Draft, ImageParameters, Model, OmniTaskType, Parameters } from '@/types';

export const defaults: Parameters = { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: true, watermark: false };
export const imageDefaults: ImageParameters = { ratio: 'auto', resolution: '2K', output_format: 'png', background: 'auto', watermark: false };
export const isVideoAsset = (asset: Partial<Pick<Asset, 'kind' | 'mime'>>) => asset.kind === 'video' || Boolean(asset.mime?.startsWith('video/'));
export const assetLimit = (model: Model, mode: Parameters['mode']) => model.kind === 'image' ? model.maxReferences : mode === 'frames' || !model.maxReferences ? model.frameImages : model.maxReferences;
export const videoAssetLimit = (model: Model, mode: Parameters['mode']) => model.kind === 'video' && mode === 'reference' ? (model.maxVideoReferences || 0) : 0;
export function assetFitsModel(asset: Partial<Pick<Asset, 'kind' | 'mime' | 'width' | 'height' | 'size' | 'duration'>>, model: Model) {
  if (isVideoAsset(asset)) {
    if (model.kind !== 'video' || !(model.maxVideoReferences > 0)) return false;
    if (typeof asset.size === 'number' && asset.size > (model.maxVideoSizeMB || 200) * 1024 * 1024) return false;
    if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
      if (asset.duration < (model.minVideoDuration || 2) || asset.duration > (model.maxVideoDuration || 30)) return false;
    }
    return true;
  }
  const w = asset.width, h = asset.height;
  if (!w || !h) return true;
  return model.kind === 'image' ? Math.min(w, h) > 14 && w * h <= 36000000 && w / h >= 1 / 16 && w / h <= 16 : Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && w / h >= .4 && w / h <= 2.5;
}
export const activeStatuses = new Set(['submitting', 'queued', 'running']);
export const storage = {
  get<T>(key: string, fallback: T): T { try { return JSON.parse(localStorage.getItem(`seedance:${key}`) || 'null') ?? fallback; } catch { return fallback; } },
  set(key: string, value: unknown) { try { localStorage.setItem(`seedance:${key}`, JSON.stringify(value)); } catch { /* History remains on the server when browser storage is unavailable. */ } },
};
export const draftKey = (id: string | null) => `draft:${id || 'new'}`;
export function readDraft(id: string | null, model = storage.get('selected-model', DEFAULT_MODEL)): Draft {
  const saved = storage.get<Partial<Draft>>(draftKey(id), {});
  return { prompt: saved.prompt || '', assets: saved.assets || [], model: saved.model || model, parameters: { ...defaults, ...saved.parameters }, imageParameters: { ...imageDefaults, ...saved.imageParameters } };
}
export function normalizeDraft(draft: Draft, models: Model[] = ALL_MODELS): Draft {
  const spec = models.find(m => m.id === draft.model) || models[0];
  const p = { ...defaults, ...draft.parameters };
  const imageParameters = { ...imageDefaults, ...draft.imageParameters };
  if (!Object.hasOwn(IMAGE_SIZES, imageParameters.resolution)) imageParameters.resolution = '2K';
  if (imageParameters.ratio !== 'auto' && !Object.hasOwn(IMAGE_SIZES['2K'], imageParameters.ratio)) imageParameters.ratio = 'auto';
  if (imageParameters.background === 'transparent') imageParameters.output_format = 'png';
  if (spec.kind === 'image') return { ...draft, model: spec.id, parameters: p, imageParameters };
  const hasVideos = draft.assets.some(isVideoAsset);
  if (!spec.maxReferences && draft.assets.some(a => !isVideoAsset(a))) p.mode = 'frames';
  if (hasVideos && p.mode === 'frames') p.mode = 'reference';
  if (spec.omniType && p.mode === 'reference' && hasVideos) {
    if (!p.omniTaskType || !['reference', 'edit', 'extend', 'auto'].includes(p.omniTaskType)) p.omniTaskType = 'reference';
  } else {
    delete p.omniTaskType;
  }
  if (!spec.resolutions.includes(p.resolution)) p.resolution = '720p';
  if (!((p.duration === -1 && spec.autoDuration) || (p.duration >= spec.minDuration && p.duration <= spec.maxDuration))) p.duration = 5;
  if ((p.mode === 'frames' && spec.forceAdaptiveFrames) || p.omniTaskType === 'edit' || p.omniTaskType === 'extend') p.ratio = 'adaptive';
  if (p.omniTaskType === 'edit') p.duration = -1;
  if (!spec.autoDuration && p.mode !== 'frames' && p.ratio === 'adaptive') p.ratio = '16:9';
  if (!spec.audio) p.generate_audio = false;
  return { ...draft, model: spec.id, parameters: p, imageParameters };
}
export async function api<T>(path: string, options: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> {
  const isFile = options.body instanceof Blob;
  const response = await fetch(path, {
    method: options.method,
    signal: options.signal,
    headers: { ...(options.body && !isFile ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    body: options.body === undefined ? undefined : isFile ? options.body as Blob : JSON.stringify(options.body),
  });
  let result;
  try { result = await response.json(); } catch { throw new Error('本地服务未返回有效响应，请确认服务正在运行。'); }
  if (!response.ok) throw new Error(result.error?.message || `请求失败（${response.status}）`);
  return result as T;
}
export async function validateImage(file: File, model: Model, options: { pasted?: boolean } = {}): Promise<File> {
  const header = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  const detected = detectImageMime(header);
  let prepared: File;
  if (detected) {
    const name = makeImageFileName(detected, file.name, options.pasted);
    prepared = file.type === detected && file.name === name
      ? file
      : new File([file], name, { type: detected, lastModified: file.lastModified });
  } else if (file.type.startsWith('image/') || options.pasted) {
    // 兼容 macOS TIFF、Windows BMP 等剪贴板截图格式，自动转为 PNG 再校验和上传。
    try {
      prepared = await transcodeImageToPng(file, makeImageFileName('image/png', file.name, true));
    } catch {
      throw new Error('请选择或粘贴有效的 JPG、PNG、WEBP 或 GIF 图片。');
    }
  } else {
    throw new Error('请选择 JPG、PNG、WEBP 或 GIF 图片。');
  }
  if (prepared.size >= 30 * 1024 * 1024) throw new Error(`${prepared.name} 超过单张 30MB 的限制。`);
  const url = URL.createObjectURL(prepared);
  try {
    const image = new Image(); image.src = url; await image.decode();
    const w = image.naturalWidth, h = image.naturalHeight;
    if (!assetFitsModel({ width: w, height: h }, model)) {
      throw new Error(model.kind === 'image'
        ? `${prepared.name}（${w}×${h}px）的宽高需大于 14px、总像素不超过 3600 万、宽高比 1:16–16:1。`
        : `${prepared.name}（${w}×${h}px）的尺寸需为 300–6000px，宽高比 0.4–2.5。`);
    }
  } finally { URL.revokeObjectURL(url); }
  return prepared;
}

function readVideoMetadata(file: File): Promise<{ duration?: number; width?: number; height?: number }> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    const finish = (meta: { duration?: number; width?: number; height?: number }) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
      resolve(meta);
    };
    const timer = window.setTimeout(() => finish({}), 8000);
    video.onloadedmetadata = () => finish({
      duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined,
      width: video.videoWidth > 0 ? video.videoWidth : undefined,
      height: video.videoHeight > 0 ? video.videoHeight : undefined,
    });
    video.onerror = () => finish({});
    video.src = url;
  });
}

// 校验本地参考视频的格式、体积和时长，并读取基础视频元数据供上传至 TOS 时记录。
export async function validateVideo(file: File, model: Model, existingVideos: Asset[] = [], omniTaskType?: OmniTaskType): Promise<{ file: File; mime: 'video/mp4' | 'video/quicktime'; duration?: number; width?: number; height?: number }> {
  if (model.kind !== 'video' || !(model.maxVideoReferences > 0)) {
    throw new Error(`${model.name} 不支持参考视频。`);
  }
  const lower = file.name.toLowerCase();
  const mime: 'video/mp4' | 'video/quicktime' | null =
    file.type === 'video/mp4' || lower.endsWith('.mp4')
      ? 'video/mp4'
      : file.type === 'video/quicktime' || lower.endsWith('.mov')
        ? 'video/quicktime'
        : null;
  if (!mime) throw new Error('参考视频仅支持 MP4 或 MOV 格式。');
  const maxSizeMB = model.maxVideoSizeMB || 200;
  if (file.size > maxSizeMB * 1024 * 1024) throw new Error(`${file.name} 超过 ${model.name} 单个参考视频 ${maxSizeMB}MB 的限制。`);
  const meta = await readVideoMetadata(file);
  if (typeof meta.duration === 'number') {
    const minDur = omniTaskType === 'edit' ? 4 : (model.minVideoDuration || 2);
    const maxDur = model.maxVideoDuration || 30;
    if (meta.duration < minDur || meta.duration > maxDur) {
      throw new Error(`${file.name}（${meta.duration.toFixed(1)} 秒）不满足 ${model.name} 单段 ${minDur}–${maxDur} 秒的时长要求。`);
    }
    const existingDuration = existingVideos.reduce((sum, item) => sum + (item.duration || 0), 0);
    const maxTotal = model.maxTotalVideoDuration || maxDur;
    if (existingDuration + meta.duration > maxTotal + 0.2) {
      throw new Error(`${model.name} 参考视频总时长不能超过 ${maxTotal} 秒。`);
    }
  }
  return { file, mime, ...meta };
}
export const formatVideoDuration = (seconds?: number) => typeof seconds === 'number' && Number.isFinite(seconds) ? `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s` : '';
export const omniTaskLabel = (type?: OmniTaskType) => ({ reference: '参考生视频', edit: '视频编辑', extend: '视频延长', auto: '自动识别' }[type || 'reference']);
export const durationLabel = (value: number) => value === -1 ? '自动时长' : `${value} 秒`;
export const ratioLabel = (value: string) => value === 'adaptive' ? '自动比例' : value;
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';
