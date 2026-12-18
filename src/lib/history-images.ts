import type { Asset, Conversation, ImageRun, Model, Model3dModel } from '@/types';

export type HistoryImageSource = 'generated' | 'uploaded';
export type HistoryImageScope = 'current' | 'global';
export type HistoryImageSourceFilter = 'all' | HistoryImageSource;

export type HistoryImageItem = {
  /** 唯一去重键：上传图片为 asset.id，生成图片为 generated-${run.id} */
  key: string;
  /** 图片来源：AI 生成图片 或 用户上传图片 */
  source: HistoryImageSource;
  /** 本地预览路径（/media/images/... 或 /media/uploads/...） */
  previewUrl: string;
  /** 展示名称（上传文件名或生成图标识） */
  name: string;
  /** 关联提示词（用于展示和关键词搜索） */
  prompt: string;
  /** 所属会话 ID */
  conversationId: string;
  /** 所属会话标题 */
  conversationTitle: string;
  /** 若来源于历史生成图片，记录来源任务 ID（用于按需转为可提交的参考图 Asset） */
  sourceRunId?: string;
  /** 若已存在对应的上传素材记录（上传图片，或此前已作为参考图引用过的生成图片），可直接复用 */
  asset?: Asset;
  width?: number;
  height?: number;
  size?: number;
  mime?: string;
  /** 最近一次生成或使用时间（ISO 字符串），用于倒序排序 */
  timestamp: string;
};

const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

function isNonImageAsset(asset: Partial<Pick<Asset, 'kind' | 'mime' | 'voiceUri'>>): boolean {
  return asset.kind === 'video' || asset.kind === 'audio' || asset.kind === 'voice' || Boolean(asset.voiceUri) || Boolean(asset.mime?.startsWith('video/')) || Boolean(asset.mime?.startsWith('audio/'));
}

function parseDimensions(width?: number, height?: number, sizeText?: string): { width?: number; height?: number } {
  if (width && height) return { width, height };
  const match = sizeText?.match(/^(\d+)x(\d+)$/);
  if (!match) return {};
  return { width: Number(match[1]), height: Number(match[2]) };
}

function compareTimestampDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  return b.localeCompare(a);
}

/**
 * 从历史会话中聚合可复用的图片列表（含已保存到本机的生成图片，以及历史消息中上传过的参考图片）。
 * - 默认支持按本会话（current）或全局（global）筛选；
 * - 按规范化素材键去重：同一张生成图后续被「继续编辑」或作为参考图再次使用时，合并为同一条记录，不重复展示；
 * - 按最近生成或使用时间倒序排列。
 */
export function collectHistoryImages(
  conversations: Conversation[],
  scope: HistoryImageScope,
  activeConversationId: string | null,
): HistoryImageItem[] {
  // 先建立全局生成图片索引，便于当某会话引用了其他会话的生成图（generated-<runId>）时仍能还原其生成来源与提示词。
  const generatedOriginMap = new Map<string, { run: ImageRun; conversation: Conversation }>();
  for (const conversation of conversations) {
    for (const run of conversation.runs) {
      if (run.kind === 'image' && run.status === 'succeeded' && run.result?.localUrl) {
        generatedOriginMap.set(run.id, { run, conversation });
      }
    }
  }

  const targetConversations = scope === 'current'
    ? (activeConversationId ? conversations.filter(c => c.id === activeConversationId) : [])
    : conversations;

  const byKey = new Map<string, HistoryImageItem>();

  for (const conversation of targetConversations) {
    for (const run of conversation.runs) {
      // 1. 收集历史消息中上传/引用过的图片素材
      for (const asset of run.assets || []) {
        if (!asset || isNonImageAsset(asset) || !asset.id || !asset.url) continue;
        const isGeneratedAsset = asset.id.startsWith('generated-');
        const originRunId = isGeneratedAsset ? asset.id.slice('generated-'.length) : undefined;
        const origin = originRunId ? generatedOriginMap.get(originRunId) : undefined;
        const timestamp = run.createdAt || run.updatedAt || asset.uploadedAt || conversation.updatedAt || '';
        const source: HistoryImageSource = isGeneratedAsset ? 'generated' : 'uploaded';
        const prompt = origin?.run.prompt || run.prompt || '';
        const existing = byKey.get(asset.id);
        if (!existing) {
          byKey.set(asset.id, {
            key: asset.id,
            source,
            previewUrl: asset.url,
            name: asset.name || asset.filename || '历史图片',
            prompt,
            conversationId: conversation.id,
            conversationTitle: conversation.title,
            ...(origin ? { sourceRunId: originRunId } : {}),
            asset,
            width: asset.width,
            height: asset.height,
            size: asset.size,
            mime: asset.mime,
            timestamp,
          });
        } else {
          // 保留更晚的使用时间，同时补全已注册的 Asset 与尺寸信息；
          // 生成图始终保留原始生图提示词，上传图则随最新使用记录更新关联提示词。
          const isNewer = compareTimestampDesc(timestamp, existing.timestamp) < 0;
          const nextPrompt = existing.source === 'generated'
            ? (existing.prompt || prompt)
            : (isNewer ? (prompt || existing.prompt) : (existing.prompt || prompt));
          byKey.set(asset.id, {
            ...existing,
            asset: existing.asset || asset,
            width: existing.width || asset.width,
            height: existing.height || asset.height,
            size: existing.size ?? asset.size,
            mime: existing.mime || asset.mime,
            prompt: nextPrompt,
            ...(isNewer ? { timestamp, conversationId: conversation.id, conversationTitle: conversation.title } : {}),
          });
        }
      }

      // 2. 收集历史生成的图片（需已保存到本机，确保稳定可访问且可转为参考素材）
      if (run.kind === 'image' && run.status === 'succeeded' && run.result?.localUrl) {
        const key = `generated-${run.id}`;
        const dims = parseDimensions(run.result.width, run.result.height, run.result.size);
        const mime = run.result.output_format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const timestamp = run.updatedAt || run.createdAt || conversation.updatedAt || '';
        const ext = run.result.output_format === 'jpeg' ? 'jpg' : 'png';
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, {
            key,
            source: 'generated',
            previewUrl: run.result.localUrl,
            name: `生成图片-${run.id.slice(0, 8)}.${ext}`,
            prompt: run.prompt || '',
            conversationId: conversation.id,
            conversationTitle: conversation.title,
            sourceRunId: run.id,
            width: dims.width,
            height: dims.height,
            mime,
            timestamp,
          });
        } else {
          const isNewer = compareTimestampDesc(timestamp, existing.timestamp) < 0;
          byKey.set(key, {
            ...existing,
            source: 'generated',
            sourceRunId: run.id,
            previewUrl: run.result.localUrl,
            prompt: run.prompt || existing.prompt,
            width: dims.width || existing.width,
            height: dims.height || existing.height,
            mime: existing.mime || mime,
            ...(isNewer ? { timestamp, conversationId: conversation.id, conversationTitle: conversation.title } : {}),
          });
        }
      }
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const diff = compareTimestampDesc(a.timestamp, b.timestamp);
    if (diff !== 0) return diff;
    // 同一轮图生图任务若时间相同，新生成的图片排在输入图前面
    if (a.source !== b.source) return a.source === 'generated' ? -1 : 1;
    return a.key.localeCompare(b.key);
  });
}

/**
 * 按来源类型（全部 / 生成图片 / 上传图片）与搜索关键词过滤历史图片。
 */
export function filterHistoryImages(
  items: HistoryImageItem[],
  sourceFilter: HistoryImageSourceFilter,
  query: string,
): HistoryImageItem[] {
  const normalized = query.trim().toLocaleLowerCase();
  return items.filter(item => {
    if (sourceFilter !== 'all' && item.source !== sourceFilter) return false;
    if (!normalized) return true;
    return [item.prompt, item.name, item.conversationTitle].some(text => text.toLocaleLowerCase().includes(normalized));
  });
}

/**
 * 校验单张历史图片是否满足目标模型（视频、图片或 3D 模型）的格式、体积、分辨率与宽高比要求。
 */
export function getHistoryImageCompatibility(
  item: Pick<HistoryImageItem, 'width' | 'height' | 'size' | 'mime'>,
  model: Pick<Model, 'kind'> & Partial<Pick<Model3dModel, 'provider' | 'maxImageSizeMB' | 'imageFormats' | 'imageDimensionRule' | 'name'>>,
): { compatible: boolean; reason?: string } {
  if (model.kind === 'audio') {
    return { compatible: false, reason: '音频生成不支持参考图片' };
  }
  if (model.kind === '3d') {
    if (item.mime && Array.isArray(model.imageFormats) && model.imageFormats.length && !model.imageFormats.includes(item.mime)) {
      return { compatible: false, reason: `${model.name || '当前 3D 模型'}仅支持 ${model.imageFormats.map(m => m.split('/')[1].toUpperCase()).join(' / ')} 格式` };
    }
    const maxMB = model.maxImageSizeMB || 30;
    const maxBytes = maxMB * 1024 * 1024;
    if (typeof item.size === 'number' && (model.provider === 'seed3d' ? item.size >= maxBytes : item.size > maxBytes)) {
      return { compatible: false, reason: `超过单张 ${maxMB}MB 的参考图体积限制` };
    }
    const w = item.width;
    const h = item.height;
    if (!w || !h) return { compatible: true };
    if (model.imageDimensionRule === '4096sq') {
      const ok = w * h < 4096 * 4096;
      return ok ? { compatible: true } : { compatible: false, reason: `尺寸 ${w}×${h} 总像素超过 4096×4096 上限` };
    }
    const ok = Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && w / h >= 0.4 && w / h <= 2.5;
    return ok ? { compatible: true } : { compatible: false, reason: `尺寸 ${w}×${h} 不符合 Seed3D 要求（需 300–6000px，宽高比 0.4–2.5）` };
  }
  if (typeof item.size === 'number' && item.size >= MAX_IMAGE_BYTES) {
    return { compatible: false, reason: '超过单张 30MB 的参考图体积限制' };
  }
  const w = item.width;
  const h = item.height;
  if (!w || !h) return { compatible: true };
  if (model.kind === 'image') {
    const ok = Math.min(w, h) > 14 && w * h <= 36000000 && w / h >= 1 / 16 && w / h <= 16;
    return ok
      ? { compatible: true }
      : { compatible: false, reason: `尺寸 ${w}×${h} 不符合生图要求（需 >14px、≤3600 万像素、比例 1:16–16:1）` };
  }
  const ok = Math.min(w, h) >= 300 && Math.max(w, h) <= 6000 && w / h >= 0.4 && w / h <= 2.5;
  return ok
    ? { compatible: true }
    : { compatible: false, reason: `尺寸 ${w}×${h} 不符合视频要求（需 300–6000px，宽高比 0.4–2.5）` };
}
