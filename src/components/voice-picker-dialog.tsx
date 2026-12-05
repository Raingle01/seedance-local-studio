import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, LoaderCircle, Mic, Play, Plus, Search, Sparkles, Square, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { PRESET_VOICES } from '../../public/models.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useVoicePreview } from '@/hooks/use-voice-preview';
import { errorMessage, isAudioAsset, isVoiceAsset } from '@/lib/studio';
import { cn } from '@/lib/utils';
import type { Studio } from '@/hooks/use-studio';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  studio: Studio;
};

type Tab = 'preset' | 'custom' | 'manual';

export function VoicePickerDialog({ open, onOpenChange, studio }: Props) {
  const [tab, setTab] = useState<Tab>('preset');
  const [query, setQuery] = useState('');
  const [addingUri, setAddingUri] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [voiceDesc, setVoiceDesc] = useState('');
  const [manualSource, setManualSource] = useState<'speaker' | 'file'>('speaker');
  const [manualId, setManualId] = useState('');
  const [manualName, setManualName] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const voicePreview = useVoicePreview();

  useEffect(() => {
    if (!open) voicePreview.stop();
  }, [open, voicePreview.stop]);

  const voices = studio.snapshot.voices || [];
  const usedSlots = studio.draft.assets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
  const maxSlots = studio.model.kind === 'audio' ? (studio.model.maxAudioReferences || 6) : 6;
  const remaining = Math.max(0, maxSlots - usedSlots);
  const addedUris = useMemo(() => new Set(studio.draft.assets.map(a => a.voiceUri).filter(Boolean)), [studio.draft.assets]);

  const filteredPresets = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return PRESET_VOICES;
    return PRESET_VOICES.filter(v => [v.name, v.id, v.category, v.description].some(t => t.toLocaleLowerCase().includes(q)));
  }, [query]);

  async function handleAddVoice(uri: string, name: string, description?: string) {
    if (addingUri) return;
    setAddingUri(uri);
    try {
      const ok = await studio.addVoiceAsset(uri, name, description);
      if (ok && remaining <= 1) onOpenChange(false);
    } finally {
      setAddingUri(null);
    }
  }

  async function handleRegisterFile(file: File) {
    if (registering) return;
    setRegistering(true);
    try {
      const result = await studio.registerVoice(file, voiceDesc, true);
      if (result) {
        setVoiceDesc('');
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setRegistering(false);
    }
  }

  async function handleDeleteVoice(id: string) {
    if (deletingId) return;
    setDeletingId(id);
    try {
      await studio.deleteVoice(id);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setDeletingId(null);
    }
  }

  async function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    const raw = manualId.trim();
    if (!raw) { toast.error('请填写音色 speaker ID 或文件 ID。'); return; }
    let uri = raw;
    if (!/^speaker:\/\//i.test(raw) && !/^file:\/\//i.test(raw)) {
      uri = `${manualSource}://${raw}`;
    }
    const displayName = manualName.trim() || uri.slice(uri.indexOf('://') + 3);
    const ok = await studio.addVoiceAsset(uri, displayName);
    if (ok) {
      setManualId('');
      setManualName('');
      onOpenChange(false);
    }
  }

  async function copyText(text: string) {
    try { await navigator.clipboard.writeText(text); toast.success('已复制到剪贴板'); }
    catch { toast.error('无法访问剪贴板，请手动复制。'); }
  }

  return (
    <Dialog open={open} onOpenChange={value => { if (!registering) onOpenChange(value); }}>
      <DialogContent id="voice-picker-dialog" className="flex max-h-[86dvh] max-w-[680px] flex-col gap-0 overflow-hidden rounded-xl border-border bg-card p-0">
        <DialogHeader className="shrink-0 space-y-1.5 px-5 pb-3.5 pt-5 text-left">
          <div className="flex flex-wrap items-center gap-2 pr-7">
            <DialogTitle className="flex items-center gap-2 text-base font-medium">
              <Mic className="size-4 text-primary" />
              引用固定音色
            </DialogTitle>
            <Badge variant="secondary" className="rounded px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
              音频与音色额度 {usedSlots}/{maxSlots}
            </Badge>
          </div>
          <DialogDescription className="text-xs leading-5">
            引用预置精品音色（<code className="text-[11px]">speaker://</code>）或通过方舟 Files API 注册永久自有音色（<code className="text-[11px]">file://</code>），在提示词中按顺序用 @音频1、@音频2 绑定角色。
          </DialogDescription>
        </DialogHeader>

        {/* 标签栏 */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-y border-border/70 bg-background/40 px-5 py-2.5">
          <div className="inline-flex items-center rounded-lg border border-border/80 bg-background/70 p-0.5" role="tablist" aria-label="音色来源">
            {([
              { id: 'preset', label: '预置精品音色', count: PRESET_VOICES.length },
              { id: 'custom', label: '我的注册音色', count: voices.length },
              { id: 'manual', label: '手动输入 ID', count: null },
            ] as const).map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`voice-tab-${item.id}`}
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition-colors',
                  tab === item.id ? 'bg-primary/15 text-foreground ring-1 ring-primary/35' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span>{item.label}</span>
                {item.count !== null ? <span className="tabular-nums text-[10px] opacity-75">{item.count}</span> : null}
              </button>
            ))}
          </div>
          <Button asChild variant="link" className="hidden h-auto p-0 text-[10px] text-muted-foreground sm:inline-flex">
            <a href="https://docs.volcengine.com/docs/DoubaoVoice/Tonelist-1?lang=zh" target="_blank" rel="noreferrer">
              完整音色列表<ExternalLink className="!size-3" />
            </a>
          </Button>
        </div>

        <div className="min-h-[300px] flex-1 overflow-y-auto px-5 py-4">
          {tab === 'preset' ? (
            <div className="space-y-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="voice-preset-search"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="搜索音色名称、风格或 speaker ID…"
                  className="h-8 bg-background/70 pl-8 text-xs shadow-none"
                />
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {filteredPresets.map(voice => {
                  const uri = `speaker://${voice.id}`;
                  const added = addedUris.has(uri);
                  const busy = addingUri === uri;
                  const previewLoading = voicePreview.loadingUri === uri;
                  const previewPlaying = voicePreview.playingUri === uri;
                  return (
                    <div key={voice.id} className={cn('flex items-start justify-between gap-2.5 rounded-lg border p-3 transition-colors', added ? 'border-primary/45 bg-primary/5' : 'border-border/80 bg-background/40 hover:border-border')}>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">{voice.name}</span>
                          <Badge variant="secondary" className="shrink-0 rounded px-1.5 py-0 text-[9px] font-normal text-muted-foreground">{voice.category}</Badge>
                        </div>
                        <p className="line-clamp-1 text-[11px] text-muted-foreground">{voice.description}</p>
                        <p className="truncate font-mono text-[9px] text-muted-foreground/70">{voice.id}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="icon"
                          variant="outline"
                          title={previewPlaying ? '停止试听' : '试听音色（首次生成后本地永久缓存）'}
                          aria-label={previewPlaying ? `停止试听 ${voice.name}` : `试听 ${voice.name}`}
                          onClick={() => void voicePreview.toggle(uri)}
                          className={cn('size-7 shrink-0', previewPlaying && 'border-primary/50 bg-primary/15 text-primary')}
                        >
                          {previewLoading ? <LoaderCircle className="size-3 animate-spin" /> : previewPlaying ? <Square className="size-2.5 fill-current" /> : <Play className="ml-0.5 size-3 fill-current" />}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant={added ? 'secondary' : 'outline'}
                          disabled={added || remaining === 0 || Boolean(addingUri)}
                          className="h-7 shrink-0 gap-1 px-2.5 text-[10px]"
                          onClick={() => void handleAddVoice(uri, voice.name, voice.description)}
                        >
                          {busy ? <LoaderCircle className="size-3 animate-spin" /> : added ? <Check className="size-3 text-primary" /> : <Plus className="size-3" />}
                          {added ? '已添加' : '引用'}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : tab === 'custom' ? (
            <div className="space-y-4">
              {/* 上传并注册新音色 */}
              <div className="space-y-3 rounded-lg border border-border/80 bg-background/40 p-3.5">
                <div className="flex items-center gap-2">
                  <Sparkles className="size-3.5 text-primary" />
                  <span className="text-xs font-medium">注册自有音色（方舟 Files API · 永久有效）</span>
                </div>
                <p className="text-[11px] leading-5 text-muted-foreground">
                  上传 2–30 秒、≤ 15MB 的清晰人声 WAV / MP3 文件。注册后自动获得 <code className="text-[10px]">file-v-...</code> ID，跨请求保持一致音色，无需重复上传。
                </p>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id="voice-register-desc"
                    value={voiceDesc}
                    onChange={e => setVoiceDesc(e.target.value)}
                    placeholder="可选：音色描述（如：中文青年女性，温柔知性）"
                    maxLength={200}
                    className="h-8 flex-1 bg-background/70 text-xs shadow-none"
                  />
                  <Button
                    type="button"
                    id="voice-register-upload"
                    size="sm"
                    disabled={registering}
                    onClick={() => fileInput.current?.click()}
                    className="h-8 shrink-0 gap-1.5 text-xs shadow-none"
                  >
                    {registering ? <LoaderCircle className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                    {registering ? '注册中…' : '选择音频并注册'}
                  </Button>
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  accept="audio/wav,audio/mpeg,.wav,.mp3"
                  hidden
                  onChange={e => {
                    const file = e.target.files?.[0];
                    if (file) void handleRegisterFile(file);
                    e.target.value = '';
                  }}
                />
              </div>

              {/* 已注册音色列表 */}
              {voices.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border/70 py-10 text-center">
                  <Mic className="mb-2.5 size-6 text-muted-foreground/50" />
                  <p className="text-xs text-foreground/90">还没有在本工作台注册过自有音色</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">上传一段人声样本即可永久注册，也可在「手动输入 ID」中引用已有 file-v- ID。</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {voices.map(voice => {
                    const added = addedUris.has(voice.uri);
                    const busy = addingUri === voice.uri;
                    const removing = deletingId === voice.id;
                    return (
                      <div key={voice.id} className={cn('flex items-center justify-between gap-3 rounded-lg border p-3', added ? 'border-primary/45 bg-primary/5' : 'border-border/80 bg-background/40')}>
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-xs font-medium">{voice.description || voice.filename}</span>
                            <Badge variant="outline" className="shrink-0 rounded px-1.5 py-0 text-[9px] font-normal text-muted-foreground">已注册</Badge>
                          </div>
                          <p className="truncate font-mono text-[10px] text-muted-foreground/80">{voice.uri}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            className={cn('size-7', voicePreview.playingUri === voice.uri && 'border-primary/50 bg-primary/15 text-primary')}
                            title={voicePreview.playingUri === voice.uri ? '停止试听' : '试听该音色'}
                            aria-label={voicePreview.playingUri === voice.uri ? `停止试听 ${voice.description || voice.filename}` : `试听 ${voice.description || voice.filename}`}
                            onClick={() => void voicePreview.toggle(voice.uri)}
                          >
                            {voicePreview.loadingUri === voice.uri ? <LoaderCircle className="size-3 animate-spin" /> : voicePreview.playingUri === voice.uri ? <Square className="size-2.5 fill-current" /> : <Play className="ml-0.5 size-3 fill-current" />}
                          </Button>
                          <Button type="button" variant="ghost" size="icon" className="size-7 text-muted-foreground" title="复制 file:// URI" onClick={() => void copyText(voice.uri)}>
                            <Copy className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={added ? 'secondary' : 'outline'}
                            disabled={added || remaining === 0 || Boolean(addingUri)}
                            className="h-7 gap-1 px-2.5 text-[10px]"
                            onClick={() => void handleAddVoice(voice.uri, voice.description ? voice.description.slice(0, 28) : voice.filename, voice.description)}
                          >
                            {busy ? <LoaderCircle className="size-3 animate-spin" /> : added ? <Check className="size-3 text-primary" /> : <Plus className="size-3" />}
                            {added ? '已添加' : '引用'}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={removing}
                            className="size-7 text-muted-foreground hover:text-destructive"
                            title="从方舟删除该音色文件"
                            onClick={() => void handleDeleteVoice(voice.id)}
                          >
                            {removing ? <LoaderCircle className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={e => void handleManualSubmit(e)} className="space-y-4">
              <div className="space-y-2">
                <Label className="text-xs font-medium">音色类型</Label>
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant={manualSource === 'speaker' ? 'secondary' : 'outline'} className="h-8 text-xs" onClick={() => setManualSource('speaker')}>
                    预置音色（speaker://）
                  </Button>
                  <Button type="button" size="sm" variant={manualSource === 'file' ? 'secondary' : 'outline'} className="h-8 text-xs" onClick={() => setManualSource('file')}>
                    自有音色（file://）
                  </Button>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="manual-voice-id" className="text-xs font-medium">音色 ID 或完整 URI</Label>
                <Input
                  id="manual-voice-id"
                  value={manualId}
                  onChange={e => setManualId(e.target.value)}
                  placeholder={manualSource === 'speaker' ? '例如：zh_female_vv_uranus_bigtts 或 speaker://...' : '例如：file-v-20260825114827-6zgrb 或 file://...'}
                  spellCheck={false}
                  autoComplete="off"
                  className="h-9 bg-background/60 font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="manual-voice-name" className="text-xs font-medium">展示名称（可选）</Label>
                <Input
                  id="manual-voice-name"
                  value={manualName}
                  onChange={e => setManualName(e.target.value)}
                  placeholder="例如：旁白女声"
                  maxLength={60}
                  className="h-9 bg-background/60 text-xs"
                />
              </div>
              <Button type="submit" id="manual-voice-submit" size="sm" disabled={remaining === 0} className="h-8 gap-1.5 text-xs shadow-none">
                <Plus className="size-3.5" />
                添加到参考区
              </Button>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
