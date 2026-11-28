import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Clock3, Film, History, Image as ImageIcon, ImagePlus, Link2, LoaderCircle, RectangleHorizontal, Settings2, Sparkles, Video, Volume2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { StudioSelect } from '@/components/studio-select';
import { HistoryImagePicker } from '@/components/history-image-picker';
import { extractClipboardImages, shouldIgnoreGlobalPaste } from '@/lib/clipboard';
import { collectHistoryImages } from '@/lib/history-images';
import { assetLimit, formatVideoDuration, isVideoAsset, normalizeDraft, videoAssetLimit } from '@/lib/studio';
import { cn } from '@/lib/utils';
import type { Studio } from '@/hooks/use-studio';
import type { ImageParameters, OmniTaskType, Parameters } from '@/types';

const pasteShortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? '⌘V' : 'Ctrl+V';

const optionClass = 'text-[10px] sm:text-[11px]';
function VideoOptions({ studio }: { studio: Studio }) {
  const { model, draft } = studio;
  if (model.kind === 'image') return null;
  const p = draft.parameters, frames = p.mode === 'frames';
  const hasVideos = draft.assets.some(isVideoAsset);
  const showOmniTask = Boolean(model.omniType && !frames && hasVideos);
  const ratioLocked = (frames && model.forceAdaptiveFrames) || p.omniTaskType === 'edit' || p.omniTaskType === 'extend';
  const durationLocked = p.omniTaskType === 'edit';
  const durations = Array.from({ length: model.maxDuration - model.minDuration + 1 }, (_, i) => ({ value: String(i + model.minDuration), label: `${i + model.minDuration} 秒` }));
  if (model.autoDuration) durations.push({ value: '-1', label: '自动时长' });
  const update = (next: Partial<Parameters>) => studio.updateDraft(previous => normalizeDraft({ ...previous, parameters: { ...previous.parameters, ...next } }, studio.snapshot.config.models));
  return <>
    <StudioSelect compact id="mode" label="生成模式" value={p.mode} onChange={value => studio.changeMode(value as Parameters['mode'])} options={[{ value: 'reference', label: model.maxVideoReferences ? '多模态参考' : model.maxReferences ? '多图参考' : '文生视频' }, { value: 'frames', label: model.frameImages === 1 ? '首帧' : '首尾帧' }]} className={optionClass} />
    {showOmniTask ? <StudioSelect compact id="omni-task-type" label="参考视频任务类型" value={p.omniTaskType || 'reference'} onChange={value => update({ omniTaskType: value as OmniTaskType })} options={[{ value: 'reference', label: '参考生视频' }, { value: 'edit', label: '视频编辑' }, { value: 'extend', label: '视频延长' }, { value: 'auto', label: '自动识别' }]} className={optionClass} /> : null}
    <Separator orientation="vertical" className="mx-1 hidden h-3 sm:block" />
    <StudioSelect compact id="ratio" label="画面比例" value={p.ratio} onChange={ratio => update({ ratio })} disabled={ratioLocked} icon={RectangleHorizontal} options={['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive'].map(value => ({ value, label: value === 'adaptive' ? '自动比例' : value, disabled: value === 'adaptive' && !model.autoDuration && !frames }))} className={`${optionClass} [&>svg:first-child]:hidden min-[420px]:[&>svg:first-child]:block`} />
    <StudioSelect compact id="resolution" label="视频分辨率" value={p.resolution} onChange={resolution => update({ resolution })} options={model.resolutions.map(value => ({ value, label: value === '4k' ? '4K' : value }))} className={optionClass} />
    <StudioSelect compact id="duration" label="视频时长" value={String(p.duration)} onChange={value => update({ duration: Number(value) })} disabled={durationLocked} icon={Clock3} options={durations} className={`${optionClass} [&>svg:first-child]:hidden lg:[&>svg:first-child]:block`} />
  </>;
}
function ImageOptions({ studio }: { studio: Studio }) {
  const p = studio.draft.imageParameters;
  const update = (next: Partial<ImageParameters>) => studio.updateDraft(previous => ({ ...previous, imageParameters: { ...previous.imageParameters, ...next } }));
  return <>
    <StudioSelect compact id="image-ratio" label="图片比例" value={p.ratio} onChange={ratio => update({ ratio })} options={['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'].map(value => ({ value, label: value === 'auto' ? '自动比例' : value }))} className={optionClass} />
    <StudioSelect compact id="image-resolution" label="图片分辨率" value={p.resolution} onChange={resolution => update({ resolution })} options={studio.model.resolutions.map(value => ({ value, label: value }))} className={optionClass} />
    <StudioSelect compact id="image-format" label="图片格式" value={p.output_format} onChange={value => update({ output_format: value as ImageParameters['output_format'], ...(value === 'jpeg' && p.background === 'transparent' ? { background: 'opaque' } : {}) })} options={[{ value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPEG' }]} className={optionClass} />
    <StudioSelect compact id="image-background" label="图片背景" value={p.background} onChange={value => update({ background: value as ImageParameters['background'], ...(value === 'transparent' ? { output_format: 'png' } : {}) })} options={[{ value: 'auto', label: '自动背景' }, { value: 'opaque', label: '实色背景' }, { value: 'transparent', label: '透明背景' }]} className={optionClass} />
  </>;
}
export function Composer({ studio }: { studio: Studio }) {
  const { draft, model, conversation, submitting, uploading, uploadingVideos } = studio;
  const imageMode = model.kind === 'image';
  const p = draft.parameters;
  const frames = !imageMode && p.mode === 'frames';
  const imageCount = draft.assets.filter(asset => !isVideoAsset(asset)).length;
  const videoCount = draft.assets.filter(isVideoAsset).length;
  const limit = assetLimit(model, p.mode);
  const videoLimit = videoAssetLimit(model, p.mode);
  const supportsRefVideo = !imageMode && (model.maxVideoReferences || 0) > 0;
  const storageConfig = studio.snapshot.config.storage;
  const storageConfigured = Boolean(storageConfig ? storageConfig.configured : studio.snapshot.config.tos?.configured);
  const storageShortName = storageConfig?.provider === 'cos' ? 'COS' : storageConfig?.provider === 'oss' ? 'OSS' : 'TOS';
  const storageLabel = storageConfig?.label || '火山引擎 TOS';
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const uploadFilesRef = useRef(studio.uploadFiles);
  uploadFilesRef.current = studio.uploadFiles;
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [historyPickerOpen, setHistoryPickerOpen] = useState(false);
  const compact = Boolean(conversation);
  // 统计当前会话与全局可复用的历史图片数量，用于在按钮旁展示提示角标
  const historyBadgeCount = useMemo(() => {
    const scope = studio.activeId ? 'current' : 'global';
    return collectHistoryImages(studio.snapshot.conversations, scope, studio.activeId).length;
  }, [studio.snapshot.conversations, studio.activeId]);
  useEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(textarea.current.scrollHeight, compact ? 140 : 200)}px`;
  }, [draft.prompt, compact]);
  useEffect(() => {
    // 即使焦点不在输入框内，只要没有打开弹窗且不在其他输入框中，直接按 ⌘V / Ctrl+V 也能把截图粘贴进来。
    const handleWindowPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const hasOpenDialog = Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]'));
      if (shouldIgnoreGlobalPaste(event.target, hasOpenDialog)) return;
      const files = extractClipboardImages(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      uploadFilesRef.current(files, { source: 'paste' });
      textarea.current?.focus();
    };
    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, []);
  async function copyVideoUrl(url?: string, source?: string) {
    if (!url) return;
    const label = source === 'cos' ? 'COS' : source === 'oss' ? 'OSS' : source === 'ark' ? '方舟' : 'TOS';
    try {
      await navigator.clipboard.writeText(url);
      toast.success(`已复制参考视频的 ${label} 访问链接`);
    } catch {
      toast.error('无法访问剪贴板，请手动复制。');
    }
  }
  function triggerVideoPicker() {
    if (!storageConfigured) {
      studio.setSettingsOpen(true);
      toast.info('请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），才能上传参考视频。');
      return;
    }
    videoInput.current?.click();
  }
  const hint = imageMode
    ? draft.assets.length ? '描述要修改的内容，用“图片1”引用参考图' : '单张输出 · 最多 10 张参考图 · 支持透明 PNG'
    : frames
      ? `${model.frameImages === 1 ? '添加一张首帧图片' : '图片 1 为首帧，图片 2 为尾帧'}${model.forceAdaptiveFrames ? ' · 自动比例' : ''}`
      : videoCount > 0
        ? imageCount > 0 ? '用“视频1”“图片1”在提示词中引用素材 · 参考视频通过对象存储链接提交' : '用“视频1”在提示词中引用参考视频 · 点击卡片链接图标可复制访问地址'
        : imageCount > 0
          ? '用“图片1”“图片2”在提示词中引用素材'
          : `${model.minDuration}–${model.maxDuration} 秒 · ${model.resolutions.join(' / ')}`;
  let imageSeq = 0;
  let videoSeq = 0;
  return <section className="mx-auto w-full max-w-[850px] shrink-0" aria-label={imageMode ? '创建图片' : '创建视频'}>
    <form id="generation-form" onSubmit={event => { event.preventDefault(); void studio.generate(); }}
      onDragEnter={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); dragDepth.current++; setDragging(true); } }}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
      onDragLeave={() => { dragDepth.current--; if (dragDepth.current <= 0) setDragging(false); }}
      onDrop={event => { event.preventDefault(); dragDepth.current = 0; setDragging(false); studio.uploadFiles(event.dataTransfer.files, { source: 'drop' }); }}>
      <Card className={cn('relative overflow-visible rounded-xl border-border bg-card shadow-sm transition-colors focus-within:border-primary/45', dragging && 'border-primary')}>
        <CardHeader className={cn('flex flex-row flex-wrap items-center gap-2.5 space-y-0 px-4 pb-2 pt-4 sm:px-5', compact && 'pt-3')}>
          <StudioSelect compact id="creation-type" label="创作类型" value={imageMode ? 'image' : 'video'} onChange={value => studio.changeKind(value as 'image' | 'video')} options={[{ value: 'image', label: '图片生成' }, { value: 'video', label: '视频生成' }]} icon={imageMode ? ImageIcon : Film} className="h-8 shrink-0 px-0 text-[11px] font-medium sm:px-0" />
          <StudioSelect id="model-select" label="选择生成模型" groupLabel={imageMode ? '图片模型' : '视频模型'} value={draft.model} onChange={studio.changeModel} options={studio.snapshot.config.models.filter(m => m.kind === model.kind).map(m => ({ value: m.id, label: m.name + (m.tag === 'LEGACY' ? ' · 即将下线' : '') }))} icon={Sparkles} className="h-8 w-auto min-w-0 max-w-[min(280px,54vw)] gap-2 border-border/70 bg-secondary/60 px-2.5 text-[11px] shadow-none" />
          <div className="inline-flex items-center">
            <Tooltip><TooltipTrigger asChild><Button type="button" variant="outline" size="sm" id="add-images" className="h-7 gap-1.5 rounded-r-none border-r-0 border-border bg-secondary/40 px-2 text-[10px] shadow-none [&_svg]:size-3.5" onClick={() => fileInput.current?.click()}><ImagePlus />添加参考图{imageCount ? <span className="ml-0.5 text-primary">{imageCount}/{limit}</span> : null}</Button></TooltipTrigger>
              <TooltipContent className="max-w-64 text-xs">从本机上传 JPG、PNG、WEBP、GIF，单张小于 30MB，支持拖拽或 {pasteShortcut} 粘贴截图。{imageMode ? '宽高大于 14px、总像素不超过 3600 万、宽高比 1:16–16:1。' : '宽高分别为 300–6000px，宽高比 0.4–2.5。'}</TooltipContent></Tooltip>
            <Tooltip><TooltipTrigger asChild><Button type="button" variant="outline" size="sm" id="pick-history-images" aria-label="从历史会话复用参考图片" className="h-7 gap-1 rounded-l-none border-border bg-secondary/40 px-2 text-[10px] text-muted-foreground shadow-none hover:text-foreground [&_svg]:size-3" onClick={() => setHistoryPickerOpen(true)}><History />历史图片{historyBadgeCount > 0 ? <span className="tabular-nums text-muted-foreground/80">{historyBadgeCount}</span> : null}</Button></TooltipTrigger>
              <TooltipContent className="max-w-64 text-xs">直接复用历史会话中生成或上传过的图片（默认筛选本会话，可切换全局）。</TooltipContent></Tooltip>
          </div>
          {supportsRefVideo ? <Tooltip><TooltipTrigger asChild><Button type="button" variant="outline" size="sm" id="add-videos" className="h-7 gap-1.5 border-border bg-secondary/40 px-2 text-[10px] shadow-none [&_svg]:size-3.5" onClick={triggerVideoPicker}><Video />添加参考视频{videoCount ? <span className="ml-1 text-primary">{videoCount}/{videoLimit || model.maxVideoReferences}</span> : null}{!storageConfigured ? <span className="ml-0.5 size-1.5 rounded-full bg-amber-300/80" /> : null}</Button></TooltipTrigger>
            <TooltipContent className="max-w-72 text-xs">{storageConfigured ? `支持 MP4 / MOV，单段 ${model.minVideoDuration}–${model.maxVideoDuration} 秒、≤ ${model.maxVideoSizeMB}MB，最多 ${model.maxVideoReferences} 段（总时长 ≤ ${model.maxTotalVideoDuration} 秒）。上传后会先推送至${storageLabel}并返回访问链接。` : '需要先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），点击按钮立即前往配置。'}</TooltipContent></Tooltip> : null}
          <Badge variant="secondary" id="model-tag" className="hidden rounded px-1.5 py-0.5 text-[8px] font-medium tracking-wider text-muted-foreground sm:inline-flex">{model.tag}</Badge>

        </CardHeader>
        <CardContent className="px-0 pb-0">
          {draft.assets.length ? <div className="flex gap-3 overflow-x-auto px-5 pt-3" aria-label="参考素材">{draft.assets.map((asset, i) => {
            const isVideo = isVideoAsset(asset);
            const label = isVideo ? `视频 ${++videoSeq}` : frames ? (++imageSeq === 1 ? '首帧' : '尾帧') : `图片 ${++imageSeq}`;
            return <div key={`${asset.id}-${i}`} className={cn('relative shrink-0', isVideo ? 'w-[104px]' : 'w-[68px]')}>
              {isVideo ? <div className="relative h-16 w-[104px] overflow-hidden rounded-md border border-border bg-black/80">
                <video muted playsInline preload="metadata" src={asset.url} className="h-full w-full object-cover" />
                {asset.duration ? <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/75 px-1 py-0.5 text-[8px] tabular-nums text-white/90">{formatVideoDuration(asset.duration)}</span> : null}
                {asset.remoteUrl ? <Tooltip><TooltipTrigger asChild><Button type="button" variant="secondary" size="icon" className="absolute bottom-1 right-1 size-5 rounded bg-black/75 text-white hover:bg-black [&_svg]:size-3" aria-label={`复制 ${label} 的访问链接`} onClick={() => void copyVideoUrl(asset.remoteUrl, asset.remoteSource)}><Link2 /></Button></TooltipTrigger><TooltipContent className="max-w-72 break-all text-[10px]">{asset.remoteSource === 'ark' ? '点击复制方舟直用链接（约 24 小时有效，过期提交时自动补传对象存储）：' : asset.remoteSource === 'cos' ? '点击复制腾讯云 COS 访问链接：' : asset.remoteSource === 'oss' ? '点击复制阿里云 OSS 访问链接：' : '点击复制火山引擎 TOS 访问链接：'}{asset.remoteUrl}</TooltipContent></Tooltip> : null}
              </div> : <img className="checkerboard h-16 w-[68px] rounded-md border border-border object-cover" src={asset.url} alt={asset.name} />}
              <Button type="button" variant="secondary" size="icon" className="absolute -right-1.5 -top-1.5 size-5 rounded-full border border-border shadow-sm [&_svg]:size-3" aria-label={`移除${label}`} onClick={() => studio.updateDraft(previous => normalizeDraft({ ...previous, assets: previous.assets.filter((_, index) => index !== i) }, studio.snapshot.config.models))}><X /></Button>
              <p className="truncate pb-1 pt-1.5 text-center text-[9px] text-muted-foreground" title={asset.remoteUrl || asset.name}>{label}</p>
            </div>;
          })}</div> : null}
          <Label htmlFor="prompt" className="sr-only">{imageMode ? '图片提示词' : '视频提示词'}</Label>
          <Textarea id="prompt" ref={textarea} value={draft.prompt} onChange={e => studio.updateDraft(previous => ({ ...previous, prompt: e.target.value }))} rows={compact ? 2 : 3} maxLength={10000}
            placeholder={imageMode ? draft.assets.length ? '想怎样改变这张图？描述要修改的内容，以及想保留的细节…' : '描述你想看见的画面。主体、构图、光线与风格，一切由你定义…' : '描述你的视频创意。场景、角色、镜头、声音，一切由你定义…'}
            className={cn('max-h-[200px] min-h-[108px] resize-none rounded-none border-0 bg-transparent px-4 py-5 text-[13px] leading-7 shadow-none placeholder:text-muted-foreground/65 focus-visible:ring-0 sm:px-5', compact && 'min-h-16 max-h-[140px] py-3')}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              if (e.repeat || submitting || uploading > 0 || !studio.online) return;
              void studio.generate();
            }}
            onPaste={e => {
              const files = extractClipboardImages(e.clipboardData);
              if (files.length) {
                e.preventDefault();
                studio.uploadFiles(files, { source: 'paste' });
              }
            }} />
          {draft.prompt.length > 300 ? <p className="px-4 pb-3 text-right text-[10px] tabular-nums text-muted-foreground sm:px-5">{draft.prompt.length} / 10,000</p> : null}
        </CardContent>
        <Separator className="bg-border/70" />
        <CardFooter className="flex flex-wrap items-center justify-between gap-2 p-3 sm:flex-nowrap">
          <div className="flex w-full min-w-0 flex-wrap items-center gap-0.5 sm:w-auto sm:flex-nowrap">
            {imageMode ? <ImageOptions studio={studio} /> : <VideoOptions studio={studio} />}
            <div className="ml-auto flex shrink-0 items-center sm:ml-0">
              {!imageMode ? <Tooltip><TooltipTrigger asChild><div className={cn('flex h-8 shrink-0 items-center gap-1.5 rounded-md px-1.5 sm:px-2', !model.audio && 'opacity-45')}>
                <Checkbox id="audio-toggle" aria-label="生成同步声音" disabled={!model.audio} checked={p.generate_audio} onCheckedChange={checked => studio.updateDraft(previous => ({ ...previous, parameters: { ...previous.parameters, generate_audio: checked === true } }))} className="size-3.5" />
                <Label htmlFor="audio-toggle" className="flex cursor-pointer items-center gap-1 whitespace-nowrap text-[10px] font-normal text-muted-foreground"><Volume2 className="hidden size-3.5 lg:block" />声音</Label>
              </div></TooltipTrigger><TooltipContent>{model.audio ? '生成与画面同步的声音' : '此模型仅生成无声视频'}</TooltipContent></Tooltip> : null}
              <Popover><PopoverTrigger asChild><Button type="button" variant="ghost" size="icon" id="more-options" aria-label="更多生成设置" className="size-8 shrink-0 text-muted-foreground [&_svg]:size-3.5"><Settings2 /></Button></PopoverTrigger>
                <PopoverContent side="top" align="end" className="w-64 rounded-lg p-4"><p className="mb-4 text-xs font-medium">生成选项</p><div className="flex items-center justify-between gap-3">
                  <Label htmlFor="watermark" className="text-xs font-normal">添加水印</Label><Checkbox id="watermark" checked={imageMode ? draft.imageParameters.watermark : p.watermark} onCheckedChange={checked => studio.updateDraft(previous => imageMode ? { ...previous, imageParameters: { ...previous.imageParameters, watermark: checked === true } } : { ...previous, parameters: { ...previous.parameters, watermark: checked === true } })} />
                </div><Separator className="my-4" /><p className="text-[11px] leading-5 text-muted-foreground">{model.description}</p></PopoverContent>
              </Popover>
            </div>
          </div>
          <Button id="generate-button" type="submit" disabled={submitting || uploading > 0 || !studio.online} className="h-9 w-full gap-3 rounded-lg px-4 text-xs shadow-none sm:w-auto">{submitting || uploading ? <><LoaderCircle className="animate-spin" />{uploadingVideos > 0 ? `上传视频到 ${storageShortName} 中` : uploading ? '上传图片中' : '正在提交'}</> : <>{imageMode ? '生成图片' : '生成视频'}<ArrowUpRight /></>}</Button>
        </CardFooter>
        {dragging ? <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-primary bg-card/95"><ImagePlus className="size-8 text-primary" /><p className="text-sm">{supportsRefVideo ? '放下参考图或参考视频，让灵感有迹可循' : '放下图片，让灵感有迹可循'}</p><p className="text-xs text-muted-foreground">{supportsRefVideo ? `最多 ${limit} 张图片、${model.maxVideoReferences} 段视频` : `最多 ${limit} 张图片`}</p></div> : null}
      </Card>
    </form>
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 px-1 pt-2.5 text-[9px] leading-4 text-muted-foreground/75"><span>{hint}</span><span className="shrink-0">{pasteShortcut} 粘贴截图 · Enter 发送 · Shift + Enter 换行</span></div>
    <input ref={fileInput} id="image-input" type="file" accept="image/jpeg,image/png,image/webp,image/gif" multiple hidden onChange={e => { if (e.target.files) studio.uploadFiles(e.target.files); e.target.value = ''; }} />
    <input ref={videoInput} id="video-input" type="file" accept="video/mp4,video/quicktime,.mp4,.mov" multiple hidden onChange={e => { if (e.target.files) studio.uploadVideos(e.target.files); e.target.value = ''; }} />
    <HistoryImagePicker open={historyPickerOpen} onOpenChange={setHistoryPickerOpen} studio={studio} onUploadLocal={() => fileInput.current?.click()} />
  </section>;
}
