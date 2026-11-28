import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DEFAULT_MODEL, DEFAULT_IMAGE_MODEL, ALL_MODELS, MODELS } from '../../public/models.js';
import { api, assetFitsModel, assetLimit, draftKey, errorMessage, imageDefaults, isVideoAsset, normalizeDraft, readDraft, storage, validateImage, validateVideo, videoAssetLimit } from '@/lib/studio';
import type { Asset, Config, Draft, ImageRun, Model, Run, Snapshot, VideoModel, VideoRun } from '@/types';

const initialSnapshot: Snapshot = { conversations: [], folders: [], config: { hasApiKey: false, keySource: null, model: DEFAULT_MODEL, modelProfile: DEFAULT_MODEL, models: ALL_MODELS } };

export function useStudio() {
  const [snapshot, setSnapshot] = useState<Snapshot>(initialSnapshot);
  const [activeId, setActiveId] = useState<string | null>(() => storage.get('active', null));
  const [draft, setDraft] = useState<Draft>(() => readDraft(storage.get('active', null)));
  const [online, setOnline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [uploadingVideos, setUploadingVideos] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const snapshotRef = useRef(snapshot);
  const activeRef = useRef(activeId);
  const draftRef = useRef(draft);
  const submittingRef = useRef(false);
  const hydratedRef = useRef(false);
  const uploadQueue = useRef(Promise.resolve());
  const requestIdentity = useRef<{ signature: string; id: string } | null>(null);

  function updateDraft(next: Draft | ((previous: Draft) => Draft)) {
    const value = typeof next === 'function' ? next(draftRef.current) : next;
    draftRef.current = value;
    setDraft(value);
    storage.set(draftKey(activeRef.current), value);
  }
  function selectConversation(id: string | null) {
    storage.set(draftKey(activeRef.current), draftRef.current);
    activeRef.current = id;
    setActiveId(id);
    storage.set('active', id);
    updateDraft(normalizeDraft(readDraft(id), snapshotRef.current.config.models));
  }
  function applySnapshot(next: Snapshot) {
    snapshotRef.current = next;
    setSnapshot(next);
    setLoaded(true);
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      const saved = storage.get<Partial<Draft>>(draftKey(activeRef.current), {});
      const preferred = saved.model || storage.get('selected-model', next.config.model);
      updateDraft(normalizeDraft({ ...draftRef.current, model: preferred }, next.config.models));
    }
    if (activeRef.current && !next.conversations.some(c => c.id === activeRef.current)) selectConversation(null);
  }
  useEffect(() => {
    const controller = new AbortController();
    api<Snapshot>('/api/state', { signal: controller.signal }).then(data => {
      applySnapshot(data);
      setOnline(true);
    }).catch(error => { if (!controller.signal.aborted) toast.error(errorMessage(error)); });
    const stream = new EventSource('/api/events');
    stream.addEventListener('state', event => {
      try { applySnapshot(JSON.parse(event.data)); setOnline(true); }
      catch { toast.error('同步记录失败，请刷新页面重试。'); }
    });
    stream.onopen = () => setOnline(true);
    stream.onerror = () => setOnline(false);
    return () => { controller.abort(); stream.close(); };
  }, []);

  function assetsFitSpec(assets: Asset[], spec: Model, mode: Draft['parameters']['mode']) {
    const images = assets.filter(asset => !isVideoAsset(asset));
    const videos = assets.filter(isVideoAsset);
    if (images.length > assetLimit(spec, mode)) return `${spec.name} 在此模式下最多支持 ${assetLimit(spec, mode)} 张图片，请先移除多余图片。`;
    if (videos.length > 0) {
      if (spec.kind !== 'video' || !(spec.maxVideoReferences > 0)) return `${spec.name} 不支持参考视频，请先移除参考视频。`;
      if (mode === 'frames') return '首尾帧模式不支持参考视频，请先移除参考视频。';
      const maxVideos = videoAssetLimit(spec, mode);
      if (videos.length > maxVideos) return `${spec.name} 最多支持 ${maxVideos} 个参考视频，请先移除多余视频。`;
      const totalDuration = videos.reduce((sum, item) => sum + (item.duration || 0), 0);
      if (totalDuration > (spec.maxTotalVideoDuration || 30) + 0.2) return `${spec.name} 参考视频总时长不能超过 ${spec.maxTotalVideoDuration || 30} 秒，请先移除部分视频。`;
    }
    if (assets.some(asset => !assetFitsModel(asset, spec))) return '部分参考素材的规格（尺寸、大小或时长）不适用于此模型，请先移除。';
    return null;
  }
  function changeModel(id: string) {
    const spec = snapshotRef.current.config.models.find(m => m.id === id);
    if (!spec) return;
    const current = draftRef.current;
    const issue = assetsFitSpec(current.assets, spec, current.parameters.mode);
    if (issue) { toast.error(issue); return; }
    updateDraft(normalizeDraft({ ...current, model: id }, snapshotRef.current.config.models));
    storage.set('selected-model', id);
    storage.set(`selected-${spec.kind}-model`, id);
  }
  function changeKind(kind: 'image' | 'video') {
    const preferred = storage.get(`selected-${kind}-model`, kind === 'image' ? DEFAULT_IMAGE_MODEL : DEFAULT_MODEL);
    const spec = snapshotRef.current.config.models.find(m => m.id === preferred && m.kind === kind) || snapshotRef.current.config.models.find(m => m.kind === kind);
    if (spec) changeModel(spec.id);
  }
  function changeMode(mode: 'reference' | 'frames') {
    const current = draftRef.current;
    const spec = snapshotRef.current.config.models.find(m => m.id === current.model) || MODELS[0];
    if (spec.kind === 'image') return;
    const issue = assetsFitSpec(current.assets, spec, mode);
    if (issue) { toast.error(issue); return; }
    updateDraft(normalizeDraft({ ...current, parameters: { ...current.parameters, mode } }, snapshotRef.current.config.models));
  }
  function uploadVideos(files: FileList | File[]) {
    const selected = [...files];
    if (!selected.length) return;
    const currentSpec = snapshotRef.current.config.models.find(m => m.id === draftRef.current.model) || MODELS[0];
    if (currentSpec.kind !== 'video' || !(currentSpec.maxVideoReferences > 0)) {
      toast.error(`${currentSpec.name} 不支持参考视频，请切换到 Seedance 2.0 / 2.5 系列模型。`);
      return;
    }
    const objectStorage = snapshotRef.current.config.storage;
    const storageConfigured = Boolean(objectStorage ? objectStorage.configured : snapshotRef.current.config.tos?.configured);
    const storageLabel = objectStorage?.label || '火山引擎 TOS';
    if (!storageConfigured) {
      setSettingsOpen(true);
      toast.info('请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），才能上传参考视频。');
      return;
    }
    const destination = activeRef.current;
    setUploading(value => value + 1);
    setUploadingVideos(value => value + 1);
    uploadQueue.current = uploadQueue.current.then(async () => {
      let added = 0;
      for (const file of selected) {
        let current = destination === activeRef.current ? draftRef.current : readDraft(destination);
        const models = snapshotRef.current.config.models;
        const spec = models.find(m => m.id === current.model) || MODELS[0];
        if (spec.kind !== 'video' || !(spec.maxVideoReferences > 0)) {
          toast.error(`${spec.name} 不支持参考视频。`);
          break;
        }
        if (current.parameters.mode === 'frames') {
          if (current.assets.some(asset => !isVideoAsset(asset))) {
            toast.error('首尾帧模式不支持参考视频，请先切换到多模态参考模式。');
            break;
          }
          current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'reference' } }, models);
        }
        const existingVideos = current.assets.filter(isVideoAsset);
        const maxVideos = videoAssetLimit(spec, current.parameters.mode);
        if (existingVideos.length >= maxVideos) {
          toast.error(`${spec.name} 最多支持 ${maxVideos} 个参考视频。`);
          break;
        }
        try {
          const prepared = await validateVideo(file, spec, existingVideos, current.parameters.omniTaskType);
          const headers: Record<string, string> = {
            'Content-Type': prepared.mime,
            'X-File-Name': encodeURIComponent(prepared.file.name),
          };
          if (prepared.duration !== undefined) headers['X-Video-Duration'] = String(prepared.duration);
          if (prepared.width !== undefined) headers['X-Video-Width'] = String(prepared.width);
          if (prepared.height !== undefined) headers['X-Video-Height'] = String(prepared.height);
          const asset = await api<Asset>('/api/uploads/video', { method: 'POST', headers, body: prepared.file });
          const latest = destination === activeRef.current ? draftRef.current : readDraft(destination);
          const latestModel = snapshotRef.current.config.models.find(m => m.id === latest.model) || MODELS[0];
          const latestMode = latest.parameters.mode === 'frames' && !latest.assets.length ? 'reference' : latest.parameters.mode;
          const latestVideos = latest.assets.filter(isVideoAsset);
          if (latestVideos.length >= videoAssetLimit(latestModel, latestMode) || !assetFitsModel(asset, latestModel)) {
            toast.error('模型或参考素材已变化，这段参考视频不符合当前限制。');
            continue;
          }
          const next = normalizeDraft({ ...latest, parameters: { ...latest.parameters, mode: latestMode }, assets: [...latest.assets, asset] }, snapshotRef.current.config.models);
          if (destination === activeRef.current) updateDraft(next);
          else storage.set(draftKey(destination), next);
          added++;
        } catch (error) { toast.error(errorMessage(error)); }
      }
      if (added > 0) toast.success(added > 1 ? `已上传 ${added} 个参考视频至${storageLabel}` : `参考视频已上传至${storageLabel}，已获取访问链接`);
    }).catch(error => { toast.error(errorMessage(error)); }).finally(() => {
      setUploading(value => value - 1);
      setUploadingVideos(value => value - 1);
    });
  }
  function uploadFiles(files: FileList | File[], options: { source?: 'picker' | 'drop' | 'paste' } = {}) {
    const selected = [...files];
    if (!selected.length) return;
    // 拖拽文件时自动分流图片与参考视频（MP4 / MOV）。
    const videoFiles = options.source === 'drop' ? selected.filter(file => file.type === 'video/mp4' || file.type === 'video/quicktime' || /\.(mp4|mov)$/i.test(file.name)) : [];
    const imageFiles = videoFiles.length ? selected.filter(file => !videoFiles.includes(file)) : selected;
    if (videoFiles.length) uploadVideos(videoFiles);
    if (!imageFiles.length) return;
    const pasted = options.source === 'paste';
    const destination = activeRef.current;
    setUploading(value => value + 1);
    uploadQueue.current = uploadQueue.current.then(async () => {
      let added = 0;
      for (const file of imageFiles) {
        let current = destination === activeRef.current ? draftRef.current : readDraft(destination);
        const models = snapshotRef.current.config.models;
        const spec = models.find(m => m.id === current.model) || MODELS[0];
        if (spec.kind !== 'image' && !spec.maxReferences) current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'frames' } }, models);
        const limit = assetLimit(spec, current.parameters.mode);
        const currentImages = current.assets.filter(asset => !isVideoAsset(asset));
        if (currentImages.length >= limit) { toast.error(`当前模式最多添加 ${limit} 张图片。`); break; }
        try {
          const prepared = await validateImage(file, spec, { pasted });
          const asset = await api<Asset>('/api/uploads', { method: 'POST', headers: { 'Content-Type': prepared.type, 'X-File-Name': encodeURIComponent(prepared.name) }, body: prepared });
          const latest = destination === activeRef.current ? draftRef.current : readDraft(destination);
          const latestModel = snapshotRef.current.config.models.find(m => m.id === latest.model) || MODELS[0];
          const latestImages = latest.assets.filter(item => !isVideoAsset(item));
          if (latestImages.length >= assetLimit(latestModel, latest.parameters.mode) || !assetFitsModel(asset, latestModel)) { toast.error('模型或参考图已变化，这张图片不符合当前限制。'); continue; }
          const next = normalizeDraft({ ...latest, assets: [...latest.assets, asset] }, snapshotRef.current.config.models);
          if (destination === activeRef.current) updateDraft(next);
          else storage.set(draftKey(destination), next);
          added++;
        } catch (error) { toast.error(errorMessage(error)); }
      }
      if (pasted && added > 0) toast.success(added > 1 ? `已粘贴 ${added} 张截图` : '已粘贴截图');
    }).catch(error => { toast.error(errorMessage(error)); }).finally(() => setUploading(value => value - 1));
  }
  async function generate() {
    if (submittingRef.current || uploading) return;
    if (!online) { toast.error('本地服务正在重连，请稍后再试。'); return; }
    if (!snapshotRef.current.config.hasApiKey) { setSettingsOpen(true); return; }
    const current = draftRef.current;
    const image = snapshotRef.current.config.models.find(m => m.id === current.model)?.kind === 'image';
    const prompt = current.prompt.trim();
    if (image && !prompt) { toast.error('描述想生成的画面，或说明需要怎样修改参考图。'); return; }
    if (!prompt && !current.assets.length) { toast.error('写下一点想法，或添加一张参考图。'); return; }
    if (!image && current.parameters.mode === 'frames' && !current.assets.length) { toast.error('首尾帧模式需要至少一张首帧图片。'); return; }
    const destination = activeRef.current;
    const originalDraft = JSON.stringify(current);
    const payload = { conversationId: destination, prompt, assetIds: current.assets.map(a => a.id), parameters: image ? current.imageParameters : current.parameters, model: current.model };
    const signature = JSON.stringify(payload);
    if (requestIdentity.current?.signature !== signature) requestIdentity.current = { signature, id: crypto.randomUUID() };
    const requestId = requestIdentity.current.id;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      let result: { conversationId: string; run?: Run };
      try { result = await api('/api/generations', { method: 'POST', body: { ...payload, requestId } }); }
      catch (error) {
        const fresh = await api<Snapshot>('/api/state').catch(() => null);
        const found = fresh?.conversations.find(c => c.runs.some(r => r.requestId === requestId));
        if (!found) throw error;
        result = { conversationId: found.id };
      }
      // Fetch before selecting the new conversation so it is present in state.
      const fresh = await api<Snapshot>('/api/state');
      applySnapshot(fresh);
      if (activeRef.current === destination) {
        const untouched = JSON.stringify(draftRef.current) === originalDraft;
        if (untouched) storage.set(draftKey(destination), {});
        activeRef.current = result.conversationId;
        setActiveId(result.conversationId);
        storage.set('active', result.conversationId);
        if (untouched) updateDraft({ ...current, prompt: '', assets: [] });
        else storage.set(draftKey(result.conversationId), draftRef.current);
      }
      requestIdentity.current = null;
    } catch (error) { toast.error(errorMessage(error)); }
    finally { submittingRef.current = false; setSubmitting(false); }
  }
  function reuse(run: Run) {
    if (!snapshotRef.current.config.models.some(m => m.id === run.model)) {
      toast.error('这条记录使用的自定义接入点已变更，请先在设置中恢复接入点。');
      return;
    }
    updateDraft(normalizeDraft({ ...draftRef.current, prompt: run.prompt, assets: run.assets, ...(run.kind === 'image' ? { imageParameters: run.parameters } : { parameters: run.parameters }), model: run.model }, snapshotRef.current.config.models));
    toast.success('提示词、模型和参考图已带回输入框。');
  }
  async function editImage(run: ImageRun) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, { method: 'POST' });
      if (activeRef.current !== destination) return;
      const model = snapshotRef.current.config.models.some(m => m.id === run.model) ? run.model : DEFAULT_IMAGE_MODEL;
      updateDraft(normalizeDraft({ ...draftRef.current, prompt: '', assets: [asset], model, imageParameters: { ...imageDefaults, ...run.parameters, background: 'opaque' } }, snapshotRef.current.config.models));
      toast.success('图片已带入参考区，写下这一次想修改的内容。');
      requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    } catch (error) { toast.error(errorMessage(error)); }
  }
  async function referenceVideo(run: VideoRun) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, { method: 'POST' });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      const current = draftRef.current;
      const supportsVideo = (spec: Model | undefined): spec is VideoModel => Boolean(spec && spec.kind === 'video' && (spec.maxVideoReferences || 0) > 0 && assetFitsModel(asset, spec));
      const currentSpec = models.find(m => m.id === current.model);
      const runSpec = models.find(m => m.id === run.model);
      const targetSpec = supportsVideo(currentSpec)
        ? currentSpec
        : supportsVideo(runSpec)
          ? runSpec
          : models.find(supportsVideo);
      if (!targetSpec) {
        toast.error('当前可用模型不支持引用这段视频（请检查时长或文件大小限制）。');
        return;
      }
      if (current.assets.some(item => item.id === asset.id)) {
        toast.info('这段视频已经在参考区中了。');
        requestAnimationFrame(() => document.getElementById('prompt')?.focus());
        return;
      }
      // 保留当前草稿中与目标模型兼容的参考素材；若原处于首尾帧模式且已有首尾帧图，则切换为多模态参考模式继续保留。
      const compatibleExisting = current.assets.filter(item => assetFitsModel(item, targetSpec));
      const existingVideos = compatibleExisting.filter(isVideoAsset);
      const maxVideos = videoAssetLimit(targetSpec, 'reference');
      if (existingVideos.length >= maxVideos) {
        toast.error(`${targetSpec.name} 最多支持 ${maxVideos} 个参考视频，请先移除已有视频后再引用。`);
        return;
      }
      const existingDuration = existingVideos.reduce((sum, item) => sum + (item.duration || 0), 0);
      const maxTotal = targetSpec.maxTotalVideoDuration || 30;
      if (existingDuration + (asset.duration || 0) > maxTotal + 0.2) {
        toast.error(`${targetSpec.name} 参考视频总时长不能超过 ${maxTotal} 秒，请先移除部分视频。`);
        return;
      }
      const nextAssets = [...compatibleExisting, asset];
      const videoIndex = nextAssets.filter(isVideoAsset).length;
      updateDraft(normalizeDraft({
        ...current,
        model: targetSpec.id,
        assets: nextAssets,
        parameters: { ...current.parameters, mode: 'reference' },
      }, models));
      storage.set('selected-model', targetSpec.id);
      storage.set('selected-video-model', targetSpec.id);
      const sourceLabel = asset.remoteSource === 'cos' ? '腾讯云 COS' : asset.remoteSource === 'oss' ? '阿里云 OSS' : '火山引擎 TOS';
      toast.success(asset.remoteSource === 'ark'
        ? `已直接引用历史视频（免上传对象存储），可在提示词中用“视频${videoIndex}”引用。`
        : `原链接已过期，已自动上传至${sourceLabel}并加入参考区，可在提示词中用“视频${videoIndex}”引用。`);
      requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    } catch (error) {
      const msg = errorMessage(error);
      if (msg.includes('配置对象存储') || msg.includes('配置火山引擎 TOS')) setSettingsOpen(true);
      toast.error(msg);
    }
  }
  function applyConfig(config: Config) {
    const next = { ...snapshotRef.current, config };
    snapshotRef.current = next;
    setSnapshot(next);
    const current = draftRef.current;
    const fits = (model: Model) => !assetsFitSpec(current.assets, model, current.parameters.mode);
    const selected = config.models.find(m => m.id === current.model);
    // Keep the draft usable when its custom endpoint is removed or its profile
    // changes to a model that cannot accept the existing reference images.
    if (!selected || !fits(selected)) {
      const fallback = config.models.find(fits) || MODELS[0];
      updateDraft(normalizeDraft({ ...current, model: fallback.id }, config.models));
    }
    const spec = config.models.find(m => m.id === config.model);
    if (spec && fits(spec)) changeModel(config.model);
  }
  async function rename(id: string, title: string) {
    await api(`/api/conversations/${id}`, { method: 'PATCH', body: { title } });
    applySnapshot(await api<Snapshot>('/api/state'));
  }
  async function createFolder(name: string) {
    await api('/api/folders', { method: 'POST', body: { name } });
    applySnapshot(await api<Snapshot>('/api/state'));
    toast.success('文件夹已创建');
  }
  async function renameFolder(id: string, name: string) {
    await api(`/api/folders/${id}`, { method: 'PATCH', body: { name } });
    applySnapshot(await api<Snapshot>('/api/state'));
  }
  async function moveConversation(id: string, folderId: string | null) {
    const current = snapshotRef.current.conversations.find(c => c.id === id)?.folderId ?? null;
    if (current === folderId) return; // 拖回原处：无需重复操作
    await api(`/api/conversations/${id}`, { method: 'PATCH', body: { folderId } });
    applySnapshot(await api<Snapshot>('/api/state'));
    const name = folderId ? snapshotRef.current.folders.find(f => f.id === folderId)?.name : null;
    toast.success(name ? `已移动到「${name}」` : '已移出文件夹');
  }
  async function removeFolder(id: string) {
    const folder = snapshotRef.current.folders.find(f => f.id === id);
    const members = snapshotRef.current.conversations.filter(c => c.folderId === id);
    const result = await api<{ ok: boolean; conversations: number; files: number }>(`/api/folders/${id}`, { method: 'DELETE' });
    for (const conversation of members) storage.set(draftKey(conversation.id), {});
    if (members.some(c => c.id === activeRef.current)) {
      activeRef.current = null;
      setActiveId(null);
      storage.set('active', null);
      updateDraft(normalizeDraft(readDraft(null), snapshotRef.current.config.models));
    }
    applySnapshot(await api<Snapshot>('/api/state'));
    toast.success(result.files ? `已删除「${folder?.name ?? ''}」及 ${result.files} 个本机文件` : `已删除「${folder?.name ?? ''}」`);
  }
  async function remove(id: string) {
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    storage.set(draftKey(id), {});
    if (activeRef.current === id) {
      activeRef.current = null; setActiveId(null); storage.set('active', null);
      updateDraft(normalizeDraft(readDraft(null), snapshotRef.current.config.models));
    }
    applySnapshot(await api<Snapshot>('/api/state'));
    toast.success('会话已删除');
  }
  async function clearAll() {
    const removed = snapshotRef.current.conversations;
    const result = await api<{ ok: boolean; conversations: number; files: number }>('/api/conversations', { method: 'DELETE' });
    for (const conversation of removed) storage.set(draftKey(conversation.id), {});
    activeRef.current = null;
    setActiveId(null);
    storage.set('active', null);
    updateDraft(normalizeDraft(readDraft(null), snapshotRef.current.config.models));
    applySnapshot(await api<Snapshot>('/api/state'));
    toast.success(result.files ? `已清空 ${result.conversations} 个会话和全部文件夹，删除 ${result.files} 个本机文件` : `已清空 ${result.conversations} 个会话和全部文件夹`);
  }
  const conversation = snapshot.conversations.find(c => c.id === activeId);
  const model = snapshot.config.models.find(m => m.id === draft.model) || MODELS[0];
  return { snapshot, activeId, conversation, draft, model, online, loaded, submitting, uploading, uploadingVideos, settingsOpen, setSettingsOpen, updateDraft, selectConversation, changeModel, changeKind, changeMode, uploadFiles, uploadVideos, generate, reuse, editImage, referenceVideo, applyConfig, rename, remove, clearAll, createFolder, renameFolder, removeFolder, moveConversation };
}

export type Studio = ReturnType<typeof useStudio>;
