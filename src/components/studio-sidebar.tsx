import { useState, type DragEvent } from 'react';
import { ArrowUpRight, ChevronDown, Film, Folder as FolderIcon, FolderInput, FolderMinus, FolderPlus, LoaderCircle, MessageSquare, MoreHorizontal, Pencil, Plus, Scissors, Search, Settings2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuAction, SidebarMenuButton, SidebarMenuItem, useSidebar } from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';
import { activeStatuses, errorMessage, storage } from '@/lib/studio';
import type { Conversation, Folder } from '@/types';
import type { Studio } from '@/hooks/use-studio';

// 自定义拖拽类型：窗口级文件拖拽拦截与输入框上传区只认 Files，互不干扰。
const DRAG_MIME = 'application/x-studio-conversation';

function dateGroup(iso: string) {
  const date = new Date(iso), today = new Date();
  if (date.toDateString() === today.toDateString()) return '今天';
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? '昨天' : '更早的创作';
}
type Props = { studio: Studio; workspaceMode: 'create' | 'editor'; onWorkspaceModeChange: (mode: 'create' | 'editor') => void; search: string; onSearch: (value: string) => void; onRename: (c: Conversation) => void; onDelete: (c: Conversation) => void; onCreateFolder: () => void; onRenameFolder: (f: Folder) => void; onDeleteFolder: (f: Folder) => void };
export function StudioSidebar({ studio, workspaceMode, onWorkspaceModeChange, search, onSearch, onRename, onDelete, onCreateFolder, onRenameFolder, onDeleteFolder }: Props) {
  const { setOpenMobile } = useSidebar();
  const [clearing, setClearing] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [clearError, setClearError] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<string[]>(() => storage.get<string[]>('folders-collapsed', []));
  const [dragOverFolder, setDragOverFolder] = useState<string | null>(null);
  const [unfiledHover, setUnfiledHover] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const conversations = [...studio.snapshot.conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).filter(c => !search || [c.title, ...c.runs.map(r => r.prompt)].some(text => text.toLocaleLowerCase().includes(search.toLocaleLowerCase())));
  const folders = studio.snapshot.folders;
  const unfiled = conversations.filter(c => !c.folderId);
  const groups = new Map<string, Conversation[]>();
  for (const c of unfiled) { const label = dateGroup(c.updatedAt); groups.set(label, [...(groups.get(label) || []), c]); }
  function select(id: string | null) { onWorkspaceModeChange('create'); studio.selectConversation(id); setOpenMobile(false); }
  function toggleFolder(id: string) {
    setCollapsedFolders(previous => {
      const next = previous.includes(id) ? previous.filter(f => f !== id) : [...previous, id];
      storage.set('folders-collapsed', next);
      return next;
    });
  }
  const isConversationDrag = (event: DragEvent) => event.dataTransfer.types.includes(DRAG_MIME);
  function move(id: string, folderId: string | null) { studio.moveConversation(id, folderId).catch(error => toast.error(errorMessage(error))); }
  function conversationRow(c: Conversation, nested = false) {
    return (
      <SidebarMenuItem key={c.id} draggable
        onDragStart={event => { event.dataTransfer.setData(DRAG_MIME, c.id); event.dataTransfer.effectAllowed = 'move'; setDraggingId(c.id); }}
        onDragEnd={() => setDraggingId(null)}
        className={draggingId === c.id ? 'opacity-50' : undefined}>
        <SidebarMenuButton className={cn('gap-2.5 text-xs data-[active=true]:bg-primary/10 data-[active=true]:text-foreground', nested ? 'h-9 px-2.5' : 'h-10 px-3')} isActive={workspaceMode === 'create' && c.id === studio.activeId} onClick={() => select(c.id)} title={c.title}><MessageSquare className="text-muted-foreground" /><span>{c.title}</span>{c.runs.some(r => activeStatuses.has(r.status)) ? <span className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-primary" aria-label="正在生成" /> : null}</SidebarMenuButton>
        <DropdownMenu><DropdownMenuTrigger asChild><SidebarMenuAction className="top-2" showOnHover aria-label={`管理会话 ${c.title}`}><MoreHorizontal /></SidebarMenuAction></DropdownMenuTrigger><DropdownMenuContent side="right" align="start" className="min-w-36">
          <DropdownMenuItem onSelect={() => onRename(c)} className="gap-2 text-xs"><Pencil className="size-3.5" />重命名</DropdownMenuItem>
          {folders.length ? <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2 text-xs"><FolderInput className="size-3.5" />移动到文件夹</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-36">
              {folders.map(f => <DropdownMenuItem key={f.id} disabled={c.folderId === f.id} onSelect={() => move(c.id, f.id)} className="gap-2 text-xs"><FolderIcon className="size-3.5 text-muted-foreground" /><span className="truncate">{f.name}</span></DropdownMenuItem>)}
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!c.folderId} onSelect={() => move(c.id, null)} className="gap-2 text-xs"><FolderMinus className="size-3.5" />移出文件夹</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub> : null}
          <DropdownMenuItem onSelect={() => onDelete(c)} className="gap-2 text-xs text-destructive focus:text-destructive"><Trash2 className="size-3.5" />删除会话</DropdownMenuItem>
        </DropdownMenuContent></DropdownMenu>
      </SidebarMenuItem>
    );
  }
  return (
    <Sidebar className="border-sidebar-border" aria-label="创作记录">
      <SidebarHeader className="gap-5 px-4 pb-3 pt-7">
        <Button variant="ghost" onClick={() => select(null)} aria-label="即刻首页" className="h-auto w-fit justify-start gap-3 px-2 py-0 hover:bg-transparent">
          <img src="/assets/mark.svg" alt="" className="size-8" /><span className="text-[22px] font-semibold tracking-wide">即刻</span><span className="pt-1 text-[8px] tracking-[.2em] text-muted-foreground">STUDIO</span>
        </Button>
        <Button id="new-chat" variant="secondary" onClick={() => select(null)} className="h-10 justify-start gap-2.5 border border-border/60 bg-secondary/80 text-xs shadow-none"><Plus className="size-4" />开启新创作<ArrowUpRight className="ml-auto size-3.5 text-muted-foreground" /></Button>
        <div className="space-y-1.5">
          <button
            id="nav-create-workspace"
            type="button"
            onClick={() => { onWorkspaceModeChange('create'); setOpenMobile(false); }}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-md border px-3 py-2.5 text-left text-xs transition-colors',
              workspaceMode === 'create'
                ? 'border-primary/25 bg-primary/8 text-foreground'
                : 'border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
            )}
          >
            <Film className={cn('size-4', workspaceMode === 'create' ? 'text-primary' : 'text-muted-foreground')} />
            <span>创作工作台</span>
            <Badge variant="outline" className="ml-auto border-transparent p-0 text-[7px] font-normal tracking-wider text-muted-foreground">IMAGE · VIDEO · AUDIO · 3D</Badge>
          </button>
          <button
            id="nav-editor-workspace"
            type="button"
            onClick={() => { onWorkspaceModeChange('editor'); setOpenMobile(false); }}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-md border px-3 py-2.5 text-left text-xs transition-colors',
              workspaceMode === 'editor'
                ? 'border-primary/25 bg-primary/8 text-foreground'
                : 'border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
            )}
          >
            <Scissors className={cn('size-4', workspaceMode === 'editor' ? 'text-primary' : 'text-muted-foreground')} />
            <span>剪辑工作台</span>
            <Badge variant="outline" className="ml-auto border-transparent p-0 text-[7px] font-normal tracking-wider text-muted-foreground">EDIT · DUB</Badge>
          </button>
        </div>
      </SidebarHeader>
      <SidebarContent className="gap-0 px-2">
        <SidebarGroup className="pb-1">
          <SidebarGroupLabel className="mb-2 flex items-center justify-between text-[11px]"><span>创作记录<span id="history-count" className="ml-1 text-[10px] tabular-nums">{studio.snapshot.conversations.length}</span></span><Button id="create-folder" variant="ghost" size="icon" onClick={onCreateFolder} aria-label="新建文件夹" title="新建文件夹" className="size-5 p-0 text-muted-foreground hover:bg-transparent hover:text-foreground"><FolderPlus className="size-3.5" /></Button></SidebarGroupLabel>
          <div className="relative px-1"><Search className="pointer-events-none absolute left-3.5 top-2.5 size-3.5 text-muted-foreground" /><Input id="history-search" aria-label="搜索会话" placeholder="搜索你的灵感" value={search} onChange={e => onSearch(e.target.value)} className="h-9 border-transparent bg-transparent pl-9 text-xs shadow-none placeholder:text-muted-foreground/70 focus-visible:border-border focus-visible:ring-0" /></div>
        </SidebarGroup>
        {folders.map(folder => {
          const items = conversations.filter(c => c.folderId === folder.id);
          if (search && !items.length) return null;
          const open = !collapsedFolders.includes(folder.id);
          return (
            <SidebarGroup key={folder.id} className={cn('rounded-md py-1 transition-colors', dragOverFolder === folder.id && 'bg-primary/10 ring-1 ring-primary/40')}
              onDragOver={event => { if (!isConversationDrag(event)) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move'; setDragOverFolder(folder.id); }}
              onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOverFolder(current => current === folder.id ? null : current); }}
              onDrop={event => { if (!isConversationDrag(event)) return; event.preventDefault(); event.stopPropagation(); setDragOverFolder(null); const id = event.dataTransfer.getData(DRAG_MIME); if (id) move(id, folder.id); }}>
              <SidebarGroupContent><SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton onClick={() => toggleFolder(folder.id)} aria-expanded={open} title={folder.name} className="h-8 gap-2 px-3 text-[11px] font-medium"><ChevronDown className={cn('size-3 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} /><FolderIcon className="size-3.5 shrink-0 text-muted-foreground" /><span className="truncate">{folder.name}</span><span className="ml-auto text-[10px] tabular-nums text-muted-foreground/60">{items.length}</span></SidebarMenuButton>
                  <DropdownMenu><DropdownMenuTrigger asChild><SidebarMenuAction showOnHover aria-label={`管理文件夹 ${folder.name}`}><MoreHorizontal /></SidebarMenuAction></DropdownMenuTrigger><DropdownMenuContent side="right" align="start" className="min-w-36"><DropdownMenuItem onSelect={() => onRenameFolder(folder)} className="gap-2 text-xs"><Pencil className="size-3.5" />重命名</DropdownMenuItem><DropdownMenuItem onSelect={() => onDeleteFolder(folder)} className="gap-2 text-xs text-destructive focus:text-destructive"><Trash2 className="size-3.5" />删除文件夹</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
                </SidebarMenuItem>
              </SidebarMenu></SidebarGroupContent>
              {open ? <SidebarGroupContent><SidebarMenu className="mt-1 ml-5 w-auto border-l border-sidebar-border/70 pl-2">
                {items.length ? items.map(c => conversationRow(c, true)) : <li className="px-2.5 py-1 text-[10px] text-muted-foreground/60">拖入会话，整理这份灵感</li>}
              </SidebarMenu></SidebarGroupContent> : null}
            </SidebarGroup>
          );
        })}
        <div className={cn('rounded-md transition-colors', unfiledHover && 'ring-1 ring-primary/25')}
          onDragOver={event => { if (!isConversationDrag(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setUnfiledHover(true); }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setUnfiledHover(false); }}
          onDrop={event => { if (!isConversationDrag(event)) return; event.preventDefault(); setUnfiledHover(false); const id = event.dataTransfer.getData(DRAG_MIME); if (id) move(id, null); }}>
          {!conversations.length ? <div className="mx-3 mt-16 flex flex-col items-center text-center text-muted-foreground"><MessageSquare className="mb-4 size-6 opacity-40" /><p className="text-xs">{search ? '还没有找到这份灵感' : '故事，从这里开始'}</p><p className="mt-2 text-[10px] text-muted-foreground/65">{search ? '换个关键词试试' : '你的每一次创作，都会留在这里'}</p></div> : null}
          {[...groups].map(([label, records]) => <SidebarGroup key={label} className="py-1"><SidebarGroupLabel className="text-[10px] text-muted-foreground/70">{label}</SidebarGroupLabel><SidebarGroupContent><SidebarMenu>
            {records.map(c => conversationRow(c))}
          </SidebarMenu></SidebarGroupContent></SidebarGroup>)}
        </div>
      </SidebarContent>
      <SidebarFooter className="gap-4 px-4 pb-5 pt-4">
        <Button id="clear-history" variant="ghost" disabled={!studio.snapshot.conversations.length} onClick={() => { setClearError(''); setClearing(true); }} title="删除所有会话及会话中的本机文件" className="h-9 w-full justify-start gap-2.5 px-2 text-[11px] font-normal text-muted-foreground/90 hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"><Trash2 className="size-3.5" />清空全部创作记录</Button>
        <Separator className="bg-border/60" />
        <Button id="open-settings" variant="ghost" onClick={() => { setOpenMobile(false); studio.setSettingsOpen(true); }} className="h-auto justify-start gap-3 px-2 py-2 text-left"><span className="rounded-lg border border-border p-2"><Settings2 className="size-4 text-muted-foreground" /></span><span className="space-y-1"><span className="block text-xs font-normal">工作台设置</span><span className="block text-[10px] font-normal text-muted-foreground">{studio.snapshot.config.hasApiKey ? 'API Key 已配置' : '连接你的 API Key'}</span></span></Button>
        <div className="flex items-center gap-1.5 px-2 text-[9px] text-muted-foreground/70"><span className="size-1 rounded-full bg-emerald-400/50" />创作记录保存在本机<span className="ml-auto text-[8px]">v2.0</span></div>
      </SidebarFooter>
      <AlertDialog open={clearing} onOpenChange={open => { if (!open && !clearBusy) setClearing(false); }}><AlertDialogContent className="max-w-[430px] rounded-xl bg-card"><AlertDialogHeader className="text-left"><AlertDialogTitle className="text-lg font-medium">清空全部创作记录？</AlertDialogTitle><AlertDialogDescription className="text-xs leading-6">将删除全部 {studio.snapshot.conversations.length} 个会话，以及会话中使用的参考素材、已保存到本机的图片、视频、音频和 3D 原文件。输入框中的草稿不受影响，此操作无法恢复。</AlertDialogDescription></AlertDialogHeader>{clearError ? <p role="alert" className="text-xs text-destructive">{clearError}</p> : null}<AlertDialogFooter className="flex-row justify-end gap-2"><AlertDialogCancel disabled={clearBusy} className="mt-0 h-8 text-xs">取消</AlertDialogCancel><AlertDialogAction id="clear-all-confirm" disabled={clearBusy} className="h-8 bg-destructive/85 text-xs text-destructive-foreground hover:bg-destructive" onClick={async event => { event.preventDefault(); setClearBusy(true); try { await studio.clearAll(); setClearing(false); } catch (error) { setClearError(errorMessage(error)); } finally { setClearBusy(false); } }}>{clearBusy ? <LoaderCircle className="animate-spin" /> : null}清空记录</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    </Sidebar>
  );
}
