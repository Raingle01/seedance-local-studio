import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Cpu,
  Download,
  Film,
  FolderOpen,
  LoaderCircle,
  Pencil,
  Plus,
  Redo2,
  Trash2,
  Undo2,
  Upload,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { EditorAudioEngine } from '@/editor/audio-engine';
import { DubbingPanel } from '@/editor/dubbing-panel';
import { ExportDialog } from '@/editor/export-dialog';
import { ImportVideoDialog } from '@/editor/import-video-dialog';
import { TimelineCanvas, type TimelineHandle } from '@/editor/timeline-canvas';
import {
  canProjectSmartCopy,
  clamp,
  computeTimelineLayout,
  formatFileSize,
  formatShortSeconds,
  getDubMetrics,
  roundTime,
  splitVideoClipsAt,
} from '@/editor/timeline-math';
import type {
  DubClip,
  EditorCapabilities,
  EditorProject,
  EditorProjectSummary,
  EditorRefVoice,
  EditorSelection,
  EditorSseEvent,
  ExportRecord,
  TimelineRange,
  VideoClip,
} from '@/editor/types';
import { VideoStage, type VideoStageHandle } from '@/editor/video-stage';
import type { Studio } from '@/hooks/use-studio';
import { api, errorMessage, storage } from '@/lib/studio';

type Props = {
  studio: Studio;
  pendingImportRunId: string | null;
  onConsumePendingImport: () => void;
};

type UndoSnapshot = {
  videoClips: VideoClip[];
  dubClips: DubClip[];
};

const LAST_PROJECT_KEY = 'editor-active-project';

function triggerFileDownload(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export default function EditorWorkspace({ studio, pendingImportRunId, onConsumePendingImport }: Props) {
  const audioEngine = useMemo(() => new EditorAudioEngine(), []);
  const stageRef = useRef<VideoStageHandle>(null);
  const timelineRef = useRef<TimelineHandle>(null);
  const dubInputRef = useRef<HTMLTextAreaElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const [capabilities, setCapabilities] = useState<EditorCapabilities | null>(null);
  const [projects, setProjects] = useState<EditorProjectSummary[]>([]);
  const [refVoices, setRefVoices] = useState<EditorRefVoice[]>([]);
  const [project, setProject] = useState<EditorProject | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const [range, setRange] = useState<TimelineRange | null>(null);
  const [selection, setSelection] = useState<EditorSelection>({ type: 'none' });
  const [playing, setPlaying] = useState(false);
  const [soloPlayingClipId, setSoloPlayingClipId] = useState<string | null>(null);

  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [activeExportId, setActiveExportId] = useState<string | null>(null);
  const [autoDownload, setAutoDownload] = useState<boolean>(() => storage.get('editor-auto-download', true));
  const [previewExport, setPreviewExport] = useState<ExportRecord | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);

  const [undoStack, setUndoStack] = useState<UndoSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<UndoSnapshot[]>([]);

  const projectRef = useRef<EditorProject | null>(null);
  projectRef.current = project;
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef(false);
  const autoDownloadRef = useRef(autoDownload);
  autoDownloadRef.current = autoDownload;
  const downloadedExportsRef = useRef<Set<string>>(new Set());
  const playingRef = useRef(false);
  playingRef.current = playing;

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    audioEngine.dispose();
  }, [audioEngine]);

  const refreshProjectList = useCallback(async () => {
    try {
      const data = await api<{ projects: EditorProjectSummary[] }>('/api/editor/projects');
      setProjects(data.projects || []);
      return data.projects || [];
    } catch {
      return [];
    }
  }, []);

  const loadProject = useCallback(async (id: string) => {
    const data = await api<EditorProject>(`/api/editor/projects/${id}`);
    setProject(data);
    setRange(null);
    setSelection({ type: 'none' });
    setUndoStack([]);
    setRedoStack([]);
    storage.set(LAST_PROJECT_KEY, data.id);
    return data;
  }, []);

  const createProject = useCallback(async (title?: string, importRunId?: string) => {
    const created = await api<EditorProject>('/api/editor/projects', {
      method: 'POST',
      body: { ...(title ? { title } : {}), ...(importRunId ? { importRunId } : {}) },
    });
    setProject(created);
    setRange(null);
    setSelection({ type: 'none' });
    setUndoStack([]);
    setRedoStack([]);
    storage.set(LAST_PROJECT_KEY, created.id);
    void refreshProjectList();
    return created;
  }, [refreshProjectList]);

  // 初始化：探测本机 FFmpeg 能力并载入/自动创建首个项目
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        const [caps, listData, refVoiceData] = await Promise.all([
          api<EditorCapabilities>('/api/editor/capabilities'),
          api<{ projects: EditorProjectSummary[] }>('/api/editor/projects'),
          api<{ refVoices: EditorRefVoice[] }>('/api/editor/ref-voices'),
        ]);
        if (!alive) return;
        setCapabilities(caps);
        const list = listData.projects || [];
        setProjects(list);
        setRefVoices(refVoiceData.refVoices || []);

        if (pendingImportRunId) {
          const run = studio.snapshot.conversations.flatMap(c => c.runs).find(r => r.id === pendingImportRunId);
          const title = (run?.prompt?.trim().slice(0, 22) || '视频配音剪辑');
          await createProject(title, pendingImportRunId);
          onConsumePendingImport();
          toast.success('已载入视频到剪辑工作台');
        } else {
          const lastId = storage.get<string | null>(LAST_PROJECT_KEY, null);
          const target = list.find(p => p.id === lastId) || list[0];
          if (target) {
            await loadProject(target.id);
          } else {
            await createProject('未命名剪辑项目');
          }
        }
      } catch (error) {
        if (alive) toast.error(errorMessage(error));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  // 如果工作台已经打开时从外部再次触发「去剪辑」导入视频
  useEffect(() => {
    if (!pendingImportRunId || loading) return;
    let cancelled = false;
    (async () => {
      try {
        const run = studio.snapshot.conversations.flatMap(c => c.runs).find(r => r.id === pendingImportRunId);
        const title = (run?.prompt?.trim().slice(0, 22) || '视频配音剪辑');
        await createProject(title, pendingImportRunId);
        if (!cancelled) {
          onConsumePendingImport();
          toast.success('已新建项目并导入视频');
        }
      } catch (error) {
        if (!cancelled) {
          onConsumePendingImport();
          toast.error(errorMessage(error));
        }
      }
    })();
    return () => { cancelled = true; };
  }, [pendingImportRunId, loading, createProject, onConsumePendingImport, studio.snapshot.conversations]);

  // 立即将当前本地时间轴状态落盘到服务端
  const flushSave = useCallback(async (override?: EditorProject) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const current = override || projectRef.current;
    if (!current) return;
    pendingSaveRef.current = false;
    setSaving(true);
    try {
      await api<EditorProject>(`/api/editor/projects/${current.id}`, {
        method: 'PUT',
        body: {
          title: current.title,
          videoClips: current.videoClips,
          dubClips: current.dubClips.map(c => ({
            id: c.id,
            startTime: c.startTime,
            targetStart: c.targetStart,
            targetEnd: c.targetEnd,
            trimStart: c.trimStart,
            trimEnd: c.trimEnd,
            playbackRate: c.playbackRate,
            volume: c.volume,
            muted: c.muted,
            duckingMode: c.duckingMode,
            duckingLevel: c.duckingLevel,
            activeTakeId: c.activeTakeId,
          })),
        },
      });
    } catch (error) {
      toast.error(`保存工程失败：${errorMessage(error)}`);
    } finally {
      setSaving(false);
    }
  }, []);

  const scheduleSave = useCallback(() => {
    pendingSaveRef.current = true;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => { void flushSave(); }, 350);
  }, [flushSave]);

  // 监听主 SSE 通道上的 editor 事件（媒体雪碧图就绪 / 配音完成 / 导出实时进度）
  useEffect(() => {
    const onEditorEvent = (event: Event) => {
      const detail = (event as CustomEvent<EditorSseEvent>).detail;
      if (!detail) return;
      if (detail.type === 'ref-voices-updated' && 'refVoices' in detail) {
        setRefVoices(detail.refVoices || []);
        return;
      }
      if (!('projectId' in detail)) return;
      const cur = projectRef.current;
      if (!cur || detail.projectId !== cur.id) {
        if (detail.type === 'project-created' || detail.type === 'project-deleted' || detail.type === 'export-ready') {
          void refreshProjectList();
        }
        return;
      }

      if (detail.type === 'export-progress' && 'exportId' in detail) {
        setProject(prev => {
          if (!prev || prev.id !== detail.projectId) return prev;
          return {
            ...prev,
            exports: prev.exports.map(e => (e.id === detail.exportId ? { ...e, progress: detail.progress } : e)),
          };
        });
        return;
      }

      if ('project' in detail && detail.project) {
        const incoming = detail.project;
        if (detail.type === 'media-ready') {
          // 仅更新媒体缓存元数据，不打断用户正在拖拽编辑的时间轴
          setProject(prev => (prev && prev.id === incoming.id ? { ...prev, media: incoming.media } : prev));
          return;
        }
        if (detail.type === 'dub-ready' || detail.type === 'dub-failed') {
          setProject(prev => (prev && prev.id === incoming.id ? { ...prev, dubClips: incoming.dubClips, updatedAt: incoming.updatedAt } : prev));
          if (detail.type === 'dub-ready') {
            const latestReady = [...incoming.dubClips]
              .filter(c => c.status === 'ready')
              .sort((a, b) => (b.takes[0]?.createdAt || '').localeCompare(a.takes[0]?.createdAt || ''))[0];
            if (latestReady) {
              const m = getDubMetrics(latestReady);
              setSelection({ type: 'dub', clipId: latestReady.id });
              toast.success(
                m.isOverflowing
                  ? `配音已生成（${m.effectiveDuration.toFixed(2)}s），超出选区 +${m.overflowSeconds.toFixed(2)}s，可一键变速贴合`
                  : `段落配音已生成（${m.effectiveDuration.toFixed(2)}s）`,
              );
            }
          } else {
            toast.error('段落配音生成失败或已取消');
          }
          void refreshProjectList();
          return;
        }
        if (detail.type === 'export-ready' || detail.type === 'export-failed') {
          setProject(prev => (prev && prev.id === incoming.id ? { ...prev, exports: incoming.exports, updatedAt: incoming.updatedAt } : prev));
          if (detail.type === 'export-ready') {
            const newest = incoming.exports.find(e => e.status === 'succeeded');
            if (newest) {
              toast.success(`导出完成（耗时 ${(newest.elapsedMs / 1000).toFixed(2)}s），已保存到项目`);
              if (autoDownloadRef.current && !downloadedExportsRef.current.has(newest.id)) {
                downloadedExportsRef.current.add(newest.id);
                triggerFileDownload(`${newest.url}?download=1`, `${newest.label}.mp4`);
              }
            }
          } else {
            const failed = incoming.exports[0];
            if (failed?.status === 'failed') toast.error(`导出失败：${failed.error || '请重试'}`);
          }
          void refreshProjectList();
          return;
        }
        if (!pendingSaveRef.current) {
          setProject(incoming);
        }
      }
    };
    window.addEventListener('studio:editor-event', onEditorEvent);
    return () => window.removeEventListener('studio:editor-event', onEditorEvent);
  }, [refreshProjectList]);

  const pushUndo = useCallback((snapshot: UndoSnapshot) => {
    setUndoStack(prev => [...prev.slice(-39), snapshot]);
    setRedoStack([]);
  }, []);

  const applyVideoClips = useCallback((nextClips: VideoClip[], commit = true) => {
    const cur = projectRef.current;
    if (!cur) return;
    if (commit) {
      pushUndo({ videoClips: cur.videoClips, dubClips: cur.dubClips });
    }
    setProject(prev => (prev ? { ...prev, videoClips: nextClips } : prev));
    if (commit) scheduleSave();
  }, [pushUndo, scheduleSave]);

  const applyDubClips = useCallback((nextDubs: DubClip[], commit = true) => {
    const cur = projectRef.current;
    if (!cur) return;
    if (commit) {
      pushUndo({ videoClips: cur.videoClips, dubClips: cur.dubClips });
    }
    setProject(prev => (prev ? { ...prev, dubClips: nextDubs } : prev));
    if (commit) scheduleSave();
  }, [pushUndo, scheduleSave]);

  const handleUndo = useCallback(() => {
    const cur = projectRef.current;
    if (!cur || undoStack.length === 0) return;
    const prevSnap = undoStack[undoStack.length - 1];
    setUndoStack(stack => stack.slice(0, -1));
    setRedoStack(stack => [...stack.slice(-39), { videoClips: cur.videoClips, dubClips: cur.dubClips }]);
    setProject(p => (p ? { ...p, videoClips: prevSnap.videoClips, dubClips: prevSnap.dubClips } : p));
    scheduleSave();
  }, [scheduleSave, undoStack]);

  const handleRedo = useCallback(() => {
    const cur = projectRef.current;
    if (!cur || redoStack.length === 0) return;
    const nextSnap = redoStack[redoStack.length - 1];
    setRedoStack(stack => stack.slice(0, -1));
    setUndoStack(stack => [...stack.slice(-39), { videoClips: cur.videoClips, dubClips: cur.dubClips }]);
    setProject(p => (p ? { ...p, videoClips: nextSnap.videoClips, dubClips: nextSnap.dubClips } : p));
    scheduleSave();
  }, [redoStack, scheduleSave]);

  // 时间轴高频 tick：直接驱动播放头 DOM，0 次 React state 更新
  const handleTimeTick = useCallback((seconds: number) => {
    timelineRef.current?.setPlayheadTime(seconds, playingRef.current);
  }, []);

  const handleUploadVideos = useCallback(async (files: FileList | File[]) => {
    const cur = projectRef.current;
    if (!cur) return;
    const list = [...files];
    if (!list.length) return;
    setUploading(true);
    let added = 0;
    try {
      for (const file of list) {
        const lower = file.name.toLowerCase();
        const mime = file.type === 'video/quicktime' || lower.endsWith('.mov')
          ? 'video/quicktime'
          : (file.type === 'video/mp4' || lower.endsWith('.mp4') ? 'video/mp4' : '');
        if (!mime) {
          toast.error(`不支持的格式：${file.name}（仅支持 MP4 / MOV）`);
          continue;
        }
        if (file.size > 500 * 1024 * 1024) {
          toast.error(`${file.name} 超过 500MB 上限`);
          continue;
        }
        const res = await api<{ project: EditorProject }>(`/api/editor/projects/${cur.id}/media/upload`, {
          method: 'POST',
          headers: { 'Content-Type': mime, 'X-File-Name': encodeURIComponent(file.name) },
          body: file,
        });
        setProject(res.project);
        added++;
      }
      if (added > 0) {
        toast.success(added > 1 ? `已载入 ${added} 段视频到时间轴` : '视频已载入时间轴');
        void refreshProjectList();
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setUploading(false);
    }
  }, [refreshProjectList]);

  const handleImportHistoryVideo = useCallback(async (runId: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    try {
      const res = await api<{ project: EditorProject }>(`/api/editor/projects/${cur.id}/media/import-run`, {
        method: 'POST',
        body: { runId },
      });
      setProject(res.project);
      toast.success('已从创作记录导入视频到时间轴');
      void refreshProjectList();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [refreshProjectList]);

  const handleSplitAtPlayhead = useCallback(() => {
    const cur = projectRef.current;
    if (!cur) return;
    const t = stageRef.current?.getCurrentTime() ?? 0;
    const result = splitVideoClipsAt(cur.videoClips, t);
    if (!result) {
      toast.info('请将播放头移动到视频片段中间位置（距两端至少 0.15 秒）再分割');
      return;
    }
    applyVideoClips(result.clips, true);
    setSelection({ type: 'video', clipId: result.rightClipId });
    toast.success(`已在 ${t.toFixed(2)}s 处分割片段`);
  }, [applyVideoClips]);

  const handleMoveVideoClip = useCallback((clipId: string, dir: -1 | 1) => {
    const cur = projectRef.current;
    if (!cur) return;
    const idx = cur.videoClips.findIndex(c => c.id === clipId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= cur.videoClips.length) return;
    const next = [...cur.videoClips];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    applyVideoClips(next, true);
  }, [applyVideoClips]);

  const handleDeleteDubClip = useCallback(async (clipId: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    try {
      const updated = await api<EditorProject>(`/api/editor/projects/${cur.id}/dubs/${clipId}`, { method: 'DELETE' });
      setProject(updated);
      if (selection.type === 'dub' && selection.clipId === clipId) setSelection({ type: 'none' });
      toast.success('已删除配音片段');
      void refreshProjectList();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [refreshProjectList, selection]);

  const handleDeleteSelected = useCallback(() => {
    const cur = projectRef.current;
    if (!cur || selection.type === 'none') return;
    if (selection.type === 'video') {
      const next = cur.videoClips.filter(c => c.id !== selection.clipId);
      applyVideoClips(next, true);
      setSelection({ type: 'none' });
      toast.success('已删除视频片段并自动衔接');
    } else if (selection.type === 'dub') {
      void handleDeleteDubClip(selection.clipId);
    }
  }, [applyVideoClips, handleDeleteDubClip, selection]);

  const handleGenerateDub = useCallback(async (payload: {
    startTime: number;
    endTime: number;
    text: string;
    voiceUri: string;
    voiceName: string;
    speechRate: number;
    loudnessRate: number;
    pitchRate: number;
    duckingMode: 'duck' | 'mute' | 'mix';
    duckingLevel: number;
    clipId?: string;
  }) => {
    const cur = projectRef.current;
    if (!cur) return;
    if (pendingSaveRef.current) await flushSave();
    try {
      const res = await api<{ clip: DubClip; project: EditorProject }>(`/api/editor/projects/${cur.id}/dub`, {
        method: 'POST',
        body: payload,
      });
      setProject(res.project);
      setSelection({ type: 'dub', clipId: res.clip.id });
      toast.info('已提交 Seed Audio 生成段落配音，可继续剪辑其他段落…');
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [flushSave]);

  const handleCancelDub = useCallback(async (jobId: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    try {
      await api(`/api/editor/projects/${cur.id}/dub/${jobId}/cancel`, { method: 'POST' });
      toast.info('正在取消配音生成…');
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, []);

  const handleUpdateDubClip = useCallback((clipId: string, patch: Partial<DubClip>, commit = true) => {
    const cur = projectRef.current;
    if (!cur) return;
    const next = cur.dubClips.map(c => (c.id === clipId ? { ...c, ...patch } : c));
    applyDubClips(next, commit);
  }, [applyDubClips]);

  const handleUpdateVideoClip = useCallback((clipId: string, patch: Partial<VideoClip>, commit = true) => {
    const cur = projectRef.current;
    if (!cur) return;
    const next = cur.videoClips.map(c => (c.id === clipId ? { ...c, ...patch } : c));
    applyVideoClips(next, commit);
  }, [applyVideoClips]);

  const handleSoloPreviewDub = useCallback(async (clip: DubClip) => {
    if (soloPlayingClipId === clip.id) {
      audioEngine.stopSolo();
      setSoloPlayingClipId(null);
      return;
    }
    stageRef.current?.pause();
    const metrics = getDubMetrics(clip);
    if (!metrics.take?.audioUrl) return;
    setSoloPlayingClipId(clip.id);
    const ok = await audioEngine.playSolo(metrics.take.audioUrl, {
      trimStart: metrics.trimStart,
      trimEnd: metrics.trimEnd,
      playbackRate: metrics.playbackRate,
      volume: clip.volume,
      onEnded: () => setSoloPlayingClipId(prev => (prev === clip.id ? null : prev)),
    });
    if (!ok) {
      setSoloPlayingClipId(null);
      toast.error('音频试听加载失败');
    }
  }, [audioEngine, soloPlayingClipId]);

  const handleUploadRefVoice = useCallback(async (file: File, name: string, alsoRegisterCloud: boolean): Promise<EditorRefVoice | null> => {
    try {
      const headers: Record<string, string> = {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      };
      if (name) headers['X-Voice-Name'] = encodeURIComponent(name);
      const res = await api<{ voice: EditorRefVoice; trimmed?: boolean; converted?: boolean; refVoices: EditorRefVoice[] }>('/api/editor/ref-voices/upload', {
        method: 'POST',
        headers,
        body: file,
      });
      setRefVoices(res.refVoices || []);
      const notes: string[] = [];
      if (res.converted) notes.push('已自动转码为标准音频');
      if (res.trimmed) notes.push('已自动截取前 29.5 秒');
      toast.success(`参考音色「${res.voice.name}」已就绪${notes.length ? `（${notes.join('，')}）` : ''}`);

      if (alsoRegisterCloud && studio.snapshot.config.hasApiKey) {
        const lower = file.name.toLowerCase();
        if (lower.endsWith('.wav') || lower.endsWith('.mp3')) {
          try {
            await studio.registerVoice(file, name || res.voice.name, false);
          } catch { /* 本地参考音色已可用，云端注册失败不阻断 */ }
        }
      }
      return res.voice;
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  }, [studio]);

  const handleExtractRefVoice = useCallback(async (startTime: number, endTime: number, name: string): Promise<EditorRefVoice | null> => {
    const cur = projectRef.current;
    if (!cur) return null;
    if (pendingSaveRef.current) await flushSave();
    try {
      const res = await api<{ voice: EditorRefVoice; refVoices: EditorRefVoice[] }>(`/api/editor/projects/${cur.id}/ref-voices/extract`, {
        method: 'POST',
        body: { startTime, endTime, name },
      });
      setRefVoices(res.refVoices || []);
      toast.success(`已从视频提取参考音色「${res.voice.name}」（${res.voice.duration.toFixed(1)}s）`);
      return res.voice;
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  }, [flushSave]);

  const handleDeleteRefVoice = useCallback(async (id: string) => {
    try {
      const res = await api<{ refVoices: EditorRefVoice[] }>(`/api/editor/ref-voices/${id}`, { method: 'DELETE' });
      setRefVoices(res.refVoices || []);
      toast.success('已删除参考音色');
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, []);

  const handleStartExport = useCallback(async (label: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    if (pendingSaveRef.current) await flushSave();
    try {
      const res = await api<{ exportRecord: ExportRecord; project: EditorProject }>(`/api/editor/projects/${cur.id}/export`, {
        method: 'POST',
        body: { label },
      });
      setProject(res.project);
      setActiveExportId(res.exportRecord.id);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [flushSave]);

  const handleCancelExport = useCallback(async (exportId: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    try {
      await api(`/api/editor/projects/${cur.id}/export/${exportId}/cancel`, { method: 'POST' });
      toast.info('已请求取消导出');
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, []);

  const handleDeleteExport = useCallback(async (exportId: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    try {
      const updated = await api<EditorProject>(`/api/editor/projects/${cur.id}/exports/${exportId}`, { method: 'DELETE' });
      setProject(updated);
      if (activeExportId === exportId) setActiveExportId(null);
      toast.success('已删除导出文件');
      void refreshProjectList();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [activeExportId, refreshProjectList]);

  const handleRenameProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const cur = projectRef.current;
    const trimmed = renameValue.trim();
    if (!cur || !trimmed) return;
    const next = { ...cur, title: trimmed };
    setProject(next);
    setRenameOpen(false);
    await flushSave(next);
    void refreshProjectList();
    toast.success('已更新项目名称');
  };

  const handleDeleteProject = async () => {
    const cur = projectRef.current;
    if (!cur) return;
    try {
      await api(`/api/editor/projects/${cur.id}`, { method: 'DELETE' });
      setDeleteOpen(false);
      toast.success('已删除剪辑项目');
      const remaining = await refreshProjectList();
      if (remaining.length > 0) await loadProject(remaining[0].id);
      else await createProject('未命名剪辑项目');
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  // 工作台快捷键（焦点在输入控件时自动忽略）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        stageRef.current?.togglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stageRef.current?.stepFrame(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stageRef.current?.stepFrame(1);
      } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleSplitAtPlayhead();
      } else if (e.key.toLowerCase() === 'i') {
        e.preventDefault();
        const cur = projectRef.current;
        if (!cur) return;
        const { totalDuration } = computeTimelineLayout(cur.videoClips);
        if (totalDuration <= 0) return;
        const now = clamp(roundTime(stageRef.current?.getCurrentTime() ?? 0, 3), 0, totalDuration);
        const end = range && range.end > now + 0.1 ? range.end : roundTime(Math.min(totalDuration, now + Math.min(3, totalDuration - now)), 3);
        if (end > now + 0.05) setRange({ start: now, end });
      } else if (e.key.toLowerCase() === 'o') {
        e.preventDefault();
        const cur = projectRef.current;
        if (!cur) return;
        const { totalDuration } = computeTimelineLayout(cur.videoClips);
        if (totalDuration <= 0) return;
        const now = clamp(roundTime(stageRef.current?.getCurrentTime() ?? 0, 3), 0, totalDuration);
        const start = range && range.start < now - 0.1 ? range.start : roundTime(Math.max(0, now - 3), 3);
        if (now > start + 0.05) setRange({ start, end: now });
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selection.type !== 'none') {
          e.preventDefault();
          handleDeleteSelected();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleDeleteSelected, handleRedo, handleSplitAtPlayhead, handleUndo, range, selection]);

  const activeExport = activeExportId && project
    ? project.exports.find(e => e.id === activeExportId) || null
    : null;
  const smartCopyReady = canProjectSmartCopy(project);

  if (loading || !project) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-background">
        <div className="flex items-center gap-2.5 text-xs text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin text-primary" />
          正在加载剪辑工作台…
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files.length) void handleUploadVideos(e.dataTransfer.files);
      }}
    >
      {/* 顶部剪辑操作栏 */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-card/70 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-1.5">
          {/* 项目切换菜单 */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id="editor-project-switcher" variant="outline" size="sm" className="h-8 max-w-[200px] gap-1.5 border-border/80 bg-background/60 px-2.5 text-xs font-medium">
                <FolderOpen className="size-3.5 shrink-0 text-primary" />
                <span className="truncate">{project.title}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
              <DropdownMenuItem onSelect={() => void createProject()} className="gap-2 text-xs">
                <Plus className="size-3.5 text-primary" />
                新建空白剪辑项目
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => { setRenameValue(project.title); setRenameOpen(true); }} className="gap-2 text-xs">
                <Pencil className="size-3.5" />
                重命名当前项目
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDeleteOpen(true)} className="gap-2 text-xs text-destructive focus:text-destructive">
                <Trash2 className="size-3.5" />
                删除当前项目
              </DropdownMenuItem>
              {projects.length > 0 ? <DropdownMenuSeparator /> : null}
              <div className="max-h-56 overflow-y-auto">
                {projects.map(item => (
                  <DropdownMenuItem
                    key={item.id}
                    onSelect={() => { if (item.id !== project.id) void loadProject(item.id); }}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      {item.id === project.id ? <Check className="size-3 shrink-0 text-primary" /> : <span className="size-3 shrink-0" />}
                      <span className="truncate">{item.title}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{formatShortSeconds(item.duration)}</span>
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            id="editor-upload-video-btn"
            type="button"
            variant="secondary"
            size="sm"
            disabled={uploading}
            onClick={() => uploadInputRef.current?.click()}
            className="h-8 gap-1.5 px-2.5 text-xs shadow-none"
          >
            {uploading ? <LoaderCircle className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            <span className="hidden sm:inline">{uploading ? '导入中…' : '上传视频'}</span>
          </Button>
          <input
            ref={uploadInputRef}
            type="file"
            accept="video/mp4,video/quicktime,.mp4,.mov"
            multiple
            hidden
            onChange={e => {
              if (e.target.files?.length) void handleUploadVideos(e.target.files);
              e.target.value = '';
            }}
          />

          <Button
            id="editor-import-history-btn"
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setImportDialogOpen(true)}
            className="h-8 gap-1.5 px-2.5 text-xs"
          >
            <Film className="size-3.5 text-primary" />
            <span className="hidden md:inline">导入历史视频</span>
          </Button>

          <div className="mx-1 hidden h-4 w-px bg-border/80 sm:block" />

          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={undoStack.length === 0}
            onClick={handleUndo}
            title="撤销 (Cmd/Ctrl+Z)"
            className="hidden size-7 text-muted-foreground hover:text-foreground sm:inline-flex"
          >
            <Undo2 className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={redoStack.length === 0}
            onClick={handleRedo}
            title="重做 (Cmd/Ctrl+Shift+Z)"
            className="hidden size-7 text-muted-foreground hover:text-foreground sm:inline-flex"
          >
            <Redo2 className="size-3.5" />
          </Button>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {saving ? (
            <span className="hidden text-[10px] text-muted-foreground sm:inline">保存中…</span>
          ) : null}
          {capabilities ? (
            <Badge
              variant="outline"
              title={capabilities.ffmpeg ? `${capabilities.encoderLabel}\n${capabilities.ffmpegVersion}` : '未检测到 FFmpeg'}
              className="hidden gap-1 border-border/70 bg-background/50 px-2 py-0.5 text-[10px] font-normal text-muted-foreground xl:inline-flex"
            >
              {smartCopyReady ? <Zap className="size-3 text-primary" /> : <Cpu className="size-3 text-primary" />}
              {smartCopyReady ? '无损直通就绪' : capabilities.hardwareAccelerated ? capabilities.encoderLabel : capabilities.ffmpeg ? 'FFmpeg CPU' : '未安装 FFmpeg'}
            </Badge>
          ) : null}

          <Button
            id="editor-export-btn"
            type="button"
            size="sm"
            disabled={project.videoClips.length === 0}
            onClick={() => {
              setActiveExportId(null);
              setExportDialogOpen(true);
            }}
            className="h-8 gap-1.5 px-3 text-xs font-medium shadow-none"
          >
            <Download className="size-3.5" />
            导出 MP4
          </Button>
        </div>
      </div>

      {/* 中间工作区：左视频监视器 + 右段落配音与属性面板 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        <VideoStage
          ref={stageRef}
          media={project.media}
          videoClips={project.videoClips}
          dubClips={project.dubClips}
          range={range}
          audioEngine={audioEngine}
          onTimeTick={handleTimeTick}
          onPlayingChange={setPlaying}
          onUploadClick={() => uploadInputRef.current?.click()}
          onImportHistoryClick={() => setImportDialogOpen(true)}
        />

        <DubbingPanel
          media={project.media}
          videoClips={project.videoClips}
          dubClips={project.dubClips}
          exports={project.exports}
          voices={studio.snapshot.voices || []}
          refVoices={refVoices}
          hasApiKey={studio.snapshot.config.hasApiKey}
          range={range}
          selection={selection}
          dubInputRef={dubInputRef}
          getPlayheadTime={() => stageRef.current?.getCurrentTime() ?? 0}
          onRangeChange={setRange}
          onSelectionChange={sel => {
            setSelection(sel);
            if (sel.type === 'dub') {
              const found = project.dubClips.find(c => c.id === sel.clipId);
              if (found) stageRef.current?.seek(found.startTime);
            }
          }}
          onPlayRange={(start, end) => void stageRef.current?.play(start, end)}
          onGenerateDub={handleGenerateDub}
          onCancelDub={handleCancelDub}
          onUpdateDubClip={handleUpdateDubClip}
          onDeleteDubClip={handleDeleteDubClip}
          onSoloPreviewDub={handleSoloPreviewDub}
          soloPlayingClipId={soloPlayingClipId}
          onUpdateVideoClip={handleUpdateVideoClip}
          onUploadRefVoice={handleUploadRefVoice}
          onExtractRefVoice={handleExtractRefVoice}
          onDeleteRefVoice={handleDeleteRefVoice}
          onOpenSettings={() => studio.setSettingsOpen(true)}
          onPreviewExport={setPreviewExport}
          onDeleteExport={handleDeleteExport}
          onCancelExport={handleCancelExport}
        />
      </div>

      {/* 底部 60fps Canvas 2D 多轨时间轴 */}
      <TimelineCanvas
        ref={timelineRef}
        media={project.media}
        videoClips={project.videoClips}
        dubClips={project.dubClips}
        range={range}
        selection={selection}
        onSeek={t => stageRef.current?.seek(t)}
        onRangeChange={setRange}
        onSelectionChange={setSelection}
        onVideoClipsChange={applyVideoClips}
        onDubClipsChange={applyDubClips}
        onSplitAtPlayhead={handleSplitAtPlayhead}
        onDeleteSelected={handleDeleteSelected}
        onMoveVideoClip={handleMoveVideoClip}
        onFocusDubInput={() => {
          setSelection({ type: 'none' });
          requestAnimationFrame(() => dubInputRef.current?.focus());
        }}
        getPlayheadTime={() => stageRef.current?.getCurrentTime() ?? 0}
      />

      {/* 拖放视频遮罩 */}
      {dragOver ? (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="flex flex-col items-center rounded-xl border-2 border-dashed border-primary bg-card/90 px-10 py-8 text-center">
            <Upload className="mb-3 size-8 text-primary" />
            <p className="text-sm font-medium">松开即可导入视频到时间轴</p>
            <p className="mt-1 text-xs text-muted-foreground">支持 MP4 / MOV 格式，最高 500MB</p>
          </div>
        </div>
      ) : null}

      {/* 从历史创作导入视频弹窗 */}
      <ImportVideoDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        conversations={studio.snapshot.conversations}
        onImport={handleImportHistoryVideo}
      />

      {/* 导出配置与实时进度弹窗 */}
      <ExportDialog
        open={exportDialogOpen}
        onOpenChange={setExportDialogOpen}
        project={project}
        capabilities={capabilities}
        activeExport={activeExport}
        autoDownload={autoDownload}
        onAutoDownloadChange={v => {
          setAutoDownload(v);
          storage.set('editor-auto-download', v);
        }}
        onStartExport={handleStartExport}
        onCancelExport={handleCancelExport}
      />

      {/* 成品视频回放弹窗 */}
      <Dialog open={Boolean(previewExport)} onOpenChange={open => { if (!open) setPreviewExport(null); }}>
        <DialogContent className="max-w-[680px] rounded-xl bg-card">
          <DialogHeader className="text-left">
            <DialogTitle className="text-base font-medium">{previewExport?.label || '成品预览'}</DialogTitle>
            <DialogDescription className="text-xs">
              {previewExport ? `${previewExport.width}×${previewExport.height} · ${formatShortSeconds(previewExport.duration)} · ${formatFileSize(previewExport.size)} · ${previewExport.encoderLabel}` : ''}
            </DialogDescription>
          </DialogHeader>
          {previewExport ? (
            <video controls autoPlay playsInline src={previewExport.url} className="max-h-[60vh] w-full rounded-lg bg-black object-contain" />
          ) : null}
          <DialogFooter className="flex-row justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setPreviewExport(null)}>关闭</Button>
            {previewExport ? (
              <Button asChild size="sm" className="gap-1.5 shadow-none">
                <a href={`${previewExport.url}?download=1`} download={`${previewExport.label}.mp4`}>
                  <Download className="size-3.5" />
                  下载 MP4
                </a>
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 重命名项目 */}
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent className="max-w-[400px] rounded-xl bg-card">
          <DialogHeader className="text-left">
            <DialogTitle className="text-base font-medium">重命名剪辑项目</DialogTitle>
            <DialogDescription className="text-xs">起一个清晰的名称，方便日后查找和二次剪辑。</DialogDescription>
          </DialogHeader>
          <form onSubmit={e => void handleRenameProject(e)} className="space-y-4">
            <Input value={renameValue} onChange={e => setRenameValue(e.target.value)} autoFocus maxLength={100} className="bg-background/60 text-xs" />
            <DialogFooter className="flex-row justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setRenameOpen(false)}>取消</Button>
              <Button type="submit" size="sm" disabled={!renameValue.trim()}>保存名称</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 删除项目确认 */}
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent className="max-w-[420px] rounded-xl bg-card">
          <AlertDialogHeader className="text-left">
            <AlertDialogTitle className="text-base font-medium">删除剪辑项目「{project.title}」？</AlertDialogTitle>
            <AlertDialogDescription className="text-xs leading-6">
              将删除该剪辑项目及其生成的段落配音、本地上传素材和导出成品。从创作工作台导入的原始历史视频不受影响。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-row justify-end gap-2">
            <AlertDialogCancel className="mt-0 h-8 text-xs">取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleDeleteProject()} className="h-8 bg-destructive/85 text-xs text-destructive-foreground hover:bg-destructive">
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
