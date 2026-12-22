import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DEFAULT_MODEL, DEFAULT_IMAGE_MODEL, DEFAULT_AUDIO_MODEL, DEFAULT_3D_MODEL, ALL_MODELS, MODELS } from '../../public/models.js';
import { api, assetFitsModel, assetLimit, audioAssetLimit, draftKey, errorMessage, imageDefaults, isAudioAsset, isImageAsset, isVideoAsset, isVoiceAsset, normalizeDraft, readDraft, storage, validateAudioFile, validateImage, validateVideo, videoAssetLimit } from '@/lib/studio';
import type { HistoryImageItem } from '@/lib/history-images';
import type { Asset, AudioModel, AudioRun, AudioTaskType, Config, CreationKind, Draft, ImageRun, Model, Model3dModel, RegisteredVoice, Run, Snapshot, VideoModel, VideoRun } from '@/types';

const initialSnapshot: Snapshot = { conversations: [], folders: [], voices: [], config: { hasApiKey: false, keySource: null, model: DEFAULT_MODEL, modelProfile: DEFAULT_MODEL, models: ALL_MODELS } };

export function useStudio() {
  const [snapshot, setSnapshot] = useState<Snapshot>(initialSnapshot);
  const [activeId, setActiveId] = useState<string | null>(() => storage.get('active', null));
  const [draft, setDraft] = useState<Draft>(() => readDraft(storage.get('active', null)));
  const [online, setOnline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [uploadingVideos, setUploadingVideos] = useState(0);
  const [uploadingAudios, setUploadingAudios] = useState(0);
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
    stream.addEventListener('editor', event => {
      try {
        const detail = JSON.parse((event as MessageEvent<string>).data);
        window.dispatchEvent(new CustomEvent('studio:editor-event', { detail }));
      } catch { /* 忽略格式异常的剪辑事件 */ }
    });
    stream.onopen = () => setOnline(true);
    stream.onerror = () => setOnline(false);
    return () => { controller.abort(); stream.close(); };
  }, []);

  function assetsFitSpec(assets: Asset[], spec: Model, mode: Draft['parameters']['mode'], audioTaskType: AudioTaskType = 'generate') {
    const images = assets.filter(isImageAsset);
    const videos = assets.filter(isVideoAsset);
    const audios = assets.filter(isAudioAsset);
    const voices = assets.filter(isVoiceAsset);
    if (spec.kind === 'audio') {
      if (images.length > 0) return '音频生成不支持参考图片，请先移除参考图片。';
      if (audioTaskType === 'generate') {
        if (videos.length > (spec.maxVideoReferences || 1)) return `${spec.name} 最多支持 ${spec.maxVideoReferences || 1} 段参考视频，请先移除多余视频。`;
        if (audios.length + voices.length > (spec.maxAudioReferences || 6)) return `${spec.name} 最多支持 ${spec.maxAudioReferences || 6} 段参考音频（含音色），请先移除部分音频。`;
        const totalAudioDur = audios.reduce((sum, item) => sum + (item.duration || 0), 0);
        if (totalAudioDur > (spec.maxTotalAudioDuration || 180) + 0.2) return `${spec.name} 参考音频总时长不能超过 ${spec.maxTotalAudioDuration || 180} 秒，请先移除部分音频。`;
      } else if (audioTaskType === 'separate') {
        if (videos.length > 0 || voices.length > 0) return '音频分轨仅支持 1 段本地音频，请先移除视频或音色。';
        if (audios.length > 1) return '音频分轨最多只能输入 1 段音频，请先移除多余音频。';
      } else if (audioTaskType === 'dubbing') {
        if (audios.length > 0 || voices.length > 0) return '视频翻配仅支持 1 段视频，请先移除音频或音色。';
        if (videos.length > 1) return '视频翻配最多只能输入 1 段视频，请先移除多余视频。';
      }
      if (assets.some(asset => !assetFitsModel(asset, spec, audioTaskType))) return '部分参考素材的规格（尺寸、大小或时长）不符合 Seed Audio 1.5 当前任务限制，请先移除。';
      return null;
    }
    if (voices.length > 0) return `${spec.name} 不支持预置或注册音色素材，请先移除音色。`;
    if (audios.length > 0) {
      if (spec.kind !== 'video' || !(spec.maxAudioReferences > 0)) return `${spec.name} 不支持参考音频，请先移除参考音频。`;
      if (mode === 'frames') return '首尾帧模式不支持参考音频，请先移除参考音频。';
      const maxAudios = audioAssetLimit(spec, 'generate', mode);
      if (audios.length > maxAudios) return `${spec.name} 最多支持 ${maxAudios} 段参考音频，请先移除多余音频。`;
      const totalAudioDur = audios.reduce((sum, item) => sum + (item.duration || 0), 0);
      if (totalAudioDur > (spec.maxTotalAudioDuration || 30) + 0.2) return `${spec.name} 参考音频总时长不能超过 ${spec.maxTotalAudioDuration || 30} 秒，请先移除部分音频。`;
    }
    if (images.length > assetLimit(spec, mode)) return `${spec.name} 在此模式下最多支持 ${assetLimit(spec, mode)} 张图片，请先移除多余图片。`;
    if (videos.length > 0) {
      if (spec.kind !== 'video' || !(spec.maxVideoReferences > 0)) return `${spec.name} 不支持参考视频，请先移除参考视频。`;
      if (mode === 'frames') return '首尾帧模式不支持参考视频，请先移除参考视频。';
      const maxVideos = videoAssetLimit(spec, mode);
      if (videos.length > maxVideos) return `${spec.name} 最多支持 ${maxVideos} 个参考视频，请先移除多余视频。`;
      const totalDuration = videos.reduce((sum, item) => sum + (item.duration || 0), 0);
      if (totalDuration > (spec.maxTotalVideoDuration || 30) + 0.2) return `${spec.name} 参考视频总时长不能超过 ${spec.maxTotalVideoDuration || 30} 秒，请先移除部分视频。`;
    }
    if (assets.some(asset => !assetFitsModel(asset, spec))) {
      if (spec.kind === '3d') {
        return `部分参考图片的格式、大小或尺寸不符合 ${spec.name} 要求（${spec.imageFormats.map(m => m.split('/')[1].toUpperCase()).join('/')}、≤ ${spec.maxImageSizeMB}MB），请先移除。`;
      }
      return '部分参考素材的规格（尺寸、大小或时长）不适用于此模型，请先移除。';
    }
    return null;
  }
  function changeModel(id: string) {
    const spec = snapshotRef.current.config.models.find(m => m.id === id);
    if (!spec) return;
    const current = draftRef.current;
    const issue = assetsFitSpec(current.assets, spec, current.parameters.mode, current.audioParameters.taskType);
    if (issue) { toast.error(issue); return; }
    updateDraft(normalizeDraft({ ...current, model: id }, snapshotRef.current.config.models));
    storage.set('selected-model', id);
    storage.set(`selected-${spec.kind}-model`, id);
  }
  function changeKind(kind: CreationKind) {
    const fallbackId = kind === 'image' ? DEFAULT_IMAGE_MODEL : kind === 'audio' ? DEFAULT_AUDIO_MODEL : kind === '3d' ? DEFAULT_3D_MODEL : DEFAULT_MODEL;
    const preferred = storage.get(`selected-${kind}-model`, fallbackId);
    const spec = snapshotRef.current.config.models.find(m => m.id === preferred && m.kind === kind) || snapshotRef.current.config.models.find(m => m.kind === kind);
    if (spec) changeModel(spec.id);
  }
  function changeMode(mode: 'reference' | 'frames') {
    const current = draftRef.current;
    const spec = snapshotRef.current.config.models.find(m => m.id === current.model) || MODELS[0];
    if (spec.kind !== 'video') return;
    const issue = assetsFitSpec(current.assets, spec, mode);
    if (issue) { toast.error(issue); return; }
    updateDraft(normalizeDraft({ ...current, parameters: { ...current.parameters, mode } }, snapshotRef.current.config.models));
  }
  function changeAudioTaskType(taskType: AudioTaskType) {
    const current = draftRef.current;
    const spec = snapshotRef.current.config.models.find(m => m.id === current.model);
    if (!spec || spec.kind !== 'audio') return;
    if (current.audioParameters.taskType === taskType) return;
    const issue = assetsFitSpec(current.assets, spec, current.parameters.mode, taskType);
    if (issue) { toast.error(issue); return; }
    const nextAudioParams = {
      ...current.audioParameters,
      taskType,
      // 切换到视频翻配时默认勾选输出成品视频，切换到其他任务时按是否有参考视频决定
      ...(taskType === 'dubbing' ? { include_video: true } : {}),
    };
    updateDraft(normalizeDraft({ ...current, audioParameters: nextAudioParams }, snapshotRef.current.config.models));
  }
  function uploadAudios(files: FileList | File[]) {
    const selected = [...files];
    if (!selected.length) return;
    const currentSpec = snapshotRef.current.config.models.find(m => m.id === draftRef.current.model) || MODELS[0];
    const supportsVideoAudio = currentSpec.kind === 'video' && (currentSpec.maxAudioReferences || 0) > 0;
    if (currentSpec.kind !== 'audio' && !supportsVideoAudio) {
      toast.error(`${currentSpec.name} 不支持参考音频，请切换到 Seedance 2.6 / 2.5 / 2.0 或「音频生成」模式。`);
      return;
    }
    const taskType = draftRef.current.audioParameters.taskType;
    if (currentSpec.kind === 'audio' && taskType === 'dubbing') {
      toast.error('视频翻配任务仅支持上传视频，请切换到「文生 / 参考」或「音频分轨」模式。');
      return;
    }
    const destination = activeRef.current;
    setUploading(value => value + 1);
    setUploadingAudios(value => value + 1);
    uploadQueue.current = uploadQueue.current.then(async () => {
      let added = 0;
      for (const file of selected) {
        let current = destination === activeRef.current ? draftRef.current : readDraft(destination);
        const models = snapshotRef.current.config.models;
        const spec = models.find(m => m.id === current.model) || MODELS[0];
        const curTask = current.audioParameters.taskType;
        const isVideoAudio = spec.kind === 'video' && (spec.maxAudioReferences || 0) > 0;
        if ((spec.kind !== 'audio' || curTask === 'dubbing') && !isVideoAudio) {
          toast.error('当前模式不支持上传音频素材。');
          break;
        }
        if (isVideoAudio && current.parameters.mode === 'frames') {
          if (current.assets.some(isImageAsset)) {
            toast.error('首尾帧模式不支持参考音频，请先切换到多模态参考模式。');
            break;
          }
          current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'reference' } }, models);
        }
        const existingAudios = current.assets.filter(isAudioAsset);
        const existingAudioSlots = isVideoAudio ? existingAudios.length : current.assets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
        const limit = audioAssetLimit(spec, curTask, current.parameters.mode);
        if (existingAudioSlots >= limit) {
          toast.error(spec.kind === 'audio' && curTask === 'separate' ? '音频分轨最多只能输入 1 段音频。' : `${spec.name} 最多支持 ${limit} 段参考音频${spec.kind === 'audio' ? '（含音色）' : ''}。`);
          break;
        }
        try {
          const prepared = await validateAudioFile(file, spec, existingAudios, curTask);
          const headers: Record<string, string> = {
            'Content-Type': prepared.mime,
            'X-File-Name': encodeURIComponent(prepared.file.name),
          };
          if (prepared.duration !== undefined) headers['X-Audio-Duration'] = String(prepared.duration);
          const asset = await api<Asset>('/api/uploads/audio', { method: 'POST', headers, body: prepared.file });
          const latest = destination === activeRef.current ? draftRef.current : readDraft(destination);
          const latestModel = snapshotRef.current.config.models.find(m => m.id === latest.model) || MODELS[0];
          const latestTask = latest.audioParameters.taskType;
          const latestMode = latestModel.kind === 'video' && latest.parameters.mode === 'frames' && !latest.assets.length ? 'reference' : latest.parameters.mode;
          const latestSlots = latestModel.kind === 'video'
            ? latest.assets.filter(isAudioAsset).length
            : latest.assets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
          if ((latestModel.kind !== 'audio' && !(latestModel.kind === 'video' && (latestModel.maxAudioReferences || 0) > 0)) || latestSlots >= audioAssetLimit(latestModel, latestTask, latestMode) || !assetFitsModel(asset, latestModel, latestTask)) {
            toast.error('模型或任务模式已变化，这段音频不符合当前限制。');
            continue;
          }
          const next = normalizeDraft({ ...latest, parameters: { ...latest.parameters, mode: latestMode }, assets: [...latest.assets, asset] }, snapshotRef.current.config.models);
          if (destination === activeRef.current) updateDraft(next);
          else storage.set(draftKey(destination), next);
          added++;
        } catch (error) { toast.error(errorMessage(error)); }
      }
      if (added > 0) toast.success(added > 1 ? `已添加 ${added} 段音频素材` : '音频素材已就绪');
    }).catch(error => { toast.error(errorMessage(error)); }).finally(() => {
      setUploading(value => value - 1);
      setUploadingAudios(value => value - 1);
    });
  }
  async function addVoiceAsset(uri: string, name?: string, description?: string) {
    const current = draftRef.current;
    const spec = snapshotRef.current.config.models.find(m => m.id === current.model);
    if (!spec || spec.kind !== 'audio' || current.audioParameters.taskType !== 'generate') {
      toast.error('仅在「文生 / 参考」模式下支持引用音色 ID。');
      return false;
    }
    const existingSlots = current.assets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
    const limit = audioAssetLimit(spec, 'generate');
    if (existingSlots >= limit) {
      toast.error(`${spec.name} 最多支持 ${limit} 段参考音频（含音色）。`);
      return false;
    }
    if (current.assets.some(a => a.voiceUri === uri)) {
      toast.info('该音色已经在参考区中了。');
      return false;
    }
    try {
      const asset = await api<Asset>('/api/uploads/voice', { method: 'POST', body: { uri, name, description } });
      const latest = draftRef.current;
      const next = normalizeDraft({ ...latest, assets: [...latest.assets, asset] }, snapshotRef.current.config.models);
      updateDraft(next);
      const seq = next.assets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
      toast.success(`已添加音色，可在提示词中用“@音频${seq}”引用`);
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    }
  }
  async function registerVoice(file: File, description: string, addToDraft = true) {
    if (!snapshotRef.current.config.hasApiKey) {
      setSettingsOpen(true);
      toast.info('请先配置 ARK API Key 再注册自有音色。');
      return null;
    }
    const audioSpec = snapshotRef.current.config.models.find((m): m is AudioModel => m.kind === 'audio');
    if (!audioSpec) return null;
    const prepared = await validateAudioFile(file, audioSpec, [], 'generate');
    const headers: Record<string, string> = {
      'Content-Type': prepared.mime,
      'X-File-Name': encodeURIComponent(prepared.file.name),
      'X-Audio-Model': draftRef.current.model && snapshotRef.current.config.models.find(m => m.id === draftRef.current.model)?.kind === 'audio' ? draftRef.current.model : DEFAULT_AUDIO_MODEL,
    };
    if (prepared.duration !== undefined) headers['X-Audio-Duration'] = String(prepared.duration);
    if (description.trim()) headers['X-Voice-Description'] = encodeURIComponent(description.trim());
    const result = await api<{ voice: RegisteredVoice; asset: Asset }>('/api/voices/register', { method: 'POST', headers, body: prepared.file });
    applySnapshot(await api<Snapshot>('/api/state'));
    toast.success(`音色已注册（${result.voice.id}）`);
    if (addToDraft) {
      const current = draftRef.current;
      const spec = snapshotRef.current.config.models.find(m => m.id === current.model);
      if (spec?.kind === 'audio' && current.audioParameters.taskType === 'generate' && current.assets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length < audioAssetLimit(spec, 'generate')) {
        updateDraft(normalizeDraft({ ...current, assets: [...current.assets, result.asset] }, snapshotRef.current.config.models));
      }
    }
    return result;
  }
  async function deleteVoice(id: string) {
    await api(`/api/voices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    applySnapshot(await api<Snapshot>('/api/state'));
    toast.success('已删除注册音色');
  }
  async function uploadSubtitle(file: File) {
    const objectStorage = snapshotRef.current.config.storage;
    const storageConfigured = Boolean(objectStorage ? objectStorage.configured : snapshotRef.current.config.tos?.configured);
    if (!storageConfigured) {
      setSettingsOpen(true);
      toast.info('上传本地 SRT 字幕需要先在设置中配置对象存储（TOS / COS / OSS），也可直接粘贴公网 SRT 链接。');
      return null;
    }
    if (!file.name.toLowerCase().endsWith('.srt')) {
      toast.error('外部字幕仅支持 UTF-8 编码的 .srt 文件。');
      return null;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('SRT 字幕文件不能超过 5MB。');
      return null;
    }
    setUploading(value => value + 1);
    try {
      const result = await api<{ url: string }>('/api/uploads/subtitle', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-File-Name': encodeURIComponent(file.name) },
        body: file,
      });
      updateDraft(previous => normalizeDraft({
        ...previous,
        audioParameters: { ...previous.audioParameters, custom_subtitle_url: result.url, glossaries: [] },
      }, snapshotRef.current.config.models));
      toast.success('SRT 字幕已上传并填入翻配配置');
      return result.url;
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    } finally {
      setUploading(value => value - 1);
    }
  }
  function uploadVideos(files: FileList | File[]) {
    const selected = [...files];
    if (!selected.length) return;
    const currentSpec = snapshotRef.current.config.models.find(m => m.id === draftRef.current.model) || MODELS[0];
    const audioTask = draftRef.current.audioParameters.taskType;
    const supportsVideo = (currentSpec.kind === 'video' && (currentSpec.maxVideoReferences || 0) > 0)
      || (currentSpec.kind === 'audio' && audioTask !== 'separate');
    if (!supportsVideo) {
      toast.error(currentSpec.kind === 'audio' ? '音频分轨不支持上传视频，请切换到「文生 / 参考」或「视频翻配」。' : `${currentSpec.name} 不支持参考视频，请切换到 Seedance 2.6 / 2.5 / 2.0 或 Seed Audio 1.5 模型。`);
      return;
    }
    const objectStorage = snapshotRef.current.config.storage;
    const storageConfigured = Boolean(objectStorage ? objectStorage.configured : snapshotRef.current.config.tos?.configured);
    const storageLabel = objectStorage?.label || '火山引擎 TOS';
    if (!storageConfigured) {
      setSettingsOpen(true);
      toast.info('请先在工作台设置中配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS），才能上传视频素材。');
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
        const curAudioTask = current.audioParameters.taskType;
        if (spec.kind === 'image' || spec.kind === '3d' || (spec.kind === 'video' && !(spec.maxVideoReferences > 0)) || (spec.kind === 'audio' && curAudioTask === 'separate')) {
          toast.error(`${spec.name} 当前模式不支持视频素材。`);
          break;
        }
        if (spec.kind === 'video' && current.parameters.mode === 'frames') {
          if (current.assets.some(isImageAsset)) {
            toast.error('首尾帧模式不支持参考视频，请先切换到多模态参考模式。');
            break;
          }
          current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'reference' } }, models);
        }
        const existingVideos = current.assets.filter(isVideoAsset);
        const maxVideos = videoAssetLimit(spec, current.parameters.mode, curAudioTask);
        if (existingVideos.length >= maxVideos) {
          toast.error(`${spec.name} 当前模式最多支持 ${maxVideos} 个视频素材。`);
          break;
        }
        try {
          const prepared = await validateVideo(file, spec, existingVideos, current.parameters.omniTaskType, curAudioTask);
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
          const latestAudioTask = latest.audioParameters.taskType;
          const latestMode = latestModel.kind === 'video' && latest.parameters.mode === 'frames' && !latest.assets.length ? 'reference' : latest.parameters.mode;
          const latestVideos = latest.assets.filter(isVideoAsset);
          if (latestVideos.length >= videoAssetLimit(latestModel, latestMode, latestAudioTask) || !assetFitsModel(asset, latestModel, latestAudioTask)) {
            toast.error('模型或参考素材已变化，这段视频不符合当前限制。');
            continue;
          }
          const next = normalizeDraft({ ...latest, parameters: { ...latest.parameters, mode: latestMode }, assets: [...latest.assets, asset] }, snapshotRef.current.config.models);
          if (destination === activeRef.current) updateDraft(next);
          else storage.set(draftKey(destination), next);
          added++;
        } catch (error) { toast.error(errorMessage(error)); }
      }
      if (added > 0) toast.success(added > 1 ? `已上传 ${added} 个视频至${storageLabel}` : `视频已上传至${storageLabel}，已获取访问链接`);
    }).catch(error => { toast.error(errorMessage(error)); }).finally(() => {
      setUploading(value => value - 1);
      setUploadingVideos(value => value - 1);
    });
  }
  function uploadFiles(files: FileList | File[], options: { source?: 'picker' | 'drop' | 'paste' } = {}) {
    const selected = [...files];
    if (!selected.length) return;
    // 拖拽文件时自动分流图片、音频（WAV / MP3）与视频（MP4 / MOV）。
    const videoFiles = options.source === 'drop' ? selected.filter(file => file.type === 'video/mp4' || file.type === 'video/quicktime' || /\.(mp4|mov)$/i.test(file.name)) : [];
    const audioFiles = options.source === 'drop' ? selected.filter(file => ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3'].includes(file.type) || /\.(wav|mp3)$/i.test(file.name)) : [];
    const imageFiles = (videoFiles.length || audioFiles.length) ? selected.filter(file => !videoFiles.includes(file) && !audioFiles.includes(file)) : selected;
    if (videoFiles.length) uploadVideos(videoFiles);
    if (audioFiles.length) uploadAudios(audioFiles);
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
        const curAudioTask = current.audioParameters.taskType;
        if (spec.kind === 'audio') {
          toast.error('音频生成不支持参考图片，请添加参考音频、音色或参考视频。');
          break;
        }
        if (spec.kind === 'video' && !spec.maxReferences) current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'frames' } }, models);
        const limit = assetLimit(spec, current.parameters.mode);
        const currentImages = current.assets.filter(isImageAsset);
        if (currentImages.length >= limit) { toast.error(`当前模式最多添加 ${limit} 张图片。`); break; }
        try {
          const prepared = await validateImage(file, spec, { pasted });
          const asset = await api<Asset>('/api/uploads', { method: 'POST', headers: { 'Content-Type': prepared.type, 'X-File-Name': encodeURIComponent(prepared.name) }, body: prepared });
          const latest = destination === activeRef.current ? draftRef.current : readDraft(destination);
          const latestModel = snapshotRef.current.config.models.find(m => m.id === latest.model) || MODELS[0];
          const latestAudioTask = latest.audioParameters.taskType;
          const latestImages = latest.assets.filter(isImageAsset);
          if (latestModel.kind === 'audio') {
            toast.error('音频生成不支持参考图片。');
            continue;
          }
          if (latestImages.length >= assetLimit(latestModel, latest.parameters.mode) || !assetFitsModel(asset, latestModel, latestAudioTask)) { toast.error('模型或参考图已变化，这张图片不符合当前限制。'); continue; }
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
    const spec = snapshotRef.current.config.models.find(m => m.id === current.model);
    const kind = spec?.kind || 'video';
    const rawPrompt = current.prompt.trim();
    if (kind === 'image') {
      if (!rawPrompt) { toast.error('描述想生成的画面，或说明需要怎样修改参考图。'); return; }
    } else if (kind === 'audio') {
      const taskType = current.audioParameters.taskType;
      if (taskType === 'dubbing') {
        if (!current.assets.some(isVideoAsset)) { toast.error('请先上传或引用 1 段待翻配的视频（MP4 / MOV）。'); return; }
      } else if (taskType === 'separate') {
        if (!current.assets.some(isAudioAsset)) { toast.error('请先上传 1 段待分轨的音频（WAV / MP3）。'); return; }
        if (!rawPrompt) { toast.error('请填写拆分策略提示词，例如「将音频拆分为人声、背景音乐、音效三轨」。'); return; }
      } else {
        if (!rawPrompt) { toast.error('请填写音频提示词，并写明具体台词内容（暂不支持纯音乐）。'); return; }
      }
    } else if (kind === '3d' && spec?.kind === '3d') {
      if (spec.supportsTextTo3d) {
        if (!rawPrompt && !current.assets.length) { toast.error(`请填写英文提示词，或上传 1–${spec.maxReferences} 张参考图片。`); return; }
        if (rawPrompt.length > (spec.maxPromptLength || 400)) { toast.error(`${spec.name} 英文提示词长度不能超过 ${spec.maxPromptLength || 400} 个字符。`); return; }
      } else {
        if (current.assets.length < (spec.minImages || 1)) { toast.error(`${spec.name} 仅支持图生 3D，请先添加 ${spec.maxReferences > 1 ? `1–${spec.maxReferences}` : '1'} 张参考图片。`); return; }
      }
    } else {
      if (!rawPrompt && !current.assets.length) { toast.error('写下一点想法，或添加一张参考素材。'); return; }
      if (current.parameters.mode === 'frames' && !current.assets.length) { toast.error('首尾帧模式需要至少一张首帧图片。'); return; }
      if (spec?.kind === 'video' && !spec.audioOnlyReference && current.assets.some(isAudioAsset) && !current.assets.some(isImageAsset) && !current.assets.some(isVideoAsset)) {
        toast.error(`${spec.name} 不支持单独输入参考音频，请至少添加 1 张参考图片或 1 段参考视频。`);
        return;
      }
    }
    const destination = activeRef.current;
    const originalDraft = JSON.stringify(current);
    const prompt = kind === 'audio' && current.audioParameters.taskType === 'dubbing'
      ? ''
      : kind === '3d' && spec?.kind === '3d' && !spec.supportsTextPrompt
        ? ''
        : rawPrompt;
    const parameters = kind === 'image'
      ? current.imageParameters
      : kind === 'audio'
        ? current.audioParameters
        : kind === '3d'
          ? current.model3dParameters
          : current.parameters;
    const payload = { conversationId: destination, prompt, assetIds: current.assets.map(a => a.id), parameters, model: current.model };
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
    const patch = run.kind === 'image'
      ? { imageParameters: run.parameters }
      : run.kind === 'audio'
        ? { audioParameters: run.parameters }
        : run.kind === '3d'
          ? { model3dParameters: run.parameters }
          : { parameters: run.parameters };
    updateDraft(normalizeDraft({ ...draftRef.current, prompt: run.prompt, assets: run.assets, ...patch, model: run.model }, snapshotRef.current.config.models));
    toast.success('提示词、模型和参考素材已带回输入框。');
  }
  async function sendImageTo3d(run: ImageRun) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, { method: 'POST' });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      const preferredId = storage.get('selected-3d-model', DEFAULT_3D_MODEL);
      const preferred = models.find((m): m is Model3dModel => m.id === preferredId && m.kind === '3d');
      const targetSpec = (preferred && assetFitsModel(asset, preferred))
        ? preferred
        : models.find((m): m is Model3dModel => m.kind === '3d' && assetFitsModel(asset, m));
      if (!targetSpec) {
        toast.error('这张图片的格式或尺寸不符合当前 3D 模型的参考图限制。');
        return;
      }
      updateDraft(normalizeDraft({ ...draftRef.current, prompt: '', assets: [asset], model: targetSpec.id }, models));
      storage.set('selected-model', targetSpec.id);
      storage.set('selected-3d-model', targetSpec.id);
      toast.success(`已载入 ${targetSpec.name}，选择格式与精度即可生成 3D 资产。`);
    } catch (error) { toast.error(errorMessage(error)); }
  }
  async function addSnapshotToDraft(file: File) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'image/png', 'X-File-Name': encodeURIComponent(file.name) },
        body: file,
      });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      let current = draftRef.current;
      let spec = models.find(m => m.id === current.model) || MODELS[0];
      // 若当前处于音频模式，自动切到图片生成以便继续渲染或二次创作
      if (spec.kind === 'audio') {
        const imgSpec = models.find(m => m.kind === 'image') || spec;
        current = normalizeDraft({ ...current, model: imgSpec.id, assets: [] }, models);
        spec = imgSpec;
        storage.set('selected-model', imgSpec.id);
      }
      if (!assetFitsModel(asset, spec)) {
        toast.error(`截图尺寸不符合 ${spec.name} 要求。`);
        return;
      }
      const existingImages = current.assets.filter(isImageAsset);
      const limit = assetLimit(spec, current.parameters.mode);
      const nextAssets = existingImages.length >= limit
        ? [...current.assets.filter(a => !isImageAsset(a)), ...existingImages.slice(0, Math.max(0, limit - 1)), asset]
        : [...current.assets, asset];
      updateDraft(normalizeDraft({ ...current, assets: nextAssets }, models));
      toast.success('已将当前 3D 视角截图加入参考区。');
      requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    } catch (error) { toast.error(errorMessage(error)); }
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
  async function referenceImage(run: ImageRun) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, { method: 'POST' });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      let current = draftRef.current;
      const spec = models.find(m => m.id === current.model) || MODELS[0];
      const curAudioTask = current.audioParameters.taskType;
      if (spec.kind === 'audio') {
        toast.error('音频生成不支持参考图片，请先切换到「图片生成」、「视频生成」或「3D 生成」。');
        return;
      }
      if (!assetFitsModel(asset, spec, curAudioTask)) {
        toast.error(spec.kind === 'image'
          ? '这张图片的尺寸不符合当前生图模型的参考图限制。'
          : spec.kind === '3d'
            ? `这张图片的格式、体积或尺寸不符合 ${spec.name} 的参考图要求。`
            : '这张图片的尺寸或比例不符合当前视频模型的参考图要求（需 300–6000px，宽高比 0.4–2.5）。');
        return;
      }
      if (spec.kind === 'video' && !spec.maxReferences) {
        current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'frames' } }, models);
      }
      const framesMode = spec.kind === 'video' && current.parameters.mode === 'frames';
      const existingImages = current.assets.filter(isImageAsset);
      if (!framesMode && existingImages.some(item => item.id === asset.id)) {
        toast.info('这张图片已经在参考区中了。');
        requestAnimationFrame(() => document.getElementById('prompt')?.focus());
        return;
      }
      const limit = assetLimit(spec, current.parameters.mode);
      if (existingImages.length >= limit) {
        toast.error(`${spec.name} 在此模式下最多支持 ${limit} 张图片，请先移除部分图片后再添加。`);
        return;
      }
      const storageConfigured = Boolean(snapshotRef.current.config.storage?.configured ?? snapshotRef.current.config.tos?.configured);
      if (!(spec.kind === 'video' && storageConfigured)) {
        const estimatedBase64 = [...existingImages, asset].reduce((sum, item) => sum + Math.ceil((item.size || 0) / 3) * 4, 0);
        if (estimatedBase64 + 10000 >= 64 * 1024 * 1024) {
          toast.error('参考图片合计体积接近 64MB 请求上限，请先移除部分图片。');
          return;
        }
      }
      const next = normalizeDraft({ ...current, assets: [...current.assets, asset] }, models);
      updateDraft(next);
      const imageIndex = next.assets.filter(isImageAsset).length;
      toast.success(framesMode
        ? `已加入参考区（${imageIndex === 1 ? '首帧' : '尾帧'}）。`
        : `已加入参考区，可在提示词中用“图片${imageIndex}”引用。`);
      requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    } catch (error) { toast.error(errorMessage(error)); }
  }
  async function addHistoryImages(items: HistoryImageItem[]): Promise<{ added: number; failed: number }> {
    if (!items.length) return { added: 0, failed: 0 };
    const destination = activeRef.current;
    let added = 0;
    let failed = 0;
    let skippedReason = '';
    for (const item of items) {
      const models = snapshotRef.current.config.models;
      let current = destination === activeRef.current ? draftRef.current : readDraft(destination);
      const spec = models.find(m => m.id === current.model) || MODELS[0];
      const curAudioTask = current.audioParameters.taskType;
      if (spec.kind === 'audio') {
        skippedReason = '音频生成不支持参考图片。';
        break;
      }
      if (spec.kind === 'video' && !spec.maxReferences) {
        current = normalizeDraft({ ...current, parameters: { ...current.parameters, mode: 'frames' } }, models);
      }
      const framesMode = spec.kind === 'video' && current.parameters.mode === 'frames';
      const existingImages = current.assets.filter(isImageAsset);
      const limit = assetLimit(spec, current.parameters.mode);
      if (existingImages.length >= limit) {
        skippedReason = `当前模式最多添加 ${limit} 张图片。`;
        break;
      }
      let asset: Asset;
      try {
        if (item.sourceRunId) {
          // 历史生成图通过服务端引用接口确保 uploads 副本与索引完整就绪（已存在则直接复用）
          asset = await api<Asset>(`/api/tasks/${item.sourceRunId}/reference`, { method: 'POST' });
        } else if (item.asset) {
          asset = item.asset;
        } else {
          failed++;
          continue;
        }
      } catch (error) {
        failed++;
        toast.error(errorMessage(error));
        continue;
      }
      const latestModels = snapshotRef.current.config.models;
      let latest = destination === activeRef.current ? draftRef.current : readDraft(destination);
      const latestSpec = latestModels.find(m => m.id === latest.model) || MODELS[0];
      const latestAudioTask = latest.audioParameters.taskType;
      if (latestSpec.kind === 'video' && !latestSpec.maxReferences) {
        latest = normalizeDraft({ ...latest, parameters: { ...latest.parameters, mode: 'frames' } }, latestModels);
      }
      const latestFramesMode = latestSpec.kind === 'video' && latest.parameters.mode === 'frames';
      const latestImages = latest.assets.filter(isImageAsset);
      if (!latestFramesMode && latestImages.some(a => a.id === asset.id)) {
        continue;
      }
      if (latestImages.length >= assetLimit(latestSpec, latest.parameters.mode)) {
        skippedReason = `当前模式最多添加 ${assetLimit(latestSpec, latest.parameters.mode)} 张图片。`;
        break;
      }
      if (!assetFitsModel(asset, latestSpec, latestAudioTask)) {
        failed++;
        toast.error(`${item.name} 的尺寸或比例不符合 ${latestSpec.name} 要求。`);
        continue;
      }
      const storageConfigured = Boolean(snapshotRef.current.config.storage?.configured ?? snapshotRef.current.config.tos?.configured);
      if (!(latestSpec.kind === 'video' && storageConfigured)) {
        const estimatedBase64 = [...latestImages, asset].reduce((sum, a) => sum + Math.ceil((a.size || 0) / 3) * 4, 0);
        if (estimatedBase64 + 10000 >= 64 * 1024 * 1024) {
          failed++;
          toast.error('参考图片合计体积接近 64MB 请求上限，已跳过超出部分。');
          break;
        }
      }
      const next = normalizeDraft({ ...latest, assets: [...latest.assets, asset] }, latestModels);
      if (destination === activeRef.current) updateDraft(next);
      else storage.set(draftKey(destination), next);
      added++;
      if (!framesMode && latestFramesMode && next.assets.filter(isImageAsset).length >= assetLimit(latestSpec, next.parameters.mode)) break;
    }
    if (skippedReason && !added) toast.error(skippedReason);
    else if (added > 0) {
      toast.success(added > 1 ? `已添加 ${added} 张历史图片到参考区` : '已添加历史图片到参考区');
      if (destination === activeRef.current) requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    }
    return { added, failed };
  }
  async function referenceAudio(run: AudioRun, trackIndex = 0, targetTaskType?: 'generate' | 'separate') {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, { method: 'POST', body: { kind: 'audio', trackIndex } });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      const current = draftRef.current;
      const audioSpec = models.find((m): m is AudioModel => m.id === current.model && m.kind === 'audio')
        || models.find((m): m is AudioModel => m.id === run.model && m.kind === 'audio')
        || models.find((m): m is AudioModel => m.kind === 'audio');
      if (!audioSpec) { toast.error('未找到可用的音频生成模型。'); return; }
      const nextTask: AudioTaskType = targetTaskType || (current.audioParameters.taskType === 'dubbing' ? 'generate' : current.audioParameters.taskType);
      if (!assetFitsModel(asset, audioSpec, nextTask)) {
        toast.error(nextTask === 'separate' ? '这段音频超过音频分轨的时长或大小限制。' : '这段音频超过参考音频 30 秒 / 15MB 限制（可尝试用于音频分轨）。');
        return;
      }
      let nextAssets: Asset[];
      if (nextTask === 'separate') {
        nextAssets = [asset];
      } else {
        const kept = current.assets.filter(a => !isImageAsset(a) && assetFitsModel(a, audioSpec, 'generate'));
        if (kept.some(a => a.id === asset.id)) {
          toast.info('这段音频已经在参考区中了。');
          requestAnimationFrame(() => document.getElementById('prompt')?.focus());
          return;
        }
        const existingAudioSlots = kept.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
        if (existingAudioSlots >= audioAssetLimit(audioSpec, 'generate')) {
          toast.error(`${audioSpec.name} 最多支持 ${audioAssetLimit(audioSpec, 'generate')} 段参考音频（含音色）。`);
          return;
        }
        nextAssets = [...kept, asset];
      }
      updateDraft(normalizeDraft({
        ...current,
        model: audioSpec.id,
        assets: nextAssets,
        audioParameters: { ...current.audioParameters, taskType: nextTask },
      }, models));
      storage.set('selected-model', audioSpec.id);
      storage.set('selected-audio-model', audioSpec.id);
      if (nextTask === 'separate') {
        toast.success('已载入音频分轨区，请描述需要拆分的音轨。');
      } else {
        const audioIdx = nextAssets.filter(a => isAudioAsset(a) || isVoiceAsset(a)).length;
        toast.success(`已加入参考音频，可在提示词中用“@音频${audioIdx}”引用。`);
      }
      requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  async function referenceVideo(run: VideoRun | AudioRun, options: { forDubbing?: boolean } = {}) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, {
        method: 'POST',
        ...(run.kind === 'audio' ? { body: { kind: 'video' } } : {}),
      });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      const current = draftRef.current;
      const currentSpec = models.find(m => m.id === current.model);
      // 支持从 Seedance 视频一键进入 Seed Audio 1.5 视频翻配，或在音频模式下直接作为参考/翻配视频。
      const useAudioTarget = Boolean(options.forDubbing) || (currentSpec?.kind === 'audio' && current.audioParameters.taskType !== 'separate');
      if (useAudioTarget) {
        const audioSpec = (currentSpec?.kind === 'audio' ? currentSpec : models.find((m): m is AudioModel => m.kind === 'audio'));
        if (!audioSpec) { toast.error('未找到可用的音频生成模型。'); return; }
        const targetTask: AudioTaskType = options.forDubbing ? 'dubbing' : current.audioParameters.taskType;
        if (!assetFitsModel(asset, audioSpec, targetTask)) {
          toast.error('这段视频不满足 Seed Audio 1.5 的视频限制（4–360 秒、≤ 200MB）。');
          return;
        }
        const nextAssets = targetTask === 'dubbing'
          ? [asset]
          : [...current.assets.filter(a => !isImageAsset(a) && !isVideoAsset(a) && assetFitsModel(a, audioSpec, 'generate')), asset];
        updateDraft(normalizeDraft({
          ...current,
          model: audioSpec.id,
          assets: nextAssets,
          audioParameters: { ...current.audioParameters, taskType: targetTask, include_video: true },
        }, models));
        storage.set('selected-model', audioSpec.id);
        storage.set('selected-audio-model', audioSpec.id);
        toast.success(targetTask === 'dubbing' ? '已载入 Seed Audio 1.5 视频翻配，选择目标语种即可开始翻配。' : '已作为音频生成的参考视频，勾选「输出成品视频」可同步产出配音视频。');
        return;
      }
      const supportsVideo = (spec: Model | undefined): spec is VideoModel => Boolean(spec && spec.kind === 'video' && (spec.maxVideoReferences || 0) > 0 && assetFitsModel(asset, spec));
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
  async function useLastFrameAsFirstFrame(run: VideoRun) {
    const destination = activeRef.current;
    try {
      const asset = await api<Asset>(`/api/tasks/${run.id}/reference`, { method: 'POST', body: { kind: 'last_frame' } });
      if (activeRef.current !== destination) return;
      const models = snapshotRef.current.config.models;
      const current = draftRef.current;
      const currentSpec = models.find(m => m.id === current.model);
      const runSpec = models.find(m => m.id === run.model);
      const targetSpec = (currentSpec?.kind === 'video' ? currentSpec : runSpec?.kind === 'video' ? runSpec : models.find(m => m.kind === 'video')) || MODELS[0];
      updateDraft(normalizeDraft({
        ...current,
        model: targetSpec.id,
        prompt: '',
        assets: [asset],
        parameters: { ...current.parameters, mode: 'frames' },
      }, models));
      storage.set('selected-model', targetSpec.id);
      storage.set('selected-video-model', targetSpec.id);
      toast.success('已将尾帧载入为首帧，输入下一段剧情即可续接视频。');
      requestAnimationFrame(() => document.getElementById('prompt')?.focus());
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  function applyConfig(config: Config) {
    const next = { ...snapshotRef.current, config };
    snapshotRef.current = next;
    setSnapshot(next);
    const current = draftRef.current;
    const fits = (model: Model) => !assetsFitSpec(current.assets, model, current.parameters.mode, current.audioParameters.taskType);
    const selected = config.models.find(m => m.id === current.model);
    // Keep the draft usable when its custom endpoint is removed or its profile
    // changes to a model that cannot accept the existing reference assets.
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
  return { snapshot, activeId, conversation, draft, model, online, loaded, submitting, uploading, uploadingVideos, uploadingAudios, settingsOpen, setSettingsOpen, updateDraft, selectConversation, changeModel, changeKind, changeMode, changeAudioTaskType, uploadFiles, uploadVideos, uploadAudios, addVoiceAsset, registerVoice, deleteVoice, uploadSubtitle, generate, reuse, editImage, referenceImage, sendImageTo3d, addSnapshotToDraft, addHistoryImages, referenceVideo, referenceAudio, useLastFrameAsFirstFrame, applyConfig, rename, remove, clearAll, createFolder, renameFolder, removeFolder, moveConversation };
}

export type Studio = ReturnType<typeof useStudio>;
