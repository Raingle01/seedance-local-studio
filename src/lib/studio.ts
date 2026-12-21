import { DEFAULT_MODEL, ALL_MODELS, IMAGE_SIZES, DUBBING_LANGUAGES } from '../../public/models.js';
import { detectImageMime, makeImageFileName, transcodeImageToPng } from '@/lib/clipboard';
import type { Asset, AudioParameters, AudioTaskType, DialogueEnhancement, Draft, ImageParameters, Model, Model3dMaterial, Model3dMeshMode, Model3dParameters, Model3dSubdivisionLevel, OmniTaskType, Parameters } from '@/types';

export const defaults: Parameters = { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: true, watermark: false, output_format: 'mp4', return_last_frame: false, web_search: false };
export const imageDefaults: ImageParameters = { ratio: 'auto', resolution: '2K', output_format: 'png', background: 'auto', watermark: false };
export const model3dDefaults: Model3dParameters = {
  fileformat: 'glb',
  subdivisionlevel: 'medium',
  material: 'PBR',
  mesh_mode: 'Quad',
  quality_override: null,
  addons: '',
  hd_texture: false,
  use_original_alpha: false,
  TAPose: false,
  seed: null,
  bbox_condition: '',
  resolution: '1536',
  face: 2000000,
  request_type: 3,
  multi_images_bit: '',
};
export const audioDefaults: AudioParameters = {
  taskType: 'generate',
  output_format: 'wav',
  sample_rate: 44100,
  speech_rate: 0,
  loudness_rate: 0,
  pitch_rate: 0,
  include_video: false,
  include_subtitles_srt: false,
  include_subtitles_jsonl: false,
  include_subtitles_source_srt: false,
  include_subtitles_source_jsonl: false,
  watermark: false,
  target_language: 'en',
  dialogue_enhancement: 'off',
  glossaries: [],
  custom_subtitle_url: '',
};
export const isVideoAsset = (asset: Partial<Pick<Asset, 'kind' | 'mime'>>) => asset.kind === 'video' || Boolean(asset.mime?.startsWith('video/'));
export const isVoiceAsset = (asset: Partial<Pick<Asset, 'kind' | 'voiceUri'>>) => asset.kind === 'voice' || Boolean(asset.voiceUri);
export const isAudioAsset = (asset: Partial<Pick<Asset, 'kind' | 'mime' | 'voiceUri'>>) => !isVoiceAsset(asset) && (asset.kind === 'audio' || Boolean(asset.mime?.startsWith('audio/')));
export const isImageAsset = (asset: Partial<Pick<Asset, 'kind' | 'mime' | 'voiceUri'>>) => !isVideoAsset(asset) && !isAudioAsset(asset) && !isVoiceAsset(asset);

export const assetLimit = (model: Model, mode: Parameters['mode']) => {
  if (model.kind === 'image' || model.kind === '3d') return model.maxReferences;
  if (model.kind === 'audio') return 0;
  return mode === 'frames' || !model.maxReferences ? model.frameImages : model.maxReferences;
};
export const videoAssetLimit = (model: Model, mode: Parameters['mode'], audioTaskType: AudioTaskType = 'generate') => {
  if (model.kind === 'audio') return audioTaskType === 'separate' ? 0 : (model.maxVideoReferences || 1);
  return model.kind === 'video' && mode === 'reference' ? (model.maxVideoReferences || 0) : 0;
};
export const audioAssetLimit = (model: Model, audioTaskType: AudioTaskType = 'generate', mode: Parameters['mode'] = 'reference') => {
  if (model.kind === 'video') return mode === 'reference' ? (model.maxAudioReferences || 0) : 0;
  if (model.kind !== 'audio') return 0;
  if (audioTaskType === 'separate') return 1;
  if (audioTaskType === 'dubbing') return 0;
  return model.maxAudioReferences || 6;
};
export function assetFitsModel(asset: Partial<Pick<Asset, 'kind' | 'mime' | 'voiceUri' | 'width' | 'height' | 'size' | 'duration'>>, model: Model, audioTaskType: AudioTaskType = 'generate') {
  if (isVoiceAsset(asset)) {
    return model.kind === 'audio' && audioTaskType === 'generate';
  }
  if (isAudioAsset(asset)) {
    if (model.kind === 'video') {
      if (!(model.maxAudioReferences > 0)) return false;
      const maxSizeMB = model.maxAudioSizeMB || 15;
      if (typeof asset.size === 'number' && asset.size > maxSizeMB * 1024 * 1024) return false;
      if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
        const minDur = model.minAudioDuration || 2;
        const maxDur = model.maxAudioDuration || 30;
        if (asset.duration < minDur || asset.duration > maxDur) return false;
      }
      return true;
    }
    if (model.kind !== 'audio' || audioTaskType === 'dubbing') return false;
    const maxSizeMB = audioTaskType === 'separate' ? (model.maxSeparateAudioSizeMB || 90) : (model.maxAudioSizeMB || 15);
    if (typeof asset.size === 'number' && asset.size > maxSizeMB * 1024 * 1024) return false;
    if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
      const minDur = model.minAudioDuration || 2;
      const maxDur = audioTaskType === 'separate' ? (model.maxSeparateAudioDuration || 360) : (model.maxAudioDuration || 30);
      if (asset.duration < minDur || asset.duration > maxDur) return false;
    }
    return true;
  }
  if (isVideoAsset(asset)) {
    if (model.kind === 'audio') {
      if (audioTaskType === 'separate') return false;
      if (typeof asset.size === 'number' && asset.size > (model.maxVideoSizeMB || 200) * 1024 * 1024) return false;
      if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
        if (asset.duration < (model.minVideoDuration || 4) || asset.duration > (model.maxVideoDuration || 360)) return false;
      }
      if (asset.width && asset.height) {
        const w = asset.width, h = asset.height;
        const pixels = w * h;
        if (Math.min(w, h) < 300 || Math.max(w, h) > 6000 || w / h < 0.4 || w / h > 2.5 || pixels < 172800 || pixels > 2086876) return false;
      }
      return true;
    }
    if (model.kind !== 'video' || !(model.maxVideoReferences > 0)) return false;
    if (typeof asset.size === 'number' && asset.size > (model.maxVideoSizeMB || 200) * 1024 * 1024) return false;
    if (typeof asset.duration === 'number' && Number.isFinite(asset.duration)) {
      if (asset.duration < (model.minVideoDuration || 2) || asset.duration > (model.maxVideoDuration || 30)) return false;
    }
    return true;
  }
  if (model.kind === 'audio') return false;
  if (model.kind === '3d') {
    if (asset.mime && model.imageFormats.length && !model.imageFormats.includes(asset.mime)) return false;
    const maxBytes = (model.maxImageSizeMB || 30) * 1024 * 1024;
    if (typeof asset.size === 'number' && (model.provider === 'seed3d' ? asset.size >= maxBytes : asset.size > maxBytes)) return false;
    const w = asset.width, h = asset.height;
    if (!w || !h) return true;
    return model.imageDimensionRule === 'seed3d'
      ? Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && w / h >= 0.4 && w / h <= 2.5
      : w * h < 4096 * 4096;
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
  return {
    prompt: saved.prompt || '',
    assets: saved.assets || [],
    model: saved.model || model,
    parameters: { ...defaults, ...saved.parameters },
    imageParameters: { ...imageDefaults, ...saved.imageParameters },
    audioParameters: { ...audioDefaults, ...saved.audioParameters, glossaries: Array.isArray(saved.audioParameters?.glossaries) ? saved.audioParameters.glossaries : [] },
    model3dParameters: { ...model3dDefaults, ...saved.model3dParameters },
  };
}
const VALID_SAMPLE_RATES = new Set([8000, 16000, 24000, 32000, 44100, 48000]);
const VALID_DUBBING_LANGS = new Set(DUBBING_LANGUAGES.map(l => l.code));
export function normalizeDraft(draft: Draft, models: Model[] = ALL_MODELS): Draft {
  const spec = models.find(m => m.id === draft.model) || models[0];
  const p = { ...defaults, ...draft.parameters };
  const imageParameters = { ...imageDefaults, ...draft.imageParameters };
  const model3dParameters: Model3dParameters = { ...model3dDefaults, ...draft.model3dParameters };
  if (!['low', 'medium', 'high'].includes(model3dParameters.subdivisionlevel)) model3dParameters.subdivisionlevel = 'medium';
  if (!['PBR', 'Shaded', 'All', 'None'].includes(model3dParameters.material)) model3dParameters.material = 'PBR';
  if (!['Quad', 'Raw'].includes(model3dParameters.mesh_mode)) model3dParameters.mesh_mode = 'Quad';
  if (model3dParameters.addons !== '' && model3dParameters.addons !== 'HighPack') model3dParameters.addons = '';
  if (!['1536', '1536pro'].includes(model3dParameters.resolution)) model3dParameters.resolution = '1536';
  if (model3dParameters.request_type !== 1 && model3dParameters.request_type !== 3) model3dParameters.request_type = 3;
  model3dParameters.face = Math.max(100000, Math.min(2000000, Math.round(Number(model3dParameters.face) || 2000000)));
  if (model3dParameters.quality_override !== null) {
    const minQ = model3dParameters.mesh_mode === 'Raw' ? 500 : 1000;
    const maxQ = model3dParameters.mesh_mode === 'Raw' ? 1000000 : 200000;
    const num = Math.round(Number(model3dParameters.quality_override));
    model3dParameters.quality_override = Number.isFinite(num) && num >= minQ && num <= maxQ ? num : null;
  }
  if (model3dParameters.seed !== null) {
    const s = Math.round(Number(model3dParameters.seed));
    model3dParameters.seed = Number.isFinite(s) && s >= 0 && s <= 65535 ? s : null;
  }
  if (typeof model3dParameters.bbox_condition !== 'string') model3dParameters.bbox_condition = '';
  if (typeof model3dParameters.multi_images_bit !== 'string' || !/^[01]{4}$/.test(model3dParameters.multi_images_bit)) {
    model3dParameters.multi_images_bit = '';
  }
  if (spec.kind === '3d') {
    if (!spec.fileFormats.includes(model3dParameters.fileformat)) {
      model3dParameters.fileformat = (spec.defaultFileFormat || 'glb') as Model3dParameters['fileformat'];
    }
    const imgCount = draft.assets.filter(isImageAsset).length;
    if (model3dParameters.multi_images_bit) {
      const ones = [...model3dParameters.multi_images_bit].filter(c => c === '1').length;
      if (ones !== imgCount) model3dParameters.multi_images_bit = '';
    }
  }
  const audioParameters: AudioParameters = {
    ...audioDefaults,
    ...draft.audioParameters,
    glossaries: Array.isArray(draft.audioParameters?.glossaries) ? draft.audioParameters.glossaries : [],
  };
  if (!['generate', 'separate', 'dubbing'].includes(audioParameters.taskType)) audioParameters.taskType = 'generate';
  if (!['wav', 'mp3', 'pcm', 'ogg_opus'].includes(audioParameters.output_format)) audioParameters.output_format = 'wav';
  if (audioParameters.output_format === 'ogg_opus') audioParameters.sample_rate = 48000;
  else if (!VALID_SAMPLE_RATES.has(audioParameters.sample_rate)) audioParameters.sample_rate = 44100;
  audioParameters.speech_rate = Math.max(-50, Math.min(100, Math.round(Number(audioParameters.speech_rate) || 0)));
  audioParameters.loudness_rate = Math.max(-50, Math.min(100, Math.round(Number(audioParameters.loudness_rate) || 0)));
  audioParameters.pitch_rate = Math.max(-12, Math.min(12, Math.round(Number(audioParameters.pitch_rate) || 0)));
  if (!VALID_DUBBING_LANGS.has(audioParameters.target_language)) audioParameters.target_language = 'en';
  if (!['off', 'low', 'medium', 'high'].includes(audioParameters.dialogue_enhancement)) audioParameters.dialogue_enhancement = 'off';
  if (audioParameters.taskType !== 'generate') {
    audioParameters.speech_rate = 0;
    audioParameters.loudness_rate = 0;
    audioParameters.pitch_rate = 0;
  }
  const hasVideos = draft.assets.some(isVideoAsset);
  if (audioParameters.taskType === 'separate') {
    audioParameters.include_video = false;
    audioParameters.include_subtitles_srt = false;
    audioParameters.include_subtitles_jsonl = false;
    audioParameters.include_subtitles_source_srt = false;
    audioParameters.include_subtitles_source_jsonl = false;
  } else if (audioParameters.taskType === 'generate') {
    if (!hasVideos) audioParameters.include_video = false;
    if (hasVideos && audioParameters.include_video) audioParameters.speech_rate = 0;
    audioParameters.include_subtitles_source_srt = false;
    audioParameters.include_subtitles_source_jsonl = false;
  }
  if (!Object.hasOwn(IMAGE_SIZES, imageParameters.resolution)) imageParameters.resolution = '2K';
  if (imageParameters.ratio !== 'auto' && !Object.hasOwn(IMAGE_SIZES['2K'], imageParameters.ratio)) imageParameters.ratio = 'auto';
  if (imageParameters.background === 'transparent') imageParameters.output_format = 'png';
  if (spec.kind === 'image' || spec.kind === 'audio' || spec.kind === '3d') return { ...draft, model: spec.id, parameters: p, imageParameters, audioParameters, model3dParameters };
  const hasAudios = draft.assets.some(isAudioAsset);
  if (!spec.maxReferences && draft.assets.some(isImageAsset)) p.mode = 'frames';
  if ((hasVideos || hasAudios) && p.mode === 'frames') p.mode = 'reference';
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
  const supportedFormats: readonly string[] = spec.outputFormats?.length ? spec.outputFormats : ['mp4'];
  if (!p.output_format || !supportedFormats.includes(p.output_format)) p.output_format = 'mp4';
  if (!spec.supportsReturnLastFrame) p.return_last_frame = false;
  if (!spec.supportsWebSearch) p.web_search = false;
  return { ...draft, model: spec.id, parameters: p, imageParameters, audioParameters, model3dParameters };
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
  if (model.kind === 'audio') throw new Error('音频生成不支持参考图片。');
  if (model.kind === '3d') {
    if (model.imageFormats.length && !model.imageFormats.includes(prepared.type)) {
      throw new Error(`${model.name} 仅支持 ${model.imageFormats.map(m => m.split('/')[1].toUpperCase()).join(' / ')} 格式图片。`);
    }
    const maxMB = model.maxImageSizeMB || 30;
    const maxBytes = maxMB * 1024 * 1024;
    if (model.provider === 'seed3d' ? prepared.size >= maxBytes : prepared.size > maxBytes) {
      throw new Error(`${prepared.name} 超过 ${model.name} 单张 ${maxMB}MB 的限制。`);
    }
  } else if (prepared.size >= 30 * 1024 * 1024) {
    throw new Error(`${prepared.name} 超过单张 30MB 的限制。`);
  }
  const url = URL.createObjectURL(prepared);
  try {
    const image = new Image(); image.src = url; await image.decode();
    const w = image.naturalWidth, h = image.naturalHeight;
    if (!assetFitsModel({ width: w, height: h, size: prepared.size, mime: prepared.type }, model)) {
      throw new Error(model.kind === 'image'
        ? `${prepared.name}（${w}×${h}px）的宽高需大于 14px、总像素不超过 3600 万、宽高比 1:16–16:1。`
        : model.kind === '3d' && model.imageDimensionRule === '4096sq'
          ? `${prepared.name}（${w}×${h}px）的总像素需小于 4096 × 4096。`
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

function readAudioMetadata(file: File): Promise<{ duration?: number }> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    const finish = (meta: { duration?: number }) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      audio.removeAttribute('src');
      audio.load();
      resolve(meta);
    };
    const timer = window.setTimeout(() => finish({}), 8000);
    audio.onloadedmetadata = () => finish({
      duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : undefined,
    });
    audio.onerror = () => finish({});
    audio.src = url;
  });
}

// 校验本地音频文件（WAV / MP3）的格式、体积与时长（同时兼容 Seed Audio 与 Seedance 视频参考音频）。
export async function validateAudioFile(file: File, model: Model, existingAudios: Asset[] = [], taskType: AudioTaskType = 'generate'): Promise<{ file: File; mime: 'audio/wav' | 'audio/mpeg'; duration?: number }> {
  const isVideoRefAudio = model.kind === 'video' && (model.maxAudioReferences || 0) > 0;
  if (model.kind !== 'audio' && !isVideoRefAudio) throw new Error(`${model.name} 不支持参考音频上传。`);
  const lower = file.name.toLowerCase();
  const mime: 'audio/wav' | 'audio/mpeg' | null =
    file.type === 'audio/wav' || file.type === 'audio/x-wav' || file.type === 'audio/wave' || lower.endsWith('.wav')
      ? 'audio/wav'
      : file.type === 'audio/mpeg' || file.type === 'audio/mp3' || lower.endsWith('.mp3')
        ? 'audio/mpeg'
        : null;
  if (!mime) throw new Error('音频素材仅支持 WAV 或 MP3 格式。');
  const maxSizeMB = model.kind === 'audio' && taskType === 'separate' ? (model.maxSeparateAudioSizeMB || 90) : (model.maxAudioSizeMB || 15);
  if (file.size > maxSizeMB * 1024 * 1024) throw new Error(`${file.name} 超过${model.kind === 'audio' && taskType === 'separate' ? '音频分轨' : '参考音频'}单文件 ${maxSizeMB}MB 的限制。`);
  const meta = await readAudioMetadata(file);
  if (typeof meta.duration === 'number') {
    const minDur = model.minAudioDuration || 2;
    const maxDur = model.kind === 'audio' && taskType === 'separate' ? (model.maxSeparateAudioDuration || 360) : (model.maxAudioDuration || 30);
    if (meta.duration < minDur || meta.duration > maxDur) {
      throw new Error(`${file.name}（${meta.duration.toFixed(1)} 秒）不满足 ${model.name} 单段 ${minDur}–${maxDur} 秒的时长要求。`);
    }
    if (isVideoRefAudio || taskType === 'generate') {
      const existingDuration = existingAudios.reduce((sum, item) => sum + (item.duration || 0), 0);
      const maxTotal = model.maxTotalAudioDuration || (isVideoRefAudio ? maxDur : 180);
      if (existingDuration + meta.duration > maxTotal + 0.2) {
        throw new Error(`${model.name} 参考音频总时长不能超过 ${maxTotal} 秒。`);
      }
    }
  }
  return { file, mime, ...meta };
}

// 校验本地参考视频的格式、体积和时长，并读取基础视频元数据供上传至对象存储时记录。
export const validateVideo = async (file: File, model: Model, existingVideos: Asset[] = [], omniTaskType?: OmniTaskType, audioTaskType: AudioTaskType = 'generate'): Promise<{ file: File; mime: 'video/mp4' | 'video/quicktime'; duration?: number; width?: number; height?: number }> => {
  if (model.kind === 'image' || model.kind === '3d' || (model.kind === 'video' && !(model.maxVideoReferences > 0)) || (model.kind === 'audio' && audioTaskType === 'separate')) {
    throw new Error(`${model.name} 当前模式不支持视频素材。`);
  }
  const lower = file.name.toLowerCase();
  const mime: 'video/mp4' | 'video/quicktime' | null =
    file.type === 'video/mp4' || lower.endsWith('.mp4')
      ? 'video/mp4'
      : file.type === 'video/quicktime' || lower.endsWith('.mov')
        ? 'video/quicktime'
        : null;
  if (!mime) throw new Error('视频素材仅支持 MP4 或 MOV 格式。');
  const maxSizeMB = model.maxVideoSizeMB || 200;
  if (file.size > maxSizeMB * 1024 * 1024) throw new Error(`${file.name} 超过 ${model.name} 单个视频 ${maxSizeMB}MB 的限制。`);
  const meta = await readVideoMetadata(file);
  if (typeof meta.duration === 'number') {
    const minDur = model.kind === 'audio' ? (model.minVideoDuration || 4) : (omniTaskType === 'edit' ? 4 : (model.minVideoDuration || 2));
    const maxDur = model.maxVideoDuration || (model.kind === 'audio' ? 360 : 30);
    if (meta.duration < minDur || meta.duration > maxDur) {
      throw new Error(`${file.name}（${meta.duration.toFixed(1)} 秒）不满足 ${model.name} 单段 ${minDur}–${maxDur} 秒的时长要求。`);
    }
    if (model.kind === 'video') {
      const existingDuration = existingVideos.reduce((sum, item) => sum + (item.duration || 0), 0);
      const maxTotal = model.maxTotalVideoDuration || maxDur;
      if (existingDuration + meta.duration > maxTotal + 0.2) {
        throw new Error(`${model.name} 参考视频总时长不能超过 ${maxTotal} 秒。`);
      }
    }
  }
  if (model.kind === 'audio' && meta.width && meta.height) {
    const w = meta.width, h = meta.height, pixels = w * h;
    if (Math.min(w, h) < 300 || Math.max(w, h) > 6000 || w / h < 0.4 || w / h > 2.5 || pixels < 172800 || pixels > 2086876) {
      throw new Error(`${file.name}（${w}×${h}px）不满足 Seed Audio 1.5 视频尺寸要求（300–6000px、宽高比 0.4–2.5、总像素 172,800–2,086,876）。`);
    }
  }
  return { file, mime, ...meta };
}
export const formatVideoDuration = (seconds?: number) => typeof seconds === 'number' && Number.isFinite(seconds) ? `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s` : '';
export const formatDurationMs = (ms?: number) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec < 10 ? totalSec.toFixed(1) : Math.round(totalSec)} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
};
export const formatSampleRate = (hz?: number) => hz ? `${hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`}` : '';
export const audioTaskLabel = (type?: AudioTaskType) => ({ generate: '音频生成', separate: '音频分轨', dubbing: '视频翻配' }[type || 'generate']);
export const dubbingLanguageLabel = (code?: string) => DUBBING_LANGUAGES.find(item => item.code === code)?.label || code || '';
export const dialogueEnhancementLabel = (level?: DialogueEnhancement) => ({ off: '关闭', low: '轻度', medium: '中度', high: '高度' }[level || 'off']);
export const omniTaskLabel = (type?: OmniTaskType) => ({ reference: '参考生视频', edit: '视频编辑', extend: '视频延长', auto: '自动识别' }[type || 'reference']);
export const durationLabel = (value: number) => value === -1 ? '自动时长' : `${value} 秒`;
export const ratioLabel = (value: string) => value === 'adaptive' ? '自动比例' : value;
export const formatFileSize = (bytes?: number) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
};
export const formatFaceCount = (faces?: number) => {
  if (typeof faces !== 'number' || !Number.isFinite(faces) || faces <= 0) return '';
  if (faces >= 10000) return `${Number((faces / 10000).toFixed(1))} 万面`;
  return `${faces.toLocaleString()} 面`;
};
export const model3dSubdivisionLabel = (level?: Model3dSubdivisionLevel, provider: 'seed3d' | 'hyper3d' | 'hitem3d' = 'seed3d', meshMode: Model3dMeshMode = 'Quad') => {
  const key = level || 'medium';
  if (provider === 'hyper3d') {
    if (meshMode === 'Raw') return { low: '低模 (20K)', medium: '中模 (150K)', high: '高模 (500K)' }[key];
    return { low: '低模 (8K)', medium: '中模 (18K)', high: '高模 (50K)' }[key];
  }
  return { low: '低模 (10万面)', medium: '中模 (50万面)', high: '高模 (100万面)' }[key];
};
export const model3dMaterialLabel = (material?: Model3dMaterial) => ({
  PBR: 'PBR 材质',
  Shaded: '风格化 Shaded',
  All: 'PBR + Shaded',
  None: '白模 (无纹理)',
}[material || 'PBR']);
export const HITEM3D_VIEW_NAMES = ['前视图', '后视图', '左视图', '右视图'] as const;
export function hitem3dViewLabels(multiImagesBit: string | undefined, count: number): string[] {
  if (multiImagesBit && /^[01]{4}$/.test(multiImagesBit)) {
    const active = HITEM3D_VIEW_NAMES.filter((_, idx) => multiImagesBit[idx] === '1');
    if (active.length === count) return active;
  }
  return Array.from({ length: count }, (_, idx) => `参考图 ${idx + 1}`);
}
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';
