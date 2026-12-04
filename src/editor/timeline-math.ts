import type { DubClip, DubTake, EditorMedia, EditorProject, VideoClip } from '@/editor/types';

export type LayoutVideoClip = VideoClip & {
  index: number;
  duration: number;
  timelineStart: number;
  timelineEnd: number;
};

export type DubMetrics = {
  take: DubTake | null;
  rawDuration: number;
  trimStart: number;
  trimEnd: number;
  playbackRate: number;
  trimmedSourceDuration: number;
  effectiveDuration: number;
  endTime: number;
  targetDuration: number;
  overflowSeconds: number;
  isOverflowing: boolean;
  fitRate: number;
  fitRateComfortable: boolean;
};

export function roundTime(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function computeTimelineLayout(videoClips: VideoClip[]): { items: LayoutVideoClip[]; totalDuration: number } {
  let cursor = 0;
  const items: LayoutVideoClip[] = [];
  for (let index = 0; index < videoClips.length; index++) {
    const clip = videoClips[index];
    const duration = Math.max(0.05, roundTime(clip.sourceEnd - clip.sourceStart, 3));
    const timelineStart = roundTime(cursor, 3);
    const timelineEnd = roundTime(cursor + duration, 3);
    items.push({ ...clip, index, duration, timelineStart, timelineEnd });
    cursor = timelineEnd;
  }
  return { items, totalDuration: roundTime(cursor, 3) };
}

export function findVideoClipAtTime(
  layout: LayoutVideoClip[],
  timelineTime: number,
): { clip: LayoutVideoClip; sourceTime: number; nextClip: LayoutVideoClip | null } | null {
  if (!layout.length) return null;
  const clamped = Math.max(0, timelineTime);
  for (let i = 0; i < layout.length; i++) {
    const clip = layout[i];
    const isLast = i === layout.length - 1;
    if (clamped < clip.timelineEnd || (isLast && clamped <= clip.timelineEnd + 0.05)) {
      const offset = clamp(clamped - clip.timelineStart, 0, clip.duration);
      return {
        clip,
        sourceTime: roundTime(clip.sourceStart + offset, 3),
        nextClip: i + 1 < layout.length ? layout[i + 1] : null,
      };
    }
  }
  const last = layout[layout.length - 1];
  return { clip: last, sourceTime: last.sourceEnd, nextClip: null };
}

export function getActiveTake(clip: DubClip): DubTake | null {
  if (!clip.takes?.length) return null;
  return clip.takes.find(t => t.id === clip.activeTakeId) || clip.takes[0] || null;
}

export function getDubMetrics(clip: DubClip): DubMetrics {
  const take = getActiveTake(clip);
  const rawDuration = take?.duration || 0;
  const targetDuration = Math.max(0.1, roundTime(clip.targetEnd - clip.targetStart, 3));
  const trimStart = rawDuration > 0 ? clamp(clip.trimStart || 0, 0, Math.max(0, rawDuration - 0.05)) : 0;
  const trimEnd = rawDuration > 0 ? clamp(clip.trimEnd > 0 ? clip.trimEnd : rawDuration, trimStart + 0.05, rawDuration) : 0;
  const playbackRate = clamp(clip.playbackRate || 1, 0.5, 2.5);
  const trimmedSourceDuration = rawDuration > 0 ? Math.max(0.05, roundTime(trimEnd - trimStart, 3)) : targetDuration;
  const effectiveDuration = rawDuration > 0 ? roundTime(trimmedSourceDuration / playbackRate, 3) : targetDuration;
  const endTime = roundTime(clip.startTime + effectiveDuration, 3);
  const overflowSeconds = rawDuration > 0 ? roundTime(effectiveDuration - targetDuration, 3) : 0;
  const isOverflowing = overflowSeconds > 0.08;
  const rawFitRate = trimmedSourceDuration / targetDuration;
  const fitRate = roundTime(clamp(rawFitRate, 0.5, 2.0), 3);
  const fitRateComfortable = rawFitRate >= 0.72 && rawFitRate <= 1.45;
  return {
    take,
    rawDuration,
    trimStart: roundTime(trimStart, 3),
    trimEnd: roundTime(trimEnd, 3),
    playbackRate: roundTime(playbackRate, 3),
    trimmedSourceDuration,
    effectiveDuration,
    endTime,
    targetDuration,
    overflowSeconds,
    isOverflowing,
    fitRate,
    fitRateComfortable,
  };
}

/**
 * 为可能重叠的多条配音片段自动分配最紧凑的轨道行（Lane 0, 1, 2...）。
 */
export function assignDubLanes(dubClips: DubClip[]): { laneMap: Map<string, number>; laneCount: number } {
  const sorted = [...dubClips]
    .map(clip => ({ clip, end: getDubMetrics(clip).endTime }))
    .sort((a, b) => a.clip.startTime - b.clip.startTime || a.end - b.end);

  const laneEnds: number[] = [];
  const laneMap = new Map<string, number>();

  for (const { clip, end } of sorted) {
    let assigned = -1;
    for (let i = 0; i < laneEnds.length; i++) {
      if (laneEnds[i] <= clip.startTime + 0.02) {
        assigned = i;
        laneEnds[i] = end;
        break;
      }
    }
    if (assigned === -1) {
      assigned = laneEnds.length;
      laneEnds.push(end);
    }
    laneMap.set(clip.id, assigned);
  }
  return { laneMap, laneCount: Math.max(1, laneEnds.length) };
}

/**
 * 计算任意时间点处原视频音频的闪避/静音增益系数（与 FFmpeg 导出包络一致）。
 */
export function computeDuckingGainAt(timelineTime: number, dubClips: DubClip[]): number {
  let gain = 1;
  for (const clip of dubClips) {
    if (clip.status !== 'ready' || clip.muted || clip.volume <= 0) continue;
    if (clip.duckingMode === 'mix') continue;
    const metrics = getDubMetrics(clip);
    const start = clip.startTime;
    const end = metrics.endTime;
    if (timelineTime < start || timelineTime > end) continue;
    const targetGain = clip.duckingMode === 'mute' ? 0 : clamp(clip.duckingLevel ?? 0.2, 0, 1);
    const fade = Math.min(0.07, (end - start) / 3);
    let localGain = targetGain;
    if (fade >= 0.005) {
      const distEdge = Math.min(timelineTime - start, end - timelineTime);
      if (distEdge < fade) {
        localGain = 1 - (1 - targetGain) * (distEdge / fade);
      }
    }
    if (localGain < gain) gain = localGain;
  }
  return clamp(gain, 0, 1);
}

/**
 * 在指定时间点分割主视频片段。若切点离端点过近（<0.15s）则返回 null。
 */
export function splitVideoClipsAt(videoClips: VideoClip[], timelineTime: number): { clips: VideoClip[]; rightClipId: string } | null {
  const { items } = computeTimelineLayout(videoClips);
  const hit = items.find(item => timelineTime > item.timelineStart + 0.15 && timelineTime < item.timelineEnd - 0.15);
  if (!hit) return null;
  const splitSourceTime = roundTime(hit.sourceStart + (timelineTime - hit.timelineStart), 3);
  const rightId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `clip-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const leftClip: VideoClip = {
    id: hit.id,
    mediaId: hit.mediaId,
    sourceStart: hit.sourceStart,
    sourceEnd: splitSourceTime,
    volume: hit.volume,
    muted: hit.muted,
  };
  const rightClip: VideoClip = {
    id: rightId,
    mediaId: hit.mediaId,
    sourceStart: splitSourceTime,
    sourceEnd: hit.sourceEnd,
    volume: hit.volume,
    muted: hit.muted,
  };
  const next = [...videoClips];
  next.splice(hit.index, 1, leftClip, rightClip);
  return { clips: next, rightClipId: rightId };
}

export function canProjectSmartCopy(project: EditorProject | null): boolean {
  if (!project || project.videoClips.length !== 1) return false;
  const clip = project.videoClips[0];
  const media = project.media.find(m => m.id === clip.mediaId);
  if (!media || media.status !== 'ready' || !media.duration) return false;
  if (Math.abs(clip.sourceStart) > 0.04 || Math.abs(clip.sourceEnd - media.duration) > 0.06) return false;
  return media.filename.toLowerCase().endsWith('.mp4') || media.filename.toLowerCase().endsWith('.mov');
}

export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const hundredths = Math.floor((safe - Math.floor(safe)) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

export function formatShortSeconds(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (safe < 60) return `${safe.toFixed(safe < 10 ? 2 : 1)}s`;
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${mins}m${rem.toFixed(1)}s`;
}

export function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * 按选区时长与 Seed Audio speech_rate (-50 ~ 100) 估算中文建议台词字数区间。
 */
export function estimateCharRange(durationSeconds: number, speechRate = 0): { min: number; max: number } {
  const speedScale = speechRate >= 0 ? 1 + speechRate / 100 : Math.max(0.5, 1 + speechRate / 100);
  const min = Math.max(2, Math.round(durationSeconds * 3.6 * speedScale));
  const max = Math.max(min + 2, Math.round(durationSeconds * 5.0 * speedScale));
  return { min, max };
}

export function getMediaMap(media: EditorMedia[]): Map<string, EditorMedia> {
  return new Map(media.map(m => [m.id, m]));
}
