import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, AudioLines, Box, Clock3, FileText, Film, History, Image as ImageIcon, ImagePlus, Languages, Link2, LoaderCircle, Mic, Music, Pause, Play, Plus, RectangleHorizontal, Scissors, Settings2, SlidersHorizontal, Sparkles, Upload, Video, Volume2, X } from 'lucide-react';
import { toast } from 'sonner';
import { DUBBING_LANGUAGES } from '../../public/models.js';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { StudioSelect } from '@/components/studio-select';
import { HistoryImagePicker } from '@/components/history-image-picker';
import { VoicePickerDialog } from '@/components/voice-picker-dialog';
import { extractClipboardImages, shouldIgnoreGlobalPaste } from '@/lib/clipboard';
import { collectHistoryImages } from '@/lib/history-images';
import { assetLimit, audioAssetLimit, formatFaceCount, formatSampleRate, formatVideoDuration, HITEM3D_VIEW_NAMES, hitem3dViewLabels, isAudioAsset, isImageAsset, isVideoAsset, isVoiceAsset, model3dSubdivisionLabel, normalizeDraft, videoAssetLimit } from '@/lib/studio';
import { cn } from '@/lib/utils';
import type { Studio } from '@/hooks/use-studio';
import type { AudioOutputFormat, AudioParameters, AudioTaskType, CreationKind, DialogueEnhancement, Hitem3dRequestType, Hitem3dResolution, ImageParameters, Model3dFileFormat, Model3dMaterial, Model3dMeshMode, Model3dParameters, Model3dSubdivisionLevel, OmniTaskType, Parameters } from '@/types';

const pasteShortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? '⌘V' : 'Ctrl+V';

const optionClass = 'text-[10px] sm:text-[11px]';

const SEPARATE_PRESETS = [
  { label: '人声 / BGM / 音效三轨', prompt: '请将这段音频分成三轨：所有人声和说话声一轨；所有背景音乐一轨；所有非音乐类音效一轨。' },
  { label: '人声 / 伴奏两轨', prompt: '请将这段音频分成两轨：所有人声和说话声一轨；背景音乐和音效合并为一轨。' },
];

function VideoOptions({ studio }: { studio: Studio }) {
  const { model, draft } = studio;
  if (model.kind !== 'video') return null;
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
  if (studio.model.kind !== 'image') return null;
  const p = studio.draft.imageParameters;
  const update = (next: Partial<ImageParameters>) => studio.updateDraft(previous => ({ ...previous, imageParameters: { ...previous.imageParameters, ...next } }));
  return <>
    <StudioSelect compact id="image-ratio" label="图片比例" value={p.ratio} onChange={ratio => update({ ratio })} options={['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'].map(value => ({ value, label: value === 'auto' ? '自动比例' : value }))} className={optionClass} />
    <StudioSelect compact id="image-resolution" label="图片分辨率" value={p.resolution} onChange={resolution => update({ resolution })} options={studio.model.resolutions.map(value => ({ value, label: value }))} className={optionClass} />
    <StudioSelect compact id="image-format" label="图片格式" value={p.output_format} onChange={value => update({ output_format: value as ImageParameters['output_format'], ...(value === 'jpeg' && p.background === 'transparent' ? { background: 'opaque' } : {}) })} options={[{ value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPEG' }]} className={optionClass} />
    <StudioSelect compact id="image-background" label="图片背景" value={p.background} onChange={value => update({ background: value as ImageParameters['background'], ...(value === 'transparent' ? { output_format: 'png' } : {}) })} options={[{ value: 'auto', label: '自动背景' }, { value: 'opaque', label: '实色背景' }, { value: 'transparent', label: '透明背景' }]} className={optionClass} />
  </>;
}
function AudioOptions({ studio }: { studio: Studio }) {
  const { model, draft } = studio;
  if (model.kind !== 'audio') return null;
  const p = draft.audioParameters;
  const hasVideo = draft.assets.some(isVideoAsset);
  const update = (next: Partial<AudioParameters>) => studio.updateDraft(previous => normalizeDraft({ ...previous, audioParameters: { ...previous.audioParameters, ...next } }, studio.snapshot.config.models));
  const speechLocked = p.taskType === 'generate' && hasVideo && p.include_video;
  const hasVoiceTuning = p.speech_rate !== 0 || p.loudness_rate !== 0 || p.pitch_rate !== 0;
  const includeCount = [
    p.include_video && (p.taskType === 'dubbing' || hasVideo),
    p.taskType !== 'separate' && p.include_subtitles_srt,
    p.taskType !== 'separate' && p.include_subtitles_jsonl,
    p.taskType === 'dubbing' && p.include_subtitles_source_srt,
    p.taskType === 'dubbing' && p.include_subtitles_source_jsonl,
  ].filter(Boolean).length;
  const sampleRates = p.output_format === 'ogg_opus' ? [48000] : [8000, 16000, 24000, 32000, 44100, 48000];
  return <>
    <StudioSelect compact id="audio-format" label="输出格式" value={p.output_format} onChange={value => update({ output_format: value as AudioOutputFormat })} options={[{ value: 'wav', label: 'WAV' }, { value: 'mp3', label: 'MP3' }, { value: 'pcm', label: 'PCM' }, { value: 'ogg_opus', label: 'OGG Opus' }]} className={optionClass} />
    <StudioSelect compact id="audio-sample-rate" label="采样率" value={String(p.sample_rate)} disabled={p.output_format === 'ogg_opus'} onChange={value => update({ sample_rate: Number(value) })} options={sampleRates.map(hz => ({ value: String(hz), label: formatSampleRate(hz) }))} className={optionClass} />
    {p.taskType === 'generate' ? (
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="sm" id="audio-tuning-trigger" className={cn('h-8 gap-1.5 px-2 text-muted-foreground hover:text-foreground [&_svg]:size-3.5', optionClass, hasVoiceTuning && 'text-foreground')}>
            <SlidersHorizontal />
            <span>语音调节</span>
            {hasVoiceTuning ? <span className="size-1.5 rounded-full bg-primary" /> : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-72 space-y-3.5 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium">语速 / 音量 / 音调</p>
            {hasVoiceTuning ? (
              <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-[10px] text-muted-foreground" onClick={() => update({ speech_rate: 0, loudness_rate: 0, pitch_rate: 0 })}>恢复默认</Button>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px]"><Label htmlFor="audio-speech-rate" className="font-normal text-muted-foreground">语速（-50 ~ 100）</Label><span className="tabular-nums">{p.speech_rate}</span></div>
            <input id="audio-speech-rate" type="range" min={-50} max={100} step={5} disabled={speechLocked} value={p.speech_rate} onChange={e => update({ speech_rate: Number(e.target.value) })} className="h-1.5 w-full accent-primary disabled:opacity-40" />
            {speechLocked ? <p className="text-[10px] text-amber-200/80">输出成品视频时已锁定为 0，避免音画不同步。</p> : null}
          </div>
          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px]"><Label htmlFor="audio-loudness-rate" className="font-normal text-muted-foreground">音量（-50 ~ 100）</Label><span className="tabular-nums">{p.loudness_rate}</span></div>
            <input id="audio-loudness-rate" type="range" min={-50} max={100} step={5} value={p.loudness_rate} onChange={e => update({ loudness_rate: Number(e.target.value) })} className="h-1.5 w-full accent-primary" />
          </div>
          <div className="space-y-1.5">
            <div className="flex justify-between text-[11px]"><Label htmlFor="audio-pitch-rate" className="font-normal text-muted-foreground">音调（-12 ~ 12）</Label><span className="tabular-nums">{p.pitch_rate}</span></div>
            <input id="audio-pitch-rate" type="range" min={-12} max={12} step={1} value={p.pitch_rate} onChange={e => update({ pitch_rate: Number(e.target.value) })} className="h-1.5 w-full accent-primary" />
          </div>
        </PopoverContent>
      </Popover>
    ) : null}
    {p.taskType !== 'separate' ? (
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="sm" id="audio-include-trigger" className={cn('h-8 gap-1.5 px-2 text-muted-foreground hover:text-foreground [&_svg]:size-3.5', optionClass, includeCount > 0 && 'text-foreground')}>
            <FileText />
            <span>附加产物</span>
            {includeCount > 0 ? <Badge variant="secondary" className="h-4 rounded px-1 text-[9px] font-normal text-primary">{includeCount}</Badge> : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-72 space-y-3 rounded-lg p-4">
          <p className="text-xs font-medium">附加输出产物（include）</p>
          {(p.taskType === 'dubbing' || hasVideo) ? (
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="inc-video" className="cursor-pointer text-xs font-normal">{p.taskType === 'dubbing' ? '输出翻配成品视频' : '输出配音成品视频'}</Label>
              <Checkbox id="inc-video" checked={p.include_video} onCheckedChange={checked => update({ include_video: checked === true })} />
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="inc-srt" className="cursor-pointer text-xs font-normal">{p.taskType === 'dubbing' ? '目标语言 SRT 字幕（句级）' : 'SRT 字幕（句级）'}</Label>
            <Checkbox id="inc-srt" checked={p.include_subtitles_srt} onCheckedChange={checked => update({ include_subtitles_srt: checked === true })} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="inc-jsonl" className="cursor-pointer text-xs font-normal">{p.taskType === 'dubbing' ? '目标语言 JSONL 字幕（句级）' : 'JSONL 字幕（字级）'}</Label>
            <Checkbox id="inc-jsonl" checked={p.include_subtitles_jsonl} onCheckedChange={checked => update({ include_subtitles_jsonl: checked === true })} />
          </div>
          {p.taskType === 'dubbing' ? <>
            <Separator />
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="inc-src-srt" className="cursor-pointer text-xs font-normal">源语言 SRT 字幕（句级）</Label>
              <Checkbox id="inc-src-srt" checked={p.include_subtitles_source_srt} onCheckedChange={checked => update({ include_subtitles_source_srt: checked === true })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="inc-src-jsonl" className="cursor-pointer text-xs font-normal">源语言 JSONL 字幕（句级）</Label>
              <Checkbox id="inc-src-jsonl" checked={p.include_subtitles_source_jsonl} onCheckedChange={checked => update({ include_subtitles_source_jsonl: checked === true })} />
            </div>
            {p.custom_subtitle_url ? <p className="text-[10px] leading-4 text-muted-foreground">使用外部 SRT 字幕配音时，接口不返回字幕文件。</p> : null}
          </> : null}
        </PopoverContent>
      </Popover>
    ) : null}
  </>;
}
function Model3dOptions({ studio }: { studio: Studio }) {
  const { model, draft } = studio;
  if (model.kind !== '3d') return null;
  const p = draft.model3dParameters;
  const update = (next: Partial<Model3dParameters>) => studio.updateDraft(previous => normalizeDraft({ ...previous, model3dParameters: { ...previous.model3dParameters, ...next } }, studio.snapshot.config.models));
  const hasAdvanced = p.addons === 'HighPack' || p.hd_texture || p.use_original_alpha || p.TAPose || p.quality_override !== null || p.seed !== null || Boolean(p.bbox_condition.trim());
  const minFaces = p.mesh_mode === 'Raw' ? 500 : 1000;
  const maxFaces = p.mesh_mode === 'Raw' ? 1000000 : 200000;
  return <>
    <StudioSelect compact id="model3d-format" label="输出格式" value={p.fileformat} onChange={value => update({ fileformat: value as Model3dFileFormat })} options={model.fileFormats.map(fmt => ({ value: fmt, label: fmt.toUpperCase() }))} className={optionClass} />
    {model.provider === 'seed3d' ? (
      <StudioSelect compact id="model3d-subdivision" label="面数精度" value={p.subdivisionlevel} onChange={value => update({ subdivisionlevel: value as Model3dSubdivisionLevel })} options={(['low', 'medium', 'high'] as const).map(level => ({ value: level, label: model3dSubdivisionLabel(level, 'seed3d') }))} className={optionClass} />
    ) : null}
    {model.provider === 'hyper3d' ? <>
      <StudioSelect compact id="model3d-material" label="材质类型" value={p.material} onChange={value => update({ material: value as Model3dMaterial })} options={[{ value: 'PBR', label: 'PBR 材质' }, { value: 'Shaded', label: '风格化' }, { value: 'All', label: 'PBR + 风格化' }, { value: 'None', label: '白模' }]} className={optionClass} />
      <StudioSelect compact id="model3d-mesh-mode" label="网格形状" value={p.mesh_mode} onChange={value => update({ mesh_mode: value as Model3dMeshMode, quality_override: null })} options={[{ value: 'Quad', label: '四边面' }, { value: 'Raw', label: '三角面' }]} className={optionClass} />
      <StudioSelect compact id="model3d-subdivision" label="面数等级" disabled={p.quality_override !== null} value={p.subdivisionlevel} onChange={value => update({ subdivisionlevel: value as Model3dSubdivisionLevel })} options={(['low', 'medium', 'high'] as const).map(level => ({ value: level, label: model3dSubdivisionLabel(level, 'hyper3d', p.mesh_mode) }))} className={optionClass} />
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="sm" id="model3d-advanced-trigger" className={cn('h-8 gap-1.5 px-2 text-muted-foreground hover:text-foreground [&_svg]:size-3.5', optionClass, hasAdvanced && 'text-foreground')}>
            <SlidersHorizontal />
            <span>高级参数</span>
            {hasAdvanced ? <span className="size-1.5 rounded-full bg-primary" /> : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-80 space-y-3.5 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium">Hyper3D Gen2 高级参数</p>
            {hasAdvanced ? (
              <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-[10px] text-muted-foreground" onClick={() => update({ addons: '', hd_texture: false, use_original_alpha: false, TAPose: false, quality_override: null, seed: null, bbox_condition: '' })}>恢复默认</Button>
            ) : null}
          </div>
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="m3d-highpack" className="cursor-pointer text-xs font-normal">4K 纹理增强（HighPack）</Label>
              <Checkbox id="m3d-highpack" checked={p.addons === 'HighPack'} onCheckedChange={checked => update({ addons: checked === true ? 'HighPack' : '' })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="m3d-hd-texture" className="cursor-pointer text-xs font-normal">启用 HD 纹理（hd_texture）</Label>
              <Checkbox id="m3d-hd-texture" checked={p.hd_texture} onCheckedChange={checked => update({ hd_texture: checked === true })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="m3d-alpha" className="cursor-pointer text-xs font-normal">保留原图透明区域</Label>
              <Checkbox id="m3d-alpha" checked={p.use_original_alpha} onCheckedChange={checked => update({ use_original_alpha: checked === true })} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="m3d-tapose" className="cursor-pointer text-xs font-normal">类人标准 T/A-Pose 绑定姿态</Label>
              <Checkbox id="m3d-tapose" checked={p.TAPose} onCheckedChange={checked => update({ TAPose: checked === true })} />
            </div>
          </div>
          <Separator />
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <Label htmlFor="m3d-quality" className="text-[11px] font-normal text-muted-foreground">自定义面数（覆盖等级）</Label>
              <Input
                id="m3d-quality"
                type="number"
                min={minFaces}
                max={maxFaces}
                placeholder={`${minFaces}–${maxFaces}`}
                value={p.quality_override ?? ''}
                onChange={e => {
                  const raw = e.target.value.trim();
                  if (!raw) { update({ quality_override: null }); return; }
                  const n = Number(raw);
                  if (Number.isFinite(n)) studio.updateDraft(prev => ({ ...prev, model3dParameters: { ...prev.model3dParameters, quality_override: Math.round(n) } }));
                }}
                onBlur={() => {
                  if (p.quality_override !== null) update({ quality_override: Math.max(minFaces, Math.min(maxFaces, p.quality_override)) });
                }}
                className="h-7 bg-background/60 text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="m3d-seed" className="text-[11px] font-normal text-muted-foreground">随机种子（0–65535）</Label>
              <Input
                id="m3d-seed"
                type="number"
                min={0}
                max={65535}
                placeholder="留空随机"
                value={p.seed ?? ''}
                onChange={e => {
                  const raw = e.target.value.trim();
                  if (!raw) { update({ seed: null }); return; }
                  const n = Number(raw);
                  if (Number.isFinite(n)) studio.updateDraft(prev => ({ ...prev, model3dParameters: { ...prev.model3dParameters, seed: Math.round(n) } }));
                }}
                onBlur={() => {
                  if (p.seed !== null) update({ seed: Math.max(0, Math.min(65535, p.seed)) });
                }}
                className="h-7 bg-background/60 text-xs tabular-nums"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="m3d-bbox" className="text-[11px] font-normal text-muted-foreground">模型边界宽×高×长（可选，如 100,100,100）</Label>
            <Input
              id="m3d-bbox"
              placeholder="留空自动判断"
              value={p.bbox_condition}
              onChange={e => studio.updateDraft(prev => ({ ...prev, model3dParameters: { ...prev.model3dParameters, bbox_condition: e.target.value } }))}
              className="h-7 bg-background/60 font-mono text-xs"
            />
          </div>
        </PopoverContent>
      </Popover>
    </> : null}
    {model.provider === 'hitem3d' ? <>
      <StudioSelect compact id="model3d-resolution" label="模型分辨率" value={p.resolution} onChange={value => update({ resolution: value as Hitem3dResolution })} options={[{ value: '1536', label: '1536 标准' }, { value: '1536pro', label: '1536 Pro 高精' }]} className={optionClass} />
      <StudioSelect compact id="model3d-request-type" label="生成类型" value={String(p.request_type)} onChange={value => update({ request_type: Number(value) as Hitem3dRequestType })} options={[{ value: '3', label: '几何 + 纹理' }, { value: '1', label: '纯几何白模' }]} className={optionClass} />
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="sm" id="model3d-face-trigger" className={cn('h-8 gap-1.5 px-2 text-muted-foreground hover:text-foreground [&_svg]:size-3.5', optionClass)}>
            <SlidersHorizontal />
            <span className="tabular-nums">{formatFaceCount(p.face)}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-72 space-y-3 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium">模型面数（10万–200万）</span>
            <span className="tabular-nums text-primary">{p.face.toLocaleString()}</span>
          </div>
          <input id="model3d-face-slider" type="range" min={100000} max={2000000} step={50000} value={p.face} onChange={e => update({ face: Number(e.target.value) })} className="h-1.5 w-full accent-primary" />
          <div className="flex flex-wrap gap-1.5">
            {[200000, 500000, 1000000, 2000000].map(preset => (
              <button key={preset} type="button" onClick={() => update({ face: preset })} className={cn('rounded-md border px-2 py-0.5 text-[10px] transition-colors', p.face === preset ? 'border-primary/50 bg-primary/15 text-foreground' : 'border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground')}>
                {formatFaceCount(preset)}{preset === 2000000 ? ' · 推荐' : ''}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </> : null}
  </>;
}
export function Composer({ studio }: { studio: Studio }) {
  const { draft, model, conversation, submitting, uploading, uploadingVideos, uploadingAudios } = studio;
  const imageMode = model.kind === 'image';
  const audioMode = model.kind === 'audio';
  const model3dMode = model.kind === '3d';
  const videoMode = model.kind === 'video';
  const p = draft.parameters;
  const ap = draft.audioParameters;
  const m3p = draft.model3dParameters;
  const frames = videoMode && p.mode === 'frames';
  const imageCount = draft.assets.filter(isImageAsset).length;
  const videoCount = draft.assets.filter(isVideoAsset).length;
  const audioCount = draft.assets.filter(isAudioAsset).length;
  const voiceCount = draft.assets.filter(isVoiceAsset).length;
  const audioSlotCount = audioCount + voiceCount;
  const limit = assetLimit(model, p.mode);
  const videoLimit = videoAssetLimit(model, p.mode, ap.taskType);
  const audioLimit = audioAssetLimit(model, ap.taskType, p.mode);
  const supportsRefVideo = (videoMode && (model.maxVideoReferences || 0) > 0) || (audioMode && ap.taskType !== 'separate');
  const supportsRefImage = imageMode || videoMode || model3dMode;
  const supportsRefAudio = (audioMode && ap.taskType !== 'dubbing') || (videoMode && (model.maxAudioReferences || 0) > 0);
  const supportsVoice = audioMode && ap.taskType === 'generate';
  const hasVideoExtraOptions = videoMode && (p.output_format === 'mov' || Boolean(p.return_last_frame) || Boolean(p.web_search) || p.watermark);
  const model3dAcceptsText = model3dMode && model.supportsTextPrompt;
  const [viewMaskDraft, setViewMaskDraft] = useState<string>(() => m3p.multi_images_bit || '');
  useEffect(() => {
    setViewMaskDraft(m3p.multi_images_bit || '');
  }, [m3p.multi_images_bit, imageCount]);
  const storageConfig = studio.snapshot.config.storage;
  const storageConfigured = Boolean(storageConfig ? storageConfig.configured : studio.snapshot.config.tos?.configured);
  const storageShortName = storageConfig?.provider === 'cos' ? 'COS' : storageConfig?.provider === 'oss' ? 'OSS' : 'TOS';
  const storageLabel = storageConfig?.label || '火山引擎 TOS';
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const audioInput = useRef<HTMLInputElement>(null);
  const subtitleInput = useRef<HTMLInputElement>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [playingAssetId, setPlayingAssetId] = useState<string | null>(null);
  const uploadFilesRef = useRef(studio.uploadFiles);
  uploadFilesRef.current = studio.uploadFiles;
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [historyPickerOpen, setHistoryPickerOpen] = useState(false);
  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const [dubbingMode, setDubbingMode] = useState<'auto' | 'subtitle'>(() => ap.custom_subtitle_url ? 'subtitle' : 'auto');
  const compact = Boolean(conversation);

  useEffect(() => {
    if (ap.custom_subtitle_url) setDubbingMode('subtitle');
  }, [ap.custom_subtitle_url]);

  useEffect(() => {
    return () => { previewAudioRef.current?.pause(); };
  }, []);

  // 统计当前会话与全局可复用的历史图片数量，用于在按钮旁展示提示角标
  const historyBadgeCount = useMemo(() => {
    const scope = studio.activeId ? 'current' : 'global';
    return collectHistoryImages(studio.snapshot.conversations, scope, studio.activeId).length;
  }, [studio.snapshot.conversations, studio.activeId]);
  useEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(textarea.current.scrollHeight, compact ? 140 : 200)}px`;
  }, [draft.prompt, compact, audioMode, ap.taskType]);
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
  function toggleAudioPreview(assetId: string, url: string) {
    if (!url) return;
    if (playingAssetId === assetId) {
      previewAudioRef.current?.pause();
      setPlayingAssetId(null);
      return;
    }
    previewAudioRef.current?.pause();
    const audio = new Audio(url);
    previewAudioRef.current = audio;
    audio.onended = () => setPlayingAssetId(current => current === assetId ? null : current);
    audio.onerror = () => { setPlayingAssetId(null); toast.error('无法试听该音频文件。'); };
    setPlayingAssetId(assetId);
    void audio.play().catch(() => setPlayingAssetId(null));
  }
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
      toast.info('请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），才能上传视频素材。');
      return;
    }
    videoInput.current?.click();
  }
  const updateAudioParams = (next: Partial<AudioParameters>) => studio.updateDraft(previous => normalizeDraft({ ...previous, audioParameters: { ...previous.audioParameters, ...next } }, studio.snapshot.config.models));
  const updateModel3dParams = (next: Partial<Model3dParameters>) => studio.updateDraft(previous => normalizeDraft({ ...previous, model3dParameters: { ...previous.model3dParameters, ...next } }, studio.snapshot.config.models));
  function toggleHitem3dView(bitIndex: number) {
    const base = viewMaskDraft.length === 4 ? viewMaskDraft.split('') : ['0', '0', '0', '0'];
    base[bitIndex] = base[bitIndex] === '1' ? '0' : '1';
    const nextMask = base.join('');
    setViewMaskDraft(nextMask);
    const ones = base.filter(c => c === '1').length;
    if (ones === imageCount) updateModel3dParams({ multi_images_bit: nextMask });
    else if (m3p.multi_images_bit) updateModel3dParams({ multi_images_bit: '' });
  }
  const hitemViewLabels = model3dMode && model.provider === 'hitem3d' ? hitem3dViewLabels(m3p.multi_images_bit, imageCount) : [];

  const hint = imageMode
    ? draft.assets.length ? '描述要修改的内容，用“图片1”引用参考图' : '单张输出 · 最多 10 张参考图 · 支持透明 PNG'
    : model3dMode
      ? model.provider === 'hyper3d'
        ? '支持英文文生 3D（≤ 400 字符）或 1–5 张 JPG/PNG 多图生 3D · 耗时数分钟 · 产物链接 24h 有效并自动本地保存解压'
        : model.provider === 'hitem3d'
          ? '支持 1–4 张多视角图生 3D（单张 ≤ 10MB）· 支持 1536 Pro 与 200 万面 · 产物自动保存解压预览'
          : '单图生成带 PBR 材质的 3D 资产（300–6000px、宽高比 0.4–2.5）· 耗时数分钟 · GLB 支持在线 3D 交互预览'
    : audioMode
      ? ap.taskType === 'separate'
        ? '上传 1 段 2–360 秒音频（≤ 90MB）并描述拆分策略 · 最多输出 6 条独立音轨'
        : ap.taskType === 'dubbing'
          ? '上传或引用 1 段 4–360 秒视频 · 支持 30 语种翻配与双语字幕 · 最长可能需数分钟'
          : audioSlotCount > 0
            ? '在提示词中用 @音频1、@音频2 绑定角色音色 · 需包含具体台词（最长 6 分钟）'
            : videoCount > 0
            ? '模型自动识别视频画面节奏，直接描述配音台词与音效即可（无需 @视频）'
            : '支持文生音频、参考音频/音色与参考视频配音 · 单次最长 6 分钟 · 需包含具体台词'
      : frames
        ? `${model.frameImages === 1 ? '添加一张首帧图片' : '图片 1 为首帧，图片 2 为尾帧'}${model.forceAdaptiveFrames ? ' · 自动比例' : ''}`
        : (videoCount > 0 || audioCount > 0)
          ? [
            imageCount > 0 ? '@图片1' : '',
            videoCount > 0 ? '@视频1' : '',
            audioCount > 0 ? '@音频1' : '',
          ].filter(Boolean).join(' / ') + ' 可在提示词中引用对应素材' + (videoCount > 0 ? ' · 参考视频通过对象存储链接提交' : ' · 音频以本地直传提交')
          : imageCount > 0
            ? '用“图片1”“图片2”在提示词中引用素材'
            : `${model.minDuration}–${model.maxDuration} 秒 · ${model.resolutions.map(r => r === '4k' ? '4K' : r).join(' / ')}`;

  let imageSeq = 0;
  let videoSeq = 0;
  let audioSeq = 0;
  const submitLabel = imageMode
    ? '生成图片'
    : model3dMode
      ? '生成 3D 模型'
      : audioMode
        ? (ap.taskType === 'separate' ? '开始分轨' : ap.taskType === 'dubbing' ? '开始翻配' : '生成音频')
        : '生成视频';

  return <section className="mx-auto w-full max-w-[850px] shrink-0" aria-label={imageMode ? '创建图片' : model3dMode ? '创建 3D 模型' : audioMode ? '创建音频' : '创建视频'}>
    <form id="generation-form" onSubmit={event => { event.preventDefault(); void studio.generate(); }}
      onDragEnter={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); dragDepth.current++; setDragging(true); } }}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
      onDragLeave={() => { dragDepth.current--; if (dragDepth.current <= 0) setDragging(false); }}
      onDrop={event => { event.preventDefault(); dragDepth.current = 0; setDragging(false); studio.uploadFiles(event.dataTransfer.files, { source: 'drop' }); }}>
      <Card className={cn('relative overflow-visible rounded-xl border-border bg-card shadow-sm transition-colors focus-within:border-primary/45', dragging && 'border-primary')}>
        <CardHeader className={cn('flex flex-row flex-wrap items-center gap-2 space-y-0 px-4 pb-2 pt-4 sm:px-5', compact && 'pt-3')}>
          <StudioSelect compact id="creation-type" label="创作类型" value={model.kind} onChange={value => studio.changeKind(value as CreationKind)} options={[{ value: 'image', label: '图片生成' }, { value: 'video', label: '视频生成' }, { value: 'audio', label: '音频生成' }, { value: '3d', label: '3D 生成' }]} icon={imageMode ? ImageIcon : audioMode ? AudioLines : model3dMode ? Box : Film} className="h-8 shrink-0 px-0 text-[11px] font-medium sm:px-0" />
          <StudioSelect id="model-select" label="选择生成模型" groupLabel={imageMode ? '图片模型' : audioMode ? '音频模型' : model3dMode ? '3D 模型' : '视频模型'} value={draft.model} onChange={studio.changeModel} options={studio.snapshot.config.models.filter(m => m.kind === model.kind).map(m => ({ value: m.id, label: m.name + (m.tag === 'LEGACY' ? ' · 即将下线' : '') }))} icon={Sparkles} className="h-8 w-auto min-w-0 max-w-[min(280px,54vw)] gap-2 border-border/70 bg-secondary/60 px-2.5 text-[11px] shadow-none" />
          {audioMode ? (
            <StudioSelect compact id="audio-task-type" label="音频任务类型" value={ap.taskType} onChange={value => studio.changeAudioTaskType(value as AudioTaskType)} options={[{ value: 'generate', label: '文生 / 参考' }, { value: 'separate', label: '音频分轨' }, { value: 'dubbing', label: '视频翻配' }]} icon={ap.taskType === 'separate' ? Scissors : ap.taskType === 'dubbing' ? Languages : AudioLines} className="h-7 shrink-0 rounded-md border border-border/70 bg-secondary/40 px-2 text-[10px]" />
          ) : null}

          {supportsRefAudio ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="outline" size="sm" id="add-audios" className="h-7 gap-1.5 border-border bg-secondary/40 px-2 text-[10px] shadow-none [&_svg]:size-3.5" onClick={() => audioInput.current?.click()}>
                  <Music />{audioMode && ap.taskType === 'separate' ? '添加待分轨音频' : '添加参考音频'}
                  {audioCount ? <span className="ml-0.5 text-primary">{audioMode && ap.taskType === 'separate' ? `${audioCount}/1` : `${videoMode ? audioCount : audioSlotCount}/${audioLimit || (videoMode ? model.maxAudioReferences : 6)}`}</span> : null}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-72 text-xs">
                {audioMode && ap.taskType === 'separate'
                  ? '支持 WAV / MP3，单段 2–360 秒、≤ 90MB（大文件建议配置对象存储）。'
                  : videoMode
                    ? `支持 WAV / MP3，单段 ${model.minAudioDuration}–${model.maxAudioDuration} 秒、≤ ${model.maxAudioSizeMB}MB，最多 ${model.maxAudioReferences} 段（总时长 ≤ ${model.maxTotalAudioDuration} 秒）${model.audioOnlyReference ? '，支持仅参考音频生成' : '，需搭配参考图或参考视频'}。`
                    : '支持 WAV / MP3，单段 2–30 秒、≤ 15MB，音频与音色合计最多 6 段（总时长 ≤ 180 秒）。'}
              </TooltipContent>
            </Tooltip>
          ) : null}

          {supportsVoice ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="outline" size="sm" id="add-voices" className="h-7 gap-1.5 border-border bg-secondary/40 px-2 text-[10px] shadow-none [&_svg]:size-3.5" onClick={() => setVoicePickerOpen(true)}>
                  <Mic />添加音色{voiceCount ? <span className="ml-0.5 text-primary">{voiceCount}</span> : null}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-72 text-xs">
                选择豆包 2.0 预置精品音色（speaker://），或通过方舟 Files API 注册永久自有音色（file://）。
              </TooltipContent>
            </Tooltip>
          ) : null}

          {supportsRefImage ? (
            <div className="inline-flex items-center">
              <Tooltip><TooltipTrigger asChild><Button type="button" variant="outline" size="sm" id="add-images" className="h-7 gap-1.5 rounded-r-none border-r-0 border-border bg-secondary/40 px-2 text-[10px] shadow-none [&_svg]:size-3.5" onClick={() => fileInput.current?.click()}><ImagePlus />添加参考图{imageCount ? <span className="ml-0.5 text-primary">{imageCount}/{limit}</span> : null}</Button></TooltipTrigger>
                <TooltipContent className="max-w-64 text-xs">
                  {model3dMode
                    ? `${model.name} 支持 ${model.imageFormats.map(m => m.split('/')[1].toUpperCase()).join(' / ')}，单张 ≤ ${model.maxImageSizeMB}MB，最多 ${limit} 张，支持拖拽或 ${pasteShortcut} 粘贴截图。${model.imageDimensionRule === 'seed3d' ? '宽高 300–6000px，宽高比 0.4–2.5。' : '总像素小于 4096 × 4096。'}`
                    : `从本机上传 JPG、PNG、WEBP、GIF，单张小于 30MB，支持拖拽或 ${pasteShortcut} 粘贴截图。${imageMode ? '宽高大于 14px、总像素不超过 3600 万、宽高比 1:16–16:1。' : '宽高分别为 300–6000px，宽高比 0.4–2.5。'}`}
                </TooltipContent></Tooltip>
              <Tooltip><TooltipTrigger asChild><Button type="button" variant="outline" size="sm" id="pick-history-images" aria-label="从历史会话复用参考图片" className="h-7 gap-1 rounded-l-none border-border bg-secondary/40 px-2 text-[10px] text-muted-foreground shadow-none hover:text-foreground [&_svg]:size-3" onClick={() => setHistoryPickerOpen(true)}><History />历史图片{historyBadgeCount > 0 ? <span className="tabular-nums text-muted-foreground/80">{historyBadgeCount}</span> : null}</Button></TooltipTrigger>
                <TooltipContent className="max-w-64 text-xs">直接复用历史会话中生成或上传过的图片（默认筛选本会话，可切换全局）。</TooltipContent></Tooltip>
            </div>
          ) : null}

          {supportsRefVideo ? <Tooltip><TooltipTrigger asChild><Button type="button" variant="outline" size="sm" id="add-videos" className="h-7 gap-1.5 border-border bg-secondary/40 px-2 text-[10px] shadow-none [&_svg]:size-3.5" onClick={triggerVideoPicker}><Video />{audioMode && ap.taskType === 'dubbing' ? '添加待翻配视频' : '添加参考视频'}{videoCount ? <span className="ml-1 text-primary">{videoCount}/{videoLimit || 1}</span> : null}{!storageConfigured ? <span className="ml-0.5 size-1.5 rounded-full bg-amber-300/80" /> : null}</Button></TooltipTrigger>
            <TooltipContent className="max-w-72 text-xs">{storageConfigured ? `支持 MP4 / MOV，单段 ${model.minVideoDuration}–${model.maxVideoDuration} 秒、≤ ${model.maxVideoSizeMB}MB，最多 ${videoLimit || 1} 段。上传后会先推送至${storageLabel}并返回访问链接。` : '需要先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），点击按钮立即前往配置。'}</TooltipContent></Tooltip> : null}

          <Badge variant="secondary" id="model-tag" className="hidden rounded px-1.5 py-0.5 text-[8px] font-medium tracking-wider text-muted-foreground sm:inline-flex">{model.tag}</Badge>
        </CardHeader>

        <CardContent className="px-0 pb-0">
          {draft.assets.length ? <div className="flex gap-3 overflow-x-auto px-5 pt-3" aria-label="参考素材">{draft.assets.map((asset, i) => {
            if (isVoiceAsset(asset)) {
              const label = `@音频 ${++audioSeq}`;
              return <div key={`${asset.id}-${i}`} className="relative w-[136px] shrink-0">
                <div className="flex h-16 flex-col justify-between rounded-md border border-primary/30 bg-primary/8 px-2.5 py-2" title={asset.voiceUri}>
                  <div className="flex items-center gap-1.5">
                    <Mic className="size-3.5 shrink-0 text-primary" />
                    <span className="truncate text-[11px] font-medium text-foreground">{asset.name}</span>
                  </div>
                  <span className="truncate font-mono text-[9px] text-muted-foreground">{asset.voiceSource === 'file' ? '注册音色' : '预置音色'}</span>
                </div>
                <Button type="button" variant="secondary" size="icon" className="absolute -right-1.5 -top-1.5 size-5 rounded-full border border-border shadow-sm [&_svg]:size-3" aria-label={`移除${label}`} onClick={() => studio.updateDraft(previous => normalizeDraft({ ...previous, assets: previous.assets.filter((_, index) => index !== i) }, studio.snapshot.config.models))}><X /></Button>
                <p className="truncate pb-1 pt-1.5 text-center text-[9px] text-muted-foreground" title={asset.voiceUri}>{label}</p>
              </div>;
            }
            if (isAudioAsset(asset)) {
              const label = audioMode ? (ap.taskType === 'separate' ? '待分轨音频' : `@音频 ${++audioSeq}`) : `音频 ${++audioSeq}`;
              const playing = playingAssetId === asset.id;
              return <div key={`${asset.id}-${i}`} className="relative w-[144px] shrink-0">
                <div className="flex h-16 flex-col justify-between rounded-md border border-border bg-secondary/50 px-2.5 py-2">
                  <div className="flex items-center gap-1.5">
                    <button type="button" onClick={() => toggleAudioPreview(asset.id, asset.url)} aria-label={playing ? `暂停试听${label}` : `试听${label}`} className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary transition-colors hover:bg-primary/25">
                      {playing ? <Pause className="size-2.5" /> : <Play className="size-2.5 translate-x-[0.5px]" />}
                    </button>
                    <span className="truncate text-[11px] font-medium text-foreground" title={asset.name}>{asset.name}</span>
                  </div>
                  <div className="flex items-center justify-between text-[9px] text-muted-foreground">
                    <span>{asset.mime === 'audio/mpeg' ? 'MP3' : 'WAV'}</span>
                    {asset.duration ? <span className="tabular-nums">{formatVideoDuration(asset.duration)}</span> : null}
                  </div>
                </div>
                <Button type="button" variant="secondary" size="icon" className="absolute -right-1.5 -top-1.5 size-5 rounded-full border border-border shadow-sm [&_svg]:size-3" aria-label={`移除${label}`} onClick={() => { if (playing) { previewAudioRef.current?.pause(); setPlayingAssetId(null); } studio.updateDraft(previous => normalizeDraft({ ...previous, assets: previous.assets.filter((_, index) => index !== i) }, studio.snapshot.config.models)); }}><X /></Button>
                <p className="truncate pb-1 pt-1.5 text-center text-[9px] text-muted-foreground" title={asset.name}>{label}</p>
              </div>;
            }
            const isVideo = isVideoAsset(asset);
            const curImageIdx = isVideo ? -1 : imageSeq++;
            const label = isVideo
              ? (audioMode ? (ap.taskType === 'dubbing' ? '待翻配视频' : '参考视频') : `视频 ${++videoSeq}`)
              : frames
                ? (curImageIdx === 0 ? '首帧' : '尾帧')
                : model3dMode && model.provider === 'hitem3d'
                  ? (hitemViewLabels[curImageIdx] || `参考图 ${curImageIdx + 1}`)
                  : audioMode ? '参考图片' : `图片 ${curImageIdx + 1}`;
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

          {model3dMode && !model3dAcceptsText ? (
            <div className={cn('space-y-3 px-4 py-4 sm:px-5', compact && 'py-3')}>
              {imageCount === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-border/80 bg-background/35 px-4 py-5 text-center">
                  <Box className="size-6 text-primary/75" />
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-foreground/90">
                      {model.provider === 'hitem3d' ? '上传 1–4 张主体图片，生成雕刻级 3D 资产' : '上传 1 张主体图片，生成带 PBR 材质的 3D 资产'}
                    </p>
                    <p className="text-[11px] leading-5 text-muted-foreground">
                      {model.name} 为纯图生 3D 模型，无需填写提示词；支持拖拽图片、{pasteShortcut} 粘贴截图，或直接复用历史生成图。
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
                    <Button type="button" variant="secondary" size="sm" className="h-7 gap-1.5 text-[11px]" onClick={() => fileInput.current?.click()}>
                      <ImagePlus className="size-3.5" />选择本地图片
                    </Button>
                    <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-[11px]" onClick={() => setHistoryPickerOpen(true)}>
                      <History className="size-3.5" />复用历史图片
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5 rounded-lg border border-border/70 bg-background/35 px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="flex items-center gap-1.5 text-foreground/90">
                      <Box className="size-3.5 text-primary" />
                      已就绪 {imageCount} 张参考图，点击右下角「生成 3D 模型」即可开始建模
                    </span>
                    <span className="text-[10px] text-muted-foreground">{model.priceHint}</span>
                  </div>
                  {model.provider === 'hitem3d' && imageCount >= 2 ? (
                    <div className="space-y-1.5 border-t border-border/60 pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[10px] text-muted-foreground">多视图位图标识（可选，选中数量需与已传 {imageCount} 张图一致）：</span>
                        <div className="flex flex-wrap items-center gap-1">
                          {HITEM3D_VIEW_NAMES.map((viewName, idx) => {
                            const active = viewMaskDraft[idx] === '1';
                            return (
                              <button
                                key={viewName}
                                type="button"
                                onClick={() => toggleHitem3dView(idx)}
                                className={cn(
                                  'rounded border px-2 py-0.5 text-[10px] transition-colors',
                                  active ? 'border-primary/50 bg-primary/15 font-medium text-foreground' : 'border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground',
                                )}
                              >
                                {viewName}
                              </button>
                            );
                          })}
                          {viewMaskDraft ? (
                            <button
                              type="button"
                              onClick={() => { setViewMaskDraft(''); updateModel3dParams({ multi_images_bit: '' }); }}
                              className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                            >
                              自动
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {viewMaskDraft && [...viewMaskDraft].filter(c => c === '1').length !== imageCount ? (
                        <p className="text-[10px] text-amber-200/80">当前已勾选 {[...viewMaskDraft].filter(c => c === '1').length} 个视图，与 {imageCount} 张图片数量不一致（暂不会发送 multi_images_bit）。</p>
                      ) : m3p.multi_images_bit ? (
                        <p className="text-[10px] text-primary/90">已启用 multi_images_bit = {m3p.multi_images_bit}，图片按顺序对应上方所选视角。</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
              {model.provider === 'hitem3d' ? (
                <p className="flex flex-wrap items-center gap-1.5 text-[10px] leading-4 text-muted-foreground">
                  {storageConfigured ? (
                    <>已配置 {storageLabel}，提交 Hitem3D 时将自动上传参考图并发送可访问的 HTTPS 链接。</>
                  ) : (
                    <>
                      <span>数美 Hitem3D 推荐使用对象存储图片链接（未配置时尝试内联提交）。</span>
                      <button type="button" onClick={() => studio.setSettingsOpen(true)} className="text-primary underline-offset-2 hover:underline">前往配置 TOS / COS / OSS</button>
                    </>
                  )}
                </p>
              ) : null}
            </div>
          ) : audioMode && ap.taskType === 'dubbing' ? (
            <div className="space-y-3.5 px-4 py-4 sm:px-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="dubbing-language" className="text-[11px] font-medium text-muted-foreground">目标语种（30 语种）</Label>
                  <StudioSelect id="dubbing-language" label="翻配目标语种" value={ap.target_language} onChange={target_language => updateAudioParams({ target_language })} options={DUBBING_LANGUAGES.map(lang => ({ value: lang.code, label: `${lang.label} (${lang.code})` }))} className="h-9 bg-background/50 text-xs" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="dialogue-enhancement" className="text-[11px] font-medium text-muted-foreground">人声增强（免费）</Label>
                  <StudioSelect id="dialogue-enhancement" label="人声增强档位" value={ap.dialogue_enhancement} onChange={value => updateAudioParams({ dialogue_enhancement: value as DialogueEnhancement })} options={[{ value: 'off', label: '关闭 · 保持原背景' }, { value: 'low', label: '轻度 · 略压低背景' }, { value: 'medium', label: '中度 · 说话时减弱背景' }, { value: 'high', label: '高度 · 嘈杂现场突出人声' }]} className="h-9 bg-background/50 text-xs" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium text-muted-foreground">翻配方式</Label>
                  <div className="grid h-9 grid-cols-2 rounded-md border border-border bg-background/50 p-0.5">
                    <button type="button" id="dubbing-mode-auto" onClick={() => { setDubbingMode('auto'); if (ap.custom_subtitle_url) updateAudioParams({ custom_subtitle_url: '' }); }} className={cn('rounded text-[11px] transition-colors', dubbingMode === 'auto' ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                      自动翻译
                    </button>
                    <button type="button" id="dubbing-mode-subtitle" onClick={() => { setDubbingMode('subtitle'); if (ap.glossaries.length) updateAudioParams({ glossaries: [] }); }} className={cn('rounded text-[11px] transition-colors', dubbingMode === 'subtitle' ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                      按 SRT 字幕
                    </button>
                  </div>
                </div>
              </div>

              {dubbingMode === 'auto' ? (
                <div className="space-y-2 rounded-lg border border-border/70 bg-background/35 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-foreground/90">术语词 / 热词表（可选，最多 20 项）</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={ap.glossaries.length >= 20}
                      className="h-6 gap-1 px-2 text-[10px] text-muted-foreground hover:text-foreground"
                      onClick={() => updateAudioParams({ glossaries: [...ap.glossaries, { source: '', target: '' }] })}
                    >
                      <Plus className="size-3" />添加词对
                    </Button>
                  </div>
                  {ap.glossaries.length === 0 ? (
                    <p className="text-[10px] leading-5 text-muted-foreground">留空即可直接翻译配音。填入「源词 → 目标词」可指定专有名词译法；仅填源词作为热词提升识别准确率。</p>
                  ) : (
                    <div className="space-y-1.5">
                      {ap.glossaries.map((item, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <Input
                            value={item.source}
                            maxLength={50}
                            placeholder="源词（如：火山方舟）"
                            onChange={e => updateAudioParams({ glossaries: ap.glossaries.map((g, i) => i === idx ? { ...g, source: e.target.value } : g) })}
                            className="h-7 flex-1 bg-background/60 text-xs"
                          />
                          <span className="text-[10px] text-muted-foreground">→</span>
                          <Input
                            value={item.target || ''}
                            maxLength={50}
                            placeholder="目标译法（留空为热词）"
                            onChange={e => updateAudioParams({ glossaries: ap.glossaries.map((g, i) => i === idx ? { ...g, target: e.target.value } : g) })}
                            className="h-7 flex-1 bg-background/60 text-xs"
                          />
                          <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 text-muted-foreground" aria-label="移除该词对" onClick={() => updateAudioParams({ glossaries: ap.glossaries.filter((_, i) => i !== idx) })}>
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-2 rounded-lg border border-border/70 bg-background/35 p-3">
                  <Label htmlFor="dubbing-subtitle-url" className="text-[11px] font-medium text-foreground/90">目标语言 SRT 字幕地址（UTF-8）</Label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      id="dubbing-subtitle-url"
                      value={ap.custom_subtitle_url}
                      onChange={e => updateAudioParams({ custom_subtitle_url: e.target.value, glossaries: [] })}
                      placeholder="https://example.com/target.srt 或 tos://bucket/target.srt"
                      spellCheck={false}
                      className="h-8 flex-1 bg-background/60 font-mono text-xs"
                    />
                    <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 text-[11px]" onClick={() => subtitleInput.current?.click()}>
                      <Upload className="size-3.5" />上传 .srt
                    </Button>
                  </div>
                  <p className="text-[10px] leading-5 text-muted-foreground">模型将跳过自动翻译，严格按 SRT 字幕文本与时间轴配音（单句 ≤ 15 秒，语种需与所选目标语种一致）。</p>
                </div>
              )}
            </div>
          ) : <>
            <Label htmlFor="prompt" className="sr-only">{imageMode ? '图片提示词' : audioMode ? '音频提示词' : model3dMode ? '3D 英文提示词' : '视频提示词'}</Label>
            <Textarea id="prompt" ref={textarea} value={draft.prompt} onChange={e => studio.updateDraft(previous => ({ ...previous, prompt: e.target.value }))} rows={compact ? 2 : 3} maxLength={model3dMode ? 400 : 10000}
              placeholder={imageMode
                ? draft.assets.length ? '想怎样改变这张图？描述要修改的内容，以及想保留的细节…' : '描述你想看见的画面。主体、构图、光线与风格，一切由你定义…'
                : model3dMode
                  ? draft.assets.length ? '可选：用英文补充 3D 模型的结构、材质或风格细节（≤ 400 字符）…' : '用英文描述想生成的 3D 模型（≤ 400 字符），例如：Full-body quadrupedal mech robot with orange-black armor, PBR materials…'
                  : audioMode
                    ? ap.taskType === 'separate'
                      ? '描述需要拆分的音轨与边界，例如：请将这段音频分成三轨：所有人声和说话声一轨；所有背景音乐一轨；所有非音乐类音效一轨。'
                      : '写下角色台词、说话人特征、情绪节奏与音乐/音效。多参考音频可用 @音频1、@音频2 绑定音色，支持时间轴如 [0.0s:5.0s]…'
                    : '描述你的视频创意。场景、角色、镜头、声音，一切由你定义…'}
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
            {audioMode && ap.taskType === 'separate' && !draft.prompt.trim() ? (
              <div className="flex flex-wrap items-center gap-1.5 px-4 pb-3 sm:px-5">
                <span className="text-[10px] text-muted-foreground">快速模板：</span>
                {SEPARATE_PRESETS.map(preset => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => studio.updateDraft(previous => ({ ...previous, prompt: preset.prompt }))}
                    className="rounded-md border border-border/70 bg-secondary/40 px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            ) : null}
            {model3dMode ? (
              <p className={cn('px-4 pb-2.5 text-right text-[10px] tabular-nums sm:px-5', draft.prompt.length > 400 ? 'text-destructive' : 'text-muted-foreground')}>
                英文提示词 {draft.prompt.length} / 400
              </p>
            ) : draft.prompt.length > 300 ? <p className="px-4 pb-3 text-right text-[10px] tabular-nums text-muted-foreground sm:px-5">{draft.prompt.length} / 10,000</p> : null}
          </>}
        </CardContent>
        <Separator className="bg-border/70" />
        <CardFooter className="flex flex-wrap items-center justify-between gap-2 p-3 sm:flex-nowrap">
          <div className="flex w-full min-w-0 flex-wrap items-center gap-0.5 sm:w-auto sm:flex-nowrap">
            {imageMode ? <ImageOptions studio={studio} /> : audioMode ? <AudioOptions studio={studio} /> : model3dMode ? <Model3dOptions studio={studio} /> : <VideoOptions studio={studio} />}
            <div className="ml-auto flex shrink-0 items-center sm:ml-0">
              {videoMode ? <Tooltip><TooltipTrigger asChild><div className={cn('flex h-8 shrink-0 items-center gap-1.5 rounded-md px-1.5 sm:px-2', !model.audio && 'opacity-45')}>
                <Checkbox id="audio-toggle" aria-label="生成同步声音" disabled={!model.audio} checked={p.generate_audio} onCheckedChange={checked => studio.updateDraft(previous => ({ ...previous, parameters: { ...previous.parameters, generate_audio: checked === true } }))} className="size-3.5" />
                <Label htmlFor="audio-toggle" className="flex cursor-pointer items-center gap-1 whitespace-nowrap text-[10px] font-normal text-muted-foreground"><Volume2 className="hidden size-3.5 lg:block" />声音</Label>
              </div></TooltipTrigger><TooltipContent>{model.audio ? '生成与画面同步的声音' : '此模型仅生成无声视频'}</TooltipContent></Tooltip> : null}
              <Popover><PopoverTrigger asChild><Button type="button" variant="ghost" size="icon" id="more-options" aria-label="更多生成设置" className={cn('relative size-8 shrink-0 text-muted-foreground [&_svg]:size-3.5', hasVideoExtraOptions && 'text-foreground')}><Settings2 />{hasVideoExtraOptions ? <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" /> : null}</Button></PopoverTrigger>
                <PopoverContent side="top" align="end" className="w-72 rounded-lg p-4">
                  <p className="mb-3 text-xs font-medium">{model3dMode ? '模型规格说明' : '生成选项'}</p>
                  {model3dMode ? (
                    <div className="space-y-2 text-[11px] text-muted-foreground">
                      <div className="flex justify-between"><span>限流 RPM</span><span className="tabular-nums text-foreground">{model.rpm}</span></div>
                      <div className="flex justify-between"><span>最大并发</span><span className="tabular-nums text-foreground">{model.maxConcurrency}</span></div>
                      <div className="flex justify-between"><span>参考单价</span><span className="text-foreground">{model.priceHint}</span></div>
                      <Separator className="my-2.5" />
                      <p className="leading-5">{model.description}</p>
                      <p className="text-[10px] leading-4 text-muted-foreground/80">3D 生成通常需数分钟，产物链接 24 小时有效，完成后将自动保存并解压至本机。</p>
                    </div>
                  ) : <>
                    <div className="space-y-3">
                      {videoMode && model.outputFormats?.length > 1 ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <Label htmlFor="video-output-format" className="text-xs font-normal">输出格式</Label>
                            <StudioSelect
                              compact
                              id="video-output-format"
                              label="视频输出格式"
                              value={p.output_format || 'mp4'}
                              onChange={value => studio.updateDraft(previous => normalizeDraft({ ...previous, parameters: { ...previous.parameters, output_format: value as 'mp4' | 'mov' } }, studio.snapshot.config.models))}
                              options={[{ value: 'mp4', label: 'MP4 · 通用' }, { value: 'mov', label: 'MOV · 高色准' }]}
                              className="h-7 border border-border/70 bg-secondary/40 px-2 text-[11px]"
                            />
                          </div>
                          {p.output_format === 'mov' ? <p className="text-[10px] leading-4 text-muted-foreground">MOV 采用 H.264 yuv444p + PCM 高色准编码，适合后期调色/编辑，推荐使用 IINA、VLC 或 MPV 播放。</p> : null}
                        </div>
                      ) : null}
                      {videoMode && model.supportsReturnLastFrame ? (
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="return-last-frame" className="cursor-pointer text-xs font-normal">返回尾帧图像（便于续接下段）</Label>
                          <Checkbox id="return-last-frame" checked={Boolean(p.return_last_frame)} onCheckedChange={checked => studio.updateDraft(previous => normalizeDraft({ ...previous, parameters: { ...previous.parameters, return_last_frame: checked === true } }, studio.snapshot.config.models))} />
                        </div>
                      ) : null}
                      {videoMode && model.supportsWebSearch ? (
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="web-search" className="cursor-pointer text-xs font-normal">联网搜索（web_search）</Label>
                          <Checkbox id="web-search" checked={Boolean(p.web_search)} onCheckedChange={checked => studio.updateDraft(previous => normalizeDraft({ ...previous, parameters: { ...previous.parameters, web_search: checked === true } }, studio.snapshot.config.models))} />
                        </div>
                      ) : null}
                      <div className="flex items-center justify-between gap-3">
                        <Label htmlFor="watermark" className="cursor-pointer text-xs font-normal">{audioMode ? '添加音频水印' : '添加水印'}</Label>
                        <Checkbox id="watermark" checked={imageMode ? draft.imageParameters.watermark : audioMode ? ap.watermark : p.watermark} onCheckedChange={checked => studio.updateDraft(previous => imageMode ? { ...previous, imageParameters: { ...previous.imageParameters, watermark: checked === true } } : audioMode ? { ...previous, audioParameters: { ...previous.audioParameters, watermark: checked === true } } : { ...previous, parameters: { ...previous.parameters, watermark: checked === true } })} />
                      </div>
                    </div>
                    <Separator className="my-4" />
                    <p className="text-[11px] leading-5 text-muted-foreground">{model.description}</p>
                  </>}
                </PopoverContent>
              </Popover>
            </div>
          </div>
          <Button id="generate-button" type="submit" disabled={submitting || uploading > 0 || !studio.online} className="h-9 w-full gap-3 rounded-lg px-4 text-xs shadow-none sm:w-auto">
            {submitting || uploading
              ? <><LoaderCircle className="animate-spin" />{uploadingVideos > 0 ? `上传视频到 ${storageShortName} 中` : uploadingAudios > 0 ? '上传音频中' : uploading ? '上传素材中' : '正在提交'}</>
              : <>{submitLabel}<ArrowUpRight /></>}
          </Button>
        </CardFooter>
        {dragging ? <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-primary bg-card/95">{audioMode ? <AudioLines className="size-8 text-primary" /> : model3dMode ? <Box className="size-8 text-primary" /> : <ImagePlus className="size-8 text-primary" />}<p className="text-sm">{audioMode ? '放下 WAV / MP3 音频或参考视频' : model3dMode ? '放下参考图，开始生成 3D 资产' : supportsRefVideo ? '放下参考图、参考视频或参考音频，让灵感有迹可循' : '放下图片，让灵感有迹可循'}</p><p className="text-xs text-muted-foreground">{audioMode ? '自动按文件类型加入当前音频任务' : supportsRefVideo ? `最多 ${limit} 张图片、${videoLimit} 段视频${videoMode && model.maxAudioReferences ? `、${model.maxAudioReferences} 段音频` : ''}` : `最多 ${limit} 张图片`}</p></div> : null}
      </Card>
    </form>
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 px-1 pt-2.5 text-[9px] leading-4 text-muted-foreground/75"><span>{hint}</span><span className="shrink-0">{audioMode ? (ap.taskType === 'dubbing' ? '上传或引用视频后点击开始翻配' : 'Enter 发送 · Shift + Enter 换行') : model3dMode && !model3dAcceptsText ? `${pasteShortcut} 粘贴截图 · 拖拽或选择参考图后点击生成` : `${pasteShortcut} 粘贴截图 · Enter 发送 · Shift + Enter 换行`}</span></div>
    <input ref={fileInput} id="image-input" type="file" accept="image/jpeg,image/png,image/webp,image/gif" multiple hidden onChange={e => { if (e.target.files) studio.uploadFiles(e.target.files); e.target.value = ''; }} />
    <input ref={videoInput} id="video-input" type="file" accept="video/mp4,video/quicktime,.mp4,.mov" multiple hidden onChange={e => { if (e.target.files) studio.uploadVideos(e.target.files); e.target.value = ''; }} />
    <input ref={audioInput} id="audio-input" type="file" accept="audio/wav,audio/mpeg,.wav,.mp3" multiple hidden onChange={e => { if (e.target.files) studio.uploadAudios(e.target.files); e.target.value = ''; }} />
    <input ref={subtitleInput} id="subtitle-input" type="file" accept=".srt,text/plain" hidden onChange={e => { const f = e.target.files?.[0]; if (f) void studio.uploadSubtitle(f); e.target.value = ''; }} />
    <HistoryImagePicker open={historyPickerOpen} onOpenChange={setHistoryPickerOpen} studio={studio} onUploadLocal={() => fileInput.current?.click()} />
    <VoicePickerDialog open={voicePickerOpen} onOpenChange={setVoicePickerOpen} studio={studio} />
  </section>;
}
