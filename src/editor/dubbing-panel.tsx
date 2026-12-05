import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Download,
  Film,
  Gauge,
  History,
  LoaderCircle,
  Mic,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { toast } from 'sonner';
import { PRESET_VOICES } from '../../public/models.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';
import { useVoicePreview } from '@/hooks/use-voice-preview';
import {
  clamp,
  computeTimelineLayout,
  estimateCharRange,
  formatFileSize,
  formatShortSeconds,
  getDubMetrics,
  getMediaMap,
  roundTime,
} from '@/editor/timeline-math';
import { RefVoiceDialog } from '@/editor/ref-voice-dialog';
import type {
  DubClip,
  DuckingMode,
  EditorMedia,
  EditorRefVoice,
  EditorSelection,
  ExportRecord,
  TimelineRange,
  VideoClip,
} from '@/editor/types';
import type { RegisteredVoice } from '@/types';
import { cn } from '@/lib/utils';

type DubRequestPayload = {
  startTime: number;
  endTime: number;
  text: string;
  voiceUri: string;
  voiceName: string;
  speechRate: number;
  loudnessRate: number;
  pitchRate: number;
  duckingMode: DuckingMode;
  duckingLevel: number;
  clipId?: string;
};

type Props = {
  media: EditorMedia[];
  videoClips: VideoClip[];
  dubClips: DubClip[];
  exports: ExportRecord[];
  voices: RegisteredVoice[];
  refVoices: EditorRefVoice[];
  hasApiKey: boolean;
  range: TimelineRange | null;
  selection: EditorSelection;
  dubInputRef: React.RefObject<HTMLTextAreaElement | null>;
  getPlayheadTime: () => number;
  onRangeChange: (range: TimelineRange | null) => void;
  onSelectionChange: (sel: EditorSelection) => void;
  onPlayRange: (start: number, end: number) => void;
  onGenerateDub: (payload: DubRequestPayload) => Promise<void>;
  onCancelDub: (jobId: string) => Promise<void>;
  onUpdateDubClip: (clipId: string, patch: Partial<DubClip>, commit?: boolean) => void;
  onDeleteDubClip: (clipId: string) => Promise<void>;
  onSoloPreviewDub: (clip: DubClip) => Promise<void>;
  soloPlayingClipId: string | null;
  onUpdateVideoClip: (clipId: string, patch: Partial<VideoClip>, commit?: boolean) => void;
  onUploadRefVoice: (file: File, name: string, alsoRegisterCloud: boolean) => Promise<EditorRefVoice | null>;
  onExtractRefVoice: (start: number, end: number, name: string) => Promise<EditorRefVoice | null>;
  onDeleteRefVoice: (id: string) => Promise<void>;
  onOpenSettings: () => void;
  onPreviewExport: (exp: ExportRecord) => void;
  onDeleteExport: (exportId: string) => Promise<void>;
  onCancelExport: (exportId: string) => Promise<void>;
};

type PanelTab = 'dub' | 'clip' | 'exports';

const DUCKING_OPTIONS: { value: DuckingMode; label: string; desc: string }[] = [
  { value: 'duck', label: '闪避原声', desc: '配音时自动压低视频原声，保留环境氛围' },
  { value: 'mute', label: '替换原声', desc: '配音区间将原视频声音平滑静音' },
  { value: 'mix', label: '直接叠加', desc: '原声与配音按各自轨道音量直接混合' },
];

export function DubbingPanel({
  media,
  videoClips,
  dubClips,
  exports,
  voices,
  refVoices,
  hasApiKey,
  range,
  selection,
  dubInputRef,
  getPlayheadTime,
  onRangeChange,
  onSelectionChange,
  onPlayRange,
  onGenerateDub,
  onCancelDub,
  onUpdateDubClip,
  onDeleteDubClip,
  onSoloPreviewDub,
  soloPlayingClipId,
  onUpdateVideoClip,
  onUploadRefVoice,
  onExtractRefVoice,
  onDeleteRefVoice,
  onOpenSettings,
  onPreviewExport,
  onDeleteExport,
  onCancelExport,
}: Props) {
  const [tab, setTab] = useState<PanelTab>('dub');
  const [text, setText] = useState('');
  const [voiceUri, setVoiceUri] = useState(`speaker://${PRESET_VOICES[0].id}`);
  const [speechRate, setSpeechRate] = useState(0);
  const [loudnessRate, setLoudnessRate] = useState(0);
  const [pitchRate, setPitchRate] = useState(0);
  const [duckingMode, setDuckingMode] = useState<DuckingMode>('duck');
  const [duckingLevel, setDuckingLevel] = useState(0.2);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [refVoiceDialogOpen, setRefVoiceDialogOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceQuery, setVoiceQuery] = useState('');
  const [startInput, setStartInput] = useState('0');
  const [endInput, setEndInput] = useState('3');
  const voicePreview = useVoicePreview();

  const layout = useMemo(() => computeTimelineLayout(videoClips), [videoClips]);
  const mediaMap = useMemo(() => getMediaMap(media), [media]);

  const selectedDub = selection.type === 'dub' ? dubClips.find(c => c.id === selection.clipId) || null : null;
  const selectedVideo = selection.type === 'video' ? layout.items.find(c => c.id === selection.clipId) || null : null;

  // 选中配音片段时自动切到配音/属性页并回填文本和音色，方便一键重生成
  useEffect(() => {
    if (selectedDub) {
      setTab('dub');
      const take = getDubMetrics(selectedDub).take;
      if (take) {
        setText(take.text);
        if (take.voiceUri) setVoiceUri(take.voiceUri);
        setSpeechRate(take.speechRate || 0);
        setLoudnessRate(take.loudnessRate || 0);
        setPitchRate(take.pitchRate || 0);
      } else if (selectedDub.pendingText) {
        setText(selectedDub.pendingText);
      }
      setDuckingMode(selectedDub.duckingMode || 'duck');
      setDuckingLevel(selectedDub.duckingLevel ?? 0.2);
    }
  }, [selectedDub?.id]);

  // 有新的导出开始时自动高亮导出角标
  const exportingCount = exports.filter(e => e.status === 'exporting').length;

  // 若当前选中的本地参考音色被删除，自动回退到首个预置音色
  useEffect(() => {
    if (voiceUri.startsWith('local-ref://') && !refVoices.some(v => v.uri === voiceUri)) {
      setVoiceUri(`speaker://${PRESET_VOICES[0].id}`);
    }
  }, [refVoices, voiceUri]);

  const voiceOptions = useMemo(() => {
    const q = voiceQuery.trim().toLowerCase();
    const uploaded = refVoices
      .map(v => ({
        id: v.id,
        uri: v.uri,
        url: v.url,
        name: v.name,
        subtitle: `${v.duration.toFixed(1)}s · ${v.source === 'extract' ? '从视频提取' : '本地上传参考音频'}`,
      }))
      .filter(v => !q || v.name.toLowerCase().includes(q) || v.subtitle.toLowerCase().includes(q));
    const custom = voices
      .map(v => ({
        uri: v.uri,
        name: v.description ? v.description.slice(0, 18) : v.filename,
        subtitle: v.description || '已注册云端克隆音色',
        badge: '已注册',
      }))
      .filter(v => !q || v.name.toLowerCase().includes(q) || v.subtitle.toLowerCase().includes(q));
    const presets = PRESET_VOICES
      .map(v => ({
        uri: `speaker://${v.id}`,
        name: `${v.name} · ${v.category}`,
        shortName: v.name,
        subtitle: v.description,
        badge: v.category,
      }))
      .filter(v => !q || v.name.toLowerCase().includes(q) || v.subtitle.toLowerCase().includes(q) || v.uri.toLowerCase().includes(q));
    return { uploaded, custom, presets };
  }, [refVoices, voices, voiceQuery]);

  const selectedRefVoice = useMemo(() => refVoices.find(v => v.uri === voiceUri) || null, [refVoices, voiceUri]);

  const selectedVoiceDisplay = useMemo(() => {
    if (selectedRefVoice) return `${selectedRefVoice.name} · 我的参考音色`;
    const custom = voices.find(v => v.uri === voiceUri);
    if (custom) return `${custom.description ? custom.description.slice(0, 18) : custom.filename} · 已注册`;
    const preset = PRESET_VOICES.find(v => `speaker://${v.id}` === voiceUri);
    return preset ? `${preset.name} · ${preset.category}` : '选择音色';
  }, [selectedRefVoice, voiceUri, voices]);

  const selectedVoiceName = useMemo(() => {
    if (selectedRefVoice) return selectedRefVoice.name;
    const custom = voices.find(v => v.uri === voiceUri);
    if (custom) return custom.description ? custom.description.slice(0, 20) : custom.filename;
    const preset = PRESET_VOICES.find(v => `speaker://${v.id}` === voiceUri);
    return preset?.name || '默认音色';
  }, [selectedRefVoice, voiceUri, voices]);

  const hasVideoAudio = useMemo(() => layout.items.some(c => mediaMap.get(c.mediaId)?.hasAudio), [layout.items, mediaMap]);

  const activeRange = useMemo<TimelineRange>(() => {
    if (range && range.end > range.start) return range;
    const dur = layout.totalDuration;
    if (dur <= 0) return { start: 0, end: 3 };
    const start = clamp(roundTime(getPlayheadTime(), 2), 0, Math.max(0, dur - 0.2));
    const end = roundTime(Math.min(dur, start + Math.min(4, dur - start)), 2);
    return { start, end: Math.max(start + 0.2, end) };
  }, [range, layout.totalDuration, getPlayheadTime]);

  const rangeDuration = Math.max(0.1, roundTime(activeRange.end - activeRange.start, 2));
  const charGuide = useMemo(() => estimateCharRange(rangeDuration, speechRate), [rangeDuration, speechRate]);
  const currentCharCount = text.replace(/\s+/g, '').length;

  useEffect(() => {
    setStartInput(String(activeRange.start));
    setEndInput(String(activeRange.end));
  }, [activeRange.start, activeRange.end]);

  function commitRangeField(field: 'start' | 'end', raw: string) {
    const trimmed = raw.trim();
    if (trimmed === '') {
      if (field === 'start') setStartInput(String(activeRange.start));
      else setEndInput(String(activeRange.end));
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      if (field === 'start') setStartInput(String(activeRange.start));
      else setEndInput(String(activeRange.end));
      return;
    }
    const maxDur = Math.max(layout.totalDuration, 0.5);
    if (field === 'start') {
      const start = clamp(roundTime(num, 2), 0, Math.max(0, maxDur - 0.1));
      const end = Math.max(roundTime(start + 0.1, 2), Math.min(maxDur, activeRange.end));
      onRangeChange({ start, end });
    } else {
      const end = clamp(roundTime(num, 2), 0.1, maxDur);
      const start = Math.min(activeRange.start, roundTime(end - 0.1, 2));
      onRangeChange({ start: Math.max(0, start), end });
    }
  }

  function handleRangeInputChange(field: 'start' | 'end', raw: string) {
    if (field === 'start') setStartInput(raw);
    else setEndInput(raw);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.endsWith('.')) return;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return;
    const maxDur = Math.max(layout.totalDuration, 0.5);
    if (field === 'start' && num <= maxDur - 0.1) {
      const start = roundTime(num, 2);
      const end = Math.max(roundTime(start + 0.1, 2), Math.min(maxDur, activeRange.end));
      onRangeChange({ start, end });
    } else if (field === 'end' && num >= 0.1 && num <= maxDur) {
      const end = roundTime(num, 2);
      if (end > activeRange.start + 0.05) {
        onRangeChange({ start: activeRange.start, end });
      }
    }
  }

  async function handleSubmitDub(regenerateClipId?: string) {
    if (submitting) return;
    if (!hasApiKey) {
      onOpenSettings();
      toast.info('请先在工作台设置中填写 ARK API Key。');
      return;
    }
    const cleanText = text.trim();
    if (!cleanText) {
      toast.error('请先输入该段落的配音台词文字。');
      dubInputRef.current?.focus();
      return;
    }
    if (layout.totalDuration <= 0) {
      toast.error('请先载入至少一段视频。');
      return;
    }
    const start = regenerateClipId && selectedDub ? selectedDub.startTime : activeRange.start;
    const end = regenerateClipId && selectedDub ? selectedDub.targetEnd : activeRange.end;
    if (end <= start + 0.05) {
      toast.error('选区结束时间必须大于开始时间。');
      return;
    }
    setSubmitting(true);
    try {
      await onGenerateDub({
        startTime: start,
        endTime: end,
        text: cleanText,
        voiceUri,
        voiceName: selectedVoiceName,
        speechRate,
        loudnessRate,
        pitchRate,
        duckingMode,
        duckingLevel,
        ...(regenerateClipId ? { clipId: regenerateClipId } : {}),
      });
      if (!regenerateClipId) {
        setText('');
      }
    } finally {
      setSubmitting(false);
    }
  }

  const dubMetrics = selectedDub ? getDubMetrics(selectedDub) : null;

  return (
    <aside className="flex h-full w-full shrink-0 flex-col border-l border-border/70 bg-card/65 lg:w-[356px] xl:w-[384px]">
      {/* 顶部 Tab 切换 */}
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border/70 px-3">
        {([
          { id: 'dub', label: '段落配音', icon: Mic, badge: dubClips.length || null },
          { id: 'clip', label: '画面片段', icon: Film, badge: videoClips.length || null },
          { id: 'exports', label: '导出成品', icon: Download, badge: exports.length || null },
        ] as const).map(item => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              id={`editor-panel-tab-${item.id}`}
              type="button"
              onClick={() => setTab(item.id)}
              className={cn(
                'inline-flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-[11px] font-medium transition-colors',
                active ? 'bg-primary/15 text-foreground ring-1 ring-primary/35' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon className={cn('size-3.5', active && 'text-primary')} />
              <span>{item.label}</span>
              {item.badge ? (
                <span className={cn('rounded-full px-1.5 py-0 text-[9px] tabular-nums', item.id === 'exports' && exportingCount > 0 ? 'bg-primary text-primary-foreground' : 'bg-secondary text-muted-foreground')}>
                  {item.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 p-4">
          {tab === 'dub' ? (
            <>
              {/* 选中已有配音片段时的编辑检查器 */}
              {selectedDub && dubMetrics ? (
                <div className="space-y-3 rounded-lg border border-primary/35 bg-primary/[0.04] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Mic className="size-3.5 text-primary" />
                      <span className="text-xs font-medium">正在编辑已选配音</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        onSelectionChange({ type: 'none' });
                        setText('');
                      }}
                      className="h-6 gap-1 px-2 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      <Plus className="size-3" />
                      新建配音
                    </Button>
                  </div>

                  {selectedDub.status === 'generating' ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-primary/25 bg-background/60 px-3 py-2.5 text-xs">
                      <span className="flex items-center gap-2 text-primary">
                        <LoaderCircle className="size-3.5 animate-spin" />
                        正在调用 Seed Audio 生成配音…
                      </span>
                      {selectedDub.jobId ? (
                        <Button type="button" variant="ghost" size="sm" onClick={() => void onCancelDub(selectedDub.jobId!)} className="h-6 px-2 text-[10px] text-destructive">
                          取消
                        </Button>
                      ) : null}
                    </div>
                  ) : selectedDub.status === 'failed' ? (
                    <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-[11px] leading-5 text-destructive">
                      {selectedDub.error || '配音生成失败，请修改台词后重试。'}
                    </div>
                  ) : (
                    <>
                      {/* 时长对比 & 超出选区可视化警告 + 一键变速贴合 */}
                      <div className={cn(
                        'space-y-2 rounded-md border p-2.5',
                        dubMetrics.isOverflowing
                          ? 'border-amber-400/45 bg-amber-500/10'
                          : 'border-border/70 bg-background/50',
                      )}>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-muted-foreground">配音有效时长 / 目标选区</span>
                          <span className="font-mono tabular-nums text-foreground">
                            {dubMetrics.effectiveDuration.toFixed(2)}s / {dubMetrics.targetDuration.toFixed(2)}s
                          </span>
                        </div>
                        {dubMetrics.isOverflowing ? (
                          <div className="flex items-start gap-1.5 text-[11px] leading-4 text-amber-200">
                            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
                            <span>
                              当前自然语速超出选区 <strong>+{dubMetrics.overflowSeconds.toFixed(2)}s</strong>（已在时间轴标出琥珀色警示带），可拖动调整或一键变速贴合。
                            </span>
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          {Math.abs(dubMetrics.effectiveDuration - dubMetrics.targetDuration) > 0.08 ? (
                            <Button
                              id="editor-fit-speed-btn"
                              type="button"
                              size="sm"
                              variant={dubMetrics.isOverflowing ? 'default' : 'secondary'}
                              onClick={() => onUpdateDubClip(selectedDub.id, { playbackRate: dubMetrics.fitRate }, true)}
                              className="h-7 gap-1 px-2.5 text-[11px] shadow-none"
                            >
                              <Gauge className="size-3" />
                              一键变速贴合 ({dubMetrics.fitRate.toFixed(2)}x)
                            </Button>
                          ) : (
                            <Badge variant="outline" className="border-emerald-400/35 bg-emerald-400/10 text-[10px] font-normal text-emerald-300">
                              <Check className="mr-1 size-3" />已贴合选区
                            </Badge>
                          )}
                          {Math.abs(selectedDub.playbackRate - 1) >= 0.02 ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => onUpdateDubClip(selectedDub.id, { playbackRate: 1 }, true)}
                              className="h-7 gap-1 px-2 text-[11px]"
                            >
                              <RotateCcw className="size-3" />
                              恢复原速 1.0x
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void onSoloPreviewDub(selectedDub)}
                            className="ml-auto h-7 gap-1 px-2 text-[11px]"
                          >
                            {soloPlayingClipId === selectedDub.id ? <Square className="size-3 fill-current" /> : <Play className="size-3 fill-current" />}
                            {soloPlayingClipId === selectedDub.id ? '停止' : '试听'}
                          </Button>
                        </div>
                        {dubMetrics.isOverflowing && !dubMetrics.fitRateComfortable ? (
                          <p className="text-[10px] text-amber-200/80">
                            提示：贴合所需倍率较大（{dubMetrics.fitRate.toFixed(2)}x），建议适当精简台词或拉长选区获得更自然听感。
                          </p>
                        ) : null}
                      </div>

                      {/* 起止位置、倍率、音量、原声处理 */}
                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <Label className="text-[10px] text-muted-foreground">起始时间 (秒)</Label>
                          <Input
                            type="number"
                            step={0.1}
                            min={0}
                            max={Math.max(0, layout.totalDuration)}
                            value={selectedDub.startTime}
                            onChange={e => {
                              const v = Number(e.target.value);
                              if (Number.isFinite(v) && v >= 0) onUpdateDubClip(selectedDub.id, { startTime: roundTime(v, 3) }, true);
                            }}
                            className="h-7 bg-background/70 font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1">
                          <div className="flex items-center justify-between">
                            <Label className="text-[10px] text-muted-foreground">播放倍速</Label>
                            <span className="font-mono text-[10px] text-primary">{selectedDub.playbackRate.toFixed(2)}x</span>
                          </div>
                          <input
                            type="range"
                            min={0.5}
                            max={2.0}
                            step={0.02}
                            value={selectedDub.playbackRate}
                            onChange={e => onUpdateDubClip(selectedDub.id, { playbackRate: roundTime(Number(e.target.value), 2) }, true)}
                            className="mt-2 h-1 w-full accent-[#aaff03]"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <Label className="text-[10px] text-muted-foreground">配音音量</Label>
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">{Math.round(selectedDub.volume * 100)}%</span>
                            <button
                              type="button"
                              onClick={() => onUpdateDubClip(selectedDub.id, { muted: !selectedDub.muted }, true)}
                              className="text-muted-foreground hover:text-foreground"
                              title={selectedDub.muted ? '取消静音' : '静音此配音'}
                            >
                              {selectedDub.muted ? <VolumeX className="size-3.5 text-destructive" /> : <Volume2 className="size-3.5" />}
                            </button>
                          </div>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={2}
                          step={0.05}
                          value={selectedDub.muted ? 0 : selectedDub.volume}
                          onChange={e => onUpdateDubClip(selectedDub.id, { volume: roundTime(Number(e.target.value), 2), muted: false }, true)}
                          className="h-1 w-full accent-[#aaff03]"
                        />
                      </div>

                      {/* 原声闪避模式 */}
                      <div className="space-y-1.5">
                        <Label className="text-[10px] text-muted-foreground">配音时原视频声音处理</Label>
                        <div className="grid grid-cols-3 gap-1">
                          {DUCKING_OPTIONS.map(opt => (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => {
                                setDuckingMode(opt.value);
                                onUpdateDubClip(selectedDub.id, { duckingMode: opt.value }, true);
                              }}
                              className={cn(
                                'h-7 rounded border text-[10px] transition-colors',
                                selectedDub.duckingMode === opt.value
                                  ? 'border-primary/50 bg-primary/15 text-foreground'
                                  : 'border-border/70 bg-background/40 text-muted-foreground hover:text-foreground',
                              )}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                        {selectedDub.duckingMode === 'duck' ? (
                          <div className="flex items-center gap-2 pt-0.5">
                            <span className="text-[10px] text-muted-foreground">原声保留比例</span>
                            <input
                              type="range"
                              min={0}
                              max={0.8}
                              step={0.05}
                              value={selectedDub.duckingLevel}
                              onChange={e => {
                                const val = roundTime(Number(e.target.value), 2);
                                setDuckingLevel(val);
                                onUpdateDubClip(selectedDub.id, { duckingLevel: val }, true);
                              }}
                              className="h-1 flex-1 accent-[#aaff03]"
                            />
                            <span className="w-8 text-right font-mono text-[10px] tabular-nums">{Math.round(selectedDub.duckingLevel * 100)}%</span>
                          </div>
                        ) : null}
                      </div>

                      {/* 多版本历史 Takes 切换 */}
                      {selectedDub.takes.length > 1 ? (
                        <div className="space-y-1.5">
                          <Label className="flex items-center gap-1 text-[10px] text-muted-foreground">
                            <History className="size-3" />
                            历史生成版本 ({selectedDub.takes.length})
                          </Label>
                          <div className="space-y-1">
                            {selectedDub.takes.map((take, idx) => {
                              const active = take.id === selectedDub.activeTakeId;
                              return (
                                <button
                                  key={take.id}
                                  type="button"
                                  onClick={() => onUpdateDubClip(selectedDub.id, { activeTakeId: take.id, trimStart: 0, trimEnd: take.duration, playbackRate: 1 }, true)}
                                  className={cn(
                                    'flex w-full items-center justify-between gap-2 rounded border px-2 py-1.5 text-left text-[10px] transition-colors',
                                    active ? 'border-primary/50 bg-primary/10 text-foreground' : 'border-border/60 bg-background/40 text-muted-foreground hover:text-foreground',
                                  )}
                                >
                                  <span className="truncate">v{selectedDub.takes.length - idx} · {take.voiceName} · {take.text.slice(0, 14)}</span>
                                  <span className="shrink-0 font-mono tabular-nums">{take.duration.toFixed(2)}s</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}

                      <div className="flex justify-end pt-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => void onDeleteDubClip(selectedDub.id)}
                          className="h-7 gap-1 px-2 text-[11px] text-destructive hover:bg-destructive/15 hover:text-destructive"
                        >
                          <Trash2 className="size-3" />
                          删除此配音
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              ) : null}

              {/* 选区设置 + 配音生成表单 */}
              <div className="space-y-3">
                {!selectedDub ? (
                  <div className="space-y-2 rounded-lg border border-border/80 bg-background/45 p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium">选中配音段落</span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={layout.totalDuration <= 0}
                          onClick={() => onPlayRange(activeRange.start, activeRange.end)}
                          className="h-6 gap-1 px-2 text-[10px] text-primary hover:bg-primary/10"
                        >
                          <Play className="size-2.5 fill-current" />
                          试听选区
                        </Button>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <Label htmlFor="dub-range-start" className="text-[10px] text-muted-foreground">开始秒数 (s)</Label>
                        <Input
                          id="dub-range-start"
                          type="number"
                          step={0.1}
                          min={0}
                          max={Math.max(0, layout.totalDuration)}
                          value={startInput}
                          onChange={e => handleRangeInputChange('start', e.target.value)}
                          onBlur={e => commitRangeField('start', e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') commitRangeField('start', e.currentTarget.value); }}
                          className="h-8 bg-background/70 font-mono text-xs"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="dub-range-end" className="text-[10px] text-muted-foreground">结束秒数 (s)</Label>
                        <Input
                          id="dub-range-end"
                          type="number"
                          step={0.1}
                          min={0.1}
                          max={Math.max(0.5, layout.totalDuration)}
                          value={endInput}
                          onChange={e => handleRangeInputChange('end', e.target.value)}
                          onBlur={e => commitRangeField('end', e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') commitRangeField('end', e.currentTarget.value); }}
                          className="h-8 bg-background/70 font-mono text-xs"
                        />
                      </div>
                    </div>
                    <p className="text-[10px] text-muted-foreground">
                      选区时长 <span className="font-mono text-foreground">{rangeDuration.toFixed(2)}s</span> · 也可直接在下方时间轴拖动框选或按 <kbd className="rounded border border-border px-1">I</kbd>/<kbd className="rounded border border-border px-1">O</kbd> 定位
                    </p>
                  </div>
                ) : null}

                {/* 配音台词输入 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="editor-dub-text" className="text-xs font-medium">
                      {selectedDub ? '修改台词并生成新版本' : '输入这段视频的配音文字'}
                    </Label>
                    <span className={cn('text-[10px] tabular-nums', currentCharCount > charGuide.max * 1.25 ? 'text-amber-300' : 'text-muted-foreground')}>
                      {currentCharCount} 字 · 建议 {charGuide.min}–{charGuide.max} 字
                    </span>
                  </div>
                  <Textarea
                    ref={dubInputRef}
                    id="editor-dub-text"
                    rows={4}
                    value={text}
                    onChange={e => setText(e.target.value)}
                    placeholder="输入你希望在这一段画面中说出的台词或旁白，例如：推开这扇门，城市灯火在夜色里缓缓点亮…"
                    className="resize-none bg-background/70 text-xs leading-5 shadow-none"
                  />
                </div>

                {/* 音色选择 + 上传参考音色 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="editor-voice-select" className="text-xs font-medium">选择音色</Label>
                    <button
                      id="editor-upload-ref-voice-btn"
                      type="button"
                      onClick={() => setRefVoiceDialogOpen(true)}
                      className="inline-flex items-center gap-1 text-[10px] font-medium text-primary hover:underline"
                    >
                      <Upload className="size-3" />
                      上传参考音色
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Popover open={voiceOpen} onOpenChange={open => { setVoiceOpen(open); if (!open) setVoiceQuery(''); }}>
                      <PopoverTrigger asChild>
                        <button
                          id="editor-voice-select"
                          type="button"
                          role="combobox"
                          aria-expanded={voiceOpen}
                          aria-label="选择音色"
                          className="flex h-9 min-w-0 flex-1 items-center justify-between gap-2 whitespace-nowrap rounded-md border border-input bg-background/50 px-3 py-2 text-xs text-foreground shadow-none outline-none transition-colors hover:bg-background/70 focus-visible:ring-1 focus-visible:ring-ring/50"
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
                            <Mic className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate">{selectedVoiceDisplay}</span>
                          </span>
                          <ChevronDown className={cn('size-4 shrink-0 opacity-50 transition-transform', voiceOpen && 'rotate-180')} />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        align="start"
                        sideOffset={5}
                        collisionPadding={12}
                        className="w-[var(--radix-popover-trigger-width)] min-w-[290px] overflow-hidden border-border/80 bg-popover p-0 text-popover-foreground shadow-xl"
                      >
                        <div className="space-y-1.5 border-b border-border/60 p-1.5">
                          <div className="relative">
                            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
                            <input
                              type="text"
                              value={voiceQuery}
                              onChange={e => setVoiceQuery(e.target.value)}
                              placeholder="搜索音色名或风格，点击右侧 ▶ 直接试听…"
                              className="h-7 w-full rounded bg-background/60 pl-7 pr-2 text-[11px] text-foreground outline-none placeholder:text-muted-foreground/70"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => { setVoiceOpen(false); setRefVoiceDialogOpen(true); }}
                            className="flex h-7 w-full items-center justify-center gap-1.5 rounded border border-dashed border-primary/40 bg-primary/8 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15"
                          >
                            <Upload className="size-3" />
                            上传自己的参考音色（音频 / 视频提取）
                          </button>
                        </div>
                        <div className="max-h-64 overflow-y-auto p-1">
                          {voiceOptions.uploaded.length > 0 ? (
                            <div className="pb-1">
                              <div className="px-2 py-1.5 text-[10px] font-medium text-primary/90">我上传的参考音色</div>
                              {voiceOptions.uploaded.map(v => {
                                const selected = v.uri === voiceUri;
                                const isLoading = voicePreview.loadingUri === v.uri;
                                const isPlaying = voicePreview.playingUri === v.uri;
                                return (
                                  <div
                                    key={v.uri}
                                    className={cn(
                                      'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors',
                                      selected ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                                    )}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => { setVoiceUri(v.uri); setVoiceOpen(false); }}
                                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                    >
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate font-medium">{v.name}</span>
                                        <span className="block truncate text-[10px] text-muted-foreground">{v.subtitle}</span>
                                      </span>
                                      {selected ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
                                    </button>
                                    <button
                                      type="button"
                                      title={isPlaying ? '停止试听' : '试听原声（0 费用秒播）'}
                                      aria-label={isPlaying ? `停止试听 ${v.name}` : `试听 ${v.name}`}
                                      onClick={e => { e.stopPropagation(); void voicePreview.toggle(v.uri, v.url); }}
                                      className={cn(
                                        'flex size-6 shrink-0 items-center justify-center rounded-full border transition-colors',
                                        isPlaying
                                          ? 'border-primary/60 bg-primary/20 text-primary'
                                          : 'border-border/70 bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-primary',
                                      )}
                                    >
                                      {isLoading ? <LoaderCircle className="size-3 animate-spin" /> : isPlaying ? <Square className="size-2.5 fill-current" /> : <Play className="ml-0.5 size-2.5 fill-current" />}
                                    </button>
                                    <button
                                      type="button"
                                      title="删除该参考音色"
                                      aria-label={`删除 ${v.name}`}
                                      onClick={e => { e.stopPropagation(); void onDeleteRefVoice(v.id); }}
                                      className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-destructive/15 hover:text-destructive"
                                    >
                                      <Trash2 className="size-3" />
                                    </button>
                                  </div>
                                );
                              })}
                              <Separator className="my-1 bg-border/60" />
                            </div>
                          ) : null}

                          {voiceOptions.custom.length > 0 ? (
                            <div className="pb-1">
                              <div className="px-2 py-1.5 text-[10px] font-medium text-muted-foreground">我的已注册云端音色</div>
                              {voiceOptions.custom.map(v => {
                                const selected = v.uri === voiceUri;
                                const isLoading = voicePreview.loadingUri === v.uri;
                                const isPlaying = voicePreview.playingUri === v.uri;
                                return (
                                  <div
                                    key={v.uri}
                                    className={cn(
                                      'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors',
                                      selected ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                                    )}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => { setVoiceUri(v.uri); setVoiceOpen(false); }}
                                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                    >
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate font-medium">{v.name}</span>
                                        <span className="block truncate text-[10px] text-muted-foreground">{v.subtitle}</span>
                                      </span>
                                      {selected ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
                                    </button>
                                    <button
                                      type="button"
                                      title={isPlaying ? '停止试听' : '试听音色（首次生成后本地缓存秒播）'}
                                      aria-label={isPlaying ? `停止试听 ${v.name}` : `试听 ${v.name}`}
                                      onClick={e => { e.stopPropagation(); void voicePreview.toggle(v.uri); }}
                                      className={cn(
                                        'flex size-6 shrink-0 items-center justify-center rounded-full border transition-colors',
                                        isPlaying
                                          ? 'border-primary/60 bg-primary/20 text-primary'
                                          : 'border-border/70 bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-primary',
                                      )}
                                    >
                                      {isLoading ? <LoaderCircle className="size-3 animate-spin" /> : isPlaying ? <Square className="size-2.5 fill-current" /> : <Play className="ml-0.5 size-2.5 fill-current" />}
                                    </button>
                                  </div>
                                );
                              })}
                              <Separator className="my-1 bg-border/60" />
                            </div>
                          ) : null}

                          {voiceOptions.presets.length > 0 ? (
                            <div>
                              <div className="px-2 py-1.5 text-[10px] font-medium text-muted-foreground">豆包 2.0 精选预置音色</div>
                              {voiceOptions.presets.map(v => {
                                const selected = v.uri === voiceUri;
                                const isLoading = voicePreview.loadingUri === v.uri;
                                const isPlaying = voicePreview.playingUri === v.uri;
                                return (
                                  <div
                                    key={v.uri}
                                    className={cn(
                                      'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors',
                                      selected ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                                    )}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => { setVoiceUri(v.uri); setVoiceOpen(false); }}
                                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                    >
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate">{v.name}</span>
                                        <span className="block truncate text-[10px] text-muted-foreground">{v.subtitle}</span>
                                      </span>
                                      {selected ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
                                    </button>
                                    <button
                                      type="button"
                                      title={isPlaying ? '停止试听' : '试听音色（首次生成后本地缓存秒播）'}
                                      aria-label={isPlaying ? `停止试听 ${v.shortName}` : `试听 ${v.shortName}`}
                                      onClick={e => { e.stopPropagation(); void voicePreview.toggle(v.uri); }}
                                      className={cn(
                                        'flex size-6 shrink-0 items-center justify-center rounded-full border transition-colors',
                                        isPlaying
                                          ? 'border-primary/60 bg-primary/20 text-primary'
                                          : 'border-border/70 bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-primary',
                                      )}
                                    >
                                      {isLoading ? <LoaderCircle className="size-3 animate-spin" /> : isPlaying ? <Square className="size-2.5 fill-current" /> : <Play className="ml-0.5 size-2.5 fill-current" />}
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}

                          {voiceOptions.uploaded.length === 0 && voiceOptions.custom.length === 0 && voiceOptions.presets.length === 0 ? (
                            <p className="py-6 text-center text-[11px] text-muted-foreground">没有找到匹配的音色</p>
                          ) : null}
                        </div>
                      </PopoverContent>
                    </Popover>

                    <Button
                      id="editor-voice-preview-btn"
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void voicePreview.toggle(voiceUri, selectedRefVoice?.url)}
                      title={voicePreview.playingUri === voiceUri ? '停止试听' : '试听当前选中音色'}
                      className={cn(
                        'h-9 shrink-0 gap-1 border-input bg-background/50 px-2.5 text-[11px] shadow-none',
                        voicePreview.playingUri === voiceUri && 'border-primary/50 bg-primary/15 text-primary',
                      )}
                    >
                      {voicePreview.loadingUri === voiceUri ? (
                        <LoaderCircle className="size-3.5 animate-spin text-primary" />
                      ) : voicePreview.playingUri === voiceUri ? (
                        <Square className="size-3 fill-current text-primary" />
                      ) : (
                        <Volume2 className="size-3.5 text-primary" />
                      )}
                      <span>{voicePreview.loadingUri === voiceUri ? '生成中' : voicePreview.playingUri === voiceUri ? '停止' : '试听'}</span>
                    </Button>
                  </div>
                </div>

                {/* 原声混合方式（新建模式） */}
                {!selectedDub ? (
                  <div className="space-y-1.5">
                    <Label className="text-[11px] text-muted-foreground">原视频声音处理</Label>
                    <div className="grid grid-cols-3 gap-1">
                      {DUCKING_OPTIONS.map(opt => (
                        <button
                          key={opt.value}
                          type="button"
                          title={opt.desc}
                          onClick={() => setDuckingMode(opt.value)}
                          className={cn(
                            'h-7 rounded border text-[10px] transition-colors',
                            duckingMode === opt.value
                              ? 'border-primary/50 bg-primary/15 text-foreground'
                              : 'border-border/70 bg-background/40 text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    {duckingMode === 'duck' ? (
                      <div className="flex items-center gap-2 pt-0.5">
                        <span className="text-[10px] text-muted-foreground">原声压低至</span>
                        <input
                          type="range"
                          min={0}
                          max={0.8}
                          step={0.05}
                          value={duckingLevel}
                          onChange={e => setDuckingLevel(roundTime(Number(e.target.value), 2))}
                          className="h-1 flex-1 accent-[#aaff03]"
                        />
                        <span className="w-8 text-right font-mono text-[10px] tabular-nums">{Math.round(duckingLevel * 100)}%</span>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* 高级声学微调（折叠） */}
                <div>
                  <button
                    type="button"
                    onClick={() => setShowAdvanced(v => !v)}
                    className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <Sliders className="size-3" />
                    语速 / 音量 / 音调微调 {speechRate || loudnessRate || pitchRate ? '(已调整)' : ''}
                  </button>
                  {showAdvanced ? (
                    <div className="mt-2 space-y-2.5 rounded-md border border-border/70 bg-background/45 p-2.5">
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px]">
                          <span className="text-muted-foreground">生成语速 (speech_rate)</span>
                          <span className="font-mono tabular-nums">{speechRate > 0 ? `+${speechRate}` : speechRate}</span>
                        </div>
                        <input type="range" min={-50} max={100} step={5} value={speechRate} onChange={e => setSpeechRate(Number(e.target.value))} className="h-1 w-full accent-[#aaff03]" />
                      </div>
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px]">
                          <span className="text-muted-foreground">生成音量 (loudness_rate)</span>
                          <span className="font-mono tabular-nums">{loudnessRate > 0 ? `+${loudnessRate}` : loudnessRate}</span>
                        </div>
                        <input type="range" min={-50} max={100} step={5} value={loudnessRate} onChange={e => setLoudnessRate(Number(e.target.value))} className="h-1 w-full accent-[#aaff03]" />
                      </div>
                      <div className="space-y-1">
                        <div className="flex justify-between text-[10px]">
                          <span className="text-muted-foreground">生成音调 (pitch_rate)</span>
                          <span className="font-mono tabular-nums">{pitchRate > 0 ? `+${pitchRate}` : pitchRate}</span>
                        </div>
                        <input type="range" min={-12} max={12} step={1} value={pitchRate} onChange={e => setPitchRate(Number(e.target.value))} className="h-1 w-full accent-[#aaff03]" />
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* 生成按钮 */}
                <Button
                  id="editor-generate-dub-btn"
                  type="button"
                  disabled={submitting || layout.totalDuration <= 0 || selectedDub?.status === 'generating'}
                  onClick={() => void handleSubmitDub(selectedDub?.id)}
                  className="h-9 w-full gap-1.5 text-xs font-medium shadow-none"
                >
                  {submitting ? <LoaderCircle className="size-3.5 animate-spin" /> : selectedDub ? <RefreshCw className="size-3.5" /> : <Sparkles className="size-3.5" />}
                  {selectedDub ? '重新生成该段配音 (追加新版本)' : `生成 ${activeRange.start.toFixed(1)}s–${activeRange.end.toFixed(1)}s 配音`}
                </Button>
              </div>

              {/* 已有配音段落清单 */}
              {dubClips.length > 0 ? (
                <>
                  <Separator className="bg-border/60" />
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>全部配音段落 ({dubClips.length})</span>
                      <span>点击选中定位</span>
                    </div>
                    <div className="space-y-1.5">
                      {[...dubClips]
                        .sort((a, b) => a.startTime - b.startTime)
                        .map(clip => {
                          const m = getDubMetrics(clip);
                          const isSel = selection.type === 'dub' && selection.clipId === clip.id;
                          return (
                            <button
                              key={clip.id}
                              type="button"
                              onClick={() => onSelectionChange({ type: 'dub', clipId: clip.id })}
                              className={cn(
                                'flex w-full flex-col gap-1 rounded-md border p-2 text-left transition-colors',
                                isSel ? 'border-primary/50 bg-primary/10' : 'border-border/70 bg-background/40 hover:border-border',
                              )}
                            >
                              <div className="flex items-center justify-between gap-2 text-[10px]">
                                <span className="font-mono text-primary">
                                  {clip.startTime.toFixed(2)}s – {m.endTime.toFixed(2)}s
                                </span>
                                <div className="flex items-center gap-1">
                                  {clip.status === 'generating' ? (
                                    <Badge variant="outline" className="h-4 border-primary/40 px-1 text-[9px] text-primary">生成中…</Badge>
                                  ) : m.isOverflowing ? (
                                    <Badge variant="outline" className="h-4 border-amber-400/50 bg-amber-500/15 px-1 text-[9px] text-amber-200">超出+{m.overflowSeconds.toFixed(1)}s</Badge>
                                  ) : Math.abs(m.playbackRate - 1) >= 0.02 ? (
                                    <Badge variant="outline" className="h-4 px-1 text-[9px]">{m.playbackRate.toFixed(2)}x</Badge>
                                  ) : null}
                                  <span className="text-muted-foreground">{m.take?.voiceName || clip.pendingVoiceName}</span>
                                </div>
                              </div>
                              <p className="line-clamp-2 text-[11px] text-foreground/90">
                                {m.take?.text || clip.pendingText || clip.error || '—'}
                              </p>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                </>
              ) : null}
            </>
          ) : tab === 'clip' ? (
            /* 画面片段与原声控制 */
            <div className="space-y-3">
              {layout.items.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">时间轴上还没有视频片段。</p>
              ) : (
                layout.items.map(clip => {
                  const item = mediaMap.get(clip.mediaId);
                  const isSel = selectedVideo?.id === clip.id;
                  return (
                    <div
                      key={clip.id}
                      onClick={() => onSelectionChange({ type: 'video', clipId: clip.id })}
                      className={cn(
                        'cursor-pointer space-y-2.5 rounded-lg border p-3 transition-colors',
                        isSel ? 'border-primary/50 bg-primary/[0.05]' : 'border-border/70 bg-background/40 hover:border-border',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium">#{clip.index + 1} {item?.name || '视频'}</span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{formatShortSeconds(clip.duration)}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-[10px] text-muted-foreground">
                        <div>时间轴：{clip.timelineStart.toFixed(2)}s – {clip.timelineEnd.toFixed(2)}s</div>
                        <div className="text-right">原片：{clip.sourceStart.toFixed(2)}s – {clip.sourceEnd.toFixed(2)}s</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            onUpdateVideoClip(clip.id, { muted: !clip.muted }, true);
                          }}
                          className="text-muted-foreground hover:text-foreground"
                          title={clip.muted ? '取消原声静音' : '静音此片段原声'}
                        >
                          {clip.muted || clip.volume === 0 ? <VolumeX className="size-3.5 text-destructive" /> : <Volume2 className="size-3.5" />}
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={2}
                          step={0.05}
                          value={clip.muted ? 0 : clip.volume}
                          onClick={e => e.stopPropagation()}
                          onChange={e => onUpdateVideoClip(clip.id, { volume: roundTime(Number(e.target.value), 2), muted: false }, true)}
                          className="h-1 flex-1 accent-[#aaff03]"
                        />
                        <span className="w-9 text-right font-mono text-[10px] tabular-nums">{clip.muted ? '静音' : `${Math.round(clip.volume * 100)}%`}</span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
            /* 导出成品历史（保留在项目内，可直接预览与重新下载 MP4） */
            <div className="space-y-3">
              {exports.length === 0 ? (
                <div className="flex flex-col items-center rounded-lg border border-dashed border-border/70 px-4 py-10 text-center">
                  <Download className="mb-2.5 size-6 text-muted-foreground/50" />
                  <p className="text-xs text-foreground/90">还没有导出成品</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">点击右上角「导出 MP4」后，成品会直接下载并保存在这里。</p>
                </div>
              ) : (
                exports.map(exp => (
                  <div key={exp.id} className="space-y-2 rounded-lg border border-border/80 bg-background/50 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-foreground">{exp.label}</p>
                        <p className="mt-0.5 text-[10px] text-muted-foreground">
                          {exp.width}×{exp.height} · {formatShortSeconds(exp.duration)}
                          {exp.size > 0 ? ` · ${formatFileSize(exp.size)}` : ''}
                        </p>
                      </div>
                      {exp.status === 'exporting' ? (
                        <Badge variant="outline" className="shrink-0 border-primary/40 text-[9px] text-primary">
                          <LoaderCircle className="mr-1 size-2.5 animate-spin" />
                          {exp.progress}%
                        </Badge>
                      ) : exp.status === 'succeeded' ? (
                        <Badge variant="outline" className="shrink-0 border-emerald-400/40 bg-emerald-400/10 text-[9px] text-emerald-300">
                          {exp.smartCopy ? '无损直通' : '硬件加速'}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="shrink-0 border-destructive/40 text-[9px] text-destructive">
                          {exp.status === 'cancelled' ? '已取消' : '失败'}
                        </Badge>
                      )}
                    </div>

                    {exp.status === 'exporting' ? (
                      <div className="space-y-1.5">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                          <div className="h-full bg-primary transition-all duration-200" style={{ width: `${Math.max(4, exp.progress)}%` }} />
                        </div>
                        <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                          <span>{exp.encoderLabel}</span>
                          <button type="button" onClick={() => void onCancelExport(exp.id)} className="text-destructive hover:underline">取消导出</button>
                        </div>
                      </div>
                    ) : exp.status === 'succeeded' ? (
                      <>
                        <p className="text-[10px] text-muted-foreground">
                          {exp.encoderLabel} · 耗时 {(exp.elapsedMs / 1000).toFixed(2)}s
                        </p>
                        <div className="flex items-center gap-1.5 pt-0.5">
                          <Button type="button" size="sm" variant="outline" onClick={() => onPreviewExport(exp)} className="h-7 flex-1 gap-1 text-[11px]">
                            <Play className="size-3" />
                            预览成品
                          </Button>
                          <Button asChild size="sm" className="h-7 flex-1 gap-1 text-[11px] shadow-none">
                            <a href={`${exp.url}?download=1`} download={`${exp.label}.mp4`}>
                              <Download className="size-3" />
                              下载 MP4
                            </a>
                          </Button>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            onClick={() => void onDeleteExport(exp.id)}
                            title="删除此导出文件"
                            className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </>
                    ) : (
                      <div className="flex items-center justify-between gap-2 text-[10px] text-destructive">
                        <span className="truncate">{exp.error || '导出失败'}</span>
                        <button type="button" onClick={() => void onDeleteExport(exp.id)} className="shrink-0 text-muted-foreground hover:text-destructive">移除</button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </ScrollArea>

      <RefVoiceDialog
        open={refVoiceDialogOpen}
        onOpenChange={setRefVoiceDialogOpen}
        refVoices={refVoices}
        selectedVoiceUri={voiceUri}
        activeRange={layout.totalDuration > 0 ? activeRange : null}
        hasVideoAudio={hasVideoAudio}
        hasApiKey={hasApiKey}
        previewPlayingUri={voicePreview.playingUri}
        previewLoadingUri={voicePreview.loadingUri}
        onPreviewToggle={(uri, directUrl) => void voicePreview.toggle(uri, directUrl)}
        onSelectVoice={setVoiceUri}
        onUploadRefVoice={onUploadRefVoice}
        onExtractRefVoice={onExtractRefVoice}
        onDeleteRefVoice={onDeleteRefVoice}
      />
    </aside>
  );
}
