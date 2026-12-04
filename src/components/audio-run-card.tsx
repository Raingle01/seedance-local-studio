import { useEffect, useState } from 'react';
import { AlertTriangle, AudioLines, Ban, Check, Clock3, Copy, Download, FileText, Languages, Link2, LoaderCircle, Mic, Music, RotateCcw, Scissors, Square, Video } from 'lucide-react';
import { toast } from 'sonner';
import { AUDIO_TRACK_TYPES } from '../../public/models.js';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { Elapsed } from '@/components/run-card';
import { PromptBubble } from '@/components/prompt-bubble';
import {
  activeStatuses,
  api,
  dialogueEnhancementLabel,
  dubbingLanguageLabel,
  errorMessage,
  formatDurationMs,
  formatSampleRate,
  formatVideoDuration,
  isAudioAsset,
  isVideoAsset,
  isVoiceAsset,
} from '@/lib/studio';
import { cn } from '@/lib/utils';
import type { AudioRun, SubtitleResult } from '@/types';

type Props = {
  run: AudioRun;
  onReuse: (run: AudioRun) => void;
  onReferenceAudio: (run: AudioRun, trackIndex?: number, targetTaskType?: 'generate' | 'separate') => Promise<void>;
  onReferenceVideo: (run: AudioRun, options?: { forDubbing?: boolean }) => Promise<void>;
  onOpenEditor?: (runId: string) => void;
};

const trackTypeBadgeStyle: Record<string, string> = {
  speaker: 'border-primary/30 bg-primary/10 text-primary',
  bgm: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  sfx: 'border-amber-300/30 bg-amber-300/10 text-amber-200',
  composite: 'border-violet-400/30 bg-violet-400/10 text-violet-300',
};

export function AudioRunCard({ run, onReuse, onReferenceAudio, onReferenceVideo, onOpenEditor }: Props) {
  const p = run.parameters;
  const result = run.result;
  const running = activeStatuses.has(run.status);
  const cancelled = run.status === 'cancelled';
  const accountOverdue = !running && !cancelled && run.error?.code === 'AccountOverdueError';
  const success = run.status === 'succeeded' && result;

  const [cancelling, setCancelling] = useState(false);
  const [referencingTrack, setReferencingTrack] = useState<number | null>(null);
  const [referencingVideo, setReferencingVideo] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [previewSub, setPreviewSub] = useState<{ label: string; format: string; content: string } | null>(null);
  const [loadingSub, setLoadingSub] = useState<string | null>(null);

  const videoSource = result?.videoLocalUrl || result?.videoRemoteUrl;
  useEffect(() => { setVideoError(false); }, [videoSource]);

  async function copyPrompt() {
    if (!run.prompt) return;
    try { await navigator.clipboard.writeText(run.prompt); toast.success('提示词已复制'); }
    catch { toast.error('无法访问剪贴板，请选中文字复制。'); }
  }

  async function copyText(text: string, label = '内容') {
    try { await navigator.clipboard.writeText(text); toast.success(`${label}已复制`); }
    catch { toast.error('无法访问剪贴板，请手动复制。'); }
  }

  async function retryCache() {
    try { await api(`/api/tasks/${run.id}/cache`, { method: 'POST' }); toast.success('正在重新保存音频产物'); }
    catch (error) { toast.error(errorMessage(error)); }
  }

  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    try {
      const updated = await api<AudioRun>(`/api/tasks/${run.id}/cancel`, { method: 'POST' });
      if (updated.cancelMode === 'before_submit') toast.success('已在发送请求前中断生成');
      else toast.info('已断开本地音频请求连接');
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setCancelling(false); }
  }

  async function openSubtitlePreview(sub: SubtitleResult, label: string) {
    const url = sub.localUrl;
    if (!url) {
      window.open(sub.remoteUrl, '_blank', 'noreferrer');
      return;
    }
    setLoadingSub(url);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`读取字幕失败（HTTP ${response.status}）`);
      const text = await response.text();
      setPreviewSub({ label, format: sub.format.toUpperCase(), content: text });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setLoadingSub(null);
    }
  }

  const hasAudioInput = run.assets.some(a => isAudioAsset(a) || isVoiceAsset(a));
  const hasVideoInput = run.assets.some(isVideoAsset);
  const taskBadge = p.taskType === 'separate'
    ? '音频分轨'
    : p.taskType === 'dubbing'
      ? `视频翻配 · ${dubbingLanguageLabel(p.target_language)}`
      : hasVideoInput && hasAudioInput
        ? '音视频参考'
        : hasVideoInput
          ? '视频参考'
          : hasAudioInput
            ? '音频参考'
            : '文生音频';

  const paramBadges: string[] = [
    taskBadge,
    (p.output_format || 'wav').toUpperCase().replace('_', ' '),
    formatSampleRate(p.sample_rate),
  ];
  if (p.taskType === 'generate') {
    if (p.speech_rate) paramBadges.push(`语速 ${p.speech_rate > 0 ? `+${p.speech_rate}` : p.speech_rate}`);
    if (p.loudness_rate) paramBadges.push(`音量 ${p.loudness_rate > 0 ? `+${p.loudness_rate}` : p.loudness_rate}`);
    if (p.pitch_rate) paramBadges.push(`音调 ${p.pitch_rate > 0 ? `+${p.pitch_rate}` : p.pitch_rate}`);
  }
  if (p.taskType === 'dubbing' && p.dialogue_enhancement && p.dialogue_enhancement !== 'off') {
    paramBadges.push(`人声增强：${dialogueEnhancementLabel(p.dialogue_enhancement)}`);
  }
  if (p.include_video) paramBadges.push('成品视频');
  if (p.include_subtitles_srt || p.include_subtitles_jsonl) paramBadges.push('字幕产物');
  if (p.watermark) paramBadges.push('音频水印');

  let audioSeq = 0;
  const outputFormat = result?.output_format || p.output_format || 'wav';
  const canPlayNativeAudio = outputFormat !== 'pcm';
  const canRefAsAudio = outputFormat === 'wav' || outputFormat === 'mp3';
  const tracks = result?.audios || [];
  const allSubtitles = [
    ...(result?.subtitles || []).map(sub => ({ sub, label: p.taskType === 'dubbing' ? `译文字幕 (${sub.format.toUpperCase()})` : `字幕 (${sub.format.toUpperCase()})` })),
    ...(result?.subtitlesSource || []).map(sub => ({ sub, label: `原文字幕 (${sub.format.toUpperCase()})` })),
  ];
  const durationText = formatDurationMs(result?.usage?.final_duration_ms || result?.usage?.duration_ms);
  const runningTitle = p.taskType === 'separate'
    ? '正在拆分音频轨道'
    : p.taskType === 'dubbing'
      ? `正在将视频翻配为${dubbingLanguageLabel(p.target_language)}`
      : '正在编排你的声音世界';
  const runningDesc = p.taskType === 'dubbing'
    ? 'Seed Audio 1.5 正在识别原声、翻译并克隆音色配音。视频翻配最长可能需要数分钟，完成后会自动出现在这里。'
    : p.taskType === 'separate'
      ? 'Seed Audio 1.5 正在按要求拆分音轨。完成后各独立音轨会自动出现在这里。'
      : 'Seed Audio 1.5 正在生成音频内容。完成后会自动保存到本机并显示播放器，你可以继续创作。';

  return (
    <article data-run-id={run.id} data-kind="audio" className="space-y-6">
      {/* 右侧：用户请求气泡与参考素材 */}
      <div className="ml-auto flex max-w-[92%] flex-col items-end sm:max-w-[84%]">
        <p className="mb-2 text-[10px] text-muted-foreground">
          你 <span className="mx-1.5 opacity-50">·</span>
          {new Date(run.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}
        </p>

        {run.assets.length ? (
          <div className="mb-2 flex flex-wrap justify-end gap-2">
            {run.assets.map((asset, index) => {
              if (isVideoAsset(asset)) {
                const label = p.taskType === 'dubbing' ? '待翻配视频' : '参考视频';
                return (
                  <div key={`${asset.id}-${index}`} className="relative h-[72px] w-[112px] overflow-hidden rounded-lg border border-border bg-black/80">
                    <a href={asset.url} target="_blank" rel="noreferrer" aria-label={`查看${label}`} className="block h-full w-full">
                      <video muted playsInline preload="metadata" src={asset.url} className="h-full w-full object-cover" />
                    </a>
                    <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/75 px-1 py-0.5 text-[9px] text-white/90">
                      {label}{asset.duration ? ` · ${formatVideoDuration(asset.duration)}` : ''}
                    </span>
                    {asset.remoteUrl ? (
                      <button type="button" onClick={() => void copyText(asset.remoteUrl!, '视频链接')} title={`复制访问链接：${asset.remoteUrl}`} aria-label={`复制${label}的访问链接`} className="absolute right-1 top-1 flex size-5 items-center justify-center rounded bg-black/75 text-white/90 transition-colors hover:bg-black">
                        <Link2 className="size-3" />
                      </button>
                    ) : null}
                  </div>
                );
              }
              if (isVoiceAsset(asset)) {
                const label = `@音频${++audioSeq}`;
                return (
                  <div key={`${asset.id}-${index}`} title={asset.voiceUri} className="flex max-w-[200px] items-center gap-2 rounded-lg border border-primary/25 bg-primary/8 px-2.5 py-2 text-left">
                    <Mic className="size-3.5 shrink-0 text-primary" />
                    <div className="min-w-0">
                      <p className="truncate text-[11px] font-medium text-foreground">{asset.name}</p>
                      <p className="truncate text-[9px] text-muted-foreground">{label} · {asset.voiceSource === 'file' ? '注册音色' : '预置音色'}</p>
                    </div>
                  </div>
                );
              }
              if (isAudioAsset(asset)) {
                const label = p.taskType === 'separate' ? '待分轨音频' : `@音频${++audioSeq}`;
                return (
                  <div key={`${asset.id}-${index}`} className="flex max-w-[220px] items-center gap-2 rounded-lg border border-border bg-secondary/50 px-2.5 py-2 text-left">
                    <Music className="size-3.5 shrink-0 text-primary/85" />
                    <div className="min-w-0">
                      <p className="truncate text-[11px] font-medium text-foreground" title={asset.name}>{asset.name}</p>
                      <p className="truncate text-[9px] text-muted-foreground">{label}{asset.duration ? ` · ${formatVideoDuration(asset.duration)}` : ''}</p>
                    </div>
                  </div>
                );
              }
              return (
                <a key={`${asset.id}-${index}`} href={asset.url} target="_blank" rel="noreferrer" aria-label="查看参考图片">
                  <img src={asset.url} alt={`参考图片：${asset.name}`} className="size-[72px] rounded-lg border border-border object-cover" loading="lazy" />
                </a>
              );
            })}
          </div>
        ) : null}

        {p.taskType === 'dubbing' ? (
          <Card className="rounded-xl rounded-br-sm border-primary/15 bg-primary/7 shadow-none">
            <CardContent className="space-y-1.5 px-4 py-3 text-[13px] leading-6">
              <p className="flex items-center gap-2 font-medium">
                <Languages className="size-4 text-primary" />
                视频翻配 → {dubbingLanguageLabel(p.target_language)}（{p.target_language}）
              </p>
              {p.custom_subtitle_url ? (
                <p className="break-all text-xs text-muted-foreground">按外部 SRT 字幕配音：{p.custom_subtitle_url}</p>
              ) : p.glossaries?.length ? (
                <p className="text-xs text-muted-foreground">
                  术语/热词（{p.glossaries.length} 项）：{p.glossaries.slice(0, 4).map(g => g.target && g.target !== g.source ? `${g.source}→${g.target}` : g.source).join('、')}{p.glossaries.length > 4 ? '…' : ''}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">自动翻译原视频语音并克隆原说话人音色配音</p>
              )}
            </CardContent>
          </Card>
        ) : (
          <PromptBubble text={run.prompt} />
        )}

        <div className="mt-2 flex flex-wrap justify-end gap-1.5">
          {paramBadges.map((label, index) => (
            <Badge key={index} variant="secondary" className="rounded border border-border/50 px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">
              {label}
            </Badge>
          ))}
        </div>
      </div>

      {/* 左侧：生成状态与音频/视频/字幕结果 */}
      <div className="max-w-[670px]">
        <div className="mb-3 flex items-center gap-2.5">
          <Avatar className="size-6 rounded-md">
            <AvatarImage src="/assets/mark.svg" />
            <AvatarFallback className="rounded-md text-[10px]">即</AvatarFallback>
          </Avatar>
          <span className="text-xs">即刻</span>
          <Badge variant="outline" className="rounded px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">
            {run.modelName || 'Seed Audio 1.5'}
          </Badge>
        </div>

        {success ? <>
          <Card className="overflow-hidden rounded-xl shadow-none">
            {/* 配音/翻配成品视频（如有） */}
            {videoSource ? (
              <div className="border-b border-border/70 bg-black/80">
                <video
                  controls
                  playsInline
                  preload="metadata"
                  src={videoSource}
                  onError={() => setVideoError(true)}
                  className="result-video block max-h-[min(42vh,420px)] w-full object-contain"
                  aria-label="生成配音视频"
                />
                {videoError ? (
                  <p className="px-4 py-2.5 text-xs text-amber-200/75">浏览器暂时无法播放该视频，可点击下方按钮下载后使用本地播放器打开。</p>
                ) : null}
              </div>
            ) : null}

            {/* 音频音轨列表 */}
            <CardContent className="space-y-3 p-4">
              {tracks.map((track, idx) => {
                const trackSrc = track.localUrl || track.remoteUrl;
                const trackTypeLabel = track.type ? (AUDIO_TRACK_TYPES[track.type] || track.type) : (tracks.length > 1 ? `音轨 ${idx + 1}` : p.taskType === 'dubbing' ? '翻配音轨' : '生成音频');
                const trackBusy = referencingTrack === idx;
                return (
                  <div key={`${track.remoteUrl}-${idx}`} className={cn('space-y-2.5 rounded-lg border border-border/75 bg-background/50 p-3', tracks.length === 1 && 'border-border/60')}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <AudioLines className="size-3.5 shrink-0 text-primary" />
                        <Badge variant="outline" className={cn('shrink-0 rounded px-1.5 py-0 text-[10px] font-normal', track.type ? trackTypeBadgeStyle[track.type] : 'text-foreground/90')}>
                          {trackTypeLabel}
                        </Badge>
                        {track.description ? (
                          <span className="truncate text-xs text-muted-foreground" title={track.description}>{track.description}</span>
                        ) : null}
                      </div>
                      {tracks.length > 1 ? (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button asChild variant="ghost" size="sm" className="h-7 gap-1 px-2 text-[10px] text-muted-foreground hover:text-foreground">
                            <a href={track.localUrl ? `${track.localUrl}?download=1` : track.remoteUrl} download={Boolean(track.localUrl)} target={track.localUrl ? undefined : '_blank'} rel="noreferrer">
                              <Download className="size-3" />下载
                            </a>
                          </Button>
                          {canRefAsAudio && track.localUrl ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={trackBusy}
                              className="h-7 gap-1 px-2 text-[10px]"
                              onClick={async () => { setReferencingTrack(idx); try { await onReferenceAudio(run, idx, 'generate'); } finally { setReferencingTrack(null); } }}
                            >
                              {trackBusy ? <LoaderCircle className="size-3 animate-spin" /> : <Music className="size-3" />}
                              引用
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    {canPlayNativeAudio ? (
                      <audio controls preload="metadata" src={trackSrc} className="h-10 w-full" aria-label={trackTypeLabel} />
                    ) : (
                      <p className="rounded-md bg-secondary/40 px-3 py-2 text-[11px] text-muted-foreground">
                        PCM 为无封装原始音频流，浏览器不支持直接试听，请点击「下载音频」后使用专业音频软件播放。
                      </p>
                    )}
                  </div>
                );
              })}

              {/* 字幕产物列表 */}
              {allSubtitles.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <FileText className="size-3" />字幕文件：
                  </span>
                  {allSubtitles.map(({ sub, label }, index) => (
                    <div key={`${sub.remoteUrl}-${index}`} className="inline-flex items-center overflow-hidden rounded-md border border-border/80 bg-secondary/35">
                      <button
                        type="button"
                        disabled={loadingSub === sub.localUrl}
                        onClick={() => void openSubtitlePreview(sub, label)}
                        className="inline-flex h-6 items-center gap-1 px-2 text-[10px] text-foreground/90 transition-colors hover:bg-secondary"
                      >
                        {loadingSub === sub.localUrl ? <LoaderCircle className="size-2.5 animate-spin" /> : <FileText className="size-2.5 text-primary/80" />}
                        {label}
                      </button>
                      <a
                        href={sub.localUrl ? `${sub.localUrl}?download=1` : sub.remoteUrl}
                        download={Boolean(sub.localUrl)}
                        target={sub.localUrl ? undefined : '_blank'}
                        rel="noreferrer"
                        aria-label={`下载${label}`}
                        className="inline-flex h-6 items-center border-l border-border/70 px-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                      >
                        <Download className="size-2.5" />
                      </a>
                    </div>
                  ))}
                </div>
              ) : null}
            </CardContent>

            <Separator className="bg-border/60" />
            <CardFooter className="flex items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="flex items-center gap-1.5 text-xs">
                  <Check className="size-3.5 text-primary" />
                  {p.taskType === 'separate' ? `已拆分为 ${tracks.length} 条独立音轨` : p.taskType === 'dubbing' ? '视频翻配已完成' : '你的声音，已经发生'}
                </p>
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {outputFormat.toUpperCase().replace('_', ' ')}
                  {result.audio_config?.sample_rate ? ` · ${formatSampleRate(result.audio_config.sample_rate)}` : ''}
                  {durationText ? ` · ${durationText}` : ''}
                </p>
              </div>
              <span className="flex shrink-0 items-center gap-1 text-[9px] text-muted-foreground">
                {result.cacheStatus === 'saved' ? <Check className="size-3" /> : <Clock3 className="size-3" />}
                {result.cacheStatus === 'saved' ? '已保存到本机' : result.cacheStatus === 'failed' ? '部分文件未保存' : '正在保存到本机'}
              </span>
            </CardFooter>
            {result.cacheStatus === 'failed' ? (
              <p className="px-4 pb-4 text-[11px] leading-5 text-amber-200/70">本地保存暂未完成：{result.cacheError}</p>
            ) : null}
          </Card>

          {/* 底部快捷操作 */}
          <div className="mt-3 flex flex-wrap gap-2">
            {tracks.length === 1 ? (
              <Button asChild size="sm" className="h-8 text-[11px] shadow-none">
                <a href={tracks[0].localUrl ? `${tracks[0].localUrl}?download=1` : tracks[0].remoteUrl} download={Boolean(tracks[0].localUrl)} target={tracks[0].localUrl ? undefined : '_blank'} rel="noreferrer">
                  <Download />下载音频
                </a>
              </Button>
            ) : null}
            {videoSource ? (
              <Button asChild size="sm" variant={tracks.length === 1 ? 'outline' : 'default'} className="h-8 text-[11px] shadow-none">
                <a href={result.videoLocalUrl ? `${result.videoLocalUrl}?download=1` : result.videoRemoteUrl} download={Boolean(result.videoLocalUrl)} target={result.videoLocalUrl ? undefined : '_blank'} rel="noreferrer">
                  <Download />下载成品视频
                </a>
              </Button>
            ) : null}
            {videoSource && onOpenEditor ? (
              <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onOpenEditor(run.id)}>
                <Scissors className="text-primary" />剪辑与配音
              </Button>
            ) : null}
            {tracks.length === 1 && canRefAsAudio && tracks[0].localUrl ? <>
              <Button
                variant="outline"
                size="sm"
                disabled={referencingTrack === 0}
                className="h-8 text-[11px]"
                onClick={async () => { setReferencingTrack(0); try { await onReferenceAudio(run, 0, 'generate'); } finally { setReferencingTrack(null); } }}
              >
                {referencingTrack === 0 ? <LoaderCircle className="animate-spin" /> : <Music />}
                作为参考音频
              </Button>
              {p.taskType !== 'separate' ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={referencingTrack === 0}
                  className="h-8 text-[11px]"
                  onClick={async () => { setReferencingTrack(0); try { await onReferenceAudio(run, 0, 'separate'); } finally { setReferencingTrack(null); } }}
                >
                  <Scissors />音频分轨
                </Button>
              ) : null}
            </> : null}
            {videoSource ? (
              <Button
                variant="outline"
                size="sm"
                disabled={referencingVideo}
                className="h-8 text-[11px]"
                onClick={async () => { setReferencingVideo(true); try { await onReferenceVideo(run); } finally { setReferencingVideo(false); } }}
              >
                {referencingVideo ? <LoaderCircle className="animate-spin" /> : <Video />}
                作为参考视频
              </Button>
            ) : null}
            <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onReuse(run)}>
              <RotateCcw />再次创作
            </Button>
            {run.prompt ? (
              <Button variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={copyPrompt}>
                <Copy />复制提示词
              </Button>
            ) : null}
            {result.cacheStatus === 'failed' ? (
              <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={retryCache}>
                <Download />重新保存
              </Button>
            ) : null}
          </div>
        </> : <>
          <Card className={cn('rounded-xl shadow-none', !running && !cancelled && 'border-amber-200/15 bg-amber-100/[.025]')}>
            <CardContent className="px-5 py-6">
              <p className="flex items-center gap-2.5 text-sm font-medium">
                {running ? <LoaderCircle className="size-[18px] animate-spin text-primary" /> : cancelled ? <Ban className="size-[18px] text-muted-foreground" /> : <AlertTriangle className="size-[18px] text-amber-200/70" />}
                {running ? runningTitle : cancelled ? '已手动中断' : accountOverdue ? '账号欠费，暂时无法生成音频' : run.status === 'unknown' ? '这次音频生成的结果需要确认' : '这次音频生成没有完成'}
              </p>
              <p className="mt-3 break-words text-xs leading-6 text-muted-foreground">
                {running
                  ? runningDesc
                  : cancelled
                    ? (run.cancelMessage || '已手动中断本次音频生成。')
                    : accountOverdue
                      ? '方舟接口提示当前 API Key 所属账号存在欠费。请在火山引擎控制台核对并处理欠费，恢复服务后点击「再次创作」重新生成。'
                      : run.error?.message || '请检查提示词、参考素材和参数后重试。'}
              </p>
              {accountOverdue ? (
                <Dialog>
                  <DialogTrigger asChild>
                    <Button variant="ghost" size="sm" className="mt-2 h-8 text-[11px] text-muted-foreground">查看错误详情</Button>
                  </DialogTrigger>
                  <DialogContent className="max-w-lg">
                    <DialogHeader>
                      <DialogTitle>方舟接口错误详情</DialogTitle>
                      <DialogDescription>联系平台支持时，可以提供以下错误码与 Request ID。</DialogDescription>
                    </DialogHeader>
                    <p className="break-all text-xs font-medium">{run.error?.code}</p>
                    <p className="whitespace-pre-wrap break-all text-xs leading-6 text-muted-foreground">{run.error?.message}</p>
                  </DialogContent>
                </Dialog>
              ) : null}
              {run.status === 'unknown' ? (
                <p className="mt-3 text-xs leading-6 text-muted-foreground">连接已中断，无法确认请求是否完成。请先在方舟控制台核对请求记录，本地不会自动重复生成。</p>
              ) : null}
              {!cancelled && run.error?.code ? (
                <Badge variant="outline" className="mt-3 max-w-full break-all rounded text-[10px] font-normal text-muted-foreground">{run.error.code}</Badge>
              ) : null}
            </CardContent>
            {running ? <>
              <Separator />
              <CardFooter className="flex justify-between gap-3 px-4 py-3 text-[9px] text-muted-foreground">
                <span>完成后自动保存到本机</span>
                <Elapsed start={run.createdAt} />
              </CardFooter>
            </> : null}
          </Card>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {running ? <>
              <Button variant="outline" size="sm" disabled={cancelling} onClick={() => void cancel()} className="h-8 text-[11px] hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive">
                {cancelling ? <LoaderCircle className="animate-spin" /> : <Square className="!size-3 fill-current" />}
                {cancelling ? '正在中断…' : '中断生成'}
              </Button>
              <span className="text-[11px] text-muted-foreground/75">将断开本地连接（方舟音频生成暂不支持云端取消）</span>
            </> : <>
              <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onReuse(run)}>
                <RotateCcw />{run.prompt ? '复用提示词' : '复用配置'}
              </Button>
              {run.prompt ? (
                <Button variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={copyPrompt}>
                  <Copy />复制提示词
                </Button>
              ) : null}
            </>}
          </div>
        </>}
      </div>

      {/* 字幕在线预览弹窗 */}
      <Dialog open={Boolean(previewSub)} onOpenChange={open => { if (!open) setPreviewSub(null); }}>
        <DialogContent className="max-h-[85dvh] max-w-2xl overflow-hidden rounded-xl bg-card p-5">
          <DialogHeader className="text-left">
            <DialogTitle className="text-sm font-medium">{previewSub?.label}</DialogTitle>
            <DialogDescription className="text-[11px]">格式：{previewSub?.format}</DialogDescription>
          </DialogHeader>
          <pre className="max-h-[55dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-background/70 p-3.5 font-mono text-[11px] leading-6 text-foreground/90">
            {previewSub?.content}
          </pre>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => { if (previewSub) void copyText(previewSub.content, '字幕内容'); }}>
              <Copy className="size-3.5" />复制内容
            </Button>
            <Button type="button" size="sm" className="h-8 text-xs" onClick={() => setPreviewSub(null)}>关闭</Button>
          </div>
        </DialogContent>
      </Dialog>
    </article>
  );
}
