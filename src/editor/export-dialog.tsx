import { useState } from 'react';
import { Check, Cpu, Download, LoaderCircle, Zap } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { canProjectSmartCopy, computeTimelineLayout, formatFileSize, formatShortSeconds } from '@/editor/timeline-math';
import type { EditorCapabilities, EditorProject, ExportRecord } from '@/editor/types';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: EditorProject | null;
  capabilities: EditorCapabilities | null;
  activeExport: ExportRecord | null;
  autoDownload: boolean;
  onAutoDownloadChange: (v: boolean) => void;
  onStartExport: (label: string) => Promise<void>;
  onCancelExport: (exportId: string) => Promise<void>;
};

export function ExportDialog({
  open,
  onOpenChange,
  project,
  capabilities,
  activeExport,
  autoDownload,
  onAutoDownloadChange,
  onStartExport,
  onCancelExport,
}: Props) {
  const [label, setLabel] = useState('');
  const [starting, setStarting] = useState(false);

  const layout = computeTimelineLayout(project?.videoClips || []);
  const smartCopy = canProjectSmartCopy(project);
  const readyDubCount = (project?.dubClips || []).filter(c => c.status === 'ready' && !c.muted).length;
  const isExporting = activeExport?.status === 'exporting';
  const isFinished = activeExport?.status === 'succeeded';

  const defaultLabel = `${project?.title || '剪辑成品'}-${new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '')}`;

  async function handleConfirm(e: React.FormEvent) {
    e.preventDefault();
    if (starting || isExporting) return;
    setStarting(true);
    try {
      await onStartExport(label.trim() || defaultLabel);
    } finally {
      setStarting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={v => { if (!starting) onOpenChange(v); }}>
      <DialogContent className="max-w-[470px] rounded-xl bg-card">
        <DialogHeader className="text-left">
          <DialogTitle className="flex items-center gap-2 text-base font-medium">
            <Download className="size-4 text-primary" />
            导出 MP4 成品
          </DialogTitle>
          <DialogDescription className="text-xs leading-5">
            导出成品将自动保存在当前剪辑项目的「导出成品」列表中，并支持直接下载到本机。
          </DialogDescription>
        </DialogHeader>

        {isExporting && activeExport ? (
          <div className="space-y-4 py-2">
            <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-2 font-medium text-foreground">
                  <LoaderCircle className="size-4 animate-spin text-primary" />
                  正在极速合成渲染…
                </span>
                <span className="font-mono font-medium tabular-nums text-primary">{activeExport.progress}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                <div className="h-full bg-primary transition-all duration-200" style={{ width: `${Math.max(4, activeExport.progress)}%` }} />
              </div>
              <p className="text-[11px] text-muted-foreground">{activeExport.encoderLabel}</p>
            </div>
            <DialogFooter className="flex-row justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => void onCancelExport(activeExport.id)}>
                取消导出
              </Button>
            </DialogFooter>
          </div>
        ) : isFinished && activeExport ? (
          <div className="space-y-4 py-1">
            <div className="space-y-2 rounded-lg border border-emerald-400/35 bg-emerald-400/10 p-3.5">
              <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-200">
                <Check className="size-4 text-emerald-400" />
                导出完成！耗时 {(activeExport.elapsedMs / 1000).toFixed(2)} 秒
              </p>
              <p className="text-[11px] text-muted-foreground">
                {activeExport.width}×{activeExport.height} · {formatShortSeconds(activeExport.duration)} · {formatFileSize(activeExport.size)} · {activeExport.encoderLabel}
              </p>
            </div>
            <video controls playsInline src={activeExport.url} className="max-h-[240px] w-full rounded-lg bg-black object-contain" />
            <DialogFooter className="flex-row justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
              <Button asChild size="sm" className="gap-1.5 shadow-none">
                <a href={`${activeExport.url}?download=1`} download={`${activeExport.label}.mp4`}>
                  <Download className="size-3.5" />
                  下载 MP4 到电脑
                </a>
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={handleConfirm} className="space-y-4">
            <div className="space-y-2 rounded-lg border border-border/80 bg-background/50 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">总时长 / 有效配音</span>
                <span className="font-mono tabular-nums">{formatShortSeconds(layout.totalDuration)} · {readyDubCount} 段配音</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">渲染引擎策略</span>
                {smartCopy ? (
                  <Badge variant="outline" className="gap-1 border-primary/40 bg-primary/10 text-[10px] font-normal text-primary">
                    <Zap className="size-3" />
                    视频零重编码无损直通 (Copy)
                  </Badge>
                ) : (
                  <Badge variant="outline" className="gap-1 border-border text-[10px] font-normal">
                    <Cpu className="size-3 text-primary" />
                    {capabilities?.encoderLabel || '原生 FFmpeg 编码'}
                  </Badge>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="export-label" className="text-xs">成品名称</Label>
              <Input
                id="export-label"
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder={defaultLabel}
                className="h-8 bg-background/70 text-xs"
              />
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox checked={autoDownload} onCheckedChange={v => onAutoDownloadChange(Boolean(v))} />
              <span>导出完成后自动触发浏览器下载 MP4</span>
            </label>

            {capabilities && !capabilities.ffmpeg ? (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-[11px] leading-5 text-destructive">
                未检测到本机 FFmpeg，无法导出。请在终端安装 FFmpeg（macOS 可运行 <code>brew install ffmpeg</code>）后重启服务。
              </p>
            ) : null}

            <DialogFooter className="flex-row justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button
                id="editor-export-confirm"
                type="submit"
                size="sm"
                disabled={starting || layout.totalDuration <= 0 || Boolean(capabilities && !capabilities.ffmpeg)}
                className="gap-1.5 shadow-none"
              >
                {starting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                开始导出 MP4
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
