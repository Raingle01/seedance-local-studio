import { useMemo, useState } from 'react';
import { Film, LoaderCircle, Plus, Search } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { Conversation } from '@/types';

type HistoryVideoItem = {
  runId: string;
  title: string;
  conversationTitle: string;
  videoUrl: string;
  duration?: number;
  resolution?: string;
  createdAt: string;
  tag: string;
};

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversations: Conversation[];
  onImport: (runId: string) => Promise<void>;
};

export function ImportVideoDialog({ open, onOpenChange, conversations, onImport }: Props) {
  const [query, setQuery] = useState('');
  const [importingId, setImportingId] = useState<string | null>(null);

  const items = useMemo<HistoryVideoItem[]>(() => {
    const list: HistoryVideoItem[] = [];
    for (const conv of conversations) {
      for (const run of conv.runs) {
        if (run.status !== 'succeeded' || !run.result) continue;
        if (run.kind === 'audio') {
          const url = run.result.videoLocalUrl || run.result.videoRemoteUrl;
          if (!url) continue;
          const durMs = run.result.usage?.final_duration_ms || run.result.usage?.duration_ms;
          list.push({
            runId: run.id,
            title: run.prompt || conv.title || '配音成品视频',
            conversationTitle: conv.title,
            videoUrl: url,
            duration: durMs ? Math.round((durMs / 1000) * 10) / 10 : undefined,
            createdAt: run.updatedAt || run.createdAt,
            tag: '翻配视频',
          });
        } else if (run.kind !== 'image' && run.kind !== '3d') {
          const url = run.result.localUrl || run.result.remoteUrl;
          if (!url) continue;
          list.push({
            runId: run.id,
            title: run.prompt || conv.title || '生成视频',
            conversationTitle: conv.title,
            videoUrl: url,
            duration: run.result.duration ?? (run.parameters.duration > 0 ? run.parameters.duration : undefined),
            resolution: run.result.resolution || run.parameters.resolution,
            createdAt: run.updatedAt || run.createdAt,
            tag: run.modelName || 'Seedance',
          });
        }
      }
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [conversations]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(i => i.title.toLowerCase().includes(q) || i.conversationTitle.toLowerCase().includes(q));
  }, [items, query]);

  async function handleSelect(runId: string) {
    if (importingId) return;
    setImportingId(runId);
    try {
      await onImport(runId);
      onOpenChange(false);
    } finally {
      setImportingId(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={v => { if (!importingId) onOpenChange(v); }}>
      <DialogContent className="flex max-h-[82dvh] max-w-[700px] flex-col gap-0 overflow-hidden rounded-xl bg-card p-0">
        <DialogHeader className="shrink-0 px-5 pb-3 pt-5 text-left">
          <DialogTitle className="flex items-center gap-2 text-base font-medium">
            <Film className="size-4 text-primary" />
            从创作记录导入视频
          </DialogTitle>
          <DialogDescription className="text-xs">
            零拷贝复用本机已保存的创作视频，导入后将追加到时间轴末尾。
          </DialogDescription>
        </DialogHeader>
        <div className="shrink-0 border-y border-border/70 bg-background/40 px-5 py-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="搜索视频提示词或会话名…"
              className="h-8 bg-background/70 pl-8 text-xs shadow-none"
            />
          </div>
        </div>
        <div className="min-h-[260px] flex-1 overflow-y-auto p-5">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center text-muted-foreground">
              <Film className="mb-3 size-7 opacity-40" />
              <p className="text-xs">{items.length === 0 ? '还没有已生成的视频作品' : '没有找到匹配的视频'}</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {filtered.map(item => {
                const busy = importingId === item.runId;
                return (
                  <div key={item.runId} className="flex flex-col overflow-hidden rounded-lg border border-border/80 bg-background/50">
                    <div className="relative aspect-video bg-black">
                      <video muted playsInline preload="metadata" src={item.videoUrl} className="h-full w-full object-contain" />
                      <div className="pointer-events-none absolute bottom-1.5 left-1.5 flex gap-1">
                        <Badge variant="secondary" className="bg-black/75 px-1.5 py-0 text-[9px] text-white/90">{item.tag}</Badge>
                        {item.duration ? <Badge variant="secondary" className="bg-black/75 px-1.5 py-0 font-mono text-[9px] text-white/90">{item.duration}s</Badge> : null}
                        {item.resolution ? <Badge variant="secondary" className="bg-black/75 px-1.5 py-0 text-[9px] text-white/90">{item.resolution}</Badge> : null}
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 p-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-xs text-foreground">{item.title}</p>
                        <p className="truncate text-[10px] text-muted-foreground">{item.conversationTitle}</p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        disabled={Boolean(importingId)}
                        onClick={() => void handleSelect(item.runId)}
                        className="h-7 shrink-0 gap-1 px-2.5 text-[11px] shadow-none"
                      >
                        {busy ? <LoaderCircle className="size-3 animate-spin" /> : <Plus className="size-3" />}
                        {busy ? '导入中…' : '导入'}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
