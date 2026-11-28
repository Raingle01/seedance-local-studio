// Source: Ark's model list, Create Video Generation Task API and Image Generation API.
// Last checked: 2026-11-17. The server and browser share the same capability table.
export const MODELS = [
  { id: 'doubao-seedance-2-5-flash-261115', name: 'Seedance 2.5 Flash', tag: 'FAST', description: '快速生成，让灵感即刻成片', resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 30, autoDuration: true, maxReferences: 10, maxVideoReferences: 5, maxVideoSizeMB: 200, minVideoDuration: 2, maxVideoDuration: 30, maxTotalVideoDuration: 30, frameImages: 2, audio: true, forceAdaptiveFrames: true, omniType: true },
  { id: 'doubao-seedance-2-5-260628', name: 'Seedance 2.5', tag: '4K', description: '精细画质，长镜头与丰富细节', resolutions: ['480p', '720p', '1080p', '4k'], minDuration: 4, maxDuration: 30, autoDuration: true, maxReferences: 30, maxVideoReferences: 10, maxVideoSizeMB: 200, minVideoDuration: 2, maxVideoDuration: 30, maxTotalVideoDuration: 30, frameImages: 2, audio: true, forceAdaptiveFrames: true, omniType: true },
  { id: 'doubao-seedance-2-0-260128', name: 'Seedance 2.0', tag: '4K', description: '多模态参考，原生音画同步', resolutions: ['480p', '720p', '1080p', '4k'], minDuration: 4, maxDuration: 15, autoDuration: true, maxReferences: 9, maxVideoReferences: 3, maxVideoSizeMB: 50, minVideoDuration: 2, maxVideoDuration: 15, maxTotalVideoDuration: 15, frameImages: 2, audio: true, forceAdaptiveFrames: false, omniType: false },
  { id: 'doubao-seedance-2-0-fast-260128', name: 'Seedance 2.0 Fast', tag: 'FAST', description: '轻快的多模态视频创作', resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 15, autoDuration: true, maxReferences: 9, maxVideoReferences: 3, maxVideoSizeMB: 50, minVideoDuration: 2, maxVideoDuration: 15, maxTotalVideoDuration: 15, frameImages: 2, audio: true, forceAdaptiveFrames: false, omniType: false },
  { id: 'doubao-seedance-2-0-mini-260615', name: 'Seedance 2.0 Mini', tag: 'MINI', description: '轻量模型，适合日常灵感尝试', resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 15, autoDuration: true, maxReferences: 9, maxVideoReferences: 3, maxVideoSizeMB: 50, minVideoDuration: 2, maxVideoDuration: 15, maxTotalVideoDuration: 15, frameImages: 2, audio: true, forceAdaptiveFrames: false, omniType: false },
  { id: 'doubao-seedance-1-0-pro-250528', name: 'Seedance 1.0 Pro', tag: 'LEGACY', description: '文生视频与首尾帧 · 官方标记即将下线', resolutions: ['480p', '720p', '1080p'], minDuration: 2, maxDuration: 12, autoDuration: false, maxReferences: 0, maxVideoReferences: 0, maxVideoSizeMB: 0, minVideoDuration: 0, maxVideoDuration: 0, maxTotalVideoDuration: 0, frameImages: 2, audio: false, forceAdaptiveFrames: false, omniType: false },
  { id: 'doubao-seedance-1-0-pro-fast-251015', name: 'Seedance 1.0 Pro Fast', tag: 'LEGACY', description: '文生视频与单首帧 · 官方标记即将下线', resolutions: ['480p', '720p', '1080p'], minDuration: 2, maxDuration: 12, autoDuration: false, maxReferences: 0, maxVideoReferences: 0, maxVideoSizeMB: 0, minVideoDuration: 0, maxVideoDuration: 0, maxTotalVideoDuration: 0, frameImages: 1, audio: false, forceAdaptiveFrames: false, omniType: false },
].map(model => ({ ...model, kind: /** @type {'video'} */ ('video') }));

// 火山引擎对象存储（TOS）常用地域列表
export const TOS_REGIONS = [
  { id: 'cn-beijing', label: '华北2（北京）· cn-beijing', endpoint: 'tos-cn-beijing.volces.com' },
  { id: 'cn-shanghai', label: '华东2（上海）· cn-shanghai', endpoint: 'tos-cn-shanghai.volces.com' },
  { id: 'cn-guangzhou', label: '华南1（广州）· cn-guangzhou', endpoint: 'tos-cn-guangzhou.volces.com' },
  { id: 'cn-hongkong', label: '中国香港 · cn-hongkong', endpoint: 'tos-cn-hongkong.volces.com' },
  { id: 'ap-southeast-1', label: '亚太东南（柔佛）· ap-southeast-1', endpoint: 'tos-ap-southeast-1.volces.com' },
  { id: 'ap-southeast-3', label: '亚太东南（雅加达）· ap-southeast-3', endpoint: 'tos-ap-southeast-3.volces.com' },
];

// 腾讯云对象存储（COS）常用地域列表
export const COS_REGIONS = [
  { id: 'ap-beijing', label: '北京 · ap-beijing', endpoint: 'cos.ap-beijing.myqcloud.com' },
  { id: 'ap-shanghai', label: '上海 · ap-shanghai', endpoint: 'cos.ap-shanghai.myqcloud.com' },
  { id: 'ap-guangzhou', label: '广州 · ap-guangzhou', endpoint: 'cos.ap-guangzhou.myqcloud.com' },
  { id: 'ap-nanjing', label: '南京 · ap-nanjing', endpoint: 'cos.ap-nanjing.myqcloud.com' },
  { id: 'ap-chengdu', label: '成都 · ap-chengdu', endpoint: 'cos.ap-chengdu.myqcloud.com' },
  { id: 'ap-chongqing', label: '重庆 · ap-chongqing', endpoint: 'cos.ap-chongqing.myqcloud.com' },
  { id: 'ap-hongkong', label: '中国香港 · ap-hongkong', endpoint: 'cos.ap-hongkong.myqcloud.com' },
  { id: 'ap-singapore', label: '新加坡 · ap-singapore', endpoint: 'cos.ap-singapore.myqcloud.com' },
];

// 阿里云对象存储（OSS）常用地域列表
export const OSS_REGIONS = [
  { id: 'cn-hangzhou', label: '华东1（杭州）· cn-hangzhou', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
  { id: 'cn-shanghai', label: '华东2（上海）· cn-shanghai', endpoint: 'oss-cn-shanghai.aliyuncs.com' },
  { id: 'cn-beijing', label: '华北2（北京）· cn-beijing', endpoint: 'oss-cn-beijing.aliyuncs.com' },
  { id: 'cn-shenzhen', label: '华南1（深圳）· cn-shenzhen', endpoint: 'oss-cn-shenzhen.aliyuncs.com' },
  { id: 'cn-guangzhou', label: '华南3（广州）· cn-guangzhou', endpoint: 'oss-cn-guangzhou.aliyuncs.com' },
  { id: 'cn-chengdu', label: '西南1（成都）· cn-chengdu', endpoint: 'oss-cn-chengdu.aliyuncs.com' },
  { id: 'cn-hongkong', label: '中国香港 · cn-hongkong', endpoint: 'oss-cn-hongkong.aliyuncs.com' },
  { id: 'ap-southeast-1', label: '新加坡 · ap-southeast-1', endpoint: 'oss-ap-southeast-1.aliyuncs.com' },
];
export const IMAGE_MODELS = [
  { id: 'doubao-seedream-5-5-261028', name: 'Seedream 5.5', kind: /** @type {'image'} */ ('image'), tag: 'IMAGE', description: '细腻画面、多图融合与连续编辑，支持原生透明 PNG', resolutions: ['1K', '1.5K', '2K'], maxReferences: 10 },
];
export const ALL_MODELS = [...MODELS, ...IMAGE_MODELS];
export const DEFAULT_MODEL = MODELS[0].id;
export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS[0].id;
export function getModel(id) { return ALL_MODELS.find(model => model.id === id); }

// Seedream 5.5's documented pixel presets. Explicit ratios use size=WxH;
// automatic composition sends only the resolution tier (e.g. size=2K).
export const IMAGE_SIZES = {
  '1K': { '1:1': '1024x1024', '4:3': '1152x864', '3:4': '864x1152', '16:9': '1424x800', '9:16': '800x1424', '3:2': '1248x832', '2:3': '832x1248', '21:9': '1568x672' },
  '1.5K': { '1:1': '1536x1536', '4:3': '1792x1344', '3:4': '1344x1792', '16:9': '2048x1152', '9:16': '1152x2048', '3:2': '1872x1248', '2:3': '1248x1872', '21:9': '2352x1008' },
  '2K': { '1:1': '2048x2048', '4:3': '2368x1776', '3:4': '1776x2368', '16:9': '2816x1584', '9:16': '1584x2816', '3:2': '2496x1664', '2:3': '1664x2496', '21:9': '3136x1344' },
};
