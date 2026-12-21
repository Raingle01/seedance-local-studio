import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Ban, Check, Clock3, Copy, Download, ExternalLink, Film, Languages, Link2, LoaderCircle, Music, Pause, Play, RotateCcw, Scissors, Square, Video } from 'lucide-react';
import { toast } from 'sonner';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { activeStatuses, api, durationLabel, errorMessage, formatVideoDuration, isAudioAsset, isVideoAsset, omniTaskLabel, ratioLabel } from '@/lib/studio';
import { PromptBubble } from '@/components/prompt-bubble';
import { cn } from '@/lib/utils';
import type { VideoRun as Run } from '@/types';
import { getModel } from '../../public/models.js';

export function Elapsed({ start }: { start: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const seconds = Math.max(0, Math.floor((now - new Date(start).getTime()) / 1000));
  return <span className="shrink-0 tabular-nums">已等待 {seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ` : ''}{seconds % 60} 秒</span>;
}
export function RunCard({ run, onReuse, onRecover, onReference, onUseLastFrame, onOpenEditor }: { run: Run; onReuse: (run: Run) => void; onRecover: (run: Run) => void; onReference: (run: Run, options?: { forDubbing?: boolean }) => Promise<void>; onUseLastFrame?: (run: Run) => Promise<void>; onOpenEditor?: (runId: string) => void }) {
  const p = run.parameters;
  const [videoError, setVideoError] = useState(false);
  const [referencing, setReferencing] = useState<'video' | 'dubbing' | 'last_frame' | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => () => { audioRef.current?.pause(); }, []);
  function toggleAudioPreview(assetId: string, url: string) {
    if (!url) return;
    if (playingAudioId === assetId) {
      audioRef.current?.pause();
      setPlayingAudioId(null);
      return;
    }
    audioRef.current?.pause();
    const audio = new Audio(url);
    audioRef.current = audio;
    audio.onended = () => setPlayingAudioId(current => current === assetId ? null : current);
    audio.onerror = () => { setPlayingAudioId(null); toast.error('无法试听该参考音频。'); };
    setPlayingAudioId(assetId);
    void audio.play().catch(() => setPlayingAudioId(null));
  }
  async function copy() {
    try { await navigator.clipboard.writeText(run.prompt); toast.success('提示词已复制'); }
    catch { toast.error('无法访问剪贴板，请选中文字复制。'); }
  }
  async function taskAction(action: 'cache' | 'refresh') {
    try { await api(`/api/tasks/${run.id}/${action}`, { method: 'POST' }); toast.success(action === 'cache' ? '正在重新保存视频' : '已刷新任务状态'); }
    catch (error) { toast.error(errorMessage(error)); }
  }
  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    try {
      const updated = await api<Run>(`/api/tasks/${run.id}/cancel`, { method: 'POST' });
      if (updated.status === 'succeeded') toast.success('任务已完成生成，已为你保留视频结果');
      else if (updated.status === 'failed' || updated.status === 'expired') toast.info('云端任务已结束，状态已更新');
      else if (updated.cancelMode === 'remote') toast.success('已取消方舟云端排队中的视频任务');
      else if (updated.cancelMode === 'before_submit') toast.success('已在提交前中断生成');
      else if (updated.cancelMode === 'local_submit') toast.info('已中止本地提交等待');
      else toast.info('已停止本地等待（方舟不支持取消运行中任务）');
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setCancelling(false); }
  }
  async function resume() {
    if (resuming || !run.taskId) return;
    setResuming(true);
    try {
      await api<Run>(`/api/tasks/${run.id}/recover`, { method: 'POST', body: { taskId: run.taskId } });
      toast.success('已恢复追踪，将继续同步云端任务状态');
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setResuming(false); }
  }
  const result = run.result;
  const running = activeStatuses.has(run.status);
  const cancelled = run.status === 'cancelled';
  const canResumeLocal = cancelled && run.cancelMode === 'local' && Boolean(run.taskId);
  const canRecoverManual = run.status === 'unknown' || (cancelled && run.cancelMode === 'local_submit' && !run.taskId);
  const success = run.status === 'succeeded' && result;
  const source = result?.localUrl || result?.remoteUrl;
  useEffect(() => { setVideoError(false); }, [source]);
  async function copyVideoUrl(url?: string, source?: string) {
    if (!url) return;
    const label = source === 'cos' ? 'COS' : source === 'oss' ? 'OSS' : source === 'ark' ? '方舟' : 'TOS';
    try { await navigator.clipboard.writeText(url); toast.success(`已复制参考视频的 ${label} 访问链接`); }
    catch { toast.error('无法访问剪贴板，请手动复制。'); }
  }
  const hasVideos = run.assets.some(isVideoAsset);
  const hasAudios = run.assets.some(isAudioAsset);
  const modeLabel = p.mode === 'frames'
    ? '首尾帧'
    : hasVideos
      ? (p.omniTaskType ? omniTaskLabel(p.omniTaskType) : '参考视频')
      : hasAudios
        ? (run.assets.some(a => !isVideoAsset(a) && !isAudioAsset(a)) ? '全模态参考' : '参考音频')
        : run.assets.length ? '多图参考' : '文生视频';
  const outputFormat = result?.output_format || p.output_format || 'mp4';
  const webSearchCount = result?.usage?.tool_usage?.web_search;
  const lastFrameSource = result?.lastFrameLocalUrl || result?.lastFrameRemoteUrl;
  let imageSeq = 0;
  let videoSeq = 0;
  let audioSeq = 0;
  const cancelledTitle = run.cancelMode === 'local' ? '已停止本地等待' : run.cancelMode === 'before_submit' || run.cancelMode === 'local_submit' ? '已手动中断' : '任务已取消';
  const statusTitle = cancelled
    ? cancelledTitle
    : ({ submitting: '正在把想法交给 Seedance', queued: '灵感已就位，正在排队', running: '你的想象，正在逐帧成形', failed: '这次生成没有完成', expired: '任务已超时', unknown: '提交结果需要确认' }[run.status] || '正在获取任务状态');
  const statusDescription = { submitting: '正在提交提示词和参考素材，任务创建后会自动跟进。', queued: '任务已创建。轮到你的时候，画面就会开始发生。', running: '可以继续创作，也可以先去喝杯水。完成后，视频会自动出现在这里。' }[run.status];
  const cancelHint = run.status === 'queued'
    ? '排队中，中断将取消方舟云端任务'
    : run.status === 'running'
      ? '已进入生成，方舟不支持取消云端推理，仅停止本地等待'
      : '提交中，将中止本地请求';
  return (
    <article data-run-id={run.id} className="space-y-6">
      <div className="ml-auto flex max-w-[92%] flex-col items-end sm:max-w-[84%]">
        <p className="mb-2 text-[10px] text-muted-foreground">你 <span className="mx-1.5 opacity-50">·</span>{new Date(run.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</p>
        {run.assets.length ? <div className="mb-2 flex flex-wrap justify-end gap-2">{run.assets.map((asset, index) => {
          if (isVideoAsset(asset)) {
            const label = `视频 ${++videoSeq}`;
            return <div key={`${asset.id}-${index}`} className="relative h-[72px] w-[112px] overflow-hidden rounded-lg border border-border bg-black/80">
              <a href={asset.url} target="_blank" rel="noreferrer" aria-label={`查看${label}`} className="block h-full w-full">
                <video muted playsInline preload="metadata" src={asset.url} className="h-full w-full object-cover" />
              </a>
              <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/75 px-1 py-0.5 text-[9px] text-white/90">{label}{asset.duration ? ` · ${formatVideoDuration(asset.duration)}` : ''}</span>
              {asset.remoteUrl ? <button type="button" onClick={() => void copyVideoUrl(asset.remoteUrl, asset.remoteSource)} title={`复制访问链接：${asset.remoteUrl}`} aria-label={`复制${label}的访问链接`} className="absolute right-1 top-1 flex size-5 items-center justify-center rounded bg-black/75 text-white/90 transition-colors hover:bg-black"><Link2 className="size-3" /></button> : null}
            </div>;
          }
          if (isAudioAsset(asset)) {
            const label = `音频 ${++audioSeq}`;
            const playing = playingAudioId === asset.id;
            return <div key={`${asset.id}-${index}`} className="flex h-[72px] w-[148px] flex-col justify-between rounded-lg border border-border bg-secondary/50 px-2.5 py-2">
              <div className="flex items-center gap-1.5">
                <button type="button" onClick={() => toggleAudioPreview(asset.id, asset.url)} aria-label={playing ? `暂停试听${label}` : `试听${label}`} className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary transition-colors hover:bg-primary/25">
                  {playing ? <Pause className="size-2.5" /> : <Play className="size-2.5 translate-x-[0.5px]" />}
                </button>
                <span className="truncate text-[11px] font-medium text-foreground" title={asset.name}>{asset.name}</span>
              </div>
              <div className="flex items-center justify-between text-[9px] text-muted-foreground">
                <span className="flex items-center gap-1"><Music className="size-2.5" />{label}</span>
                {asset.duration ? <span className="tabular-nums">{formatVideoDuration(asset.duration)}</span> : null}
              </div>
            </div>;
          }
          const label = `图片 ${++imageSeq}`;
          return <a key={`${asset.id}-${index}`} href={asset.url} target="_blank" rel="noreferrer" aria-label={`查看${label}`}><img src={asset.url} alt={`${label}：${asset.name}`} className="size-[72px] rounded-lg border border-border object-cover" loading="lazy" /></a>;
        })}</div> : null}
        <PromptBubble text={run.prompt} placeholder="让这幅画面动起来。" />
        <div className="mt-2 flex flex-wrap justify-end gap-1.5">{[
          modeLabel,
          ratioLabel(p.ratio),
          p.resolution === '4k' ? '4K' : p.resolution,
          durationLabel(p.duration),
          p.generate_audio ? '有声视频' : '无声视频',
          outputFormat === 'mov' ? 'MOV 高色准' : null,
          p.return_last_frame ? '返回尾帧' : null,
          p.web_search ? (typeof webSearchCount === 'number' && webSearchCount > 0 ? `联网搜索 ×${webSearchCount}` : '联网搜索') : null,
        ].filter(Boolean).map((label, i) => <Badge key={i} variant="secondary" className="rounded border border-border/50 px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">{label}</Badge>)}</div>
      </div>
      <div className="max-w-[670px]">
        <div className="mb-3 flex items-center gap-2.5"><Avatar className="size-6 rounded-md"><AvatarImage src="/assets/mark.svg" /><AvatarFallback className="rounded-md text-[10px]">即</AvatarFallback></Avatar><span className="text-xs">即刻</span><Badge variant="outline" className="rounded px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">{run.modelName || getModel(run.model)?.name || 'Seedance'}</Badge></div>
        {success ? <>
          <Card className="overflow-hidden rounded-xl shadow-none"><video controls playsInline preload="metadata" src={source} onError={() => setVideoError(true)} className="result-video block max-h-[min(42vh,420px)] w-full bg-black/80 object-contain" aria-label="生成的视频" />{videoError ? <p className="px-4 py-3 text-xs leading-6 text-amber-200/70">浏览器暂时无法播放该视频（{outputFormat === 'mov' ? 'MOV 采用 H.264 yuv444p + PCM 编码' : '1080p / 4K 采用 10bit H.265 编码'}），请下载后使用 IINA、VLC、MPV 或 QuickTime Player 播放。</p> : null}<CardFooter className="flex justify-between gap-3 px-4 py-3"><div><p className="flex items-center gap-1.5 text-xs"><Check className="size-3.5 text-primary" />你的画面，已经发生</p><p className="mt-1 text-[10px] text-muted-foreground">{(result.resolution || p.resolution) === '4k' ? '4K' : (result.resolution || p.resolution)} · {ratioLabel(result.ratio || p.ratio)} · {durationLabel(result.duration ?? p.duration)}{outputFormat === 'mov' ? ' · MOV' : ''}</p></div><span className="flex shrink-0 items-center gap-1 text-[9px] text-muted-foreground">{result.localUrl ? <Check className="size-3" /> : <Clock3 className="size-3" />}{result.localUrl ? '已保存到本机' : result.cacheStatus === 'failed' ? '尚未保存到本机' : '正在保存到本机'}</span></CardFooter>{lastFrameSource ? <><Separator /><div className="flex items-center justify-between gap-3 px-4 py-2.5"><div className="flex min-w-0 items-center gap-3"><a href={lastFrameSource} target="_blank" rel="noreferrer" className="shrink-0 overflow-hidden rounded border border-border"><img src={lastFrameSource} alt="视频尾帧图像" className="h-11 w-[72px] object-cover" loading="lazy" /></a><div className="min-w-0"><p className="text-[11px] font-medium text-foreground">尾帧图像</p><p className="truncate text-[10px] text-muted-foreground">可作为下一段视频的首帧无缝续接</p></div></div><div className="flex shrink-0 items-center gap-1.5">{onUseLastFrame ? <Button variant="outline" size="sm" disabled={Boolean(referencing)} className="h-7 px-2 text-[10px]" onClick={async () => { setReferencing('last_frame'); try { await onUseLastFrame(run); } finally { setReferencing(null); } }}>{referencing === 'last_frame' ? <LoaderCircle className="animate-spin" /> : <Film />}尾帧作首帧</Button> : null}<Button asChild variant="ghost" size="sm" className="h-7 px-2 text-[10px] text-muted-foreground"><a href={result.lastFrameLocalUrl ? `${result.lastFrameLocalUrl}?download=1` : result.lastFrameRemoteUrl} download={result.lastFrameLocalUrl ? true : undefined} target={result.lastFrameLocalUrl ? undefined : '_blank'} rel="noreferrer"><Download />下载尾帧</a></Button></div></div></> : null}{result.cacheStatus === 'failed' ? <p className="px-4 pb-4 text-[11px] leading-5 text-amber-200/70">本地保存暂未完成：{result.cacheError}<br />可下载原视频，或点击“重新保存”。</p> : null}</Card>
          <div className="mt-3 flex flex-wrap gap-2"><Button asChild size="sm" className="h-8 text-[11px] shadow-none"><a href={result.localUrl ? `${result.localUrl}?download=1` : result.remoteUrl} download={result.localUrl ? true : undefined} target={result.localUrl ? undefined : '_blank'} rel="noreferrer"><Download />下载视频</a></Button>{onOpenEditor && (result.localUrl || result.remoteUrl) ? <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onOpenEditor(run.id)}><Scissors className="text-primary" />剪辑与配音</Button> : null}<Button variant="outline" size="sm" disabled={Boolean(referencing) || (!result.localUrl && !result.remoteUrl)} className="h-8 text-[11px]" onClick={async () => { setReferencing('video'); try { await onReference(run); } finally { setReferencing(null); } }}>{referencing === 'video' ? <LoaderCircle className="animate-spin" /> : <Video />}{referencing === 'video' ? '准备参考视频…' : '作为参考视频'}</Button><Button variant="outline" size="sm" disabled={Boolean(referencing) || (!result.localUrl && !result.remoteUrl)} className="h-8 text-[11px]" onClick={async () => { setReferencing('dubbing'); try { await onReference(run, { forDubbing: true }); } finally { setReferencing(null); } }}>{referencing === 'dubbing' ? <LoaderCircle className="animate-spin" /> : <Languages />}{referencing === 'dubbing' ? '载入翻配中…' : '视频翻配'}</Button><Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onReuse(run)}><RotateCcw />再次创作</Button><Button variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={copy}><Copy />复制提示词</Button>{result.cacheStatus === 'failed' ? <Button variant="outline" size="sm" onClick={() => taskAction('cache')} className="h-8 text-[11px]"><Download />重新保存</Button> : null}</div>
        </> : <>
          <Card className={cn('rounded-xl shadow-none', !running && !cancelled && 'border-amber-200/15 bg-amber-100/[.025]')}><CardContent className="px-5 py-6"><p className="flex items-center gap-2.5 text-sm font-medium">{running ? <LoaderCircle className="size-[18px] animate-spin text-primary" /> : cancelled ? <Ban className="size-[18px] text-muted-foreground" /> : <AlertTriangle className="size-[18px] text-amber-200/70" />}{statusTitle}</p><p className="mt-3 break-words text-xs leading-6 text-muted-foreground">{running ? statusDescription : cancelled ? (run.cancelMessage || '该视频生成任务已取消。') : run.error?.message || '请检查生成参数后重试。'}</p>{running ? <div className="mt-6 flex items-center text-[10px] text-muted-foreground/60">{['提交创意', '等待生成', '画面生成', '完成'].map((step, index) => <div key={step} className="flex items-center"><span className={cn('flex items-center gap-1.5 whitespace-nowrap', index <= (run.status === 'running' ? 2 : run.status === 'queued' ? 1 : 0) && 'text-primary')}><span className="size-1 rounded-full bg-current" />{step}</span>{index < 3 ? <Separator className="mx-2 w-5 sm:mx-3 sm:w-8" /> : null}</div>)}</div> : null}{run.pollError ? <p className="mt-4 break-words text-[11px] leading-5 text-amber-200/70">状态查询暂时中断，正在自动重试：{run.pollError}</p> : null}{!cancelled && run.error?.code ? <Badge variant="outline" className="mt-3 max-w-full break-all rounded text-[10px] font-normal text-muted-foreground">{run.error.code}</Badge> : null}{run.status === 'unknown' ? <p className="mt-3 text-xs leading-6 text-muted-foreground">请求可能已到达方舟。请先在控制台确认；找到任务 ID 后，可恢复追踪，避免重复生成。</p> : null}</CardContent>{running ? <><Separator /><CardFooter className="flex justify-between gap-3 px-4 py-3 text-[9px] text-muted-foreground"><span className="truncate" title={run.taskId}>{run.taskId || '正在获取任务 ID'}</span><Elapsed start={run.createdAt} /></CardFooter></> : cancelled && run.taskId ? <><Separator /><CardFooter className="flex justify-between gap-3 px-4 py-2.5 text-[9px] text-muted-foreground"><span className="truncate" title={run.taskId}>任务 ID：{run.taskId}</span><span className="shrink-0">{run.cancelMode === 'local' ? '云端未取消' : '云端已取消'}</span></CardFooter></> : null}</Card>
          <div className="mt-3 flex flex-wrap items-center gap-2">{running ? <><Button variant="outline" size="sm" disabled={cancelling} onClick={() => void cancel()} className="h-8 text-[11px] hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive">{cancelling ? <LoaderCircle className="animate-spin" /> : <Square className="!size-3 fill-current" />}{cancelling ? '正在中断…' : '中断生成'}</Button><span className="text-[11px] text-muted-foreground/75">{cancelHint}</span></> : <><Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onReuse(run)}><RotateCcw />复用提示词</Button>{canResumeLocal ? <Button variant="outline" size="sm" disabled={resuming} className="h-8 text-[11px]" onClick={() => void resume()}>{resuming ? <LoaderCircle className="animate-spin" /> : <Play className="!size-3" />}{resuming ? '正在恢复…' : '继续追踪'}</Button> : null}<Button variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={copy}><Copy />复制提示词</Button></>}{run.pollError ? <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => taskAction('refresh')}><RotateCcw />立即刷新</Button> : null}{canRecoverManual ? <><Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onRecover(run)}><Link2 />用任务 ID 恢复追踪</Button><Button asChild variant="ghost" size="sm" className="h-8 text-[11px]"><a href="https://ark.volcengine.com/region:cn-beijing/experience/gen_video?model=doubao-seedance" target="_blank" rel="noreferrer">方舟控制台<ExternalLink /></a></Button></> : null}</div>
        </>}
      </div>
    </article>
  );
}
