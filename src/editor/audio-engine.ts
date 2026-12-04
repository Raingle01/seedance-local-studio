import { clamp, computeDuckingGainAt, getDubMetrics } from '@/editor/timeline-math';
import type { DubClip } from '@/editor/types';

type ActiveDubNode = {
  clipId: string;
  source: AudioBufferSourceNode;
  gain: GainNode;
};

type VideoChannel = {
  element: HTMLVideoElement;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
};

/**
 * 基于 Web Audio API 的采样级多轨混音引擎：
 * - 统一接管双 <video> A/B 槽位的原声音量与实时自动闪避（Auto-Ducking）
 * - 缓存所有已解码配音 AudioBuffer，以 AudioContext.currentTime 精准调度播放与变速
 * - 支持任意单段配音独立试听
 */
export class EditorAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private videoChannels = new WeakMap<HTMLVideoElement, VideoChannel>();
  private bufferCache = new Map<string, AudioBuffer>();
  private loadingBuffers = new Map<string, Promise<AudioBuffer | null>>();
  private activeDubs: ActiveDubNode[] = [];
  private soloNode: { source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private masterVolume = 1;
  private masterMuted = false;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterMuted ? 0 : this.masterVolume;
      this.masterGain.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  async resume(): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
  }

  /**
   * 绑定 <video> 元素到独立 GainNode（每个元素仅绑定一次），避免原声与配音不同步。
   */
  attachVideoElement(video: HTMLVideoElement): VideoChannel | null {
    const existing = this.videoChannels.get(video);
    if (existing) return existing;
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return null;
    try {
      const source = ctx.createMediaElementSource(video);
      const gain = ctx.createGain();
      gain.gain.value = 1;
      source.connect(gain);
      gain.connect(this.masterGain);
      const channel: VideoChannel = { element: video, source, gain };
      this.videoChannels.set(video, channel);
      return channel;
    } catch {
      return null;
    }
  }

  setMasterVolume(volume: number, muted: boolean): void {
    this.masterVolume = clamp(volume, 0, 2);
    this.masterMuted = muted;
    if (this.ctx && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : this.masterVolume, this.ctx.currentTime, 0.015);
    }
  }

  /**
   * 实时平滑调整当前播放槽位原声增益（叠加原片段音量、静音状态与配音区间闪避包络）。
   */
  syncVideoGain(
    activeVideo: HTMLVideoElement | null,
    inactiveVideo: HTMLVideoElement | null,
    timelineTime: number,
    clipVolume: number,
    clipMuted: boolean,
    dubClips: DubClip[],
  ): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    if (inactiveVideo) {
      const inactiveChannel = this.videoChannels.get(inactiveVideo);
      if (inactiveChannel) inactiveChannel.gain.gain.setTargetAtTime(0, now, 0.01);
    }
    if (!activeVideo) return;
    const activeChannel = this.videoChannels.get(activeVideo) || this.attachVideoElement(activeVideo);
    if (!activeChannel) return;
    const duckingGain = computeDuckingGainAt(timelineTime, dubClips);
    const target = clipMuted ? 0 : clamp(clipVolume, 0, 2) * duckingGain;
    activeChannel.gain.gain.setTargetAtTime(target, now, 0.02);
  }

  /**
   * 预加载并解码一段配音音频至 AudioBuffer 缓存（重复调用去重）。
   */
  async preloadAudio(url: string): Promise<AudioBuffer | null> {
    if (!url) return null;
    const cached = this.bufferCache.get(url);
    if (cached) return cached;
    const inflight = this.loadingBuffers.get(url);
    if (inflight) return inflight;
    const ctx = this.ensureContext();
    if (!ctx) return null;

    const promise = (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const arr = await res.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        this.bufferCache.set(url, decoded);
        return decoded;
      } catch {
        return null;
      } finally {
        this.loadingBuffers.delete(url);
      }
    })();
    this.loadingBuffers.set(url, promise);
    return promise;
  }

  stopDubs(): void {
    for (const node of this.activeDubs) {
      try { node.source.stop(); } catch { /* 已停止 */ }
      try { node.source.disconnect(); } catch { /* 忽略 */ }
      try { node.gain.disconnect(); } catch { /* 忽略 */ }
    }
    this.activeDubs = [];
  }

  /**
   * 从指定时间轴时刻起，以采样级精度调度所有即将或正在发声的配音片段。
   */
  scheduleDubsFrom(timelineTime: number, dubClips: DubClip[], maxTimelineEnd?: number): void {
    this.stopDubs();
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;

    for (const clip of dubClips) {
      if (clip.status !== 'ready' || clip.muted || clip.volume <= 0) continue;
      const metrics = getDubMetrics(clip);
      if (!metrics.take?.audioUrl) continue;
      const clipStart = clip.startTime;
      const clipEnd = maxTimelineEnd !== undefined ? Math.min(metrics.endTime, maxTimelineEnd) : metrics.endTime;
      if (clipEnd <= timelineTime + 0.01) continue;

      const buffer = this.bufferCache.get(metrics.take.audioUrl);
      if (!buffer) {
        // 未解码完成的异步预热，不影响主时钟阻塞
        void this.preloadAudio(metrics.take.audioUrl);
        continue;
      }

      const rate = metrics.playbackRate;
      const delaySec = Math.max(0, clipStart - timelineTime);
      const passedTimelineSec = Math.max(0, timelineTime - clipStart);
      const sourceOffset = metrics.trimStart + passedTimelineSec * rate;
      const remainingTimelineSec = Math.max(0, clipEnd - Math.max(timelineTime, clipStart));
      const sourceDuration = Math.min(buffer.duration - sourceOffset, remainingTimelineSec * rate);
      if (sourceOffset >= buffer.duration - 0.01 || sourceDuration <= 0.01) continue;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;

      const gain = ctx.createGain();
      const targetVol = clamp(clip.volume, 0, 2);
      const startWhen = now + delaySec;
      const endWhen = startWhen + remainingTimelineSec;
      const fade = Math.min(0.015, remainingTimelineSec / 4);

      if (fade >= 0.004) {
        gain.gain.setValueAtTime(0.0001, startWhen);
        gain.gain.linearRampToValueAtTime(targetVol, startWhen + fade);
        gain.gain.setValueAtTime(targetVol, Math.max(startWhen + fade, endWhen - fade));
        gain.gain.linearRampToValueAtTime(0.0001, endWhen);
      } else {
        gain.gain.setValueAtTime(targetVol, startWhen);
      }

      source.connect(gain);
      gain.connect(this.masterGain);
      try {
        source.start(startWhen, sourceOffset, sourceDuration);
        this.activeDubs.push({ clipId: clip.id, source, gain });
      } catch {
        try { source.disconnect(); gain.disconnect(); } catch { /* 忽略 */ }
      }
    }
  }

  stopSolo(): void {
    if (!this.soloNode) return;
    try { this.soloNode.source.stop(); } catch { /* 忽略 */ }
    try { this.soloNode.source.disconnect(); } catch { /* 忽略 */ }
    try { this.soloNode.gain.disconnect(); } catch { /* 忽略 */ }
    this.soloNode = null;
  }

  /**
   * 独立试听单条配音（按当前裁切、倍速与音量）。
   */
  async playSolo(
    url: string,
    options: { trimStart?: number; trimEnd?: number; playbackRate?: number; volume?: number; onEnded?: () => void } = {},
  ): Promise<boolean> {
    this.stopSolo();
    await this.resume();
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return false;
    const buffer = await this.preloadAudio(url);
    if (!buffer) return false;

    const rate = clamp(options.playbackRate ?? 1, 0.5, 2.5);
    const trimStart = clamp(options.trimStart ?? 0, 0, Math.max(0, buffer.duration - 0.05));
    const trimEnd = clamp(options.trimEnd && options.trimEnd > 0 ? options.trimEnd : buffer.duration, trimStart + 0.05, buffer.duration);
    const duration = trimEnd - trimStart;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    const gain = ctx.createGain();
    gain.gain.value = clamp(options.volume ?? 1, 0, 2);
    source.connect(gain);
    gain.connect(this.masterGain);
    source.onended = () => {
      if (this.soloNode?.source === source) this.soloNode = null;
      options.onEnded?.();
    };
    this.soloNode = { source, gain };
    source.start(ctx.currentTime, trimStart, duration);
    return true;
  }

  dispose(): void {
    this.stopDubs();
    this.stopSolo();
    this.bufferCache.clear();
    this.loadingBuffers.clear();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.masterGain = null;
    }
  }
}
