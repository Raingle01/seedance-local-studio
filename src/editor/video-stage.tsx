import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Film, Pause, Play, Repeat, SkipBack, Upload, Volume2, VolumeX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { EditorAudioEngine } from '@/editor/audio-engine';
import {
  clamp,
  computeTimelineLayout,
  findVideoClipAtTime,
  formatTimecode,
  getDubMetrics,
  getMediaMap,
  roundTime,
  type LayoutVideoClip,
} from '@/editor/timeline-math';
import type { DubClip, EditorMedia, TimelineRange, VideoClip } from '@/editor/types';
import { cn } from '@/lib/utils';

export type VideoStageHandle = {
  play: (fromTime?: number, loopEnd?: number | null) => Promise<void>;
  pause: () => void;
  togglePlay: () => void;
  seek: (timelineTime: number) => void;
  stepFrame: (frames: number) => void;
  getCurrentTime: () => number;
  isPlaying: () => boolean;
};

type Props = {
  media: EditorMedia[];
  videoClips: VideoClip[];
  dubClips: DubClip[];
  range: TimelineRange | null;
  audioEngine: EditorAudioEngine;
  onTimeTick: (timelineTime: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onUploadClick: () => void;
  onImportHistoryClick: () => void;
};

export const VideoStage = forwardRef<VideoStageHandle, Props>(function VideoStage(
  { media, videoClips, dubClips, range, audioEngine, onTimeTick, onPlayingChange, onUploadClick, onImportHistoryClick },
  ref,
) {
  const videoARef = useRef<HTMLVideoElement>(null);
  const videoBRef = useRef<HTMLVideoElement>(null);
  const timecodeRef = useRef<HTMLSpanElement>(null);
  const subtitleRef = useRef<HTMLDivElement>(null);

  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);
  const activeSlotRef = useRef<0 | 1>(0);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(false);
  const [loopRange, setLoopRange] = useState(false);
  const loopRangeRef = useRef(false);
  const [masterMuted, setMasterMuted] = useState(false);
  const [masterVolume, setMasterVolume] = useState(1);

  const mediaMap = useMemo(() => getMediaMap(media), [media]);
  const layout = useMemo(() => computeTimelineLayout(videoClips), [videoClips]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const mediaMapRef = useRef(mediaMap);
  mediaMapRef.current = mediaMap;
  const dubClipsRef = useRef(dubClips);
  dubClipsRef.current = dubClips;
  const rangeRef = useRef(range);
  rangeRef.current = range;

  const currentTimeRef = useRef(0);
  const activeClipIdRef = useRef<string | null>(null);
  const preloadedNextClipIdRef = useRef<string | null>(null);
  const customLoopBoundsRef = useRef<{ start: number; end: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  const getVideoEl = (slot: 0 | 1) => (slot === 0 ? videoARef.current : videoBRef.current);

  const updateHudDom = useCallback((time: number) => {
    if (timecodeRef.current) {
      timecodeRef.current.textContent = formatTimecode(time);
    }
    if (subtitleRef.current) {
      const activeText = dubClipsRef.current
        .filter(c => c.status === 'ready' && !c.muted && c.volume > 0)
        .map(c => ({ clip: c, metrics: getDubMetrics(c) }))
        .find(({ clip, metrics }) => time >= clip.startTime && time <= metrics.endTime)
        ?.metrics.take?.text || '';
      if (subtitleRef.current.textContent !== activeText) {
        subtitleRef.current.textContent = activeText;
        subtitleRef.current.style.opacity = activeText ? '1' : '0';
      }
    }
  }, []);

  // 预加载所有已就绪配音的 AudioBuffer，确保播放零延迟
  useEffect(() => {
    for (const clip of dubClips) {
      if (clip.status !== 'ready') continue;
      const metrics = getDubMetrics(clip);
      if (metrics.take?.audioUrl) {
        void audioEngine.preloadAudio(metrics.take.audioUrl);
      }
    }
  }, [dubClips, audioEngine]);

  useEffect(() => {
    audioEngine.setMasterVolume(masterVolume, masterMuted);
  }, [audioEngine, masterVolume, masterMuted]);

  useEffect(() => {
    loopRangeRef.current = loopRange;
  }, [loopRange]);

  const loadClipIntoSlot = useCallback((slot: 0 | 1, clip: LayoutVideoClip, sourceTime: number) => {
    const el = getVideoEl(slot);
    if (!el) return;
    const item = mediaMapRef.current.get(clip.mediaId);
    if (!item) return;
    const targetSrc = new URL(item.url, window.location.origin).href;
    if (el.src !== targetSrc) {
      el.src = item.url;
      el.load();
    }
    const seekSafe = () => {
      try {
        if (Math.abs(el.currentTime - sourceTime) > 0.035) {
          el.currentTime = clamp(sourceTime, 0, Math.max(0, item.duration - 0.02));
        }
      } catch { /* 等待 metadata 后再定位 */ }
    };
    if (el.readyState >= 1) {
      seekSafe();
    } else {
      const onLoaded = () => { seekSafe(); };
      el.addEventListener('loadedmetadata', onLoaded, { once: true });
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const pauseInternal = useCallback(() => {
    stopLoop();
    playingRef.current = false;
    setPlaying(false);
    onPlayingChange(false);
    customLoopBoundsRef.current = null;
    videoARef.current?.pause();
    videoBRef.current?.pause();
    audioEngine.stopDubs();
  }, [audioEngine, onPlayingChange, stopLoop]);

  const seekInternal = useCallback((timelineTime: number) => {
    const total = layoutRef.current.totalDuration;
    const safeTime = clamp(roundTime(timelineTime, 3), 0, total);
    currentTimeRef.current = safeTime;
    onTimeTick(safeTime);
    updateHudDom(safeTime);

    const hit = findVideoClipAtTime(layoutRef.current.items, safeTime);
    if (!hit) return;

    const slot = activeSlotRef.current;
    const otherSlot: 0 | 1 = slot === 0 ? 1 : 0;
    const activeEl = getVideoEl(slot);
    const otherEl = getVideoEl(otherSlot);

    activeClipIdRef.current = hit.clip.id;
    preloadedNextClipIdRef.current = null;
    loadClipIntoSlot(slot, hit.clip, hit.sourceTime);

    if (hit.nextClip) {
      loadClipIntoSlot(otherSlot, hit.nextClip, hit.nextClip.sourceStart);
      preloadedNextClipIdRef.current = hit.nextClip.id;
    }

    audioEngine.syncVideoGain(activeEl, otherEl, safeTime, hit.clip.volume, hit.clip.muted, dubClipsRef.current);

    if (playingRef.current) {
      otherEl?.pause();
      const maxEnd = customLoopBoundsRef.current?.end ?? (loopRangeRef.current && rangeRef.current ? rangeRef.current.end : undefined);
      audioEngine.scheduleDubsFrom(safeTime, dubClipsRef.current, maxEnd);
      void activeEl?.play().catch(() => {});
    }
  }, [audioEngine, loadClipIntoSlot, onTimeTick, updateHudDom]);

  const startPlaybackLoop = useCallback(() => {
    stopLoop();
    const tick = () => {
      if (!playingRef.current) return;
      const curLayout = layoutRef.current;
      if (!curLayout.items.length) {
        pauseInternal();
        return;
      }
      const slot = activeSlotRef.current;
      const otherSlot: 0 | 1 = slot === 0 ? 1 : 0;
      const activeEl = getVideoEl(slot);
      const otherEl = getVideoEl(otherSlot);

      const currentClip = curLayout.items.find(c => c.id === activeClipIdRef.current) || findVideoClipAtTime(curLayout.items, currentTimeRef.current)?.clip;
      if (!activeEl || !currentClip) {
        pauseInternal();
        return;
      }

      const clipLocalElapsed = Math.max(0, activeEl.currentTime - currentClip.sourceStart);
      const timelineNow = clamp(currentClip.timelineStart + clipLocalElapsed, 0, curLayout.totalDuration);
      currentTimeRef.current = timelineNow;
      onTimeTick(timelineNow);
      updateHudDom(timelineNow);
      audioEngine.syncVideoGain(activeEl, otherEl, timelineNow, currentClip.volume, currentClip.muted, dubClipsRef.current);

      // 1. 选区边界/循环控制
      const bounds = customLoopBoundsRef.current || (loopRangeRef.current && rangeRef.current ? rangeRef.current : null);
      if (bounds && timelineNow >= bounds.end - 0.03) {
        if (loopRangeRef.current && !customLoopBoundsRef.current) {
          seekInternal(bounds.start);
          rafRef.current = requestAnimationFrame(tick);
          return;
        }
        if (customLoopBoundsRef.current) {
          pauseInternal();
          seekInternal(bounds.start);
          return;
        }
      }

      // 2. 提前 1.2s 在隐藏槽位预热下一片段，切点近乎无缝
      const nextClip = curLayout.items[currentClip.index + 1] || null;
      const remainingInClip = currentClip.sourceEnd - activeEl.currentTime;
      if (nextClip && remainingInClip <= 1.2 && preloadedNextClipIdRef.current !== nextClip.id) {
        loadClipIntoSlot(otherSlot, nextClip, nextClip.sourceStart);
        preloadedNextClipIdRef.current = nextClip.id;
      }

      // 3. 到达当前片段结尾：无缝切换至预热槽位，或结束播放
      if (activeEl.currentTime >= currentClip.sourceEnd - 0.03 || activeEl.ended) {
        if (nextClip && otherEl) {
          activeEl.pause();
          activeSlotRef.current = otherSlot;
          setActiveSlot(otherSlot);
          activeClipIdRef.current = nextClip.id;
          preloadedNextClipIdRef.current = null;
          if (Math.abs(otherEl.currentTime - nextClip.sourceStart) > 0.06) {
            try { otherEl.currentTime = nextClip.sourceStart; } catch { /* 忽略 */ }
          }
          audioEngine.syncVideoGain(otherEl, activeEl, nextClip.timelineStart, nextClip.volume, nextClip.muted, dubClipsRef.current);
          void otherEl.play().catch(() => {});
          // 立刻预热再下一段
          const afterNext = curLayout.items[nextClip.index + 1] || null;
          if (afterNext) {
            loadClipIntoSlot(slot, afterNext, afterNext.sourceStart);
            preloadedNextClipIdRef.current = afterNext.id;
          }
        } else {
          pauseInternal();
          currentTimeRef.current = curLayout.totalDuration;
          onTimeTick(curLayout.totalDuration);
          updateHudDom(curLayout.totalDuration);
          return;
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [audioEngine, loadClipIntoSlot, onTimeTick, pauseInternal, seekInternal, stopLoop, updateHudDom]);

  const playInternal = useCallback(async (fromTime?: number, stopAt?: number | null) => {
    const total = layoutRef.current.totalDuration;
    if (total <= 0) return;
    audioEngine.stopSolo();
    await audioEngine.resume();
    if (videoARef.current) audioEngine.attachVideoElement(videoARef.current);
    if (videoBRef.current) audioEngine.attachVideoElement(videoBRef.current);

    let targetStart = fromTime !== undefined ? fromTime : currentTimeRef.current;
    if (targetStart >= total - 0.05) targetStart = 0;
    customLoopBoundsRef.current = stopAt != null && stopAt > targetStart + 0.05 ? { start: targetStart, end: stopAt } : null;

    const hit = findVideoClipAtTime(layoutRef.current.items, targetStart);
    if (!hit) return;
    const slot = activeSlotRef.current;
    const otherSlot: 0 | 1 = slot === 0 ? 1 : 0;
    const activeEl = getVideoEl(slot);
    const otherEl = getVideoEl(otherSlot);
    if (!activeEl) return;

    activeClipIdRef.current = hit.clip.id;
    currentTimeRef.current = targetStart;
    loadClipIntoSlot(slot, hit.clip, hit.sourceTime);
    otherEl?.pause();
    if (hit.nextClip) {
      loadClipIntoSlot(otherSlot, hit.nextClip, hit.nextClip.sourceStart);
      preloadedNextClipIdRef.current = hit.nextClip.id;
    }

    playingRef.current = true;
    setPlaying(true);
    onPlayingChange(true);
    onTimeTick(targetStart);
    updateHudDom(targetStart);

    audioEngine.syncVideoGain(activeEl, otherEl, targetStart, hit.clip.volume, hit.clip.muted, dubClipsRef.current);
    const maxEnd = customLoopBoundsRef.current?.end ?? (loopRangeRef.current && rangeRef.current ? rangeRef.current.end : undefined);
    audioEngine.scheduleDubsFrom(targetStart, dubClipsRef.current, maxEnd);

    try {
      await activeEl.play();
    } catch {
      // 浏览器首次 load 未就绪时监听 canplay 后开始
      activeEl.addEventListener('canplay', () => {
        if (playingRef.current) void activeEl.play().catch(() => {});
      }, { once: true });
    }
    startPlaybackLoop();
  }, [audioEngine, loadClipIntoSlot, onPlayingChange, onTimeTick, startPlaybackLoop, updateHudDom]);

  const togglePlay = useCallback(() => {
    if (playingRef.current) pauseInternal();
    else void playInternal();
  }, [pauseInternal, playInternal]);

  const stepFrame = useCallback((frames: number) => {
    if (playingRef.current) pauseInternal();
    const hit = findVideoClipAtTime(layoutRef.current.items, currentTimeRef.current);
    const fps = hit ? (mediaMapRef.current.get(hit.clip.mediaId)?.fps || 30) : 30;
    const delta = frames / fps;
    seekInternal(currentTimeRef.current + delta);
  }, [pauseInternal, seekInternal]);

  useImperativeHandle(ref, () => ({
    play: playInternal,
    pause: pauseInternal,
    togglePlay,
    seek: seekInternal,
    stepFrame,
    getCurrentTime: () => currentTimeRef.current,
    isPlaying: () => playingRef.current,
  }), [pauseInternal, playInternal, seekInternal, stepFrame, togglePlay]);

  // 当时间轴素材变化时同步当前帧（避免删除片段后指针悬空）
  useEffect(() => {
    if (layout.totalDuration <= 0) {
      pauseInternal();
      currentTimeRef.current = 0;
      onTimeTick(0);
      updateHudDom(0);
      if (videoARef.current) videoARef.current.removeAttribute('src');
      if (videoBRef.current) videoBRef.current.removeAttribute('src');
      return;
    }
    const clamped = clamp(currentTimeRef.current, 0, layout.totalDuration);
    if (!playingRef.current) {
      seekInternal(clamped);
    }
  }, [layout, onTimeTick, pauseInternal, seekInternal, updateHudDom]);

  useEffect(() => () => {
    stopLoop();
    audioEngine.stopDubs();
  }, [audioEngine, stopLoop]);

  const hasVideo = layout.items.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#0e1113]">
      {/* 监视器画布 */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3">
        {hasVideo ? (
          <div className="relative flex h-full w-full items-center justify-center">
            <video
              ref={videoARef}
              playsInline
              preload="auto"
              onClick={togglePlay}
              className={cn(
                'max-h-full max-w-full cursor-pointer rounded-md bg-black object-contain shadow-2xl transition-opacity duration-75',
                activeSlot === 0 ? 'relative z-10 opacity-100' : 'pointer-events-none absolute inset-0 m-auto opacity-0',
              )}
            />
            <video
              ref={videoBRef}
              playsInline
              preload="auto"
              onClick={togglePlay}
              className={cn(
                'max-h-full max-w-full cursor-pointer rounded-md bg-black object-contain shadow-2xl transition-opacity duration-75',
                activeSlot === 1 ? 'relative z-10 opacity-100' : 'pointer-events-none absolute inset-0 m-auto opacity-0',
              )}
            />
            {/* 实时配音台词条（直接 DOM 更新，零 React 重绘） */}
            <div
              ref={subtitleRef}
              style={{ opacity: 0 }}
              className="pointer-events-none absolute bottom-4 left-1/2 z-20 max-w-[85%] -translate-x-1/2 rounded-md bg-black/75 px-3 py-1.5 text-center text-xs leading-5 text-white backdrop-blur-sm transition-opacity duration-150"
            />
          </div>
        ) : (
          <div className="flex max-w-sm flex-col items-center rounded-xl border border-dashed border-border/80 bg-card/40 px-8 py-10 text-center">
            <div className="mb-4 flex size-12 items-center justify-center rounded-full border border-primary/25 bg-primary/10 text-primary">
              <Film className="size-5" />
            </div>
            <h2 className="text-sm font-medium text-foreground">先载入一段视频开始剪辑与配音</h2>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              支持直接导入本机 MP4 / MOV 视频，或从「创作工作台」一键载入已生成的视频。
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              <Button id="editor-empty-upload" size="sm" onClick={onUploadClick} className="h-8 gap-1.5 text-xs shadow-none">
                <Upload className="size-3.5" />
                上传本地视频
              </Button>
              <Button id="editor-empty-import" size="sm" variant="outline" onClick={onImportHistoryClick} className="h-8 gap-1.5 text-xs">
                <Film className="size-3.5" />
                从创作记录导入
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* 播放控制条 */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-t border-border/70 bg-card/80 px-4">
        <div className="flex items-center gap-1.5">
          <span ref={timecodeRef} className="font-mono text-xs font-medium tabular-nums text-primary">
            00:00.00
          </span>
          <span className="font-mono text-[11px] text-muted-foreground/60">/</span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {formatTimecode(layout.totalDuration)}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={!hasVideo}
            onClick={() => seekInternal(0)}
            title="回到开头 (Home)"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <SkipBack className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={!hasVideo}
            onClick={() => stepFrame(-1)}
            title="上一帧 (←)"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
          </Button>
          <Button
            id="editor-play-toggle"
            type="button"
            size="icon"
            disabled={!hasVideo}
            onClick={togglePlay}
            title={playing ? '暂停 (Space)' : '播放 (Space)'}
            className="size-8 rounded-full shadow-none"
          >
            {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={!hasVideo}
            onClick={() => stepFrame(1)}
            title="下一帧 (→)"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <ChevronRight className="size-4" />
          </Button>
          <Button
            type="button"
            variant={loopRange ? 'secondary' : 'ghost'}
            size="sm"
            disabled={!hasVideo || !range}
            onClick={() => setLoopRange(v => !v)}
            title="循环播放当前选区"
            className={cn('ml-1 h-7 gap-1 px-2 text-[11px]', loopRange && 'border border-primary/40 bg-primary/15 text-primary')}
          >
            <Repeat className="size-3" />
            循环选区
          </Button>
        </div>

        <div className="flex items-center gap-2">
          {range ? (
            <Badge variant="outline" className="hidden border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[10px] font-normal text-primary sm:inline-flex">
              选区 {range.start.toFixed(2)}s – {range.end.toFixed(2)}s ({(range.end - range.start).toFixed(2)}s)
            </Badge>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setMasterMuted(m => !m)}
            title={masterMuted ? '取消静音' : '静音监听'}
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            {masterMuted || masterVolume === 0 ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
          </Button>
          <input
            type="range"
            min={0}
            max={1.5}
            step={0.05}
            value={masterMuted ? 0 : masterVolume}
            onChange={e => {
              const val = Number(e.target.value);
              setMasterMuted(val === 0);
              setMasterVolume(val);
            }}
            aria-label="主监听音量"
            className="hidden h-1 w-16 accent-[#aaff03] sm:block"
          />
        </div>
      </div>
    </div>
  );
});
