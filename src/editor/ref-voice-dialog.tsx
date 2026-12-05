import { useRef, useState } from 'react';
import { Check, LoaderCircle, Mic, Play, Scissors, Sparkles, Square, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { formatFileSize } from '@/editor/timeline-math';
import type { EditorRefVoice, TimelineRange } from '@/editor/types';
import { cn } from '@/lib/utils';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  refVoices: EditorRefVoice[];
  selectedVoiceUri: string;
  activeRange: TimelineRange | null;
  hasVideoAudio: boolean;
  hasApiKey: boolean;
  previewPlayingUri: string | null;
  previewLoadingUri: string | null;
  onPreviewToggle: (uri: string, directUrl?: string) => void;
  onSelectVoice: (uri: string) => void;
  onUploadRefVoice: (file: File, name: string, alsoRegisterCloud: boolean) => Promise<EditorRefVoice | null>;
  onExtractRefVoice: (start: number, end: number, name: string) => Promise<EditorRefVoice | null>;
  onDeleteRefVoice: (id: string) => Promise<void>;
};

export function RefVoiceDialog({
  open,
  onOpenChange,
  refVoices,
  selectedVoiceUri,
  activeRange,
  hasVideoAudio,
  hasApiKey,
  previewPlayingUri,
  previewLoadingUri,
  onPreviewToggle,
  onSelectVoice,
  onUploadRefVoice,
  onExtractRefVoice,
  onDeleteRefVoice,
}: Props) {
  const [name, setName] = useState('');
  const [alsoRegisterCloud, setAlsoRegisterCloud] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const canExtract = Boolean(hasVideoAudio && activeRange && activeRange.end - activeRange.start >= 2);
  const busy = uploading || extracting;

  async function handleFile(file: File) {
    if (busy) return;
    if (file.size > 100 * 1024 * 1024) {
      toast.error('上传的参考音色文件不能超过 100MB。');
      return;
    }
    setUploading(true);
    try {
      const voice = await onUploadRefVoice(file, name.trim(), alsoRegisterCloud);
      if (voice) {
        setName('');
        onSelectVoice(voice.uri);
        onOpenChange(false);
      }
    } finally {
      setUploading(false);
    }
  }

  async function handleExtract() {
    if (busy || !activeRange) return;
    if (activeRange.end - activeRange.start < 2) {
      toast.error('从视频提取参考音色需要选区时长至少 2 秒。');
      return;
    }
    setExtracting(true);
    try {
      const voice = await onExtractRefVoice(activeRange.start, activeRange.end, name.trim());
      if (voice) {
        setName('');
        onSelectVoice(voice.uri);
        onOpenChange(false);
      }
    } finally {
      setExtracting(false);
    }
  }

  async function handleDelete(id: string) {
    if (deletingId) return;
    setDeletingId(id);
    try {
      await onDeleteRefVoice(id);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={v => { if (!busy) onOpenChange(v); }}>
      <DialogContent id="editor-ref-voice-dialog" className="flex max-h-[85dvh] max-w-[540px] flex-col gap-0 overflow-hidden rounded-xl bg-card p-0">
        <DialogHeader className="shrink-0 space-y-1 px-5 pb-3.5 pt-5 text-left">
          <DialogTitle className="flex items-center gap-2 text-base font-medium">
            <Mic className="size-4 text-primary" />
            上传自己的参考音色
          </DialogTitle>
          <DialogDescription className="text-xs leading-5">
            上传 2–30 秒清晰人声（支持 WAV / MP3 / M4A / AAC / FLAC / OGG 或直接从 MP4/MOV 提取），系统会自动标准化并永久保存在本机跨项目复用。
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 pb-5">
          {/* 名称输入 */}
          <div className="space-y-1.5">
            <Label htmlFor="ref-voice-name" className="text-xs font-medium">音色名称（可选）</Label>
            <Input
              id="ref-voice-name"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="例如：我的旁白声、男主原声（留空则自动使用文件名）"
              maxLength={60}
              className="h-9 bg-background/60 text-xs shadow-none"
            />
          </div>

          {/* 拖拽/点击上传区域 */}
          <div
            onDragOver={e => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
            onDrop={e => {
              e.preventDefault();
              setDragOver(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void handleFile(f);
            }}
            onClick={() => { if (!busy) fileInputRef.current?.click(); }}
            className={cn(
              'flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-5 py-7 text-center transition-colors',
              dragOver ? 'border-primary bg-primary/10' : 'border-border/80 bg-background/40 hover:border-primary/50 hover:bg-background/60',
              busy && 'pointer-events-none opacity-65',
            )}
          >
            <div className="mb-2.5 flex size-10 items-center justify-center rounded-full border border-primary/25 bg-primary/10 text-primary">
              {uploading ? <LoaderCircle className="size-4 animate-spin" /> : <Upload className="size-4" />}
            </div>
            <p className="text-xs font-medium text-foreground">
              {uploading ? '正在解析与标准化参考音色…' : '点击选择音频 / 视频文件，或直接拖放到这里'}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              WAV / MP3 / M4A / AAC / OGG / FLAC / MP4 / MOV · 超过 30 秒自动截取前 29.5 秒
            </p>
            <input
              ref={fileInputRef}
              id="ref-voice-file-input"
              type="file"
              accept="audio/*,video/mp4,video/quicktime,.wav,.mp3,.m4a,.aac,.ogg,.flac,.webm,.mp4,.mov"
              hidden
              onChange={e => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = '';
              }}
            />
          </div>

          {/* 可选同时注册云端音色库 */}
          {hasApiKey ? (
            <label className="flex cursor-pointer items-center gap-2 text-[11px] text-muted-foreground">
              <Checkbox checked={alsoRegisterCloud} onCheckedChange={v => setAlsoRegisterCloud(Boolean(v))} />
              <span>若是 WAV/MP3（2–30s），同时永久注册到方舟云端音色库（可供创作工作台复用）</span>
            </label>
          ) : null}

          {/* 快捷从当前视频选区提取原声 */}
          {hasVideoAudio && activeRange ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-background/45 px-3.5 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Sparkles className="size-3.5 text-primary" />
                  从当前视频选区一键提取参考音色
                </p>
                <p className="text-[10px] text-muted-foreground">
                  当前选区 {activeRange.start.toFixed(1)}s – {activeRange.end.toFixed(1)}s（共 {(activeRange.end - activeRange.start).toFixed(1)}s）{canExtract ? '' : ' · 需至少 2 秒'}
                </p>
              </div>
              <Button
                id="ref-voice-extract-btn"
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || !canExtract}
                onClick={() => void handleExtract()}
                className="h-8 shrink-0 gap-1.5 px-3 text-[11px] shadow-none"
              >
                {extracting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Scissors className="size-3.5 text-primary" />}
                {extracting ? '提取中…' : '提取原声'}
              </Button>
            </div>
          ) : null}

          {/* 已上传参考音色列表 */}
          {refVoices.length > 0 ? (
            <>
              <Separator className="bg-border/60" />
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>我上传的参考音色（{refVoices.length}）</span>
                  <span>点击试听原声（0 费用）</span>
                </div>
                <div className="space-y-1.5">
                  {refVoices.map(voice => {
                    const selected = voice.uri === selectedVoiceUri;
                    const isPlaying = previewPlayingUri === voice.uri;
                    const isLoading = previewLoadingUri === voice.uri;
                    return (
                      <div
                        key={voice.id}
                        className={cn(
                          'flex items-center justify-between gap-2.5 rounded-lg border px-3 py-2',
                          selected ? 'border-primary/45 bg-primary/5' : 'border-border/75 bg-background/40',
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-foreground">{voice.name}</span>
                            <Badge variant="secondary" className="shrink-0 rounded px-1.5 py-0 text-[9px] font-normal text-muted-foreground">
                              {voice.source === 'extract' ? '视频提取' : '本地上传'}
                            </Badge>
                          </div>
                          <p className="mt-0.5 text-[10px] text-muted-foreground">
                            {voice.duration.toFixed(1)}s · {formatFileSize(voice.size)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="icon"
                            variant="outline"
                            onClick={() => onPreviewToggle(voice.uri, voice.url)}
                            title={isPlaying ? '停止试听' : '试听原声'}
                            className={cn('size-7', isPlaying && 'border-primary/50 bg-primary/15 text-primary')}
                          >
                            {isLoading ? <LoaderCircle className="size-3 animate-spin" /> : isPlaying ? <Square className="size-2.5 fill-current" /> : <Play className="ml-0.5 size-3 fill-current" />}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={selected ? 'secondary' : 'outline'}
                            onClick={() => { onSelectVoice(voice.uri); onOpenChange(false); }}
                            className="h-7 gap-1 px-2.5 text-[10px]"
                          >
                            {selected ? <Check className="size-3 text-primary" /> : null}
                            {selected ? '已选中' : '使用'}
                          </Button>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            disabled={deletingId === voice.id}
                            onClick={() => void handleDelete(voice.id)}
                            title="删除该参考音色"
                            className="size-7 text-muted-foreground hover:text-destructive"
                          >
                            {deletingId === voice.id ? <LoaderCircle className="size-3 animate-spin" /> : <Trash2 className="size-3.5" />}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
