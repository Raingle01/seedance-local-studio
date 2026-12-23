import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_AUDIO_MODEL, PRESET_VOICES } from '../public/models.js';

const MB = 1024 * 1024;
const MAX_EDITOR_VIDEO_BYTES = 500 * MB;
const MAX_REF_VOICE_UPLOAD_BYTES = 100 * MB;
const MAX_REF_VOICE_FINAL_BYTES = 15 * MB;
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const PEAKS_HZ = 50; // 每秒 50 个波形峰值采样点（20ms 窗口）
const SAFE_FILENAME_RE = /^[\w.-]{1,200}$/;
const VOICE_URI_RE = /^(speaker|file|local-ref):\/\/[a-zA-Z0-9._-]{1,160}$/;

class EditorError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function assert(condition, message, status = 400, code = '') {
  if (!condition) throw new EditorError(status, message, code);
}

function roundTime(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function even(n) {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function safeFilename(name) {
  return typeof name === 'string' && SAFE_FILENAME_RE.test(name) && !name.startsWith('.') ? name : null;
}

function detectedVideo(bytes) {
  if (bytes.length < 12) return false;
  const boxType = bytes.toString('ascii', 4, 8);
  return ['ftyp', 'moov', 'wide', 'mdat', 'free', 'skip', 'pnot'].includes(boxType);
}

function detectedDirectAudio(bytes) {
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (bytes.length >= 3 && bytes.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  return null;
}

async function loadJSON(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`无法读取剪辑工作台数据 ${path}。`, { cause: error });
  }
}

async function atomicJSON(path, value) {
  await writeFile(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

function spawnCapture(bin, args, { signal, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (!settled) {
        child.kill('SIGTERM');
        settled = true;
        reject(new Error(`执行 ${bin} 超时。`));
      }
    }, timeoutMs) : null;
    const onAbort = () => {
      if (!settled) {
        child.kill('SIGTERM');
        settled = true;
        reject(signal?.reason || new EditorError(499, '操作已取消。', 'Cancelled'));
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', error => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `${bin} 退出码 ${code}`));
    });
  });
}

// 解析 ffprobe 分数帧率（如 "30000/1001"）
function parseFps(raw) {
  if (!raw || typeof raw !== 'string') return 30;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const fps = num / den;
      if (fps >= 1 && fps <= 120) return roundTime(fps, 2);
    }
  }
  const single = Number(raw);
  return Number.isFinite(single) && single >= 1 && single <= 120 ? roundTime(single, 2) : 30;
}

/**
 * 将任意播放倍率（如 0.35x 或 2.4x）拆分为合法的 FFmpeg atempo 滤镜链（单级范围 0.5–2.0）。
 */
export function buildAtempoFilters(rate) {
  const safeRate = clamp(Number(rate) || 1, 0.25, 4);
  if (Math.abs(safeRate - 1) < 0.005) return [];
  const filters = [];
  let remaining = safeRate;
  while (remaining > 2.0 + 1e-4) {
    filters.push('atempo=2.0');
    remaining /= 2.0;
  }
  while (remaining < 0.5 - 1e-4) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
  }
  if (Math.abs(remaining - 1) >= 0.002) {
    filters.push(`atempo=${remaining.toFixed(4)}`);
  }
  return filters;
}

/**
 * 计算主视频轨顺序布局（无黑场磁吸拼接），返回每个片段在时间轴上的精确起止区间。
 */
export function computeTimelineLayout(videoClips) {
  let cursor = 0;
  const items = [];
  for (const clip of videoClips || []) {
    const duration = Math.max(0.05, roundTime((clip.sourceEnd ?? 0) - (clip.sourceStart ?? 0), 3));
    const timelineStart = roundTime(cursor, 3);
    const timelineEnd = roundTime(cursor + duration, 3);
    items.push({ ...clip, duration, timelineStart, timelineEnd });
    cursor = timelineEnd;
  }
  return { items, totalDuration: roundTime(cursor, 3) };
}

/**
 * 计算一条配音片段当前激活版本的有效时间轴时长。
 */
export function getDubClipMetrics(clip) {
  const take = (clip.takes || []).find(t => t.id === clip.activeTakeId) || clip.takes?.[0] || null;
  const rawDuration = take?.duration || 0;
  const trimStart = clamp(Number(clip.trimStart) || 0, 0, Math.max(0, rawDuration - 0.05));
  const trimEnd = clamp(Number(clip.trimEnd) > 0 ? Number(clip.trimEnd) : rawDuration, trimStart + 0.05, Math.max(rawDuration, 0.05));
  const playbackRate = clamp(Number(clip.playbackRate) || 1, 0.5, 2.5);
  const trimmedSourceDuration = Math.max(0.05, trimEnd - trimStart);
  const effectiveDuration = rawDuration > 0 ? roundTime(trimmedSourceDuration / playbackRate, 3) : Math.max(0.1, roundTime((clip.targetEnd || 0) - (clip.targetStart || 0), 3));
  return { take, rawDuration, trimStart: roundTime(trimStart, 3), trimEnd: roundTime(trimEnd, 3), playbackRate: roundTime(playbackRate, 3), trimmedSourceDuration: roundTime(trimmedSourceDuration, 3), effectiveDuration };
}

/**
 * 为 FFmpeg volume 滤镜构建平滑原声闪避/静音包络表达式（带淡入淡出，避免咔嗒爆音）。
 * 当多段配音重叠时取最低原声增益。
 */
export function buildDuckingVolumeExpr(dubRanges) {
  const active = (dubRanges || [])
    .filter(item => item && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end - item.start > 0.02 && item.gain < 0.999)
    .map(item => ({
      start: Math.max(0, roundTime(item.start, 3)),
      end: roundTime(item.end, 3),
      gain: clamp(Number(item.gain), 0, 1),
    }));
  if (!active.length) return null;
  const terms = active.map(({ start, end, gain }) => {
    const fade = roundTime(Math.min(0.07, (end - start) / 3), 4);
    const drop = roundTime(1 - gain, 4);
    if (fade < 0.005) {
      return `if(between(t,${start},${end}),${gain},1)`;
    }
    return `if(between(t,${start},${end}),max(${gain},1-${drop}*min((t-${start})/${fade},(${end}-t)/${fade})),1)`;
  });
  return terms.reduce((acc, expr) => (acc ? `min(${acc},${expr})` : expr), '');
}

/**
 * 判断是否命中“智能无损直通（Smart Copy）”通道：
 * 仅 1 个完整未裁切的视频片段，可直接 -c:v copy 避免视频重编码。
 */
export function canUseSmartCopy(project, mediaMap) {
  const clips = project?.videoClips || [];
  if (clips.length !== 1) return false;
  const clip = clips[0];
  const media = mediaMap.get(clip.mediaId);
  if (!media || media.status !== 'ready' || !media.duration) return false;
  const startOffset = Math.abs(clip.sourceStart || 0);
  const endDiff = Math.abs((clip.sourceEnd || 0) - media.duration);
  if (startOffset > 0.04 || endDiff > 0.06) return false;
  const ext = extname(media.filename || media.sourcePath || '').toLowerCase();
  if (ext !== '.mp4' && ext !== '.mov') return false;
  return true;
}

/**
 * 校验并规范化前端提交的剪辑工程数据。
 */
export function validateProjectPatch(input, existing) {
  assert(input && typeof input === 'object' && !Array.isArray(input), '项目数据格式不正确。');
  const next = { ...existing };
  if (input.title !== undefined) {
    assert(typeof input.title === 'string' && input.title.trim().length > 0 && input.title.trim().length <= 100, '项目名称需为 1–100 个字符。');
    next.title = input.title.trim();
  }
  const mediaIds = new Set((existing.media || []).map(m => m.id));
  if (input.videoClips !== undefined) {
    assert(Array.isArray(input.videoClips) && input.videoClips.length <= 200, '视频片段列表格式不正确。');
    next.videoClips = input.videoClips.map(raw => {
      assert(raw && typeof raw === 'object', '视频片段格式不正确。');
      assert(typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 80, '视频片段 ID 无效。');
      assert(typeof raw.mediaId === 'string' && mediaIds.has(raw.mediaId), '视频片段引用了不存在的媒体素材。');
      const media = existing.media.find(m => m.id === raw.mediaId);
      const maxDur = Math.max(0.1, media?.duration || 3600);
      const sourceStart = clamp(Number(raw.sourceStart) || 0, 0, Math.max(0, maxDur - 0.05));
      const sourceEnd = clamp(Number(raw.sourceEnd) || maxDur, sourceStart + 0.05, maxDur);
      const volume = clamp(Number.isFinite(Number(raw.volume)) ? Number(raw.volume) : 1, 0, 2);
      return {
        id: raw.id,
        mediaId: raw.mediaId,
        sourceStart: roundTime(sourceStart, 3),
        sourceEnd: roundTime(sourceEnd, 3),
        volume: roundTime(volume, 2),
        muted: Boolean(raw.muted),
      };
    });
  }
  if (input.dubClips !== undefined) {
    assert(Array.isArray(input.dubClips) && input.dubClips.length <= 300, '配音片段列表格式不正确。');
    const existingClipMap = new Map((existing.dubClips || []).map(c => [c.id, c]));
    next.dubClips = input.dubClips.map(raw => {
      assert(raw && typeof raw === 'object', '配音片段格式不正确。');
      const prev = existingClipMap.get(raw.id);
      assert(prev, '不能直接伪造未知的配音片段，请通过配音接口生成。');
      const takes = prev.takes || [];
      const activeTakeId = takes.some(t => t.id === raw.activeTakeId) ? raw.activeTakeId : prev.activeTakeId;
      const activeTake = takes.find(t => t.id === activeTakeId) || takes[0];
      const rawDur = activeTake?.duration || 0;
      const trimStart = rawDur > 0 ? clamp(Number(raw.trimStart ?? prev.trimStart) || 0, 0, Math.max(0, rawDur - 0.05)) : 0;
      const trimEnd = rawDur > 0 ? clamp(Number(raw.trimEnd ?? prev.trimEnd) || rawDur, trimStart + 0.05, rawDur) : 0;
      const duckingMode = ['duck', 'mute', 'mix'].includes(raw.duckingMode) ? raw.duckingMode : (prev.duckingMode || 'duck');
      return {
        ...prev,
        startTime: Math.max(0, roundTime(Number(raw.startTime ?? prev.startTime) || 0, 3)),
        targetStart: Math.max(0, roundTime(Number(raw.targetStart ?? prev.targetStart) || 0, 3)),
        targetEnd: Math.max(0.05, roundTime(Number(raw.targetEnd ?? prev.targetEnd) || 0.05, 3)),
        trimStart: roundTime(trimStart, 3),
        trimEnd: roundTime(trimEnd, 3),
        playbackRate: roundTime(clamp(Number(raw.playbackRate ?? prev.playbackRate) || 1, 0.5, 2.5), 3),
        volume: roundTime(clamp(Number.isFinite(Number(raw.volume)) ? Number(raw.volume) : (prev.volume ?? 1), 0, 2), 2),
        muted: raw.muted !== undefined ? Boolean(raw.muted) : Boolean(prev.muted),
        duckingMode,
        duckingLevel: roundTime(clamp(Number.isFinite(Number(raw.duckingLevel)) ? Number(raw.duckingLevel) : (prev.duckingLevel ?? 0.2), 0, 1), 2),
        activeTakeId,
      };
    });
  }
  return next;
}

export async function createEditorService({
  dataDir,
  ark,
  hasApiKey,
  downloadRemoteFile,
  runById,
  cacheVideo,
  cacheAudio,
  clean,
  emitEditor,
  abort,
  audioTimeout = 900000,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
}) {
  const editorDir = join(dataDir, 'editor');
  const mediaDir = join(editorDir, 'media');
  const dubsDir = join(editorDir, 'dubs');
  const cacheDir = join(editorDir, 'cache');
  const exportsDir = join(editorDir, 'exports');
  const refVoicesDir = join(editorDir, 'ref-voices');
  for (const dir of [editorDir, mediaDir, dubsDir, cacheDir, exportsDir, refVoicesDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  const dbPath = join(editorDir, 'projects.json');
  const db = await loadJSON(dbPath, { projects: [], refVoices: [] });
  db.projects ??= [];
  db.refVoices ??= [];

  // 服务重启恢复：将未完成的中断任务标记为失败，避免前端永久转圈
  let recovered = false;
  for (const project of db.projects) {
    project.media ??= [];
    project.videoClips ??= [];
    project.dubClips ??= [];
    project.exports ??= [];
    for (const clip of project.dubClips) {
      if (clip.status === 'generating') {
        clip.status = clip.takes?.length ? 'ready' : 'failed';
        if (!clip.takes?.length) clip.error = '服务重启导致配音生成中断，请重新生成。';
        delete clip.jobId;
        recovered = true;
      }
    }
    for (const exp of project.exports) {
      if (exp.status === 'exporting') {
        exp.status = 'failed';
        exp.error = '服务重启导致导出中断，请重新导出。';
        recovered = true;
      }
    }
  }
  if (recovered) await atomicJSON(dbPath, db);

  let saveQueue = Promise.resolve();
  let capabilitiesCache = null;
  let capabilitiesPromise = null;
  const activeDubJobs = new Map(); // jobId -> { controller, projectId, clipId }
  const activeExports = new Map(); // exportId -> { controller, child, projectId }
  const operations = new Set();

  // 轻量并发队列：媒体预处理最多 2 个并发，导出最多 1 个并发
  function createQueue(limit) {
    let running = 0;
    const waiting = [];
    const pump = () => {
      while (running < limit && waiting.length > 0) {
        const next = waiting.shift();
        running++;
        Promise.resolve()
          .then(next.fn)
          .then(next.resolve, next.reject)
          .finally(() => {
            running--;
            pump();
          });
      }
    };
    return fn => new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject });
      pump();
    });
  }
  const preprocessQueue = createQueue(2);
  const exportQueue = createQueue(1);

  function save() {
    const serialized = JSON.stringify(db);
    const op = saveQueue.catch(() => {}).then(() => atomicJSON(dbPath, JSON.parse(serialized)));
    saveQueue = op;
    return op;
  }

  function background(fn) {
    const op = Promise.resolve()
      .then(fn)
      .catch(error => console.error('剪辑后台任务失败:', clean(error.message)))
      .finally(() => operations.delete(op));
    operations.add(op);
    return op;
  }

  function projectById(id) {
    const project = db.projects.find(p => p.id === id);
    assert(project, '找不到该剪辑项目。', 404);
    return project;
  }

  function sanitizeMediaForClient(media) {
    const { sourcePath, ...pub } = media;
    return pub;
  }

  function sanitizeProjectForClient(project) {
    return {
      ...project,
      media: (project.media || []).map(sanitizeMediaForClient),
    };
  }

  function projectSummary(project) {
    const { totalDuration } = computeTimelineLayout(project.videoClips || []);
    const firstMedia = project.videoClips?.length
      ? (project.media || []).find(m => m.id === project.videoClips[0].mediaId)
      : project.media?.[0];
    return {
      id: project.id,
      title: project.title,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      clipCount: (project.videoClips || []).length,
      dubCount: (project.dubClips || []).length,
      exportCount: (project.exports || []).filter(e => e.status === 'succeeded').length,
      duration: totalDuration,
      thumbnailUrl: firstMedia?.filmstrip?.url || null,
    };
  }

  function broadcast(payload) {
    emitEditor?.(payload);
  }

  async function persistAndNotify(project, type = 'project') {
    project.updatedAt = new Date().toISOString();
    await save();
    broadcast({ type, projectId: project.id, project: sanitizeProjectForClient(project) });
  }

  // 解析媒体在磁盘上的真实安全路径（支持剪辑上传文件与历史生成视频零拷贝引用）
  function resolveMediaFilePath(media) {
    if (media.sourceType === 'upload') {
      const name = safeFilename(media.filename);
      assert(name, '媒体文件名无效。', 500);
      return join(mediaDir, name);
    }
    if (media.sourceType === 'run-video') {
      const name = safeFilename(media.filename);
      assert(name, '历史视频文件名无效。', 500);
      return join(dataDir, 'videos', name);
    }
    if (media.sourceType === 'run-audio-video') {
      const name = safeFilename(media.filename);
      assert(name, '历史配音视频文件名无效。', 500);
      return join(dataDir, 'audios', name);
    }
    throw new EditorError(500, '不支持的媒体来源类型。');
  }

  // 依次尝试默认命令名与常见 Homebrew / 本地安装路径，避免最小化 PATH 下找不到 FFmpeg
  async function probeBinary(currentBin, defaultName) {
    const candidates = currentBin === defaultName
      ? [defaultName, `/opt/homebrew/bin/${defaultName}`, `/usr/local/bin/${defaultName}`]
      : [currentBin];
    for (const bin of candidates) {
      try {
        const res = await spawnCapture(bin, ['-version'], { timeoutMs: 15000 });
        return { ok: true, bin, stdout: res.stdout };
      } catch { /* 继续尝试下一个候选路径 */ }
    }
    return { ok: false, bin: currentBin, stdout: '' };
  }

  // 探测本机 FFmpeg / FFprobe 与硬件加速编码器（仅缓存成功结果，瞬时超时或后装环境可自动自愈）
  async function detectCapabilities() {
    if (capabilitiesCache) return capabilitiesCache;
    if (capabilitiesPromise) return capabilitiesPromise;
    capabilitiesPromise = (async () => {
      const result = {
        ffmpeg: false,
        ffprobe: false,
        ffmpegVersion: '',
        encoder: 'libx264',
        encoderLabel: 'CPU 软件编码 (libx264)',
        hardwareAccelerated: false,
      };
      const ffmpegProbe = await probeBinary(ffmpegBin, 'ffmpeg');
      if (!ffmpegProbe.ok) {
        return result;
      }
      ffmpegBin = ffmpegProbe.bin;
      result.ffmpeg = true;
      result.ffmpegVersion = ffmpegProbe.stdout.split(/\r?\n/)[0] || '';

      const ffprobeProbe = await probeBinary(ffprobeBin, 'ffprobe');
      if (ffprobeProbe.ok) {
        ffprobeBin = ffprobeProbe.bin;
        result.ffprobe = true;
      }

      try {
        const enc = await spawnCapture(ffmpegBin, ['-hide_banner', '-encoders'], { timeoutMs: 15000 });
        const candidates = [
          { name: 'h264_videotoolbox', label: 'Apple VideoToolbox 硬件加速', args: ['-c:v', 'h264_videotoolbox', '-b:v', '4M', '-allow_sw', '1'] },
          { name: 'h264_nvenc', label: 'NVIDIA NVENC 硬件加速', args: ['-c:v', 'h264_nvenc', '-preset', 'p4'] },
          { name: 'h264_qsv', label: 'Intel QuickSync 硬件加速', args: ['-c:v', 'h264_qsv'] },
          { name: 'h264_amf', label: 'AMD AMF 硬件加速', args: ['-c:v', 'h264_amf'] },
        ];
        for (const candidate of candidates) {
          if (!enc.stdout.includes(candidate.name)) continue;
          // 50ms 黑帧编码自检，确保硬件驱动真实可用
          try {
            await spawnCapture(ffmpegBin, [
              '-hide_banner', '-loglevel', 'error',
              '-f', 'lavfi', '-i', 'color=c=black:s=128x128:d=0.05:r=25',
              ...candidate.args, '-pix_fmt', 'yuv420p',
              '-f', 'null', '-',
            ], { timeoutMs: 15000 });
            result.encoder = candidate.name;
            result.encoderLabel = candidate.label;
            result.hardwareAccelerated = true;
            break;
          } catch { /* 驱动不可用，继续尝试下一个 */ }
        }
      } catch { /* 保持 libx264 兜底 */ }
      if (result.ffmpeg && result.ffprobe) {
        capabilitiesCache = result;
      }
      return result;
    })().finally(() => { capabilitiesPromise = null; });
    return capabilitiesPromise;
  }

  // 使用 ffprobe 精确读取音视频元数据
  async function probeFile(filePath, signal) {
    const caps = await detectCapabilities();
    assert(caps.ffprobe, '未检测到本机 ffprobe，请先安装 FFmpeg（macOS 可执行 brew install ffmpeg）。', 503, 'FFprobeUnavailable');
    const { stdout } = await spawnCapture(ffprobeBin, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ], { signal, timeoutMs: 20000 });
    const parsed = JSON.parse(stdout);
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find(s => s.codec_type === 'video');
    const audioStream = streams.find(s => s.codec_type === 'audio');
    const durationRaw = Number(parsed.format?.duration || videoStream?.duration || audioStream?.duration || 0);
    const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? roundTime(durationRaw, 3) : 0;
    return {
      duration,
      width: videoStream?.width ? Number(videoStream.width) : 0,
      height: videoStream?.height ? Number(videoStream.height) : 0,
      fps: parseFps(videoStream?.avg_frame_rate || videoStream?.r_frame_rate),
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream),
      videoCodec: videoStream?.codec_name || '',
      audioCodec: audioStream?.codec_name || '',
    };
  }

  // 流式提取紧凑音频波形峰值（Uint8Array，每秒 50 个点，30s 仅 1.5KB）
  async function generateWaveformPeaks(filePath, outFilename, signal) {
    const caps = await detectCapabilities();
    if (!caps.ffmpeg) return null;
    const outPath = join(cacheDir, outFilename);
    const tempPath = `${outPath}.part`;
    const sampleRate = 8000;
    const samplesPerPeak = Math.round(sampleRate / PEAKS_HZ); // 160 samples = 20ms
    const bytesPerPeak = samplesPerPeak * 2; // s16le

    return await new Promise((resolve, reject) => {
      const child = spawn(ffmpegBin, [
        '-hide_banner', '-loglevel', 'error',
        '-i', filePath,
        '-vn', '-ac', '1', '-ar', String(sampleRate),
        '-f', 's16le', 'pipe:1',
      ], { stdio: ['ignore', 'pipe', 'pipe'], shell: false });

      const peaks = [];
      let leftover = Buffer.alloc(0);
      let stderr = '';
      let settled = false;

      const onAbort = () => {
        if (!settled) {
          child.kill('SIGTERM');
          settled = true;
          reject(signal?.reason || new EditorError(499, '已取消波形生成。'));
        }
      };
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout.on('data', chunk => {
        const data = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
        let offset = 0;
        while (offset + bytesPerPeak <= data.length) {
          let maxAbs = 0;
          for (let i = offset; i < offset + bytesPerPeak; i += 2) {
            const sample = Math.abs(data.readInt16LE(i));
            if (sample > maxAbs) maxAbs = sample;
          }
          peaks.push(Math.min(255, Math.round((maxAbs / 32767) * 255)));
          offset += bytesPerPeak;
        }
        leftover = data.subarray(offset);
      });
      child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
      child.on('error', err => {
        signal?.removeEventListener('abort', onAbort);
        if (!settled) { settled = true; reject(err); }
      });
      child.on('close', async code => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        if (code !== 0) {
          reject(new Error(stderr.trim() || `波形提取失败（退出码 ${code}）`));
          return;
        }
        if (leftover.length >= 2) {
          let maxAbs = 0;
          for (let i = 0; i + 1 < leftover.length; i += 2) {
            const sample = Math.abs(leftover.readInt16LE(i));
            if (sample > maxAbs) maxAbs = sample;
          }
          peaks.push(Math.min(255, Math.round((maxAbs / 32767) * 255)));
        }
        try {
          const bytes = Buffer.from(peaks);
          await writeFile(tempPath, bytes, { mode: 0o600 });
          await rename(tempPath, outPath);
          resolve({ filename: outFilename, url: `/media/editor/cache/${outFilename}`, count: peaks.length, hz: PEAKS_HZ });
        } catch (err) {
          await unlink(tempPath).catch(() => {});
          reject(err);
        }
      });
    });
  }

  // 一次 FFmpeg 生成水平缩略图雪碧图（Filmstrip Sprite），支撑时间轴 60fps 缩略图渲染
  async function generateFilmstrip(filePath, mediaId, duration, width, height, signal) {
    const caps = await detectCapabilities();
    if (!caps.ffmpeg || !duration || duration <= 0) return null;
    const frameHeight = 64;
    const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
    const frameWidth = even(clamp(Math.round(frameHeight * aspect), 36, 128));
    const frameCount = clamp(Math.ceil(duration * 1.5), 10, 48);
    const fpsExpr = (frameCount / Math.max(duration, 0.2)).toFixed(4);
    const filename = `filmstrip-${mediaId}.jpg`;
    const outPath = join(cacheDir, filename);
    const tempPath = `${outPath}.part.jpg`;

    try {
      await spawnCapture(ffmpegBin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', filePath,
        '-vf', `fps=${fpsExpr},scale=${frameWidth}:${frameHeight}:force_original_aspect_ratio=increase,crop=${frameWidth}:${frameHeight},tile=${frameCount}x1`,
        '-frames:v', '1',
        '-q:v', '6',
        tempPath,
      ], { signal, timeoutMs: 60000 });
      await rename(tempPath, outPath);
      return {
        filename,
        url: `/media/editor/cache/${filename}`,
        frameCount,
        frameWidth,
        frameHeight,
      };
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  // 后台异步预处理视频：生成缩略图雪碧图 + 音频波形峰值
  function scheduleMediaPreprocess(project, media) {
    background(async () => {
      await preprocessQueue(async () => {
        if (abort.signal.aborted) return;
        const latestProject = db.projects.find(p => p.id === project.id);
        const target = latestProject?.media.find(m => m.id === media.id);
        if (!target) return;
        const filePath = resolveMediaFilePath(target);
        try {
          if (!target.filmstrip && target.duration > 0) {
            target.filmstrip = await generateFilmstrip(filePath, target.id, target.duration, target.width, target.height, abort.signal);
            await persistAndNotify(latestProject, 'media-ready');
          }
        } catch (error) {
          console.error('生成时间轴缩略图失败:', clean(error.message));
        }
        try {
          if (target.hasAudio && !target.peaksUrl) {
            const peaks = await generateWaveformPeaks(filePath, `peaks-${target.id}.bin`, abort.signal);
            if (peaks) {
              target.peaksFilename = peaks.filename;
              target.peaksUrl = peaks.url;
              target.peaksHz = peaks.hz;
              await persistAndNotify(latestProject, 'media-ready');
            }
          }
        } catch (error) {
          console.error('生成视频波形失败:', clean(error.message));
        }
      });
    });
  }

  // 把已入盘的媒体加入项目并自动追加到视频轨末尾
  async function attachMediaToProject(project, mediaRecord, filePath, { appendToTimeline = true } = {}) {
    const probed = await probeFile(filePath, abort.signal);
    assert(probed.hasVideo && probed.duration > 0, '该文件不含有效视频轨道或无法解析时长。');
    const media = {
      ...mediaRecord,
      duration: probed.duration,
      width: probed.width || 1280,
      height: probed.height || 720,
      fps: probed.fps || 30,
      hasAudio: probed.hasAudio,
      videoCodec: probed.videoCodec,
      audioCodec: probed.audioCodec,
      status: 'ready',
      addedAt: new Date().toISOString(),
    };
    project.media.push(media);
    let addedClip = null;
    if (appendToTimeline) {
      addedClip = {
        id: randomUUID(),
        mediaId: media.id,
        sourceStart: 0,
        sourceEnd: media.duration,
        volume: 1,
        muted: false,
      };
      project.videoClips.push(addedClip);
    }
    await persistAndNotify(project, 'media-added');
    scheduleMediaPreprocess(project, media);
    return { media: sanitizeMediaForClient(media), clip: addedClip, project: sanitizeProjectForClient(project) };
  }

  // 核心：为选中段落生成 AI 配音（调用 Seed Audio 1.5）
  async function startDubGeneration(project, input) {
    assert(hasApiKey(), '请先在工作台设置中填写 ARK API Key。', 401);
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    assert(text.length > 0 && text.length <= 5000, '请输入 1–5,000 字的配音台词。');

    const startTime = Math.max(0, roundTime(Number(input.startTime) || 0, 3));
    const endTime = roundTime(Number(input.endTime), 3);
    assert(Number.isFinite(endTime) && endTime > startTime + 0.05, '选区结束时间必须大于开始时间。');

    const voiceUri = typeof input.voiceUri === 'string' ? input.voiceUri.trim() : '';
    let localRefVoice = null;
    if (voiceUri) {
      assert(VOICE_URI_RE.test(voiceUri), '音色 ID 格式不正确，请使用预置音色、已注册音色或上传的参考音色。');
      if (voiceUri.startsWith('local-ref://')) {
        const refId = voiceUri.slice('local-ref://'.length);
        localRefVoice = db.refVoices.find(v => v.id === refId) || null;
        assert(localRefVoice, '选中的本地参考音色不存在或已被删除，请重新选择。', 404);
      }
    }
    const presetMatch = voiceUri.startsWith('speaker://')
      ? PRESET_VOICES.find(v => `speaker://${v.id}` === voiceUri)
      : null;
    const voiceName = (typeof input.voiceName === 'string' && input.voiceName.trim()
      ? input.voiceName.trim()
      : localRefVoice?.name || presetMatch?.name || (voiceUri ? voiceUri.slice(voiceUri.indexOf('://') + 3) : '默认音色')).slice(0, 80);

    const speechRate = Number.isInteger(Number(input.speechRate)) ? clamp(Number(input.speechRate), -50, 100) : 0;
    const loudnessRate = Number.isInteger(Number(input.loudnessRate)) ? clamp(Number(input.loudnessRate), -50, 100) : 0;
    const pitchRate = Number.isInteger(Number(input.pitchRate)) ? clamp(Number(input.pitchRate), -12, 12) : 0;
    const duckingMode = ['duck', 'mute', 'mix'].includes(input.duckingMode) ? input.duckingMode : 'duck';
    const duckingLevel = roundTime(clamp(Number.isFinite(Number(input.duckingLevel)) ? Number(input.duckingLevel) : 0.2, 0, 1), 2);
    const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : DEFAULT_AUDIO_MODEL;

    const jobId = randomUUID();
    let clip;
    if (input.clipId) {
      clip = project.dubClips.find(c => c.id === input.clipId);
      assert(clip, '未找到要重新生成的配音片段。', 404);
      assert(clip.status !== 'generating', '该配音片段正在生成中，请稍候。', 409);
      clip.status = 'generating';
      clip.jobId = jobId;
      clip.duckingMode = duckingMode;
      clip.duckingLevel = duckingLevel;
      delete clip.error;
    } else {
      clip = {
        id: randomUUID(),
        startTime,
        targetStart: startTime,
        targetEnd: endTime,
        trimStart: 0,
        trimEnd: 0,
        playbackRate: 1,
        volume: 1,
        muted: false,
        duckingMode,
        duckingLevel,
        activeTakeId: '',
        takes: [],
        status: 'generating',
        jobId,
        pendingText: text,
        pendingVoiceName: voiceName,
        createdAt: new Date().toISOString(),
      };
      project.dubClips.push(clip);
    }

    await persistAndNotify(project, 'dub-started');

    const controller = new AbortController();
    activeDubJobs.set(jobId, { controller, projectId: project.id, clipId: clip.id });

    background(async () => {
      try {
        const promptText = voiceUri
          ? (text.includes('@音频1') ? text : `请使用@音频1的音色自然流畅地朗读以下配音台词，不要添加额外开场白：${text}`)
          : text;
        const content = [{ type: 'text', text: promptText }];
        if (localRefVoice) {
          const refFile = safeFilename(localRefVoice.filename);
          assert(refFile, '参考音色文件名无效。', 500);
          const refBytes = await readFile(join(refVoicesDir, refFile), { signal: controller.signal });
          const refFmt = refFile.endsWith('.mp3') ? 'mp3' : 'wav';
          content.push({
            type: 'audio_url',
            audio_url: { url: `data:audio/${refFmt};base64,${refBytes.toString('base64')}` },
            role: 'reference_audio',
          });
        } else if (voiceUri) {
          content.push({ type: 'audio_url', audio_url: { url: voiceUri }, role: 'reference_audio' });
        }
        const audio_config = { sample_rate: 44100 };
        if (speechRate !== 0) audio_config.speech_rate = speechRate;
        if (loudnessRate !== 0) audio_config.loudness_rate = loudnessRate;
        if (pitchRate !== 0) audio_config.pitch_rate = pitchRate;

        const payload = {
          model,
          content,
          output_format: 'wav',
          audio_config,
          watermark: false,
        };
        const result = await ark('/contents/generations', 'POST', payload, audioTimeout, controller.signal);
        if (controller.signal.aborted) throw controller.signal.reason;
        if (result.error) {
          throw new EditorError(422, clean(result.error.message || '配音生成失败。'), result.error.code || 'AudioGenerationFailed');
        }
        const audioUrl = result.content?.audios?.find(a => typeof a?.url === 'string')?.url;
        assert(audioUrl, '方舟未返回有效的配音音频地址。', 502);

        const takeId = randomUUID();
        const ext = result.output_format === 'mp3' ? 'mp3' : 'wav';
        const filename = `dub-${project.id.slice(0, 8)}-${takeId.slice(0, 8)}.${ext}`;
        const localPath = join(dubsDir, filename);
        await downloadRemoteFile(audioUrl, localPath, 100 * MB, '段落配音');
        if (controller.signal.aborted) {
          await unlink(localPath).catch(() => {});
          throw controller.signal.reason;
        }

        // 用 ffprobe 精确测量配音时长（回退至 usage.final_duration_ms）
        let exactDuration = 0;
        try {
          const probed = await probeFile(localPath, controller.signal);
          exactDuration = probed.duration;
        } catch {
          const ms = result.usage?.final_duration_ms || result.usage?.duration_ms || 0;
          exactDuration = ms > 0 ? roundTime(ms / 1000, 3) : roundTime(endTime - startTime, 3);
        }
        if (exactDuration <= 0) exactDuration = Math.max(0.5, roundTime(endTime - startTime, 3));

        // 同步计算轻量配音波形峰值（WAV 仅几毫秒），前端收到即可立即画波形
        let peaks = null;
        try {
          peaks = await generateWaveformPeaks(localPath, `peaks-dub-${takeId}.bin`, controller.signal);
        } catch { /* 波形失败不影响配音使用 */ }

        const latestProject = db.projects.find(p => p.id === project.id);
        const latestClip = latestProject?.dubClips.find(c => c.id === clip.id);
        if (!latestProject || !latestClip) {
          await unlink(localPath).catch(() => {});
          return;
        }

        const take = {
          id: takeId,
          filename,
          audioUrl: `/media/editor/dubs/${filename}`,
          duration: exactDuration,
          ...(peaks ? { peaksFilename: peaks.filename, peaksUrl: peaks.url, peaksHz: peaks.hz } : {}),
          text,
          voiceUri,
          voiceName,
          speechRate,
          loudnessRate,
          pitchRate,
          createdAt: new Date().toISOString(),
        };
        latestClip.takes.unshift(take);
        latestClip.activeTakeId = take.id;
        latestClip.trimStart = 0;
        latestClip.trimEnd = exactDuration;
        // 默认保留自然语速 1.0x，由前端展示是否超出选区并提供“一键变速贴合”
        latestClip.playbackRate = 1;
        latestClip.status = 'ready';
        delete latestClip.jobId;
        delete latestClip.error;
        delete latestClip.pendingText;
        delete latestClip.pendingVoiceName;

        await persistAndNotify(latestProject, 'dub-ready');
      } catch (error) {
        const latestProject = db.projects.find(p => p.id === project.id);
        const latestClip = latestProject?.dubClips.find(c => c.id === clip.id);
        if (latestProject && latestClip) {
          const aborted = controller.signal.aborted;
          if (latestClip.takes.length > 0) {
            latestClip.status = 'ready';
            latestClip.error = aborted ? '已取消重新生成。' : clean(error.message);
          } else if (aborted) {
            // 新建片段取消时直接移除占位块
            latestProject.dubClips = latestProject.dubClips.filter(c => c.id !== clip.id);
          } else {
            latestClip.status = 'failed';
            latestClip.error = clean(error.message);
          }
          delete latestClip.jobId;
          await persistAndNotify(latestProject, 'dub-failed');
        }
      } finally {
        activeDubJobs.delete(jobId);
      }
    });

    return { clip, jobId, project: sanitizeProjectForClient(project) };
  }

  function cancelDubJob(project, jobId) {
    const job = activeDubJobs.get(jobId);
    assert(job && job.projectId === project.id, '没有正在进行的该配音任务。', 404);
    job.controller.abort(new EditorError(499, '已取消段落配音生成。', 'UserCancelled'));
    return { ok: true, jobId };
  }

  // 核心：构建 FFmpeg 导出命令（Smart Copy 零重编码优先 + 硬件加速 + 精确混音与原声闪避）
  async function buildExportPlan(project, outputPath, caps) {
    const mediaMap = new Map((project.media || []).map(m => [m.id, m]));
    const { items: videoLayout, totalDuration } = computeTimelineLayout(project.videoClips || []);
    assert(videoLayout.length > 0 && totalDuration > 0.05, '时间轴上至少需要 1 段视频才能导出。');

    const readyDubs = (project.dubClips || [])
      .filter(c => c.status === 'ready' && !c.muted && (c.volume ?? 1) > 0)
      .map(c => ({ clip: c, metrics: getDubClipMetrics(c) }))
      .filter(entry => entry.metrics.take && entry.metrics.effectiveDuration > 0.02);

    const firstMedia = mediaMap.get(videoLayout[0].mediaId);
    assert(firstMedia, '视频素材缺失。', 409);

    const smartCopy = canUseSmartCopy(project, mediaMap);
    const duckRanges = readyDubs
      .filter(({ clip }) => clip.duckingMode === 'mute' || clip.duckingMode === 'duck')
      .map(({ clip, metrics }) => ({
        start: clip.startTime,
        end: clip.startTime + metrics.effectiveDuration,
        gain: clip.duckingMode === 'mute' ? 0 : clamp(clip.duckingLevel ?? 0.2, 0, 1),
      }));
    const duckExpr = buildDuckingVolumeExpr(duckRanges);

    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-progress', 'pipe:1', '-nostats'];

    // 极端快速路径：单段无裁剪、无配音、原视频音量不变且未静音 → 音视频双路零重编码直通
    const singleClip = videoLayout[0];
    const singleAudioUnchanged = !singleClip.muted && Math.abs((singleClip.volume ?? 1) - 1) < 0.01;
    if (smartCopy && readyDubs.length === 0 && singleAudioUnchanged) {
      const sourcePath = resolveMediaFilePath(firstMedia);
      args.push('-i', sourcePath, '-c', 'copy', '-movflags', '+faststart', outputPath);
      return {
        args,
        totalDuration,
        width: firstMedia.width || 1280,
        height: firstMedia.height || 720,
        smartCopy: true,
        encoder: 'copy',
        encoderLabel: '无损极速直通 (Copy)',
      };
    }

    const filterParts = [];
    let dubInputStartIndex = 0;

    if (smartCopy) {
      // 视频流无损直通 + 音频精准混音
      const sourcePath = resolveMediaFilePath(firstMedia);
      args.push('-i', sourcePath);
      dubInputStartIndex = 1;

      if (firstMedia.hasAudio && !singleClip.muted && (singleClip.volume ?? 1) > 0) {
        const volFilters = ['aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'];
        if (Math.abs((singleClip.volume ?? 1) - 1) >= 0.01) {
          volFilters.push(`volume=${singleClip.volume.toFixed(3)}`);
        }
        if (duckExpr) {
          volFilters.push(`volume='${duckExpr}':eval=frame`);
        }
        filterParts.push(`[0:a]${volFilters.join(',')}[base_a]`);
      } else {
        filterParts.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${totalDuration.toFixed(3)},asetpts=PTS-STARTPTS[base_a]`);
      }
    } else {
      // 多片段拼接 / 裁切：输入级 Fast Seeking (-ss -t -i) 只解码保留片段
      const outWidth = even(firstMedia.width || 1280);
      const outHeight = even(firstMedia.height || 720);
      const outFps = clamp(Math.round(firstMedia.fps || 30), 24, 60);

      for (let i = 0; i < videoLayout.length; i++) {
        const clip = videoLayout[i];
        const media = mediaMap.get(clip.mediaId);
        assert(media, '部分视频素材缺失，无法导出。', 409);
        const sourcePath = resolveMediaFilePath(media);
        if (clip.sourceStart > 0.005) {
          args.push('-ss', clip.sourceStart.toFixed(3));
        }
        args.push('-t', clip.duration.toFixed(3), '-i', sourcePath);

        filterParts.push(
          `[${i}:v]setpts=PTS-STARTPTS,scale=${outWidth}:${outHeight}:force_original_aspect_ratio=decrease,pad=${outWidth}:${outHeight}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${outFps},format=yuv420p[v${i}]`
        );
        if (media.hasAudio && !clip.muted && (clip.volume ?? 1) > 0) {
          const aFilters = [
            'asetpts=PTS-STARTPTS',
            'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo',
            `apad=whole_dur=${clip.duration.toFixed(3)}`,
            `atrim=duration=${clip.duration.toFixed(3)}`,
          ];
          if (Math.abs((clip.volume ?? 1) - 1) >= 0.01) {
            aFilters.push(`volume=${clip.volume.toFixed(3)}`);
          }
          filterParts.push(`[${i}:a]${aFilters.join(',')}[a${i}]`);
        } else {
          filterParts.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${clip.duration.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
        }
      }
      dubInputStartIndex = videoLayout.length;

      const vConcatInputs = videoLayout.map((_, i) => `[v${i}]`).join('');
      const aConcatInputs = videoLayout.map((_, i) => `[a${i}]`).join('');
      filterParts.push(`${vConcatInputs}concat=n=${videoLayout.length}:v=1:a=0[vout]`);
      if (duckExpr) {
        filterParts.push(`${aConcatInputs}concat=n=${videoLayout.length}:v=0:a=1,volume='${duckExpr}':eval=frame[base_a]`);
      } else {
        filterParts.push(`${aConcatInputs}concat=n=${videoLayout.length}:v=0:a=1[base_a]`);
      }
    }

    // 挂载所有激活的配音音频输入与滤镜链
    const mixInputs = ['[base_a]'];
    for (let i = 0; i < readyDubs.length; i++) {
      const { clip, metrics } = readyDubs[i];
      const dubFilename = safeFilename(metrics.take.filename);
      assert(dubFilename, '配音文件名无效。', 500);
      const dubPath = join(dubsDir, dubFilename);
      const inputIdx = dubInputStartIndex + i;
      args.push('-i', dubPath);

      const dFilters = ['aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'];
      if (metrics.trimStart > 0.005 || metrics.trimEnd < metrics.rawDuration - 0.01) {
        dFilters.push(`atrim=start=${metrics.trimStart.toFixed(3)}:end=${metrics.trimEnd.toFixed(3)}`);
      }
      dFilters.push('asetpts=PTS-STARTPTS');
      const tempoFilters = buildAtempoFilters(metrics.playbackRate);
      if (tempoFilters.length) dFilters.push(...tempoFilters);
      if (Math.abs((clip.volume ?? 1) - 1) >= 0.01) {
        dFilters.push(`volume=${clip.volume.toFixed(3)}`);
      }
      // 首尾 15ms 微淡入淡出防爆音
      const microFade = Math.min(0.015, metrics.effectiveDuration / 4);
      if (microFade >= 0.005) {
        const fadeOutStart = Math.max(0, roundTime(metrics.effectiveDuration - microFade, 3));
        dFilters.push(`afade=t=in:st=0:d=${microFade.toFixed(3)}`, `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${microFade.toFixed(3)}`);
      }
      const delayMs = Math.max(0, Math.round(clip.startTime * 1000));
      if (delayMs > 0) {
        dFilters.push(`adelay=${delayMs}:all=1`);
      }
      filterParts.push(`[${inputIdx}:a]${dFilters.join(',')}[dub${i}]`);
      mixInputs.push(`[dub${i}]`);
    }

    if (mixInputs.length === 1) {
      filterParts.push('[base_a]atrim=duration=' + totalDuration.toFixed(3) + '[aout]');
    } else {
      filterParts.push(
        `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,atrim=duration=${totalDuration.toFixed(3)},alimiter=limit=0.98[aout]`
      );
    }

    args.push('-filter_complex', filterParts.join(';'));

    const outWidth = even(firstMedia.width || 1280);
    const outHeight = even(firstMedia.height || 720);
    if (smartCopy) {
      args.push('-map', '0:v:0', '-c:v', 'copy');
    } else {
      args.push('-map', '[vout]');
      const pixels = outWidth * outHeight;
      const targetBitrate = pixels >= 3840 * 2160 ? '18M' : pixels >= 1920 * 1080 ? '8M' : pixels >= 1280 * 720 ? '4.5M' : '2.5M';
      if (caps.encoder === 'h264_videotoolbox') {
        args.push('-c:v', 'h264_videotoolbox', '-b:v', targetBitrate, '-allow_sw', '1', '-pix_fmt', 'yuv420p');
      } else if (caps.encoder === 'h264_nvenc') {
        args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', targetBitrate, '-pix_fmt', 'yuv420p');
      } else if (caps.encoder === 'h264_qsv') {
        args.push('-c:v', 'h264_qsv', '-b:v', targetBitrate, '-pix_fmt', 'yuv420p');
      } else if (caps.encoder === 'h264_amf') {
        args.push('-c:v', 'h264_amf', '-b:v', targetBitrate, '-pix_fmt', 'yuv420p');
      } else {
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
      }
    }

    args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', outputPath);

    return {
      args,
      totalDuration,
      width: outWidth,
      height: outHeight,
      smartCopy,
      encoder: smartCopy ? 'copy' : caps.encoder,
      encoderLabel: smartCopy ? '视频无损直通 (Copy) + AAC 混音' : caps.encoderLabel,
    };
  }

  async function startExport(project, input = {}) {
    const caps = await detectCapabilities();
    assert(caps.ffmpeg, '未检测到本机 FFmpeg，无法导出视频（macOS 可运行 brew install ffmpeg 安装）。', 503, 'FFmpegUnavailable');
    assert((project.videoClips || []).length > 0, '时间轴为空，请先导入至少一段视频。');

    const exportId = randomUUID();
    const filename = `export-${project.id.slice(0, 8)}-${exportId.slice(0, 8)}.mp4`;
    const tempPath = join(exportsDir, `${filename}.part.mp4`);
    const finalPath = join(exportsDir, filename);

    // 预构建导出计划，立刻校验参数有效性并返回导出策略
    const plan = await buildExportPlan(project, tempPath, caps);
    const label = typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 80)
      : `${project.title || '剪辑成品'}-${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}`;

    const record = {
      id: exportId,
      label,
      filename,
      url: `/media/editor/exports/${filename}`,
      size: 0,
      duration: plan.totalDuration,
      width: plan.width,
      height: plan.height,
      encoder: plan.encoder,
      encoderLabel: plan.encoderLabel,
      smartCopy: plan.smartCopy,
      status: 'exporting',
      progress: 0,
      elapsedMs: 0,
      createdAt: new Date().toISOString(),
    };
    project.exports.unshift(record);
    await persistAndNotify(project, 'export-started');

    const controller = new AbortController();
    const jobState = { controller, child: null, projectId: project.id };
    activeExports.set(exportId, jobState);

    background(async () => {
      await exportQueue(async () => {
        const startedAt = Date.now();
        try {
          if (controller.signal.aborted) throw controller.signal.reason;
          await new Promise((resolve, reject) => {
            const child = spawn(ffmpegBin, plan.args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
            jobState.child = child;
            let stderr = '';
            let lastBroadcast = 0;
            let settled = false;

            const onAbort = () => {
              if (!settled) {
                child.kill('SIGTERM');
                settled = true;
                reject(controller.signal.reason || new EditorError(499, '已取消导出。', 'UserCancelled'));
              }
            };
            controller.signal.addEventListener('abort', onAbort, { once: true });
            abort.signal.addEventListener('abort', onAbort, { once: true });

            let lineBuf = '';
            child.stdout.on('data', chunk => {
              lineBuf += chunk.toString('utf8');
              const lines = lineBuf.split(/\r?\n/);
              lineBuf = lines.pop() || '';
              for (const line of lines) {
                if (line.startsWith('out_time_us=')) {
                  const us = Number(line.slice('out_time_us='.length));
                  if (Number.isFinite(us) && us >= 0 && plan.totalDuration > 0) {
                    const pct = clamp(Math.round((us / 1_000_000 / plan.totalDuration) * 100), 1, 99);
                    record.progress = pct;
                    const now = Date.now();
                    if (now - lastBroadcast >= 180) {
                      lastBroadcast = now;
                      broadcast({ type: 'export-progress', projectId: project.id, exportId, progress: pct });
                    }
                  }
                }
              }
            });
            child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
            child.on('error', err => {
              controller.signal.removeEventListener('abort', onAbort);
              abort.signal.removeEventListener('abort', onAbort);
              if (!settled) { settled = true; reject(err); }
            });
            child.on('close', code => {
              controller.signal.removeEventListener('abort', onAbort);
              abort.signal.removeEventListener('abort', onAbort);
              if (settled) return;
              settled = true;
              if (code === 0) resolve();
              else reject(new Error(stderr.trim() || `FFmpeg 导出失败（退出码 ${code}）`));
            });
          });

          const fileStat = await stat(tempPath);
          assert(fileStat.size > 0, '导出的视频文件为空。');
          await rename(tempPath, finalPath);

          const latestProject = db.projects.find(p => p.id === project.id);
          const latestRecord = latestProject?.exports.find(e => e.id === exportId);
          if (latestProject && latestRecord) {
            latestRecord.status = 'succeeded';
            latestRecord.progress = 100;
            latestRecord.size = fileStat.size;
            latestRecord.elapsedMs = Date.now() - startedAt;
            await persistAndNotify(latestProject, 'export-ready');
          } else {
            await unlink(finalPath).catch(() => {});
          }
        } catch (error) {
          await unlink(tempPath).catch(() => {});
          const latestProject = db.projects.find(p => p.id === project.id);
          const latestRecord = latestProject?.exports.find(e => e.id === exportId);
          if (latestProject && latestRecord) {
            latestRecord.status = controller.signal.aborted ? 'cancelled' : 'failed';
            latestRecord.error = controller.signal.aborted ? '已手动取消导出。' : clean(error.message);
            latestRecord.elapsedMs = Date.now() - startedAt;
            await persistAndNotify(latestProject, 'export-failed');
          }
        } finally {
          activeExports.delete(exportId);
        }
      });
    });

    return { exportRecord: record, project: sanitizeProjectForClient(project) };
  }

  function cancelExport(project, exportId) {
    const job = activeExports.get(exportId);
    assert(job && job.projectId === project.id, '未找到进行中的导出任务。', 404);
    job.controller.abort(new EditorError(499, '已取消导出。', 'UserCancelled'));
    return { ok: true, exportId };
  }

  // 清理单个项目专属文件（绝不删除引用自创作工作台历史记录的原视频）
  async function cleanupProjectFiles(project) {
    const files = new Set();
    for (const media of project.media || []) {
      if (media.sourceType === 'upload') {
        const name = safeFilename(media.filename);
        if (name) files.add(join(mediaDir, name));
      }
      const spriteName = safeFilename(media.filmstrip?.filename);
      if (spriteName) files.add(join(cacheDir, spriteName));
      const peaksName = safeFilename(media.peaksFilename);
      if (peaksName) files.add(join(cacheDir, peaksName));
    }
    for (const clip of project.dubClips || []) {
      for (const take of clip.takes || []) {
        const dubName = safeFilename(take.filename);
        if (dubName) files.add(join(dubsDir, dubName));
        const pName = safeFilename(take.peaksFilename);
        if (pName) files.add(join(cacheDir, pName));
      }
    }
    for (const exp of project.exports || []) {
      const expName = safeFilename(exp.filename);
      if (expName) files.add(join(exportsDir, expName));
    }
    await Promise.allSettled([...files].map(f => unlink(f).catch(err => { if (err?.code !== 'ENOENT') throw err; })));
  }

  async function importRunVideo(project, runId) {
    const run = runById(runId);
    assert(run.status === 'succeeded' && run.result, '仅已生成完成的视频可导入剪辑工作台。', 409);

    let sourceType = '';
    let filename = '';
    let url = '';
    let sourcePath = '';
    let name = '';

    if (run.kind === 'audio') {
      assert(run.result.videoLocalUrl || run.result.videoRemoteUrl, '该音频任务不包含成品视频。', 409);
      if (!run.result.videoFilename) {
        await cacheAudio(run);
      }
      assert(run.result.videoFilename, '成品视频尚未保存到本机，请先点击「重新保存」。', 409);
      sourceType = 'run-audio-video';
      filename = run.result.videoFilename;
      url = `/media/audios/${filename}`;
      sourcePath = join(dataDir, 'audios', filename);
      name = `${(run.prompt || '配音视频').slice(0, 24)}.${extname(filename).slice(1) || 'mp4'}`;
    } else {
      assert(run.kind !== 'image' && run.kind !== '3d', '图片或 3D 资产不能作为视频轨道导入，请选择视频作品。', 400);
      if (!run.result.localUrl) {
        await cacheVideo(run);
      }
      assert(run.result.localUrl, '视频尚未保存到本机，请先等待保存完成或点击「重新保存」。', 409);
      sourceType = 'run-video';
      const localName = typeof run.result.filename === 'string' && run.result.filename
        ? run.result.filename
        : (typeof run.result.localUrl === 'string' && run.result.localUrl.startsWith('/media/videos/')
          ? run.result.localUrl.slice('/media/videos/'.length)
          : `${run.id}.mp4`);
      filename = localName;
      url = `/media/videos/${filename}`;
      sourcePath = join(dataDir, 'videos', filename);
      name = `${(run.prompt || '创作视频').slice(0, 24)}.${extname(filename).slice(1) || 'mp4'}`;
    }

    let fileStat;
    try { fileStat = await stat(sourcePath); }
    catch { throw new EditorError(409, '本机视频文件不存在，请先点击「重新保存」。'); }

    // 如果项目里已经导入过同一个 runId，直接追加新片段到时间轴，复用同一份媒体缓存
    const existing = project.media.find(m => m.sourceRunId === run.id && m.sourceType === sourceType);
    if (existing) {
      const addedClip = {
        id: randomUUID(),
        mediaId: existing.id,
        sourceStart: 0,
        sourceEnd: existing.duration,
        volume: 1,
        muted: false,
      };
      project.videoClips.push(addedClip);
      await persistAndNotify(project, 'media-added');
      return { media: sanitizeMediaForClient(existing), clip: addedClip, project: sanitizeProjectForClient(project) };
    }

    const mediaId = randomUUID();
    return await attachMediaToProject(project, {
      id: mediaId,
      name,
      sourceType,
      sourceRunId: run.id,
      filename,
      url,
      mime: filename.endsWith('.mov') ? 'video/quicktime' : 'video/mp4',
      size: fileStat.size,
    }, sourcePath);
  }

  // 上传并标准化用户自有参考音色（支持任意常见音频/视频，自动用 FFmpeg 转为合规 2–30s MP3/WAV）
  async function saveRefVoiceFromTempFile(tempInputPath, headBytes, rawName, source = 'upload') {
    const probed = await probeFile(tempInputPath, abort.signal);
    assert(probed.hasAudio && probed.duration > 0, '未在该文件中检测到有效音频轨道。');
    assert(probed.duration >= 2, `参考音色时长需至少 2 秒（当前仅 ${probed.duration.toFixed(1)} 秒），请提供更清晰完整的人声片段。`);

    const id = randomUUID();
    const directExt = detectedDirectAudio(headBytes);
    const inputStat = await stat(tempInputPath);
    const canKeepDirect = Boolean(directExt) && !probed.hasVideo && probed.duration <= 30 && inputStat.size <= MAX_REF_VOICE_FINAL_BYTES;

    let filename;
    let finalDuration = probed.duration;
    let trimmed = false;
    let converted = false;

    if (canKeepDirect) {
      filename = `ref-${id}.${directExt}`;
      await rename(tempInputPath, join(refVoicesDir, filename));
    } else {
      const caps = await detectCapabilities();
      assert(caps.ffmpeg, '转换该格式或裁切超长参考音色需要本机 FFmpeg，或请直接上传 2–30 秒 WAV / MP3 文件。', 503, 'FFmpegUnavailable');
      trimmed = probed.duration > 30;
      converted = !directExt || probed.hasVideo;
      filename = `ref-${id}.mp3`;
      const finalPath = join(refVoicesDir, filename);
      const tempOut = `${finalPath}.part.mp3`;
      const targetDur = trimmed ? 29.5 : probed.duration;
      try {
        await spawnCapture(ffmpegBin, [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', tempInputPath,
          '-vn',
          ...(trimmed ? ['-t', String(targetDur)] : []),
          '-ac', '1',
          '-ar', '44100',
          '-c:a', 'libmp3lame',
          '-b:a', '128k',
          tempOut,
        ], { signal: abort.signal, timeoutMs: 60000 });
        await rename(tempOut, finalPath);
        const outProbed = await probeFile(finalPath, abort.signal);
        finalDuration = outProbed.duration || targetDur;
      } catch (error) {
        await unlink(tempOut).catch(() => {});
        throw error;
      } finally {
        await unlink(tempInputPath).catch(() => {});
      }
    }

    const finalPath = join(refVoicesDir, filename);
    const finalStat = await stat(finalPath);
    assert(finalStat.size > 0 && finalStat.size <= MAX_REF_VOICE_FINAL_BYTES, '参考音色文件超过 15MB 限制。');

    const cleanName = rawName.replace(/\.[^.]+$/, '').trim().slice(0, 60) || `参考音色 ${db.refVoices.length + 1}`;
    const voice = {
      id,
      uri: `local-ref://${id}`,
      name: cleanName,
      filename,
      url: `/media/editor/ref-voices/${filename}`,
      mime: filename.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav',
      size: finalStat.size,
      duration: roundTime(finalDuration, 2),
      source,
      createdAt: new Date().toISOString(),
    };
    db.refVoices.unshift(voice);
    await save();
    broadcast({ type: 'ref-voices-updated', refVoices: db.refVoices });
    return { voice, trimmed, converted, refVoices: db.refVoices };
  }

  // 从当前剪辑项目时间轴选区 [startTime, endTime] 一键提取原视频人声为参考音色
  async function extractRefVoiceFromProject(project, input) {
    const caps = await detectCapabilities();
    assert(caps.ffmpeg, '从视频提取参考音色需要本机 FFmpeg。', 503, 'FFmpegUnavailable');
    const startTime = Math.max(0, roundTime(Number(input.startTime) || 0, 3));
    const endTime = roundTime(Number(input.endTime), 3);
    assert(Number.isFinite(endTime) && endTime - startTime >= 2, '从视频提取参考音色时，选中段落时长需至少 2 秒。');
    const clippedEnd = roundTime(Math.min(endTime, startTime + 29.5), 3);

    const mediaMap = new Map((project.media || []).map(m => [m.id, m]));
    const { items: layout } = computeTimelineLayout(project.videoClips || []);
    assert(layout.length > 0, '当前项目时间轴为空，无法提取参考音色。');

    // 收集与 [startTime, clippedEnd] 有交集且包含原声的视频切片
    const segments = [];
    for (const clip of layout) {
      const segStart = Math.max(startTime, clip.timelineStart);
      const segEnd = Math.min(clippedEnd, clip.timelineEnd);
      if (segEnd - segStart <= 0.02) continue;
      const media = mediaMap.get(clip.mediaId);
      if (!media || !media.hasAudio) continue;
      segments.push({
        sourcePath: resolveMediaFilePath(media),
        sourceStart: roundTime(clip.sourceStart + (segStart - clip.timelineStart), 3),
        duration: roundTime(segEnd - segStart, 3),
      });
    }
    assert(segments.length > 0, '选中视频区间没有可提取的原声音轨。');
    const totalExtractDur = segments.reduce((s, item) => s + item.duration, 0);
    assert(totalExtractDur >= 1.95, '选中区间有效有声时长不足 2 秒，无法作为参考音色。');

    const tempOut = join(refVoicesDir, `extract-${randomUUID()}.mp3`);
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (segments.length === 1) {
      args.push('-ss', segments[0].sourceStart.toFixed(3), '-t', segments[0].duration.toFixed(3), '-i', segments[0].sourcePath);
      args.push('-vn', '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', tempOut);
    } else {
      const filters = [];
      for (let i = 0; i < segments.length; i++) {
        args.push('-ss', segments[i].sourceStart.toFixed(3), '-t', segments[i].duration.toFixed(3), '-i', segments[i].sourcePath);
        filters.push(`[${i}:a]asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=mono[ea${i}]`);
      }
      filters.push(`${segments.map((_, i) => `[ea${i}]`).join('')}concat=n=${segments.length}:v=0:a=1[eout]`);
      args.push('-filter_complex', filters.join(';'), '-map', '[eout]', '-c:a', 'libmp3lame', '-b:a', '128k', tempOut);
    }

    try {
      await spawnCapture(ffmpegBin, args, { signal: abort.signal, timeoutMs: 60000 });
      const head = (await readFile(tempOut)).subarray(0, 32);
      const name = typeof input.name === 'string' && input.name.trim()
        ? input.name.trim()
        : `${project.title || '视频原声'} (${startTime.toFixed(1)}s-${clippedEnd.toFixed(1)}s)`;
      return await saveRefVoiceFromTempFile(tempOut, head, name, 'extract');
    } catch (error) {
      await unlink(tempOut).catch(() => {});
      throw error;
    }
  }

  // 统一 HTTP 路由入口：返回 true 表示已处理该请求，false 交给主服务继续路由
  async function handleRequest(req, res, url, { json, jsonBody, serveFile }) {
    const path = url.pathname;

    // 1. 静态/流式媒体路由（支持 Range 分片播放与 ?download=1 下载）
    if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/media/editor/')) {
      const m = path.match(/^\/media\/editor\/(media|dubs|cache|exports|ref-voices)\/([\w.-]{1,200})$/);
      if (!m) return false;
      const [, bucket, filename] = m;
      const valid = safeFilename(filename);
      if (!valid) return false;
      const dirMap = { media: mediaDir, dubs: dubsDir, cache: cacheDir, exports: exportsDir, 'ref-voices': refVoicesDir };
      // 仅放行项目数据库里实际登记过的文件，防止枚举任意文件
      const existsInDb = bucket === 'ref-voices'
        ? db.refVoices.some(v => v.filename === valid)
        : db.projects.some(p => {
          if (bucket === 'media') return p.media.some(item => item.sourceType === 'upload' && item.filename === valid);
          if (bucket === 'cache') {
            return p.media.some(item => item.filmstrip?.filename === valid || item.peaksFilename === valid)
              || p.dubClips.some(c => c.takes.some(t => t.peaksFilename === valid));
          }
          if (bucket === 'dubs') return p.dubClips.some(c => c.takes.some(t => t.filename === valid));
          if (bucket === 'exports') return p.exports.some(e => e.filename === valid);
          return false;
        });
      if (!existsInDb) return false;
      await serveFile(req, res, join(dirMap[bucket], valid), url.searchParams.has('download'));
      return true;
    }

    if (!path.startsWith('/api/editor')) return false;

    if (path === '/api/editor/capabilities' && req.method === 'GET') {
      json(res, 200, await detectCapabilities());
      return true;
    }

    if (path === '/api/editor/ref-voices' && req.method === 'GET') {
      json(res, 200, { refVoices: db.refVoices });
      return true;
    }

    if (path === '/api/editor/ref-voices/upload' && req.method === 'POST') {
      assert(!req.headers['content-length'] || Number(req.headers['content-length']) <= MAX_REF_VOICE_UPLOAD_BYTES, '上传的参考音色文件不能超过 100MB。', 413);
      const tempPath = join(refVoicesDir, `upload-${randomUUID()}.tmp`);
      let size = 0;
      let headBytes = Buffer.alloc(0);
      try {
        const inspector = new Transform({
          transform(chunk, _encoding, callback) {
            size += chunk.length;
            if (size > MAX_REF_VOICE_UPLOAD_BYTES) {
              callback(new EditorError(413, '上传的参考音色文件不能超过 100MB。'));
              return;
            }
            if (headBytes.length < 64) {
              headBytes = Buffer.concat([headBytes, chunk.subarray(0, 64 - headBytes.length)]);
            }
            callback(null, chunk);
          },
        });
        await pipeline(req, inspector, createWriteStream(tempPath, { mode: 0o600 }));
        assert(size > 0, '上传的文件为空。');
        let rawName = '我的参考音色';
        try {
          const customName = decodeURIComponent(req.headers['x-voice-name'] || '').trim();
          const fileName = decodeURIComponent(req.headers['x-file-name'] || '').trim();
          rawName = customName || fileName || rawName;
        } catch { /* 默认名 */ }
        const result = await saveRefVoiceFromTempFile(tempPath, headBytes, rawName, 'upload');
        json(res, 201, result);
        return true;
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
    }

    const refVoiceDeleteRoute = path.match(/^\/api\/editor\/ref-voices\/([\w-]+)$/);
    if (refVoiceDeleteRoute && req.method === 'DELETE') {
      const refId = refVoiceDeleteRoute[1];
      const target = db.refVoices.find(v => v.id === refId);
      assert(target, '未找到该参考音色。', 404);
      db.refVoices = db.refVoices.filter(v => v.id !== refId);
      await save();
      const fname = safeFilename(target.filename);
      if (fname) await unlink(join(refVoicesDir, fname)).catch(() => {});
      broadcast({ type: 'ref-voices-updated', refVoices: db.refVoices });
      json(res, 200, { ok: true, id: refId, refVoices: db.refVoices });
      return true;
    }

    const extractRefVoiceRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/ref-voices\/extract$/);
    if (extractRefVoiceRoute && req.method === 'POST') {
      const project = projectById(extractRefVoiceRoute[1]);
      const input = await jsonBody(req);
      const result = await extractRefVoiceFromProject(project, input);
      json(res, 201, result);
      return true;
    }

    if (path === '/api/editor/projects' && req.method === 'GET') {
      const projects = [...db.projects]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(projectSummary);
      json(res, 200, { projects });
      return true;
    }

    if (path === '/api/editor/projects' && req.method === 'POST') {
      const input = await jsonBody(req);
      const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
      const title = (rawTitle || `剪辑项目 ${db.projects.length + 1}`).slice(0, 100);
      const now = new Date().toISOString();
      const project = {
        id: randomUUID(),
        title,
        createdAt: now,
        updatedAt: now,
        media: [],
        videoClips: [],
        dubClips: [],
        exports: [],
      };
      db.projects.unshift(project);
      await save();
      if (typeof input.importRunId === 'string' && input.importRunId.trim()) {
        try {
          await importRunVideo(project, input.importRunId.trim());
        } catch (error) {
          // 创建并导入失败时回滚空项目，避免脏数据
          db.projects = db.projects.filter(p => p.id !== project.id);
          await save();
          throw error;
        }
      } else {
        broadcast({ type: 'project-created', projectId: project.id, project: sanitizeProjectForClient(project) });
      }
      json(res, 201, sanitizeProjectForClient(project));
      return true;
    }

    const projectRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)$/);
    if (projectRoute) {
      const project = projectById(projectRoute[1]);
      if (req.method === 'GET') {
        json(res, 200, sanitizeProjectForClient(project));
        return true;
      }
      if (req.method === 'PUT') {
        const input = await jsonBody(req);
        const updated = validateProjectPatch(input, project);
        Object.assign(project, updated);
        await persistAndNotify(project, 'project-updated');
        json(res, 200, sanitizeProjectForClient(project));
        return true;
      }
      if (req.method === 'DELETE') {
        const busyDub = [...activeDubJobs.values()].some(j => j.projectId === project.id);
        const busyExp = [...activeExports.values()].some(j => j.projectId === project.id);
        assert(!busyDub && !busyExp, '该项目仍有正在进行的配音或导出任务，请先等待完成或取消。', 409);
        db.projects = db.projects.filter(p => p.id !== project.id);
        await save();
        await cleanupProjectFiles(project);
        broadcast({ type: 'project-deleted', projectId: project.id });
        json(res, 200, { ok: true, id: project.id });
        return true;
      }
    }

    const uploadMediaRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/media\/upload$/);
    if (uploadMediaRoute && req.method === 'POST') {
      const project = projectById(uploadMediaRoute[1]);
      const mime = req.headers['content-type']?.split(';')[0];
      assert(VIDEO_TYPES[mime], '剪辑工作台仅支持 MP4、MOV 视频格式。', 415);
      assert(!req.headers['content-length'] || Number(req.headers['content-length']) <= MAX_EDITOR_VIDEO_BYTES, '单个视频不能超过 500MB。', 413);

      const mediaId = randomUUID();
      const ext = VIDEO_TYPES[mime];
      const filename = `${mediaId}.${ext}`;
      const targetPath = join(mediaDir, filename);
      const tempPath = `${targetPath}.part`;
      let size = 0;
      let headBytes = Buffer.alloc(0);

      try {
        const inspector = new Transform({
          transform(chunk, _encoding, callback) {
            size += chunk.length;
            if (size > MAX_EDITOR_VIDEO_BYTES) {
              callback(new EditorError(413, '单个视频不能超过 500MB。'));
              return;
            }
            if (headBytes.length < 64) {
              headBytes = Buffer.concat([headBytes, chunk.subarray(0, 64 - headBytes.length)]);
            }
            callback(null, chunk);
          },
        });
        await pipeline(req, inspector, createWriteStream(tempPath, { mode: 0o600 }));
        assert(size > 0 && detectedVideo(headBytes), '文件内容不是有效的 MP4 / MOV 视频。');
        await rename(tempPath, targetPath);

        let name = `本地视频.${ext}`;
        try { name = decodeURIComponent(req.headers['x-file-name'] || name).slice(0, 200); } catch { /* 默认名 */ }
        const result = await attachMediaToProject(project, {
          id: mediaId,
          name,
          sourceType: 'upload',
          filename,
          url: `/media/editor/media/${filename}`,
          mime,
          size,
        }, targetPath);
        json(res, 201, result);
        return true;
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        await unlink(targetPath).catch(() => {});
        throw error;
      }
    }

    const importRunRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/media\/import-run$/);
    if (importRunRoute && req.method === 'POST') {
      const project = projectById(importRunRoute[1]);
      const input = await jsonBody(req);
      assert(typeof input.runId === 'string' && input.runId.trim(), '请指定要导入的视频任务 ID。');
      const result = await importRunVideo(project, input.runId.trim());
      json(res, 201, result);
      return true;
    }

    const dubRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/dub$/);
    if (dubRoute && req.method === 'POST') {
      const project = projectById(dubRoute[1]);
      const input = await jsonBody(req);
      const result = await startDubGeneration(project, input);
      json(res, 202, result);
      return true;
    }

    const dubCancelRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/dub\/([\w-]+)\/cancel$/);
    if (dubCancelRoute && req.method === 'POST') {
      const project = projectById(dubCancelRoute[1]);
      json(res, 200, cancelDubJob(project, dubCancelRoute[2]));
      return true;
    }

    const dubDeleteRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/dubs\/([\w-]+)$/);
    if (dubDeleteRoute && req.method === 'DELETE') {
      const project = projectById(dubDeleteRoute[1]);
      const clip = project.dubClips.find(c => c.id === dubDeleteRoute[2]);
      assert(clip, '未找到该配音片段。', 404);
      assert(clip.status !== 'generating', '配音正在生成中，请先取消后再删除。', 409);
      project.dubClips = project.dubClips.filter(c => c.id !== clip.id);
      await persistAndNotify(project, 'project-updated');
      const files = [];
      for (const take of clip.takes || []) {
        const dubName = safeFilename(take.filename);
        if (dubName) files.push(join(dubsDir, dubName));
        const pName = safeFilename(take.peaksFilename);
        if (pName) files.push(join(cacheDir, pName));
      }
      await Promise.allSettled(files.map(f => unlink(f).catch(() => {})));
      json(res, 200, sanitizeProjectForClient(project));
      return true;
    }

    const exportRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/export$/);
    if (exportRoute && req.method === 'POST') {
      const project = projectById(exportRoute[1]);
      let input = {};
      if (req.headers['content-type']?.split(';')[0] === 'application/json') {
        input = await jsonBody(req);
      }
      const result = await startExport(project, input);
      json(res, 202, result);
      return true;
    }

    const exportCancelRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/export\/([\w-]+)\/cancel$/);
    if (exportCancelRoute && req.method === 'POST') {
      const project = projectById(exportCancelRoute[1]);
      json(res, 200, cancelExport(project, exportCancelRoute[2]));
      return true;
    }

    const exportDeleteRoute = path.match(/^\/api\/editor\/projects\/([\w-]+)\/exports\/([\w-]+)$/);
    if (exportDeleteRoute && req.method === 'DELETE') {
      const project = projectById(exportDeleteRoute[1]);
      const exp = project.exports.find(e => e.id === exportDeleteRoute[2]);
      assert(exp, '未找到该导出记录。', 404);
      assert(exp.status !== 'exporting', '正在导出中，请先取消导出。', 409);
      project.exports = project.exports.filter(e => e.id !== exp.id);
      await persistAndNotify(project, 'project-updated');
      const expName = safeFilename(exp.filename);
      if (expName) await unlink(join(exportsDir, expName)).catch(() => {});
      json(res, 200, sanitizeProjectForClient(project));
      return true;
    }

    return false;
  }

  async function close() {
    for (const job of activeDubJobs.values()) {
      job.controller.abort(new EditorError(499, '服务正在关闭。'));
    }
    for (const job of activeExports.values()) {
      job.controller.abort(new EditorError(499, '服务正在关闭。'));
    }
    await Promise.allSettled([...operations]);
    await saveQueue.catch(() => {});
  }

  // 生成内容安全哈希，便于外部测试或调试检查
  function fingerprint(value) {
    return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
  }

  return {
    handleRequest,
    detectCapabilities,
    close,
    fingerprint,
    get projects() { return db.projects; },
  };
}
