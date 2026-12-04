import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Brackets,
  Maximize2,
  Mic,
  Scissors,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  assignDubLanes,
  clamp,
  computeTimelineLayout,
  getDubMetrics,
  getMediaMap,
  roundTime,
} from '@/editor/timeline-math';
import type { DubClip, EditorMedia, EditorSelection, TimelineRange, VideoClip } from '@/editor/types';
import { cn } from '@/lib/utils';

export type TimelineHandle = {
  setPlayheadTime: (seconds: number, autoFollow?: boolean) => void;
  fitToView: () => void;
};

type Props = {
  media: EditorMedia[];
  videoClips: VideoClip[];
  dubClips: DubClip[];
  range: TimelineRange | null;
  selection: EditorSelection;
  onSeek: (seconds: number) => void;
  onRangeChange: (range: TimelineRange | null) => void;
  onSelectionChange: (selection: EditorSelection) => void;
  onVideoClipsChange: (clips: VideoClip[], commit?: boolean) => void;
  onDubClipsChange: (clips: DubClip[], commit?: boolean) => void;
  onSplitAtPlayhead: () => void;
  onDeleteSelected: () => void;
  onMoveVideoClip: (clipId: string, dir: -1 | 1) => void;
  onFocusDubInput: () => void;
  getPlayheadTime: () => number;
};

const RULER_H = 28;
const VIDEO_Y = 34;
const VIDEO_H = 72;
const DUB_START_Y = 114;
const DUB_LANE_H = 52;
const DUB_LANE_GAP = 6;
const TRACK_HEADER_W = 86;
const HANDLE_HIT_PX = 9;
const MIN_PPS = 20;
const MAX_PPS = 240;

// 模块级资产缓存，切换项目或缩放时零重复请求
const spriteImageCache = new Map<string, HTMLImageElement>();
const peaksDataCache = new Map<string, Uint8Array>();

type DragMode =
  | { type: 'scrub' }
  | { type: 'range-create'; anchorTime: number }
  | { type: 'range-start'; origStart: number; origEnd: number }
  | { type: 'range-end'; origStart: number; origEnd: number }
  | { type: 'range-move'; startX: number; origStart: number; origEnd: number }
  | { type: 'video-trim-left'; clipId: string; origClips: VideoClip[]; startX: number; origSourceStart: number; origSourceEnd: number; maxDur: number }
  | { type: 'video-trim-right'; clipId: string; origClips: VideoClip[]; startX: number; origSourceStart: number; origSourceEnd: number; maxDur: number }
  | { type: 'dub-move'; clipId: string; origClips: DubClip[]; startX: number; origStartTime: number }
  | { type: 'dub-trim-left'; clipId: string; origClips: DubClip[]; startX: number; origStartTime: number; origTrimStart: number; origTrimEnd: number; rate: number }
  | { type: 'dub-trim-right'; clipId: string; origClips: DubClip[]; startX: number; origTrimStart: number; origTrimEnd: number; rawDur: number; rate: number };

function pickRulerStep(pps: number): { major: number; minor: number } {
  if (pps >= 160) return { major: 0.5, minor: 0.1 };
  if (pps >= 85) return { major: 1, minor: 0.2 };
  if (pps >= 45) return { major: 2, minor: 0.5 };
  if (pps >= 24) return { major: 5, minor: 1 };
  return { major: 10, minor: 2 };
}

function formatRulerLabel(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  if (sec < 60) {
    return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
  }
  return `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
}

export const TimelineCanvas = forwardRef<TimelineHandle, Props>(function TimelineCanvas(
  {
    media,
    videoClips,
    dubClips,
    range,
    selection,
    onSeek,
    onRangeChange,
    onSelectionChange,
    onVideoClipsChange,
    onDubClipsChange,
    onSplitAtPlayhead,
    onDeleteSelected,
    onMoveVideoClip,
    onFocusDubInput,
    getPlayheadTime,
  },
  ref,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const rangeBarRef = useRef<HTMLDivElement>(null);

  const [pps, setPps] = useState(72);
  const [viewportW, setViewportW] = useState(800);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [assetTick, setAssetTick] = useState(0);
  const [hoverCursor, setHoverCursor] = useState<string>('default');

  const ppsRef = useRef(pps);
  ppsRef.current = pps;
  const scrollLeftRef = useRef(scrollLeft);
  scrollLeftRef.current = scrollLeft;
  const playheadTimeRef = useRef(0);
  const dragRef = useRef<DragMode | null>(null);
  const dragDirtyRef = useRef(false);
  const latestVideoClipsRef = useRef(videoClips);
  latestVideoClipsRef.current = videoClips;
  const latestDubClipsRef = useRef(dubClips);
  latestDubClipsRef.current = dubClips;

  const mediaMap = useMemo(() => getMediaMap(media), [media]);
  const layout = useMemo(() => computeTimelineLayout(videoClips), [videoClips]);
  const { laneMap, laneCount } = useMemo(() => assignDubLanes(dubClips), [dubClips]);

  const canvasHeight = DUB_START_Y + laneCount * (DUB_LANE_H + DUB_LANE_GAP) + 16;
  const contentDuration = Math.max(layout.totalDuration + 2, 10);
  const contentWidth = Math.max(viewportW, Math.ceil(contentDuration * pps) + 60);

  // 加载雪碧图和波形峰值二进制文件（仅缺失时异步拉取）
  useEffect(() => {
    let cancelled = false;
    const bump = () => { if (!cancelled) setAssetTick(t => t + 1); };
    for (const item of media) {
      const spriteUrl = item.filmstrip?.url;
      if (spriteUrl && !spriteImageCache.has(spriteUrl)) {
        const img = new Image();
        img.onload = bump;
        img.src = spriteUrl;
        spriteImageCache.set(spriteUrl, img);
      }
      if (item.peaksUrl && !peaksDataCache.has(item.peaksUrl)) {
        const url = item.peaksUrl;
        peaksDataCache.set(url, new Uint8Array(0)); // 占位防重复请求
        fetch(url)
          .then(r => (r.ok ? r.arrayBuffer() : null))
          .then(buf => { if (buf) { peaksDataCache.set(url, new Uint8Array(buf)); bump(); } })
          .catch(() => {});
      }
    }
    for (const clip of dubClips) {
      const take = getDubMetrics(clip).take;
      if (take?.peaksUrl && !peaksDataCache.has(take.peaksUrl)) {
        const url = take.peaksUrl;
        peaksDataCache.set(url, new Uint8Array(0));
        fetch(url)
          .then(r => (r.ok ? r.arrayBuffer() : null))
          .then(buf => { if (buf) { peaksDataCache.set(url, new Uint8Array(buf)); bump(); } })
          .catch(() => {});
      }
    }
    return () => { cancelled = true; };
  }, [media, dubClips]);

  // 监测时间轴视口宽度变化（rAF 节流避免 ResizeObserver loop 警告）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let frame: number | null = null;
    const update = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        const nextW = Math.max(300, el.clientWidth);
        setViewportW(prev => (prev === nextW ? prev : nextW));
      });
    };
    setViewportW(Math.max(300, el.clientWidth));
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, []);

  const syncPlayheadDom = useCallback((seconds: number, autoFollow = false) => {
    playheadTimeRef.current = seconds;
    const x = seconds * ppsRef.current;
    if (playheadRef.current) {
      playheadRef.current.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
    }
    if (autoFollow && scrollRef.current) {
      const sc = scrollRef.current;
      const viewRight = sc.scrollLeft + sc.clientWidth - 40;
      const viewLeft = sc.scrollLeft + 20;
      if (x > viewRight) {
        sc.scrollLeft = Math.max(0, x - sc.clientWidth * 0.25);
      } else if (x < viewLeft && sc.scrollLeft > 0) {
        sc.scrollLeft = Math.max(0, x - 40);
      }
    }
  }, []);

  const fitToView = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dur = Math.max(layout.totalDuration, 4);
    const target = clamp((el.clientWidth - 80) / dur, MIN_PPS, MAX_PPS);
    setPps(Math.round(target));
    el.scrollLeft = 0;
  }, [layout.totalDuration]);

  // 初次载入视频时自动缩放适配视口
  const autoFittedOnceRef = useRef(false);
  useEffect(() => {
    if (layout.totalDuration > 0 && !autoFittedOnceRef.current && viewportW > 300) {
      autoFittedOnceRef.current = true;
      fitToView();
    }
    if (layout.totalDuration === 0) {
      autoFittedOnceRef.current = false;
    }
  }, [layout.totalDuration, viewportW, fitToView]);

  useEffect(() => {
    syncPlayheadDom(playheadTimeRef.current, false);
  }, [pps, syncPlayheadDom]);

  useImperativeHandle(ref, () => ({
    setPlayheadTime: syncPlayheadDom,
    fitToView,
  }), [fitToView, syncPlayheadDom]);

  // 视口裁剪 Canvas 2D 核心渲染（显存恒定 1 屏，60fps 流畅缩放滚动）
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = viewportW;
    const h = canvasHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const viewStartSec = scrollLeft / pps;
    const viewEndSec = (scrollLeft + w) / pps;
    const timeToX = (t: number) => t * pps - scrollLeft;

    // 1. 轨道背景分带
    ctx.fillStyle = '#121517';
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.fillStyle = '#161a1d';
    ctx.fillRect(0, VIDEO_Y - 2, w, VIDEO_H + 4);
    for (let lane = 0; lane < laneCount; lane++) {
      const ly = DUB_START_Y + lane * (DUB_LANE_H + DUB_LANE_GAP);
      ctx.fillStyle = lane % 2 === 0 ? '#15191c' : '#13171a';
      ctx.fillRect(0, ly, w, DUB_LANE_H);
    }

    // 2. 刻度尺与纵向网格线
    const { major, minor } = pickRulerStep(pps);
    const firstMinor = Math.floor(viewStartSec / minor) * minor;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'top';
    for (let t = Math.max(0, firstMinor); t <= viewEndSec + minor; t = roundTime(t + minor, 3)) {
      const x = Math.round(timeToX(t)) + 0.5;
      if (x < -20 || x > w + 20) continue;
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 0.01;
      if (isMajor) {
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, h);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255,255,255,0.28)';
        ctx.beginPath();
        ctx.moveTo(x, RULER_H - 10);
        ctx.lineTo(x, RULER_H);
        ctx.stroke();

        ctx.fillStyle = 'rgba(180,192,200,0.78)';
        ctx.fillText(formatRulerLabel(t), x + 4, 5);
      } else {
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.beginPath();
        ctx.moveTo(x, RULER_H - 5);
        ctx.lineTo(x, RULER_H);
        ctx.stroke();
      }
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(0, RULER_H + 0.5);
    ctx.lineTo(w, RULER_H + 0.5);
    ctx.stroke();

    // 3. 视频轨道（雪碧图缩略图平铺 + 原声波形 + 裁剪句柄）
    for (const clip of layout.items) {
      if (clip.timelineEnd < viewStartSec || clip.timelineStart > viewEndSec) continue;
      const x1 = timeToX(clip.timelineStart);
      const x2 = timeToX(clip.timelineEnd);
      const cw = Math.max(2, x2 - x1);
      const isSelected = selection.type === 'video' && selection.clipId === clip.id;
      const mediaItem = mediaMap.get(clip.mediaId);

      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x1 + 0.5, VIDEO_Y, Math.max(2, cw - 1), VIDEO_H, 6);
      ctx.clip();

      ctx.fillStyle = '#1e2428';
      ctx.fillRect(x1, VIDEO_Y, cw, VIDEO_H);

      // 绘制缩略图雪碧图（只绘制可视区间内瓦片）
      const filmstrip = mediaItem?.filmstrip;
      const spriteImg = filmstrip?.url ? spriteImageCache.get(filmstrip.url) : undefined;
      if (filmstrip && spriteImg && spriteImg.complete && spriteImg.naturalWidth > 0 && mediaItem?.duration) {
        const tileH = VIDEO_H - 22;
        const tileW = Math.max(24, Math.round((filmstrip.frameWidth / filmstrip.frameHeight) * tileH));
        const visLeft = Math.max(x1, 0);
        const visRight = Math.min(x2, w);
        const firstTileIdx = Math.floor((visLeft - x1) / tileW);
        const lastTileIdx = Math.ceil((visRight - x1) / tileW);
        for (let ti = firstTileIdx; ti <= lastTileIdx; ti++) {
          const drawX = x1 + ti * tileW;
          const centerTimeline = clip.timelineStart + ((ti + 0.5) * tileW) / pps;
          const sourceSec = clamp(clip.sourceStart + (centerTimeline - clip.timelineStart), 0, mediaItem.duration);
          const frameIdx = clamp(Math.floor((sourceSec / mediaItem.duration) * filmstrip.frameCount), 0, filmstrip.frameCount - 1);
          ctx.drawImage(
            spriteImg,
            frameIdx * filmstrip.frameWidth,
            0,
            filmstrip.frameWidth,
            filmstrip.frameHeight,
            drawX,
            VIDEO_Y,
            tileW,
            tileH,
          );
        }
      }

      // 底部原视频音频波形条
      const waveY = VIDEO_Y + VIDEO_H - 22;
      ctx.fillStyle = 'rgba(14, 18, 20, 0.88)';
      ctx.fillRect(x1, waveY, cw, 22);
      const peaks = mediaItem?.peaksUrl ? peaksDataCache.get(mediaItem.peaksUrl) : undefined;
      const peaksHz = mediaItem?.peaksHz || 50;
      if (peaks && peaks.length > 0 && !clip.muted && clip.volume > 0) {
        ctx.fillStyle = 'rgba(130, 195, 220, 0.58)';
        const startPx = Math.max(Math.floor(x1), 0);
        const endPx = Math.min(Math.ceil(x2), w);
        for (let px = startPx; px < endPx; px += 2) {
          const tLocal = (px - x1) / pps;
          const srcSec = clip.sourceStart + tLocal;
          const idx = clamp(Math.floor(srcSec * peaksHz), 0, peaks.length - 1);
          const amp = (peaks[idx] / 255) * Math.min(1.4, clip.volume);
          const barH = Math.max(1.5, amp * 16);
          ctx.fillRect(px, waveY + 20 - barH, 1.4, barH);
        }
      } else if (clip.muted || clip.volume === 0) {
        ctx.strokeStyle = 'rgba(255,255,255,0.14)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x1 + 4, waveY + 11);
        ctx.lineTo(x2 - 4, waveY + 11);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 片段标题角标
      if (cw > 42) {
        const label = `#${clip.index + 1} ${mediaItem?.name?.replace(/\.[^.]+$/, '') || '视频'} · ${clip.duration.toFixed(1)}s`;
        ctx.fillStyle = 'rgba(10, 13, 15, 0.72)';
        ctx.fillRect(x1 + 6, VIDEO_Y + 5, Math.min(cw - 14, ctx.measureText(label).width + 10), 16);
        ctx.fillStyle = 'rgba(240, 245, 248, 0.92)';
        ctx.font = '10px "Avenir Next", "PingFang SC", sans-serif';
        ctx.fillText(label, x1 + 10, VIDEO_Y + 8, Math.max(10, cw - 20));
      }
      ctx.restore();

      // 边框与修剪句柄
      ctx.strokeStyle = isSelected ? '#aaff03' : 'rgba(255,255,255,0.16)';
      ctx.lineWidth = isSelected ? 2 : 1;
      ctx.beginPath();
      ctx.roundRect(x1 + 0.5, VIDEO_Y + 0.5, Math.max(2, cw - 1), VIDEO_H - 1, 6);
      ctx.stroke();
      ctx.lineWidth = 1;

      if (isSelected && cw > 24) {
        ctx.fillStyle = '#aaff03';
        ctx.fillRect(x1 + 1, VIDEO_Y + 12, 4, VIDEO_H - 24);
        ctx.fillRect(x2 - 5, VIDEO_Y + 12, 4, VIDEO_H - 24);
      }
    }

    // 4. AI 配音轨道（多 Lane 波形 + 超出选区斜纹警示带）
    for (const clip of dubClips) {
      const metrics = getDubMetrics(clip);
      const lane = laneMap.get(clip.id) ?? 0;
      const y = DUB_START_Y + lane * (DUB_LANE_H + DUB_LANE_GAP);
      const x1 = timeToX(clip.startTime);
      const x2 = timeToX(metrics.endTime);
      const cw = Math.max(10, x2 - x1);
      if (x2 < -10 || x1 > w + 10) continue;

      const isSelected = selection.type === 'dub' && selection.clipId === clip.id;
      const isGenerating = clip.status === 'generating';
      const isFailed = clip.status === 'failed';

      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x1 + 0.5, y + 1, Math.max(8, cw - 1), DUB_LANE_H - 2, 6);
      ctx.clip();

      if (isFailed) {
        ctx.fillStyle = 'rgba(180, 62, 54, 0.24)';
      } else if (isGenerating) {
        ctx.fillStyle = 'rgba(170, 255, 3, 0.12)';
      } else if (clip.muted) {
        ctx.fillStyle = 'rgba(90, 100, 110, 0.22)';
      } else {
        ctx.fillStyle = isSelected ? 'rgba(170, 255, 3, 0.20)' : 'rgba(52, 130, 86, 0.28)';
      }
      ctx.fillRect(x1, y, cw, DUB_LANE_H);

      // 绘制配音波形
      const peaks = metrics.take?.peaksUrl ? peaksDataCache.get(metrics.take.peaksUrl) : undefined;
      const peaksHz = metrics.take?.peaksHz || 50;
      if (peaks && peaks.length > 0 && !isGenerating && !isFailed) {
        ctx.fillStyle = clip.muted ? 'rgba(160,170,180,0.32)' : isSelected ? 'rgba(195, 255, 80, 0.78)' : 'rgba(128, 224, 152, 0.68)';
        const startPx = Math.max(Math.floor(x1), 0);
        const endPx = Math.min(Math.ceil(x2), w);
        const midY = y + DUB_LANE_H - 16;
        for (let px = startPx; px < endPx; px += 2) {
          const timelineOffset = (px - x1) / pps;
          const audioSrcSec = metrics.trimStart + timelineOffset * metrics.playbackRate;
          const idx = clamp(Math.floor(audioSrcSec * peaksHz), 0, peaks.length - 1);
          const amp = (peaks[idx] / 255) * Math.min(1.4, clip.volume);
          const barH = Math.max(2, amp * 22);
          ctx.fillRect(px, midY - barH / 2, 1.5, barH);
        }
      }

      // 超出原选区尾部可视化警示带（琥珀斜纹）
      if (!isGenerating && !isFailed && metrics.isOverflowing) {
        const targetEndX = timeToX(clip.startTime + metrics.targetDuration);
        if (targetEndX < x2 - 2) {
          const overX = Math.max(x1, targetEndX);
          const overW = x2 - overX;
          ctx.fillStyle = 'rgba(245, 166, 35, 0.24)';
          ctx.fillRect(overX, y, overW, DUB_LANE_H);

          // 琥珀斜纹
          ctx.strokeStyle = 'rgba(245, 180, 55, 0.42)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          for (let sx = overX - DUB_LANE_H; sx < x2 + DUB_LANE_H; sx += 9) {
            ctx.moveTo(sx, y + DUB_LANE_H);
            ctx.lineTo(sx + DUB_LANE_H, y);
          }
          ctx.stroke();

          // 原选区结束参考虚线
          ctx.strokeStyle = '#f5b437';
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(targetEndX + 0.5, y);
          ctx.lineTo(targetEndX + 0.5, y + DUB_LANE_H);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // 顶部标题行（音色 + 台词 + 倍率/超出提示）
      const voiceTag = metrics.take?.voiceName || clip.pendingVoiceName || '配音';
      const speechText = metrics.take?.text || clip.pendingText || '';
      const rateTag = Math.abs(metrics.playbackRate - 1) >= 0.02 ? ` · ${metrics.playbackRate.toFixed(2)}x` : '';
      const overflowTag = metrics.isOverflowing ? ` · 超出+${metrics.overflowSeconds.toFixed(1)}s` : '';
      const titleText = isGenerating
        ? `正在生成配音… ${speechText.slice(0, 18)}`
        : isFailed
          ? `生成失败：${clip.error || '请重试'}`
          : `${voiceTag}${rateTag}${overflowTag} · ${speechText.slice(0, 26)}`;

      ctx.font = '10px "Avenir Next", "PingFang SC", sans-serif';
      ctx.fillStyle = isFailed ? '#f3aba2' : isGenerating ? '#d6ff80' : metrics.isOverflowing ? '#ffd584' : '#e6f5ec';
      ctx.fillText(titleText, x1 + 8, y + 6, Math.max(12, cw - 16));
      ctx.restore();

      // 边框
      ctx.strokeStyle = isFailed
        ? 'rgba(220, 100, 90, 0.75)'
        : isSelected
          ? '#aaff03'
          : metrics.isOverflowing
            ? 'rgba(245, 180, 55, 0.72)'
            : 'rgba(130, 224, 155, 0.45)';
      ctx.lineWidth = isSelected ? 2 : 1;
      ctx.beginPath();
      ctx.roundRect(x1 + 0.5, y + 1, Math.max(8, cw - 1), DUB_LANE_H - 2, 6);
      ctx.stroke();
      ctx.lineWidth = 1;

      if (isSelected && !isGenerating && cw > 24) {
        ctx.fillStyle = '#aaff03';
        ctx.fillRect(x1 + 1, y + 10, 3.5, DUB_LANE_H - 20);
        ctx.fillRect(x2 - 4.5, y + 10, 3.5, DUB_LANE_H - 20);
      }
    }

    // 5. 选区 [range.start, range.end] 全局高亮遮罩与边界柄
    if (range && range.end > range.start) {
      const rx1 = timeToX(range.start);
      const rx2 = timeToX(range.end);
      if (rx2 >= -10 && rx1 <= w + 10) {
        // 刻度尺选区条
        ctx.fillStyle = 'rgba(170, 255, 3, 0.25)';
        ctx.fillRect(rx1, 0, rx2 - rx1, RULER_H);
        // 纵向柔和遮罩
        ctx.fillStyle = 'rgba(170, 255, 3, 0.08)';
        ctx.fillRect(rx1, RULER_H, rx2 - rx1, h - RULER_H);

        // 左右边界线
        ctx.strokeStyle = 'rgba(170, 255, 3, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(rx1 + 0.5, 0);
        ctx.lineTo(rx1 + 0.5, h);
        ctx.moveTo(rx2 + 0.5, 0);
        ctx.lineTo(rx2 + 0.5, h);
        ctx.stroke();
        ctx.lineWidth = 1;

        // 顶部拖拽手柄块
        ctx.fillStyle = '#aaff03';
        ctx.fillRect(rx1 - 3, 0, 6, 12);
        ctx.fillRect(rx2 - 3, 0, 6, 12);
      }
    }

    ctx.restore();
  }, [viewportW, canvasHeight, scrollLeft, pps, layout, mediaMap, dubClips, laneMap, laneCount, range, selection, assetTick]);

  // 坐标换算与吸附辅助
  const clientXToTime = useCallback((clientX: number) => {
    const sc = scrollRef.current;
    if (!sc) return 0;
    const rect = sc.getBoundingClientRect();
    const x = clientX - rect.left + sc.scrollLeft;
    return Math.max(0, roundTime(x / ppsRef.current, 3));
  }, []);

  const snapTime = useCallback((rawTime: number, excludeTimes: number[] = []) => {
    const threshold = 7 / ppsRef.current;
    const candidates = [0, playheadTimeRef.current, ...layout.items.flatMap(c => [c.timelineStart, c.timelineEnd])];
    if (range) candidates.push(range.start, range.end);
    for (const target of candidates) {
      if (excludeTimes.some(ex => Math.abs(ex - target) < 0.001)) continue;
      if (Math.abs(rawTime - target) <= threshold) return roundTime(target, 3);
    }
    return roundTime(rawTime, 3);
  }, [layout.items, range]);

  // 命中检测（用于光标反馈与按下拖拽分流）
  const hitTest = useCallback((localX: number, localY: number) => {
    const scLeft = scrollLeftRef.current;
    const absX = localX + scLeft;
    const t = absX / ppsRef.current;

    // 1. 选区手柄优先命中（在刻度尺或边界线上）
    if (range && range.end > range.start) {
      const rx1 = range.start * ppsRef.current;
      const rx2 = range.end * ppsRef.current;
      if (Math.abs(absX - rx1) <= HANDLE_HIT_PX && localY <= RULER_H + 14) {
        return { kind: 'range-start' as const, cursor: 'ew-resize' };
      }
      if (Math.abs(absX - rx2) <= HANDLE_HIT_PX && localY <= RULER_H + 14) {
        return { kind: 'range-end' as const, cursor: 'ew-resize' };
      }
      if (localY <= RULER_H && absX > rx1 + HANDLE_HIT_PX && absX < rx2 - HANDLE_HIT_PX) {
        return { kind: 'range-move' as const, cursor: 'grab' };
      }
    }

    // 2. 刻度尺区域：点击跳转 / 拖动 scrub
    if (localY <= RULER_H) {
      return { kind: 'ruler' as const, cursor: 'pointer', time: t };
    }

    // 3. 主视频轨
    if (localY >= VIDEO_Y && localY <= VIDEO_Y + VIDEO_H) {
      const hit = layout.items.find(c => t >= c.timelineStart && t <= c.timelineEnd);
      if (hit) {
        const x1 = hit.timelineStart * ppsRef.current;
        const x2 = hit.timelineEnd * ppsRef.current;
        if (Math.abs(absX - x1) <= HANDLE_HIT_PX && x2 - x1 > 20) {
          return { kind: 'video-trim-left' as const, clip: hit, cursor: 'ew-resize' };
        }
        if (Math.abs(absX - x2) <= HANDLE_HIT_PX && x2 - x1 > 20) {
          return { kind: 'video-trim-right' as const, clip: hit, cursor: 'ew-resize' };
        }
        return { kind: 'video-body' as const, clip: hit, cursor: 'crosshair' };
      }
      return { kind: 'empty' as const, cursor: 'crosshair' };
    }

    // 4. 配音轨
    if (localY >= DUB_START_Y) {
      const lane = Math.floor((localY - DUB_START_Y) / (DUB_LANE_H + DUB_LANE_GAP));
      const inLaneY = (localY - DUB_START_Y) % (DUB_LANE_H + DUB_LANE_GAP);
      if (lane >= 0 && lane < laneCount && inLaneY <= DUB_LANE_H) {
        for (const clip of dubClips) {
          if ((laneMap.get(clip.id) ?? 0) !== lane) continue;
          const m = getDubMetrics(clip);
          const x1 = clip.startTime * ppsRef.current;
          const x2 = m.endTime * ppsRef.current;
          if (absX >= x1 - 4 && absX <= x2 + 4) {
            if (clip.status === 'ready' && Math.abs(absX - x1) <= HANDLE_HIT_PX && x2 - x1 > 20) {
              return { kind: 'dub-trim-left' as const, clip, metrics: m, cursor: 'ew-resize' };
            }
            if (clip.status === 'ready' && Math.abs(absX - x2) <= HANDLE_HIT_PX && x2 - x1 > 20) {
              return { kind: 'dub-trim-right' as const, clip, metrics: m, cursor: 'ew-resize' };
            }
            return { kind: 'dub-body' as const, clip, cursor: 'grab' };
          }
        }
      }
      return { kind: 'empty' as const, cursor: 'crosshair' };
    }

    return { kind: 'empty' as const, cursor: 'default' };
  }, [dubClips, laneCount, laneMap, layout.items, range]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const hit = hitTest(localX, localY);
    dragDirtyRef.current = false;

    const maxTimeline = Math.max(layout.totalDuration, 0.5);

    // 按住 Shift 或在空白/视频主区域拖动 -> 框选任意段落 [start, end]
    if (e.shiftKey && hit.kind !== 'ruler') {
      const anchor = clamp(clientXToTime(e.clientX), 0, maxTimeline);
      dragRef.current = { type: 'range-create', anchorTime: anchor };
      onRangeChange({ start: anchor, end: roundTime(Math.min(maxTimeline, anchor + 0.1), 3) });
      canvas.setPointerCapture(e.pointerId);
      return;
    }

    if (hit.kind === 'range-start' && range) {
      dragRef.current = { type: 'range-start', origStart: range.start, origEnd: range.end };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'range-end' && range) {
      dragRef.current = { type: 'range-end', origStart: range.start, origEnd: range.end };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'range-move' && range) {
      dragRef.current = { type: 'range-move', startX: e.clientX, origStart: range.start, origEnd: range.end };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'ruler') {
      const t = clamp(clientXToTime(e.clientX), 0, layout.totalDuration);
      dragRef.current = { type: 'scrub' };
      onSeek(t);
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'video-trim-left') {
      const m = mediaMap.get(hit.clip.mediaId);
      onSelectionChange({ type: 'video', clipId: hit.clip.id });
      dragRef.current = {
        type: 'video-trim-left',
        clipId: hit.clip.id,
        origClips: videoClips,
        startX: e.clientX,
        origSourceStart: hit.clip.sourceStart,
        origSourceEnd: hit.clip.sourceEnd,
        maxDur: m?.duration || hit.clip.sourceEnd,
      };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'video-trim-right') {
      const m = mediaMap.get(hit.clip.mediaId);
      onSelectionChange({ type: 'video', clipId: hit.clip.id });
      dragRef.current = {
        type: 'video-trim-right',
        clipId: hit.clip.id,
        origClips: videoClips,
        startX: e.clientX,
        origSourceStart: hit.clip.sourceStart,
        origSourceEnd: hit.clip.sourceEnd,
        maxDur: m?.duration || hit.clip.sourceEnd,
      };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'video-body') {
      // 点击选中视频片段并定位播放头；如果拖动超过 4px 则流畅拉出段落选区！
      onSelectionChange({ type: 'video', clipId: hit.clip.id });
      const anchor = clamp(clientXToTime(e.clientX), 0, maxTimeline);
      onSeek(anchor);
      dragRef.current = { type: 'range-create', anchorTime: anchor };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'dub-trim-left') {
      onSelectionChange({ type: 'dub', clipId: hit.clip.id });
      dragRef.current = {
        type: 'dub-trim-left',
        clipId: hit.clip.id,
        origClips: dubClips,
        startX: e.clientX,
        origStartTime: hit.clip.startTime,
        origTrimStart: hit.metrics.trimStart,
        origTrimEnd: hit.metrics.trimEnd,
        rate: hit.metrics.playbackRate,
      };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'dub-trim-right') {
      onSelectionChange({ type: 'dub', clipId: hit.clip.id });
      dragRef.current = {
        type: 'dub-trim-right',
        clipId: hit.clip.id,
        origClips: dubClips,
        startX: e.clientX,
        origTrimStart: hit.metrics.trimStart,
        origTrimEnd: hit.metrics.trimEnd,
        rawDur: hit.metrics.rawDuration,
        rate: hit.metrics.playbackRate,
      };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit.kind === 'dub-body') {
      onSelectionChange({ type: 'dub', clipId: hit.clip.id });
      dragRef.current = {
        type: 'dub-move',
        clipId: hit.clip.id,
        origClips: dubClips,
        startX: e.clientX,
        origStartTime: hit.clip.startTime,
      };
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    // 空白区域拖动直接创建配音选区
    onSelectionChange({ type: 'none' });
    const anchor = clamp(clientXToTime(e.clientX), 0, maxTimeline);
    dragRef.current = { type: 'range-create', anchorTime: anchor };
    canvas.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const drag = dragRef.current;
    if (!drag) {
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (hit.cursor !== hoverCursor) setHoverCursor(hit.cursor);
      return;
    }

    const maxTimeline = Math.max(layout.totalDuration, 0.5);

    if (drag.type === 'scrub') {
      const t = clamp(clientXToTime(e.clientX), 0, layout.totalDuration);
      onSeek(t);
      return;
    }
    if (drag.type === 'range-create') {
      const nowT = clamp(clientXToTime(e.clientX), 0, maxTimeline);
      if (Math.abs(nowT - drag.anchorTime) * ppsRef.current >= 5) {
        dragDirtyRef.current = true;
        const start = roundTime(Math.min(drag.anchorTime, nowT), 3);
        const end = roundTime(Math.max(drag.anchorTime, nowT), 3);
        if (end - start >= 0.1) {
          onRangeChange({ start, end });
        }
      }
      return;
    }
    if (drag.type === 'range-start') {
      const next = clamp(snapTime(clientXToTime(e.clientX)), 0, drag.origEnd - 0.1);
      onRangeChange({ start: next, end: drag.origEnd });
      onSeek(next);
      return;
    }
    if (drag.type === 'range-end') {
      const next = clamp(snapTime(clientXToTime(e.clientX)), drag.origStart + 0.1, maxTimeline);
      onRangeChange({ start: drag.origStart, end: next });
      onSeek(next);
      return;
    }
    if (drag.type === 'range-move') {
      const deltaSec = (e.clientX - drag.startX) / ppsRef.current;
      const len = drag.origEnd - drag.origStart;
      const start = clamp(roundTime(drag.origStart + deltaSec, 3), 0, Math.max(0, maxTimeline - len));
      onRangeChange({ start, end: roundTime(start + len, 3) });
      return;
    }
    if (drag.type === 'video-trim-left') {
      const deltaSec = (e.clientX - drag.startX) / ppsRef.current;
      const nextStart = roundTime(clamp(drag.origSourceStart + deltaSec, 0, drag.origSourceEnd - 0.15), 3);
      dragDirtyRef.current = true;
      const nextClips = drag.origClips.map(c => (c.id === drag.clipId ? { ...c, sourceStart: nextStart } : c));
      onVideoClipsChange(nextClips, false);
      const nextLayout = computeTimelineLayout(nextClips).items.find(c => c.id === drag.clipId);
      if (nextLayout) onSeek(nextLayout.timelineStart);
      return;
    }
    if (drag.type === 'video-trim-right') {
      const deltaSec = (e.clientX - drag.startX) / ppsRef.current;
      const nextEnd = roundTime(clamp(drag.origSourceEnd + deltaSec, drag.origSourceStart + 0.15, drag.maxDur), 3);
      dragDirtyRef.current = true;
      const nextClips = drag.origClips.map(c => (c.id === drag.clipId ? { ...c, sourceEnd: nextEnd } : c));
      onVideoClipsChange(nextClips, false);
      const nextLayout = computeTimelineLayout(nextClips).items.find(c => c.id === drag.clipId);
      if (nextLayout) onSeek(Math.max(0, nextLayout.timelineEnd - 0.02));
      return;
    }
    if (drag.type === 'dub-move') {
      const deltaSec = (e.clientX - drag.startX) / ppsRef.current;
      if (Math.abs(e.clientX - drag.startX) > 3) dragDirtyRef.current = true;
      const nextStart = Math.max(0, snapTime(drag.origStartTime + deltaSec));
      const nextDubs = drag.origClips.map(c => (c.id === drag.clipId ? { ...c, startTime: nextStart } : c));
      onDubClipsChange(nextDubs, false);
      return;
    }
    if (drag.type === 'dub-trim-left') {
      const deltaSec = (e.clientX - drag.startX) / ppsRef.current;
      dragDirtyRef.current = true;
      const maxTrimShift = (drag.origTrimEnd - 0.1 - drag.origTrimStart) / drag.rate;
      const minTrimShift = -drag.origTrimStart / drag.rate;
      const appliedShift = clamp(deltaSec, Math.max(minTrimShift, -drag.origStartTime), maxTrimShift);
      const nextStartTime = roundTime(Math.max(0, drag.origStartTime + appliedShift), 3);
      const nextTrimStart = roundTime(clamp(drag.origTrimStart + appliedShift * drag.rate, 0, drag.origTrimEnd - 0.1), 3);
      const nextDubs = drag.origClips.map(c => (c.id === drag.clipId ? { ...c, startTime: nextStartTime, trimStart: nextTrimStart } : c));
      onDubClipsChange(nextDubs, false);
      return;
    }
    if (drag.type === 'dub-trim-right') {
      const deltaSec = (e.clientX - drag.startX) / ppsRef.current;
      dragDirtyRef.current = true;
      const nextTrimEnd = roundTime(clamp(drag.origTrimEnd + deltaSec * drag.rate, drag.origTrimStart + 0.1, drag.rawDur), 3);
      const nextDubs = drag.origClips.map(c => (c.id === drag.clipId ? { ...c, trimEnd: nextTrimEnd } : c));
      onDubClipsChange(nextDubs, false);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    try { canvasRef.current?.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }

    if ((drag.type === 'video-trim-left' || drag.type === 'video-trim-right') && dragDirtyRef.current) {
      onVideoClipsChange(latestVideoClipsRef.current, true);
    } else if ((drag.type === 'dub-move' || drag.type === 'dub-trim-left' || drag.type === 'dub-trim-right') && dragDirtyRef.current) {
      onDubClipsChange(latestDubClipsRef.current, true);
    }
    dragDirtyRef.current = false;
  };

  // Ctrl/Cmd + 滚轮平滑缩放时间轴
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const sc = scrollRef.current;
    if (!sc) return;
    const rect = sc.getBoundingClientRect();
    const cursorX = e.clientX - rect.left;
    const anchorSec = (sc.scrollLeft + cursorX) / pps;
    const factor = e.deltaY < 0 ? 1.18 : 0.85;
    const nextPps = Math.round(clamp(pps * factor, MIN_PPS, MAX_PPS));
    setPps(nextPps);
    requestAnimationFrame(() => {
      sc.scrollLeft = Math.max(0, anchorSec * nextPps - cursorX);
    });
  };

  const setInPoint = () => {
    if (layout.totalDuration <= 0) return;
    const now = clamp(roundTime(getPlayheadTime(), 3), 0, layout.totalDuration);
    const end = range && range.end > now + 0.1 ? range.end : roundTime(Math.min(layout.totalDuration, now + Math.min(3, Math.max(0.5, layout.totalDuration - now))), 3);
    if (end > now + 0.05) onRangeChange({ start: now, end });
  };

  const setOutPoint = () => {
    if (layout.totalDuration <= 0) return;
    const now = clamp(roundTime(getPlayheadTime(), 3), 0, layout.totalDuration);
    const start = range && range.start < now - 0.1 ? range.start : roundTime(Math.max(0, now - 3), 3);
    if (now > start + 0.05) onRangeChange({ start, end: now });
  };

  const selectedVideoIndex = selection.type === 'video'
    ? layout.items.findIndex(c => c.id === selection.clipId)
    : -1;

  // 计算选区浮标胶囊定位
  const rangePillLeft = range ? clamp(((range.start + range.end) / 2) * pps - scrollLeft, 84, Math.max(84, viewportW - 96)) : 0;

  return (
    <div className="flex shrink-0 flex-col border-t border-border/80 bg-[#121517]">
      {/* 时间轴编辑工具栏 */}
      <div className="flex h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-card/60 px-3">
        <div className="flex items-center gap-1">
          <Button
            id="editor-split-btn"
            type="button"
            variant="ghost"
            size="sm"
            disabled={layout.items.length === 0}
            onClick={onSplitAtPlayhead}
            title="在播放头位置分割视频片段 (S)"
            className="h-7 gap-1 px-2 text-[11px] text-foreground/90 hover:bg-secondary"
          >
            <Scissors className="size-3.5 text-primary" />
            分割
          </Button>
          {selectedVideoIndex >= 0 && layout.items.length > 1 ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={selectedVideoIndex <= 0}
                onClick={() => onMoveVideoClip(layout.items[selectedVideoIndex].id, -1)}
                title="前移视频片段"
                className="size-7 text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={selectedVideoIndex >= layout.items.length - 1}
                onClick={() => onMoveVideoClip(layout.items[selectedVideoIndex].id, 1)}
                title="后移视频片段"
                className="size-7 text-muted-foreground hover:text-foreground"
              >
                <ArrowRight className="size-3.5" />
              </Button>
            </>
          ) : null}
          <Button
            id="editor-delete-selected"
            type="button"
            variant="ghost"
            size="sm"
            disabled={selection.type === 'none'}
            onClick={onDeleteSelected}
            title="删除选中片段 (Delete)"
            className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-40"
          >
            <Trash2 className="size-3.5" />
            删除
          </Button>

          <div className="mx-1 h-4 w-px bg-border/80" />

          <Button
            id="editor-set-in"
            type="button"
            variant="ghost"
            size="sm"
            disabled={layout.totalDuration <= 0}
            onClick={setInPoint}
            title="将当前播放头设为选区起点 (I)"
            className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <Brackets className="size-3.5" />
            设起点 I
          </Button>
          <Button
            id="editor-set-out"
            type="button"
            variant="ghost"
            size="sm"
            disabled={layout.totalDuration <= 0}
            onClick={setOutPoint}
            title="将当前播放头设为选区终点 (O)"
            className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
          >
            设终点 O
          </Button>
          {range ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onRangeChange(null)}
              className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
              清选区
            </Button>
          ) : null}
          <span className="ml-2 hidden text-[10px] text-muted-foreground/75 lg:inline">
            提示：在视频轨上直接拖动即可框选任意配音段落
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setPps(v => Math.max(MIN_PPS, Math.round(v * 0.8)))}
            title="缩小时间轴"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <ZoomOut className="size-3.5" />
          </Button>
          <input
            type="range"
            min={MIN_PPS}
            max={MAX_PPS}
            value={pps}
            onChange={e => setPps(Number(e.target.value))}
            aria-label="时间轴缩放"
            className="h-1 w-20 accent-[#aaff03]"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setPps(v => Math.min(MAX_PPS, Math.round(v * 1.25)))}
            title="放大时间轴"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <ZoomIn className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={fitToView}
            title="自适应全片宽度"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <Maximize2 className="size-3" />
          </Button>
        </div>
      </div>

      {/* 时间轴主体：左轨头 + 右侧可横向滚动 Canvas 视口 */}
      <div className="relative flex max-h-[270px] min-h-[192px] overflow-y-auto overflow-x-hidden">
        {/* 左侧轨道标签列 */}
        <div
          style={{ width: TRACK_HEADER_W, minHeight: canvasHeight }}
          className="shrink-0 select-none border-r border-border/70 bg-[#101315]"
        >
          <div style={{ height: RULER_H }} className="flex items-center border-b border-border/50 px-2.5 text-[10px] text-muted-foreground/70">
            时间轴
          </div>
          <div style={{ height: VIDEO_H + 8 }} className="flex flex-col justify-center border-b border-border/40 px-2.5">
            <span className="text-[11px] font-medium text-foreground/90">主视频轨</span>
            <span className="text-[9px] text-muted-foreground">画面 + 原声</span>
          </div>
          {Array.from({ length: laneCount }).map((_, idx) => (
            <div
              key={idx}
              style={{ height: DUB_LANE_H + DUB_LANE_GAP }}
              className="flex flex-col justify-center border-b border-border/30 px-2.5"
            >
              <span className="flex items-center gap-1 text-[11px] font-medium text-emerald-300/90">
                <Mic className="size-3 text-primary" />
                配音轨 {idx + 1}
              </span>
              <span className="text-[9px] text-muted-foreground">AI 段落配音</span>
            </div>
          ))}
        </div>

        {/* 右侧可滚动轨道区 */}
        <div
          ref={scrollRef}
          onScroll={e => setScrollLeft(e.currentTarget.scrollLeft)}
          onWheel={handleWheel}
          className="relative flex-1 overflow-x-auto overflow-y-hidden"
        >
          <div style={{ width: contentWidth, height: canvasHeight }} className="relative">
            {/* 贴在视口左侧的 Canvas，显存恒定为 1 屏 */}
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              style={{
                width: viewportW,
                height: canvasHeight,
                cursor: hoverCursor,
              }}
              className="sticky left-0 top-0 block touch-none select-none"
            />

            {/* 选区快捷「给选区配音」浮动胶囊 */}
            {range && range.end - range.start >= 0.1 ? (
              <div
                ref={rangeBarRef}
                style={{ left: scrollLeft + rangePillLeft }}
                className="pointer-events-auto absolute top-[2px] z-20 -translate-x-1/2"
              >
                <button
                  type="button"
                  onClick={onFocusDubInput}
                  className="inline-flex h-6 items-center gap-1 rounded-full border border-primary/50 bg-[#192212]/95 px-2.5 text-[10px] font-medium text-primary shadow-md backdrop-blur-sm transition-colors hover:bg-primary hover:text-primary-foreground"
                >
                  <Mic className="size-2.5" />
                  给 {range.start.toFixed(1)}s–{range.end.toFixed(1)}s 配音
                </button>
              </div>
            ) : null}

            {/* 独立 GPU 合成层播放头（rAF 直接 transform，播放时 0 次 React 重绘） */}
            <div
              ref={playheadRef}
              style={{ transform: 'translate3d(0px, 0, 0)' }}
              className="pointer-events-none absolute bottom-0 left-0 top-0 z-30 will-change-transform"
            >
              <div className="-ml-[5px] h-3 w-[11px] rounded-b-sm bg-[#aaff03] shadow-sm" />
              <div className="-ml-[0.5px] h-full w-[1.5px] bg-[#aaff03] shadow-[0_0_8px_rgba(170,255,3,0.6)]" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
