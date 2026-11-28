import { useEffect, useMemo, useState } from 'react';
import { Check, Expand, Globe, ImageOff, Images, LoaderCircle, MessageSquare, Search, Sparkles, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  collectHistoryImages,
  filterHistoryImages,
  getHistoryImageCompatibility,
  type HistoryImageItem,
  type HistoryImageScope,
  type HistoryImageSourceFilter,
} from '@/lib/history-images';
import { assetLimit, isVideoAsset } from '@/lib/studio';
import { cn } from '@/lib/utils';
import type { Studio } from '@/hooks/use-studio';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  studio: Studio;
  onUploadLocal: () => void;
};

function formatShortTime(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function HistoryImagePicker({ open, onOpenChange, studio, onUploadLocal }: Props) {
  const { snapshot, activeId, draft, model } = studio;
  const hasActiveConversation = Boolean(activeId);
  const imageMode = model.kind === 'image';
  const effectiveMode = !imageMode && !model.maxReferences ? 'frames' : draft.parameters.mode;
  const framesMode = !imageMode && effectiveMode === 'frames';
  const limit = assetLimit(model, effectiveMode);
  const draftImages = draft.assets.filter(asset => !isVideoAsset(asset));
  const currentImageCount = draftImages.length;
  const remaining = Math.max(0, limit - currentImageCount);
  const alreadyInDraftIds = useMemo(() => new Set(draftImages.map(asset => asset.id)), [draftImages]);

  const [scope, setScope] = useState<HistoryImageScope>(() => (hasActiveConversation ? 'current' : 'global'));
  const [sourceFilter, setSourceFilter] = useState<HistoryImageSourceFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [previewItem, setPreviewItem] = useState<HistoryImageItem | null>(null);
  const [brokenKeys, setBrokenKeys] = useState<Set<string>>(() => new Set());

  // 每次打开弹窗时重置默认筛选：有当前会话时默认「本会话」，新创作首页默认「全局」。
  useEffect(() => {
    if (!open) return;
    setScope(hasActiveConversation ? 'current' : 'global');
    setSourceFilter('all');
    setQuery('');
    setSelectedKeys([]);
    setPreviewItem(null);
    setBrokenKeys(new Set());
  }, [open, hasActiveConversation, activeId]);

  const currentItems = useMemo(
    () => collectHistoryImages(snapshot.conversations, 'current', activeId),
    [snapshot.conversations, activeId],
  );
  const globalItems = useMemo(
    () => collectHistoryImages(snapshot.conversations, 'global', activeId),
    [snapshot.conversations, activeId],
  );

  const scopedItems = scope === 'current' ? currentItems : globalItems;
  const generatedCount = useMemo(() => scopedItems.filter(item => item.source === 'generated').length, [scopedItems]);
  const uploadedCount = scopedItems.length - generatedCount;
  const visibleItems = useMemo(
    () => filterHistoryImages(scopedItems, sourceFilter, query),
    [scopedItems, sourceFilter, query],
  );

  // 通过全局映射查找已选中条目，确保在切换本会话/全局或搜索筛选时仍保留用户勾选记录。
  const allItemsByKey = useMemo(() => {
    const map = new Map<string, HistoryImageItem>();
    for (const item of globalItems) map.set(item.key, item);
    return map;
  }, [globalItems]);

  // 历史记录变化（如其他标签页删除文件夹）时自动清理已失效的选中项。
  useEffect(() => {
    setSelectedKeys(previous => {
      const next = previous.filter(key => allItemsByKey.has(key));
      return next.length === previous.length ? previous : next;
    });
  }, [allItemsByKey]);

  function slotLabel(selectionIndex: number): string {
    const targetPos = currentImageCount + selectionIndex + 1;
    if (framesMode) return targetPos === 1 ? '首帧' : '尾帧';
    return `图片 ${targetPos}`;
  }

  function isItemSelectable(item: HistoryImageItem): { selectable: boolean; reason?: string; inDraft: boolean } {
    const inDraft = alreadyInDraftIds.has(item.key);
    const compatibility = getHistoryImageCompatibility(item, model);
    if (!compatibility.compatible) {
      return { selectable: false, reason: compatibility.reason, inDraft };
    }
    if (inDraft && !framesMode) {
      return { selectable: false, reason: '这张图片已在当前参考区中', inDraft: true };
    }
    if (remaining === 0) {
      return { selectable: false, reason: `当前模式参考图已达上限（${limit} 张）`, inDraft };
    }
    return { selectable: true, inDraft };
  }

  function toggleSelect(item: HistoryImageItem) {
    const existingIndex = selectedKeys.indexOf(item.key);
    if (existingIndex >= 0) {
      setSelectedKeys(previous => previous.filter(key => key !== item.key));
      return;
    }
    const status = isItemSelectable(item);
    if (!status.selectable) {
      if (status.reason) toast.error(status.reason);
      return;
    }
    if (selectedKeys.length >= remaining) {
      // 仅剩 1 个空位时直接替换当前选择，减少取消再勾选的冗余操作
      if (remaining === 1) {
        setSelectedKeys([item.key]);
        return;
      }
      toast.error(`当前模式最多还可添加 ${remaining} 张图片。`);
      return;
    }
    setSelectedKeys(previous => [...previous, item.key]);
  }

  async function confirmAdd() {
    if (!selectedKeys.length || submitting) return;
    const chosen = selectedKeys.map(key => allItemsByKey.get(key)).filter((item): item is HistoryImageItem => Boolean(item));
    if (!chosen.length) return;
    setSubmitting(true);
    try {
      const result = await studio.addHistoryImages(chosen);
      if (result.added > 0) onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  }

  function triggerLocalUpload() {
    onOpenChange(false);
    requestAnimationFrame(() => onUploadLocal());
  }

  const modeBadgeLabel = imageMode ? '生图参考图' : framesMode ? (model.frameImages === 1 ? '视频首帧' : '视频首尾帧') : '视频参考图';

  return <>
    <Dialog open={open} onOpenChange={value => { if (!submitting) onOpenChange(value); }}>
      <DialogContent
        id="history-image-picker-dialog"
        className="flex max-h-[88dvh] max-w-[780px] flex-col gap-0 overflow-hidden rounded-xl border-border bg-card p-0"
      >
        <DialogHeader className="shrink-0 space-y-1.5 px-5 pb-3.5 pt-5 text-left">
          <div className="flex flex-wrap items-center gap-2 pr-7">
            <DialogTitle className="flex items-center gap-2 text-base font-medium">
              <Images className="size-4 text-primary" />
              复用历史图片
            </DialogTitle>
            <Badge variant="secondary" className="rounded px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
              {modeBadgeLabel} · {currentImageCount}/{limit}
            </Badge>
          </div>
          <DialogDescription className="text-xs leading-5">
            {framesMode
              ? '可直接复用历史会话中生成或上传过的图片作为首尾帧，按点击顺序自动分配。'
              : '可直接复用历史会话中生成或上传过的图片加入参考区，按点击顺序编号引用。'}
          </DialogDescription>
        </DialogHeader>

        {/* 筛选工具栏：会话范围（本会话 / 全局）、来源类型（全部 / 生成 / 上传）、搜索框 */}
        <div className="shrink-0 space-y-2.5 border-y border-border/70 bg-background/40 px-5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center rounded-lg border border-border/80 bg-background/70 p-0.5" role="tablist" aria-label="会话范围筛选">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <button
                      type="button"
                      role="tab"
                      id="history-scope-current"
                      aria-selected={scope === 'current'}
                      disabled={!hasActiveConversation}
                      onClick={() => setScope('current')}
                      className={cn(
                        'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition-colors',
                        scope === 'current'
                          ? 'bg-primary/15 text-foreground ring-1 ring-primary/35'
                          : 'text-muted-foreground hover:text-foreground',
                        !hasActiveConversation && 'cursor-not-allowed opacity-45',
                      )}
                    >
                      <MessageSquare className="size-3" />
                      本会话
                      <span className="tabular-nums text-[10px] opacity-75">{currentItems.length}</span>
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent className="text-xs">
                  {hasActiveConversation ? '仅筛选当前会话中生成或上传过的图片' : '当前为新创作，暂无本会话记录，已自动展示全局图片'}
                </TooltipContent>
              </Tooltip>
              <button
                type="button"
                role="tab"
                id="history-scope-global"
                aria-selected={scope === 'global'}
                onClick={() => setScope('global')}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition-colors',
                  scope === 'global'
                    ? 'bg-primary/15 text-foreground ring-1 ring-primary/35'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Globe className="size-3" />
                全局
                <span className="tabular-nums text-[10px] opacity-75">{globalItems.length}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="图片来源筛选">
              {([
                { value: 'all', label: '全部', count: scopedItems.length },
                { value: 'generated', label: '生成图片', count: generatedCount },
                { value: 'uploaded', label: '上传图片', count: uploadedCount },
              ] as const).map(tab => (
                <button
                  key={tab.value}
                  type="button"
                  id={`history-source-${tab.value}`}
                  aria-pressed={sourceFilter === tab.value}
                  onClick={() => setSourceFilter(tab.value)}
                  className={cn(
                    'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition-colors',
                    sourceFilter === tab.value
                      ? 'border-border bg-secondary text-foreground'
                      : 'border-transparent text-muted-foreground hover:bg-secondary/50 hover:text-foreground',
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="tabular-nums text-[10px] opacity-70">{tab.count}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              id="history-image-search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={scope === 'global' ? '搜索提示词、文件名或会话名称…' : '搜索本会话的提示词或文件名…'}
              aria-label="搜索历史图片"
              className="h-8 bg-background/70 pl-8 pr-8 text-xs shadow-none"
            />
            {query ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>

          {remaining === 0 ? (
            <p role="status" className="rounded-md border border-amber-200/20 bg-amber-200/5 px-3 py-1.5 text-[11px] text-amber-200/85">
              当前模式参考图已达上限（{currentImageCount}/{limit}），请先移除参考区中的部分图片后再添加。
            </p>
          ) : null}
        </div>

        {/* 图片网格区 */}
        <div className="min-h-[260px] flex-1 overflow-y-auto px-5 py-4">
          {visibleItems.length === 0 ? (
            <div className="flex h-full min-h-[230px] flex-col items-center justify-center gap-3 text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-border/70 bg-secondary/40 text-muted-foreground">
                <Images className="size-5" />
              </div>
              {scope === 'current' && currentItems.length === 0 && globalItems.length > 0 ? <>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-foreground">当前会话还没有可复用的图片</p>
                  <p className="text-[11px] text-muted-foreground">其他历史会话中共有 {globalItems.length} 张生成或上传过的图片可供复用。</p>
                </div>
                <Button type="button" variant="secondary" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setScope('global')}>
                  <Globe className="size-3.5" />
                  切换到全局（{globalItems.length} 张）
                </Button>
              </> : globalItems.length === 0 ? <>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-foreground">还没有历史图片记录</p>
                  <p className="text-[11px] text-muted-foreground">在会话中生成图片，或上传参考图并提交创作后，图片会自动出现在这里。</p>
                </div>
                <Button type="button" variant="secondary" size="sm" className="h-8 gap-1.5 text-xs" onClick={triggerLocalUpload}>
                  <Upload className="size-3.5" />
                  从本机上传图片
                </Button>
              </> : <>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-foreground">没有找到符合条件的图片</p>
                  <p className="text-[11px] text-muted-foreground">试试更换关键词、切换来源类型或查看全局历史。</p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {(sourceFilter !== 'all' || query) ? (
                    <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => { setSourceFilter('all'); setQuery(''); }}>
                      重置筛选
                    </Button>
                  ) : null}
                  {scope === 'current' && globalItems.length > currentItems.length ? (
                    <Button type="button" variant="secondary" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setScope('global')}>
                      <Globe className="size-3.5" />
                      切换到全局（{globalItems.length} 张）
                    </Button>
                  ) : null}
                </div>
              </>}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
              {visibleItems.map(item => {
                const selectedIndex = selectedKeys.indexOf(item.key);
                const selected = selectedIndex >= 0;
                const status = isItemSelectable(item);
                const disabled = !selected && !status.selectable;
                const compatibility = getHistoryImageCompatibility(item, model);
                const broken = brokenKeys.has(item.key);
                const primaryLabel = item.source === 'generated' ? (item.prompt || item.name) : item.name;
                const dimensionText = item.width && item.height ? `${item.width}×${item.height}` : '';

                const card = (
                  <div
                    key={item.key}
                    role="button"
                    tabIndex={disabled ? -1 : 0}
                    aria-pressed={selected}
                    aria-disabled={disabled}
                    onClick={() => { if (!disabled || selected) toggleSelect(item); else if (status.reason) toast.error(status.reason); }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        if (!disabled || selected) toggleSelect(item);
                      }
                    }}
                    className={cn(
                      'group relative flex flex-col overflow-hidden rounded-lg border bg-background/50 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      selected
                        ? 'border-primary ring-1 ring-primary/60'
                        : disabled
                          ? 'cursor-not-allowed border-border/60 opacity-55'
                          : 'cursor-pointer border-border/80 hover:border-primary/50',
                    )}
                  >
                    <div className="checkerboard relative aspect-square w-full overflow-hidden">
                      {broken ? (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-secondary/40 text-muted-foreground">
                          <ImageOff className="size-5 opacity-60" />
                          <span className="text-[10px]">预览不可用</span>
                        </div>
                      ) : (
                        <img
                          src={item.previewUrl}
                          alt={primaryLabel}
                          loading="lazy"
                          onError={() => setBrokenKeys(prev => new Set(prev).add(item.key))}
                          className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                        />
                      )}

                      {/* 左上角：图片来源（生成 / 上传） */}
                      <span className={cn(
                        'pointer-events-none absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[9px] font-medium backdrop-blur-sm',
                        item.source === 'generated'
                          ? 'bg-black/70 text-primary'
                          : 'bg-black/70 text-white/90',
                      )}>
                        {item.source === 'generated' ? <Sparkles className="size-2.5" /> : <Upload className="size-2.5" />}
                        {item.source === 'generated' ? '生成' : '上传'}
                      </span>

                      {/* 右上角：选中编号 / 已在参考区 / 不兼容提示 */}
                      {selected ? (
                        <span className="pointer-events-none absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground shadow-sm">
                          <Check className="size-2.5 stroke-[3]" />
                          {slotLabel(selectedIndex)}
                        </span>
                      ) : !compatibility.compatible ? (
                        <span className="pointer-events-none absolute right-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[9px] text-amber-200/90">
                          尺寸不符
                        </span>
                      ) : status.inDraft ? (
                        <span className="pointer-events-none absolute right-1.5 top-1.5 inline-flex items-center gap-0.5 rounded bg-black/75 px-1.5 py-0.5 text-[9px] text-white/85">
                          <Check className="size-2.5 text-primary" />
                          已在参考区
                        </span>
                      ) : !disabled ? (
                        <span className="pointer-events-none absolute right-1.5 top-1.5 size-4 rounded-full border border-white/60 bg-black/35 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                      ) : null}

                      {/* 右下角：放大预览按钮 */}
                      {!broken ? (
                        <button
                          type="button"
                          aria-label={`放大预览 ${primaryLabel}`}
                          onClick={event => { event.stopPropagation(); setPreviewItem(item); }}
                          className="absolute bottom-1.5 right-1.5 flex size-6 items-center justify-center rounded-md bg-black/65 text-white/85 opacity-0 transition-opacity hover:bg-black hover:text-white group-hover:opacity-100 group-focus-visible:opacity-100"
                        >
                          <Expand className="size-3.5" />
                        </button>
                      ) : null}
                    </div>

                    {/* 底部元信息：提示词/文件名 + 来源会话/时间 + 分辨率 */}
                    <div className="space-y-0.5 px-2.5 py-2">
                      <p className="truncate text-[11px] font-medium text-foreground/90" title={primaryLabel}>
                        {primaryLabel}
                      </p>
                      <div className="flex items-center justify-between gap-1.5 text-[9px] text-muted-foreground">
                        <span className="truncate" title={scope === 'global' ? item.conversationTitle : formatShortTime(item.timestamp)}>
                          {scope === 'global' ? item.conversationTitle : formatShortTime(item.timestamp)}
                        </span>
                        {dimensionText ? <span className="shrink-0 tabular-nums opacity-80">{dimensionText}</span> : null}
                      </div>
                    </div>
                  </div>
                );

                if (!compatibility.compatible && compatibility.reason) {
                  return (
                    <Tooltip key={item.key}>
                      <TooltipTrigger asChild>{card}</TooltipTrigger>
                      <TooltipContent className="max-w-64 text-xs">{compatibility.reason}</TooltipContent>
                    </Tooltip>
                  );
                }
                return card;
              })}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-border/70 bg-card px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-[11px]" onClick={triggerLocalUpload} disabled={submitting}>
              <Upload className="size-3.5" />
              上传本地图片
            </Button>
            <span className="hidden text-[11px] text-muted-foreground sm:inline">
              {selectedKeys.length > 0
                ? `已选 ${selectedKeys.length} 张 · 还可添加 ${Math.max(0, remaining - selectedKeys.length)} 张`
                : `当前还可添加 ${remaining} 张`}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {selectedKeys.length > 0 ? (
              <Button type="button" variant="ghost" size="sm" className="h-8 text-[11px] text-muted-foreground" onClick={() => setSelectedKeys([])} disabled={submitting}>
                清空选择
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" className="h-8 text-[11px]" onClick={() => onOpenChange(false)} disabled={submitting}>
              取消
            </Button>
            <Button
              type="button"
              id="history-image-confirm"
              size="sm"
              className="h-8 gap-1.5 text-[11px] shadow-none"
              disabled={selectedKeys.length === 0 || submitting}
              onClick={() => void confirmAdd()}
            >
              {submitting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
              {submitting ? '正在添加…' : selectedKeys.length > 0 ? `添加参考图 (${selectedKeys.length})` : '添加参考图'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>

    {/* 单图大图预览弹窗 */}
    <Dialog open={Boolean(previewItem)} onOpenChange={value => { if (!value) setPreviewItem(null); }}>
      <DialogContent className="max-h-[92dvh] max-w-4xl overflow-y-auto rounded-xl border-border bg-card p-4 sm:p-5">
        {previewItem ? <>
          <DialogHeader className="pr-7 text-left">
            <DialogTitle className="flex flex-wrap items-center gap-2 text-sm font-medium">
              <Badge variant="secondary" className="rounded px-1.5 py-0.5 text-[10px] font-normal">
                {previewItem.source === 'generated' ? '生成图片' : '上传图片'}
              </Badge>
              <span className="truncate">{previewItem.name}</span>
            </DialogTitle>
            <DialogDescription className="text-[11px]">
              来自会话「{previewItem.conversationTitle}」
              {previewItem.width && previewItem.height ? ` · ${previewItem.width}×${previewItem.height}` : ''}
              {previewItem.timestamp ? ` · ${formatShortTime(previewItem.timestamp)}` : ''}
            </DialogDescription>
          </DialogHeader>
          <img
            src={previewItem.previewUrl}
            alt={previewItem.prompt || previewItem.name}
            className="checkerboard mx-auto max-h-[65dvh] w-full rounded-lg object-contain"
          />
          {previewItem.prompt ? (
            <p className="rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-xs leading-6 text-muted-foreground">
              {previewItem.prompt}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => setPreviewItem(null)}>
              返回列表
            </Button>
            {(() => {
              const isSelected = selectedKeys.includes(previewItem.key);
              const status = isItemSelectable(previewItem);
              return (
                <Button
                  type="button"
                  size="sm"
                  className="h-8 text-xs shadow-none"
                  disabled={!isSelected && !status.selectable}
                  onClick={() => { toggleSelect(previewItem); setPreviewItem(null); }}
                >
                  {isSelected ? '取消选择' : '选择这张图片'}
                </Button>
              );
            })()}
          </div>
        </> : null}
      </DialogContent>
    </Dialog>
  </>;
}
