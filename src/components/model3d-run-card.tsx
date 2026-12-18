import { Suspense, lazy, useState } from 'react';
import { AlertTriangle, Ban, Box, Check, Clock3, Copy, Download, Expand, ExternalLink, FileArchive, FolderOpen, Link2, LoaderCircle, Play, RotateCcw, Square } from 'lucide-react';
import { toast } from 'sonner';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Elapsed } from '@/components/run-card';
import { PromptBubble } from '@/components/prompt-bubble';
import { activeStatuses, api, errorMessage, formatFaceCount, formatFileSize, hitem3dViewLabels, model3dMaterialLabel, model3dSubdivisionLabel } from '@/lib/studio';
import { cn } from '@/lib/utils';
import type { Model3dRun } from '@/types';
import { getModel } from '../../public/models.js';

const Model3dViewer = lazy(() => import('@/components/model3d-viewer'));
const PREVIEWABLE_FORMATS = new Set(['glb', 'gltf', 'obj', 'stl', 'fbx']);

type Props = {
  run: Model3dRun;
  onReuse: (run: Model3dRun) => void;
  onRecover: (run: Model3dRun) => void;
  onSnapshot: (file: File) => Promise<void>;
};

export function Model3dRunCard({ run, onReuse, onRecover, onSnapshot }: Props) {
  const p = run.parameters;
  const spec = getModel(run.modelProfile || run.model);
  const provider = spec?.kind === '3d' ? spec.provider : 'seed3d';
  const [cancelling, setCancelling] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [expanded, setExpanded] = useState(false);

  async function copy() {
    if (!run.prompt) return;
    try { await navigator.clipboard.writeText(run.prompt); toast.success('提示词已复制'); }
    catch { toast.error('无法访问剪贴板，请选中文字复制。'); }
  }
  async function taskAction(action: 'cache' | 'refresh') {
    try { await api(`/api/tasks/${run.id}/${action}`, { method: 'POST' }); toast.success(action === 'cache' ? '正在重新保存 3D 文件' : '已刷新任务状态'); }
    catch (error) { toast.error(errorMessage(error)); }
  }
  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    try {
      const updated = await api<Model3dRun>(`/api/tasks/${run.id}/cancel`, { method: 'POST' });
      if (updated.status === 'succeeded') toast.success('3D 模型已完成生成，已为你保留结果');
      else if (updated.status === 'failed' || updated.status === 'expired') toast.info('云端任务已结束，状态已更新');
      else if (updated.cancelMode === 'remote') toast.success('已取消方舟云端排队中的 3D 生成任务');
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
      await api<Model3dRun>(`/api/tasks/${run.id}/recover`, { method: 'POST', body: { taskId: run.taskId } });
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

  const previewFormat = (result?.previewFormat || result?.fileformat || p.fileformat || 'glb').toLowerCase();
  const canPreview3d = Boolean(result?.previewUrl && PREVIEWABLE_FORMATS.has(previewFormat));
  const downloadHref = result?.localUrl ? `${result.localUrl}?download=1` : result?.remoteUrl;
  const displayFormat = (result?.fileformat || p.fileformat || 'glb').toUpperCase();
  const viewLabels = provider === 'hitem3d' ? hitem3dViewLabels(p.multi_images_bit, run.assets.length) : [];

  const paramBadges: string[] = [
    run.assets.length ? (run.prompt ? '图+文生 3D' : '图生 3D') : '文生 3D',
    displayFormat,
  ];
  if (provider === 'seed3d') {
    paramBadges.push(model3dSubdivisionLabel(p.subdivisionlevel, 'seed3d'));
  } else if (provider === 'hyper3d') {
    paramBadges.push(model3dMaterialLabel(p.material));
    paramBadges.push(p.mesh_mode === 'Raw' ? '三角面' : '四边面');
    paramBadges.push(p.quality_override ? formatFaceCount(p.quality_override) : model3dSubdivisionLabel(p.subdivisionlevel, 'hyper3d', p.mesh_mode));
    if (p.addons === 'HighPack') paramBadges.push('4K 贴图');
    if (p.hd_texture) paramBadges.push('HD 纹理');
    if (p.TAPose) paramBadges.push('T/A-Pose');
    if (p.seed !== null && p.seed !== undefined) paramBadges.push(`Seed ${p.seed}`);
  } else if (provider === 'hitem3d') {
    paramBadges.push(p.resolution === '1536pro' ? '1536 Pro' : '1536');
    paramBadges.push(p.request_type === 1 ? '纯几何白模' : '几何+纹理');
    paramBadges.push(formatFaceCount(p.face));
    if (p.multi_images_bit) paramBadges.push(`多视角 ${p.multi_images_bit}`);
  }

  const cancelledTitle = run.cancelMode === 'local' ? '已停止本地等待' : run.cancelMode === 'before_submit' || run.cancelMode === 'local_submit' ? '已手动中断' : '任务已取消';
  const statusTitle = cancelled
    ? cancelledTitle
    : ({ submitting: '正在把参考素材交给 3D 引擎', queued: '3D 建模任务已就位，正在排队', running: '三维几何与 PBR 材质正在雕琢成形', failed: '这次 3D 生成没有完成', expired: '任务已超时', unknown: '提交结果需要确认' }[run.status] || '正在获取任务状态');
  const statusDescription = {
    submitting: '正在提交参考图片与建模参数，任务创建后会自动轮询进度。',
    queued: '任务已创建并进入队列。3D 资产生成通常需要数分钟，你可以先继续其他创作。',
    running: '正在重建三维网格与贴图材质（通常耗时 2–15 分钟）。完成后将自动下载并解压到本机，支持直接交互式旋转预览。',
  }[run.status];
  const cancelHint = run.status === 'queued'
    ? '排队中，中断将取消方舟云端任务'
    : run.status === 'running'
      ? '已进入建模，方舟不支持取消云端推理，仅停止本地等待'
      : '提交中，将中止本地请求';

  const resultSummary = [
    displayFormat,
    result?.archive ? 'ZIP 资产包' : '独立模型',
    result?.fileSize ? formatFileSize(result.fileSize) : '',
    result?.usage?.total_tokens ? `${result.usage.total_tokens.toLocaleString()} tokens` : '',
  ].filter(Boolean).join(' · ');

  return (
    <article data-run-id={run.id} data-kind="3d" className="space-y-6">
      <div className="ml-auto flex max-w-[92%] flex-col items-end sm:max-w-[84%]">
        <p className="mb-2 text-[10px] text-muted-foreground">你 <span className="mx-1.5 opacity-50">·</span>{new Date(run.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</p>
        {run.assets.length ? (
          <div className="mb-2 flex flex-wrap justify-end gap-2">
            {run.assets.map((asset, index) => {
              const label = provider === 'hitem3d' && viewLabels[index] ? viewLabels[index] : `参考图 ${index + 1}`;
              return (
                <a key={`${asset.id}-${index}`} href={asset.url} target="_blank" rel="noreferrer" aria-label={`查看${label}`} className="relative block">
                  <img src={asset.url} alt={`${label}：${asset.name}`} className="checkerboard size-[72px] rounded-lg border border-border object-cover" loading="lazy" />
                  {run.assets.length > 1 ? (
                    <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/75 px-1 py-0.5 text-[8px] text-white/90">{label}</span>
                  ) : null}
                </a>
              );
            })}
          </div>
        ) : null}
        <PromptBubble text={run.prompt} placeholder={`根据 ${run.assets.length} 张参考图生成 ${displayFormat} 3D 资产。`} />
        <div className="mt-2 flex flex-wrap justify-end gap-1.5">
          {paramBadges.map((label, i) => (
            <Badge key={i} variant="secondary" className="rounded border border-border/50 px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">{label}</Badge>
          ))}
        </div>
      </div>

      <div className="max-w-[670px]">
        <div className="mb-3 flex items-center gap-2.5">
          <Avatar className="size-6 rounded-md"><AvatarImage src="/assets/mark.svg" /><AvatarFallback className="rounded-md text-[10px]">即</AvatarFallback></Avatar>
          <span className="text-xs">即刻</span>
          <Badge variant="outline" className="rounded px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">{run.modelName || spec?.name || 'Seed3D'}</Badge>
        </div>

        {success ? <>
          <Card className="overflow-hidden rounded-xl shadow-none">
            {canPreview3d && result.previewUrl ? (
              <Suspense fallback={
                <div className="flex h-[340px] flex-col items-center justify-center gap-2.5 bg-background/80 text-xs text-muted-foreground sm:h-[380px]">
                  <LoaderCircle className="size-5 animate-spin text-primary" />
                  <span>正在加载 3D 交互预览引擎…</span>
                </div>
              }>
                <Model3dViewer
                  url={result.previewUrl}
                  format={previewFormat}
                  files={result.files}
                  onSnapshot={onSnapshot}
                  onExpand={() => setExpanded(true)}
                />
              </Suspense>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 bg-gradient-to-b from-secondary/50 to-background/80 px-6 py-10 text-center">
                <span className="flex size-12 items-center justify-center rounded-2xl border border-primary/25 bg-primary/10 text-primary">
                  {result.cacheStatus === 'saving' || result.cacheStatus === 'pending' ? <LoaderCircle className="size-6 animate-spin" /> : <Box className="size-6" />}
                </span>
                <div className="space-y-1">
                  <p className="text-sm font-medium">
                    {result.cacheStatus === 'saving' || result.cacheStatus === 'pending'
                      ? '正在下载并解压 3D 资产包…'
                      : `${displayFormat} 3D 资产已生成`}
                  </p>
                  <p className="max-w-md text-[11px] leading-5 text-muted-foreground">
                    {result.cacheStatus === 'saving' || result.cacheStatus === 'pending'
                      ? '产物保存到本机后，GLB / OBJ / STL / FBX 格式将自动开启交互式 3D 预览。'
                      : ['usd', 'usdz'].includes(previewFormat)
                        ? `${previewFormat.toUpperCase()} 格式暂不支持浏览器 WebGL 直接渲染，可下载后使用 macOS 快速查看、Blender、Unreal 或 Omniverse 打开。`
                        : '点击下方按钮下载 3D 资产包查看模型与材质贴图。'}
                  </p>
                </div>
              </div>
            )}

            <CardFooter className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-3">
              <div>
                <p className="flex items-center gap-1.5 text-xs"><Check className="size-3.5 text-primary" />你的 3D 资产，已经成形</p>
                <p className="mt-1 text-[10px] text-muted-foreground">{resultSummary}</p>
              </div>
              <span className="flex shrink-0 items-center gap-1 text-[9px] text-muted-foreground">
                {result.localUrl ? <Check className="size-3" /> : <Clock3 className="size-3" />}
                {result.localUrl ? '已保存到本机' : result.cacheStatus === 'failed' ? '尚未保存到本机' : '正在保存到本机'}
              </span>
            </CardFooter>

            {result.cacheError ? (
              <p className="px-4 pb-4 text-[11px] leading-5 text-amber-200/75">
                {result.cacheStatus === 'failed' ? `本地保存暂未完成：${result.cacheError}（方舟临时链接 24 小时有效，建议尽快下载或点击“重新保存”）` : result.cacheError}
              </p>
            ) : null}
          </Card>

          <div className="mt-3 flex flex-wrap gap-2">
            {downloadHref ? (
              <Button asChild size="sm" className="h-8 text-[11px] shadow-none">
                <a href={downloadHref} download={Boolean(result.localUrl)} target={result.localUrl ? undefined : '_blank'} rel="noreferrer">
                  {result.archive ? <FileArchive /> : <Download />}
                  {result.archive ? '下载 3D 压缩包 (.zip)' : `下载 ${displayFormat} 文件`}
                </a>
              </Button>
            ) : null}

            {canPreview3d && result.previewUrl && result.archive ? (
              <Button asChild variant="outline" size="sm" className="h-8 text-[11px]">
                <a href={`${result.previewUrl}?download=1`} download>
                  <Download />单独下载 {previewFormat.toUpperCase()}
                </a>
              </Button>
            ) : null}

            {canPreview3d ? (
              <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => setExpanded(true)}>
                <Expand />放大检视
              </Button>
            ) : null}

            {result.files && result.files.length > 1 ? (
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" className="h-8 text-[11px]">
                    <FolderOpen />包含 {result.files.length} 个文件
                  </Button>
                </PopoverTrigger>
                <PopoverContent side="top" align="start" className="w-80 rounded-lg p-3">
                  <p className="mb-2 text-xs font-medium">资产包内文件（点击单独下载）</p>
                  <div className="max-h-52 space-y-1 overflow-y-auto">
                    {result.files.map(file => (
                      <a
                        key={file.path}
                        href={`${file.url}?download=1`}
                        download
                        className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
                      >
                        <span className="truncate font-mono" title={file.path}>{file.path}</span>
                        <span className="shrink-0 tabular-nums text-[10px] opacity-75">{formatFileSize(file.size)}</span>
                      </a>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            ) : null}

            <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onReuse(run)}><RotateCcw />再次创作</Button>
            {run.prompt ? <Button variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={copy}><Copy />复制提示词</Button> : null}
            {result.cacheStatus === 'failed' ? <Button variant="outline" size="sm" onClick={() => taskAction('cache')} className="h-8 text-[11px]"><Download />重新保存</Button> : null}
          </div>

          {canPreview3d && result.previewUrl ? (
            <Dialog open={expanded} onOpenChange={setExpanded}>
              <DialogContent className="max-h-[92dvh] max-w-5xl overflow-hidden rounded-xl border-border bg-card p-4 sm:p-5">
                <DialogHeader className="pr-7 text-left">
                  <DialogTitle className="flex items-center gap-2 text-sm font-medium">
                    <Box className="size-4 text-primary" />
                    3D 资产交互检视
                  </DialogTitle>
                  <DialogDescription className="text-[11px]">{run.modelName || spec?.name} · {resultSummary}</DialogDescription>
                </DialogHeader>
                <div className="overflow-hidden rounded-lg border border-border/70">
                  <Suspense fallback={
                    <div className="flex h-[70dvh] items-center justify-center text-xs text-muted-foreground">
                      <LoaderCircle className="mr-2 size-4 animate-spin text-primary" />正在加载 3D 视口…
                    </div>
                  }>
                    <Model3dViewer
                      url={result.previewUrl}
                      format={previewFormat}
                      files={result.files}
                      heightClass="h-[70dvh]"
                      onSnapshot={onSnapshot}
                    />
                  </Suspense>
                </div>
              </DialogContent>
            </Dialog>
          ) : null}
        </> : <>
          <Card className={cn('rounded-xl shadow-none', !running && !cancelled && 'border-amber-200/15 bg-amber-100/[.025]')}>
            <CardContent className="px-5 py-6">
              <p className="flex items-center gap-2.5 text-sm font-medium">
                {running ? <LoaderCircle className="size-[18px] animate-spin text-primary" /> : cancelled ? <Ban className="size-[18px] text-muted-foreground" /> : <AlertTriangle className="size-[18px] text-amber-200/70" />}
                {statusTitle}
              </p>
              <p className="mt-3 break-words text-xs leading-6 text-muted-foreground">
                {running ? statusDescription : cancelled ? (run.cancelMessage || '该 3D 生成任务已取消。') : run.error?.message || '请检查生成参数与参考图后重试。'}
              </p>
              {running ? (
                <div className="mt-6 flex items-center text-[10px] text-muted-foreground/60">
                  {['提交任务', '排队等待', '3D 建模', '完成'].map((step, index) => (
                    <div key={step} className="flex items-center">
                      <span className={cn('flex items-center gap-1.5 whitespace-nowrap', index <= (run.status === 'running' ? 2 : run.status === 'queued' ? 1 : 0) && 'text-primary')}>
                        <span className="size-1 rounded-full bg-current" />{step}
                      </span>
                      {index < 3 ? <Separator className="mx-2 w-5 sm:mx-3 sm:w-8" /> : null}
                    </div>
                  ))}
                </div>
              ) : null}
              {run.pollError ? <p className="mt-4 break-words text-[11px] leading-5 text-amber-200/70">状态查询暂时中断，正在自动重试：{run.pollError}</p> : null}
              {!cancelled && run.error?.code ? <Badge variant="outline" className="mt-3 max-w-full break-all rounded text-[10px] font-normal text-muted-foreground">{run.error.code}</Badge> : null}
              {run.status === 'unknown' ? <p className="mt-3 text-xs leading-6 text-muted-foreground">请求可能已到达方舟。请先在控制台确认；找到任务 ID 后，可恢复追踪，避免重复生成。</p> : null}
            </CardContent>
            {running ? (
              <><Separator /><CardFooter className="flex justify-between gap-3 px-4 py-3 text-[9px] text-muted-foreground"><span className="truncate" title={run.taskId}>{run.taskId || '正在获取任务 ID'}</span><Elapsed start={run.createdAt} /></CardFooter></>
            ) : cancelled && run.taskId ? (
              <><Separator /><CardFooter className="flex justify-between gap-3 px-4 py-2.5 text-[9px] text-muted-foreground"><span className="truncate" title={run.taskId}>任务 ID：{run.taskId}</span><span className="shrink-0">{run.cancelMode === 'local' ? '云端未取消' : '云端已取消'}</span></CardFooter></>
            ) : null}
          </Card>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {running ? <>
              <Button variant="outline" size="sm" disabled={cancelling} onClick={() => void cancel()} className="h-8 text-[11px] hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive">
                {cancelling ? <LoaderCircle className="animate-spin" /> : <Square className="!size-3 fill-current" />}
                {cancelling ? '正在中断…' : '中断生成'}
              </Button>
              <span className="text-[11px] text-muted-foreground/75">{cancelHint}</span>
            </> : <>
              <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onReuse(run)}><RotateCcw />复用配置</Button>
              {canResumeLocal ? (
                <Button variant="outline" size="sm" disabled={resuming} className="h-8 text-[11px]" onClick={() => void resume()}>
                  {resuming ? <LoaderCircle className="animate-spin" /> : <Play className="!size-3" />}
                  {resuming ? '正在恢复…' : '继续追踪'}
                </Button>
              ) : null}
              {run.prompt ? <Button variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={copy}><Copy />复制提示词</Button> : null}
            </>}
            {run.pollError ? <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => taskAction('refresh')}><RotateCcw />立即刷新</Button> : null}
            {canRecoverManual ? <>
              <Button variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onRecover(run)}><Link2 />用任务 ID 恢复追踪</Button>
              <Button asChild variant="ghost" size="sm" className="h-8 text-[11px]">
                <a href="https://console.volcengine.com/ark/region:cn-beijing/docs/3d-generation" target="_blank" rel="noreferrer">3D 生成文档<ExternalLink /></a>
              </Button>
            </> : null}
          </div>
        </>}
      </div>
    </article>
  );
}
