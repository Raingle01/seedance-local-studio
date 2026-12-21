import { Component, Suspense, lazy, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { ArrowUpRight, LoaderCircle, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Toaster } from '@/components/ui/sonner';
import { StudioSidebar } from '@/components/studio-sidebar';
import { Composer } from '@/components/composer';
import { SettingsDialog } from '@/components/settings-dialog';
import { RunCard } from '@/components/run-card';
import { ImageRunCard } from '@/components/image-run-card';
import { AudioRunCard } from '@/components/audio-run-card';
import { Model3dRunCard } from '@/components/model3d-run-card';
import { useStudio } from '@/hooks/use-studio';
import { api, errorMessage, storage } from '@/lib/studio';
import type { Conversation, Folder, Model3dRun, VideoRun } from '@/types';

const EditorWorkspace = lazy(() => import('@/editor/editor-workspace'));

type Action = { type: 'rename'; conversation: Conversation } | { type: 'recover'; run: VideoRun | Model3dRun } | { type: 'create-folder' } | { type: 'rename-folder'; folder: Folder };

const actionMeta = {
  'rename': { title: '给灵感起个名字', description: '一个好名字，让下一次寻找更容易。', label: '会话名称', button: '保存名称', placeholder: '' },
  'create-folder': { title: '新建文件夹', description: '把相关的创作放进同一个文件夹，整理你的灵感。', label: '文件夹名称', button: '创建文件夹', placeholder: '例如：商业提案' },
  'rename-folder': { title: '重命名文件夹', description: '给文件夹换个更合适的名字。', label: '文件夹名称', button: '保存名称', placeholder: '' },
  'recover': { title: '恢复已有任务', description: '从方舟控制台复制这次生成的任务 ID，恢复追踪不会重新提交生成。', label: '任务 ID', button: '恢复追踪', placeholder: 'cgt-…' },
} as const;

function Workspace() {
  const studio = useStudio();
  const [workspaceMode, setWorkspaceMode] = useState<'create' | 'editor'>(() => storage.get<'create' | 'editor'>('workspace-mode', 'create'));
  const [pendingEditorRunId, setPendingEditorRunId] = useState<string | null>(null);
  const imageMode = studio.model.kind === 'image';
  const audioMode = studio.model.kind === 'audio';
  const model3dMode = studio.model.kind === '3d';
  function changeWorkspaceMode(mode: 'create' | 'editor') {
    setWorkspaceMode(mode);
    storage.set('workspace-mode', mode);
  }
  function openRunInEditor(runId: string) {
    setPendingEditorRunId(runId);
    changeWorkspaceMode('editor');
  }
  const [search, setSearch] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [actionValue, setActionValue] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deletingFolder, setDeletingFolder] = useState<Folder | null>(null);
  const [deleteFolderError, setDeleteFolderError] = useState('');
  const [deleteFolderBusy, setDeleteFolderBusy] = useState(false);
  const scrollRoot = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const previousConversation = useRef<string | null>(null);
  const lastRun = studio.conversation?.runs.at(-1);
  const meta = action ? actionMeta[action.type] : null;
  useEffect(() => {
    const viewport = scrollRoot.current?.querySelector('[data-radix-scroll-area-viewport]');
    const switched = previousConversation.current !== studio.activeId;
    previousConversation.current = studio.activeId;
    if (!viewport) return;
    if (switched || nearBottom.current) requestAnimationFrame(() => { viewport.scrollTop = viewport.scrollHeight; });
  }, [studio.activeId, studio.conversation?.runs.length, lastRun?.status, lastRun?.result?.localUrl]);
  useEffect(() => {
    const preventFileNavigation = (event: DragEvent) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); };
    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    return () => { window.removeEventListener('dragover', preventFileNavigation); window.removeEventListener('drop', preventFileNavigation); };
  }, []);
  function openAction(value: Action) { setAction(value); setActionValue(value.type === 'rename' ? value.conversation.title : value.type === 'rename-folder' ? value.folder.name : ''); setActionError(''); }
  async function submitAction() {
    if (!action) return;
    setActionBusy(true); setActionError('');
    try {
      if (action.type === 'rename') await studio.rename(action.conversation.id, actionValue.trim());
      else if (action.type === 'create-folder') await studio.createFolder(actionValue.trim());
      else if (action.type === 'rename-folder') await studio.renameFolder(action.folder.id, actionValue.trim());
      else { await api(`/api/tasks/${action.run.id}/recover`, { method: 'POST', body: { taskId: actionValue.trim() } }); toast.success('已恢复追踪，将自动获取结果。'); }
      setAction(null);
    } catch (error) { setActionError(errorMessage(error)); }
    finally { setActionBusy(false); }
  }
  return <SidebarProvider className="h-svh min-h-0 overflow-hidden">
    <StudioSidebar studio={studio} workspaceMode={workspaceMode} onWorkspaceModeChange={changeWorkspaceMode} search={search} onSearch={setSearch} onRename={conversation => openAction({ type: 'rename', conversation })} onDelete={conversation => { setDeleting(conversation); setDeleteError(''); }} onCreateFolder={() => openAction({ type: 'create-folder' })} onRenameFolder={folder => openAction({ type: 'rename-folder', folder })} onDeleteFolder={folder => { setDeletingFolder(folder); setDeleteFolderError(''); }} />
    <SidebarInset className="min-h-0 min-w-0 bg-background">
      <header className="flex h-[68px] shrink-0 items-center justify-between gap-4 border-b border-border/70 px-4 sm:px-7">
        <div className="flex min-w-0 items-center gap-3"><SidebarTrigger id="sidebar-trigger" aria-label="切换侧边栏" title="切换侧边栏" className="text-muted-foreground" /><Separator orientation="vertical" className="hidden h-4 sm:block" /><span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{workspaceMode === 'editor' ? '剪辑工作台' : '创作空间'}</span><span className="hidden text-muted-foreground/40 sm:inline">/</span><span id="conversation-title" className="truncate text-xs">{workspaceMode === 'editor' ? '视频剪辑与 AI 段落配音' : studio.conversation?.title || '新创作'}</span></div>
        <div className="flex shrink-0 items-center gap-3 sm:gap-5"><Badge variant="outline" className="gap-1.5 border-transparent px-0 text-[10px] font-normal text-muted-foreground"><span className={`size-1 rounded-full ${studio.online ? 'bg-emerald-400/60' : 'bg-amber-300/70'}`} />{studio.online ? '本地运行' : '正在重连'}</Badge><Button asChild variant="ghost" size="sm" className="hidden h-7 gap-1 px-0 text-[10px] font-normal text-muted-foreground hover:bg-transparent hover:text-foreground sm:inline-flex"><a href={imageMode ? "https://ark.volcengine.com/region:cn-beijing/docs/seedream-5-5" : audioMode || workspaceMode === 'editor' ? "https://ark.volcengine.com/region:cn-beijing/docs/seed-audio-1-5" : model3dMode ? "https://ark.volcengine.com/region:cn-beijing/docs/3d-generation" : "https://ark.volcengine.com/region:cn-beijing/docs/seedance-2-5-and-2-6"} target="_blank" rel="noreferrer">使用指南<ArrowUpRight className="!size-3" /></a></Button></div>
      </header>
      {workspaceMode === 'editor' ? (
        <Suspense fallback={<div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground"><LoaderCircle className="mr-2 size-4 animate-spin text-primary" />正在加载剪辑工作台…</div>}>
          <EditorWorkspace studio={studio} pendingImportRunId={pendingEditorRunId} onConsumePendingImport={() => setPendingEditorRunId(null)} />
        </Suspense>
      ) : studio.conversation ? <>
        <ScrollArea ref={scrollRoot} className="min-h-0 flex-1" onScrollCapture={event => { const node = event.target as HTMLElement; nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 150; }}>
          <section id="timeline" className="mx-auto flex w-full max-w-[930px] flex-col gap-9 px-4 py-6 sm:px-10" aria-label="当前对话">{studio.conversation.runs.map(run => run.kind === 'image' ? <ImageRunCard key={run.id} run={run} onReuse={studio.reuse} onEdit={studio.editImage} onReference={studio.referenceImage} onSendTo3d={studio.sendImageTo3d} /> : run.kind === 'audio' ? <AudioRunCard key={run.id} run={run} onReuse={studio.reuse} onReferenceAudio={studio.referenceAudio} onReferenceVideo={studio.referenceVideo} onOpenEditor={openRunInEditor} /> : run.kind === '3d' ? <Model3dRunCard key={run.id} run={run} onReuse={studio.reuse} onRecover={run => openAction({ type: 'recover', run })} onSnapshot={studio.addSnapshotToDraft} /> : <RunCard key={run.id} run={run} onReuse={studio.reuse} onRecover={run => openAction({ type: 'recover', run })} onReference={studio.referenceVideo} onUseLastFrame={studio.useLastFrameAsFirstFrame} onOpenEditor={openRunInEditor} />)}</section>
        </ScrollArea>
        <div className="shrink-0 px-3 pb-4 pt-2 sm:px-8 sm:pb-5"><Composer studio={studio} /></div>
      </> : <ScrollArea className="min-h-0 flex-1">
        <main className="home-canvas mx-auto flex min-h-[calc(100svh-68px)] w-full max-w-[930px] flex-col px-4 pb-5 pt-11 sm:px-10 sm:pt-14">
          <div className="my-auto w-full py-6">
            <section className="mb-8 text-center sm:mb-10"><p className="mb-5 flex items-center justify-center gap-2.5 text-[9px] tracking-[.2em] text-muted-foreground"><Sparkles className="size-3.5 text-primary/80" />{imageMode ? 'YOUR IDEAS. IN FRAME.' : audioMode ? 'YOUR IDEAS. IN SOUND.' : model3dMode ? 'YOUR IDEAS. IN 3D.' : 'YOUR IDEAS. IN MOTION.'}</p><h1 className="text-[27px] font-medium tracking-tight sm:text-[36px]">今天，想创造点什么？</h1><p className="mt-4 text-xs tracking-wide text-muted-foreground">{imageMode ? '从一个想法开始，把想象变成看得见的画面。' : audioMode ? '从一个想法开始，让对白、音效与配乐自然发生。' : model3dMode ? '从一张参考图或一段描述开始，生成带 PBR 材质的精细 3D 资产。' : '从一个想法开始，让每一帧都属于你。'}</p></section>
            <Composer studio={studio} />
          </div>
          <footer className="mt-auto flex justify-between gap-3 pt-10 text-[7px] tracking-[.16em] text-muted-foreground/50 sm:pt-12 sm:text-[8px]"><span>IMAGINE IT. MAKE IT REAL.</span><span>SEEDANCE · SEEDREAM · SEED AUDIO · 3D</span></footer>
        </main>
      </ScrollArea>}
    </SidebarInset>
    <SettingsDialog open={studio.settingsOpen} onOpenChange={studio.setSettingsOpen} config={studio.snapshot.config} onSave={studio.applyConfig} />
    <Dialog open={Boolean(action)} onOpenChange={open => { if (!open && !actionBusy) setAction(null); }}><DialogContent className="max-w-[430px] rounded-xl bg-card"><DialogHeader className="text-left"><DialogTitle className="text-lg font-medium">{meta?.title ?? ''}</DialogTitle><DialogDescription className="pt-1 text-xs leading-6">{meta?.description ?? ''}</DialogDescription></DialogHeader><form onSubmit={e => { e.preventDefault(); void submitAction(); }} className="space-y-4"><Label htmlFor="action-input" className="sr-only">{meta?.label ?? ''}</Label><Input id="action-input" autoComplete="off" value={actionValue} onChange={e => setActionValue(e.target.value)} placeholder={meta?.placeholder ?? ''} className="bg-background/50 text-xs" autoFocus />{actionError ? <p role="alert" className="text-xs text-destructive">{actionError}</p> : null}<DialogFooter className="flex-row justify-end gap-2"><Button type="button" variant="outline" size="sm" onClick={() => setAction(null)} disabled={actionBusy}>取消</Button><Button id="action-confirm" type="submit" size="sm" disabled={actionBusy}>{actionBusy ? <LoaderCircle className="animate-spin" /> : null}{meta?.button ?? ''}</Button></DialogFooter></form></DialogContent></Dialog>
    <AlertDialog open={Boolean(deleting)} onOpenChange={open => { if (!open && !deleteBusy) setDeleting(null); }}><AlertDialogContent className="max-w-[430px] rounded-xl bg-card"><AlertDialogHeader className="text-left"><AlertDialogTitle className="text-lg font-medium">删除这段创作记录？</AlertDialogTitle><AlertDialogDescription className="text-xs leading-6">会话将从侧边栏移除，已保存到本机的图片、视频、音频和 3D 文件会保留。</AlertDialogDescription></AlertDialogHeader>{deleteError ? <p role="alert" className="text-xs text-destructive">{deleteError}</p> : null}<AlertDialogFooter className="flex-row justify-end gap-2"><AlertDialogCancel disabled={deleteBusy} className="mt-0 h-8 text-xs">取消</AlertDialogCancel><AlertDialogAction id="delete-confirm" disabled={deleteBusy} className="h-8 bg-destructive/85 text-xs text-destructive-foreground hover:bg-destructive" onClick={async event => { event.preventDefault(); if (!deleting) return; setDeleteBusy(true); try { await studio.remove(deleting.id); setDeleting(null); } catch (error) { setDeleteError(errorMessage(error)); } finally { setDeleteBusy(false); } }}>删除会话</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    <AlertDialog open={Boolean(deletingFolder)} onOpenChange={open => { if (!open && !deleteFolderBusy) setDeletingFolder(null); }}><AlertDialogContent className="max-w-[430px] rounded-xl bg-card"><AlertDialogHeader className="text-left"><AlertDialogTitle className="text-lg font-medium">删除文件夹？</AlertDialogTitle><AlertDialogDescription className="text-xs leading-6">将删除文件夹「{deletingFolder?.name}」和其中 {studio.snapshot.conversations.filter(c => c.folderId === deletingFolder?.id).length} 个会话，以及这些会话使用的参考素材、已保存到本机的图片、视频、音频和 3D 原文件。此操作无法恢复。</AlertDialogDescription></AlertDialogHeader>{deleteFolderError ? <p role="alert" className="text-xs text-destructive">{deleteFolderError}</p> : null}<AlertDialogFooter className="flex-row justify-end gap-2"><AlertDialogCancel disabled={deleteFolderBusy} className="mt-0 h-8 text-xs">取消</AlertDialogCancel><AlertDialogAction id="delete-folder-confirm" disabled={deleteFolderBusy} className="h-8 bg-destructive/85 text-xs text-destructive-foreground hover:bg-destructive" onClick={async event => { event.preventDefault(); if (!deletingFolder) return; setDeleteFolderBusy(true); try { await studio.removeFolder(deletingFolder.id); setDeletingFolder(null); } catch (error) { setDeleteFolderError(errorMessage(error)); } finally { setDeleteFolderBusy(false); } }}>删除文件夹</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    <Toaster theme="dark" position="bottom-center" closeButton duration={4500} />
  </SidebarProvider>;
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: boolean }> {
  state = { error: false };
  static getDerivedStateFromError() { return { error: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('界面加载失败', error.message, info.componentStack); }
  render() { return this.state.error ? <div className="grid min-h-svh place-items-center bg-background p-6"><Card className="max-w-sm"><CardContent className="space-y-4 p-6"><h1 className="text-lg">界面暂时无法加载</h1><p className="text-sm text-muted-foreground">创作记录仍保存在本机。刷新页面后可继续。</p><Button onClick={() => location.reload()}>刷新页面</Button></CardContent></Card></div> : this.props.children; }
}
export default function App() { return <ErrorBoundary><Workspace /></ErrorBoundary>; }
