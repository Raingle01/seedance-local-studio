// Source: Ark's model list, Create Video Generation Task API and Image Generation API.
// Last checked: 2026-12-23. The server and browser share the same capability table.
export const MODELS = [
  { id: 'doubao-seedance-2-6-261215', name: 'Seedance 2.6', tag: '4K', description: '最新旗舰视频生成，支持 720p/1080p/4K、最长 30 秒连贯直出、全模态音视频图参考与 MOV 高色准输出', resolutions: ['720p', '1080p', '4k'], minDuration: 4, maxDuration: 30, autoDuration: true, maxReferences: 30, maxVideoReferences: 10, maxVideoSizeMB: 200, minVideoDuration: 2, maxVideoDuration: 30, maxTotalVideoDuration: 30, maxAudioReferences: 10, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 30, maxTotalAudioDuration: 30, audioOnlyReference: true, frameImages: 2, audio: true, forceAdaptiveFrames: true, omniType: true, outputFormats: /** @type {const} */ (['mp4', 'mov']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-2-6-flash-261215', name: 'Seedance 2.6 Flash', tag: 'FAST', description: '2.6 高速高性价比版，支持 480p/720p/1080p、最长 30 秒连贯直出、20 个全模态音视频图参考与 MOV 高色准输出', resolutions: ['480p', '720p', '1080p'], minDuration: 4, maxDuration: 30, autoDuration: true, maxReferences: 10, maxVideoReferences: 5, maxVideoSizeMB: 200, minVideoDuration: 2, maxVideoDuration: 30, maxTotalVideoDuration: 30, maxAudioReferences: 5, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 30, maxTotalAudioDuration: 30, audioOnlyReference: true, frameImages: 2, audio: true, forceAdaptiveFrames: true, omniType: true, outputFormats: /** @type {const} */ (['mp4', 'mov']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-2-5-flash-261115', name: 'Seedance 2.5 Flash', tag: 'FAST', description: '快速生成，让灵感即刻成片', resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 30, autoDuration: true, maxReferences: 10, maxVideoReferences: 5, maxVideoSizeMB: 200, minVideoDuration: 2, maxVideoDuration: 30, maxTotalVideoDuration: 30, maxAudioReferences: 5, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 30, maxTotalAudioDuration: 30, audioOnlyReference: true, frameImages: 2, audio: true, forceAdaptiveFrames: true, omniType: true, outputFormats: /** @type {const} */ (['mp4', 'mov']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-2-5-260628', name: 'Seedance 2.5', tag: '4K', description: '精细画质，长镜头与丰富细节', resolutions: ['480p', '720p', '1080p', '4k'], minDuration: 4, maxDuration: 30, autoDuration: true, maxReferences: 30, maxVideoReferences: 10, maxVideoSizeMB: 200, minVideoDuration: 2, maxVideoDuration: 30, maxTotalVideoDuration: 30, maxAudioReferences: 10, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 30, maxTotalAudioDuration: 30, audioOnlyReference: true, frameImages: 2, audio: true, forceAdaptiveFrames: true, omniType: true, outputFormats: /** @type {const} */ (['mp4', 'mov']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-2-0-260128', name: 'Seedance 2.0', tag: '4K', description: '多模态参考，原生音画同步', resolutions: ['480p', '720p', '1080p', '4k'], minDuration: 4, maxDuration: 15, autoDuration: true, maxReferences: 9, maxVideoReferences: 3, maxVideoSizeMB: 50, minVideoDuration: 2, maxVideoDuration: 15, maxTotalVideoDuration: 15, maxAudioReferences: 3, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 15, maxTotalAudioDuration: 15, audioOnlyReference: false, frameImages: 2, audio: true, forceAdaptiveFrames: false, omniType: false, outputFormats: /** @type {const} */ (['mp4']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-2-0-fast-260128', name: 'Seedance 2.0 Fast', tag: 'FAST', description: '轻快的多模态视频创作', resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 15, autoDuration: true, maxReferences: 9, maxVideoReferences: 3, maxVideoSizeMB: 50, minVideoDuration: 2, maxVideoDuration: 15, maxTotalVideoDuration: 15, maxAudioReferences: 3, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 15, maxTotalAudioDuration: 15, audioOnlyReference: false, frameImages: 2, audio: true, forceAdaptiveFrames: false, omniType: false, outputFormats: /** @type {const} */ (['mp4']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-2-0-mini-260615', name: 'Seedance 2.0 Mini', tag: 'MINI', description: '轻量模型，适合日常灵感尝试', resolutions: ['480p', '720p'], minDuration: 4, maxDuration: 15, autoDuration: true, maxReferences: 9, maxVideoReferences: 3, maxVideoSizeMB: 50, minVideoDuration: 2, maxVideoDuration: 15, maxTotalVideoDuration: 15, maxAudioReferences: 3, maxAudioSizeMB: 15, minAudioDuration: 2, maxAudioDuration: 15, maxTotalAudioDuration: 15, audioOnlyReference: false, frameImages: 2, audio: true, forceAdaptiveFrames: false, omniType: false, outputFormats: /** @type {const} */ (['mp4']), supportsReturnLastFrame: true, supportsWebSearch: true },
  { id: 'doubao-seedance-1-0-pro-250528', name: 'Seedance 1.0 Pro', tag: 'LEGACY', description: '文生视频与首尾帧 · 官方标记即将下线', resolutions: ['480p', '720p', '1080p'], minDuration: 2, maxDuration: 12, autoDuration: false, maxReferences: 0, maxVideoReferences: 0, maxVideoSizeMB: 0, minVideoDuration: 0, maxVideoDuration: 0, maxTotalVideoDuration: 0, maxAudioReferences: 0, maxAudioSizeMB: 0, minAudioDuration: 0, maxAudioDuration: 0, maxTotalAudioDuration: 0, audioOnlyReference: false, frameImages: 2, audio: false, forceAdaptiveFrames: false, omniType: false, outputFormats: /** @type {const} */ (['mp4']), supportsReturnLastFrame: false, supportsWebSearch: false },
  { id: 'doubao-seedance-1-0-pro-fast-251015', name: 'Seedance 1.0 Pro Fast', tag: 'LEGACY', description: '文生视频与单首帧 · 官方标记即将下线', resolutions: ['480p', '720p', '1080p'], minDuration: 2, maxDuration: 12, autoDuration: false, maxReferences: 0, maxVideoReferences: 0, maxVideoSizeMB: 0, minVideoDuration: 0, maxVideoDuration: 0, maxTotalVideoDuration: 0, maxAudioReferences: 0, maxAudioSizeMB: 0, minAudioDuration: 0, maxAudioDuration: 0, maxTotalAudioDuration: 0, audioOnlyReference: false, frameImages: 1, audio: false, forceAdaptiveFrames: false, omniType: false, outputFormats: /** @type {const} */ (['mp4']), supportsReturnLastFrame: false, supportsWebSearch: false },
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
// Seed Audio 1.5 模型能力表（来源：火山方舟 Seed-Audio 1.5 教程与音频生成 API 文档）
export const AUDIO_MODELS = [
  {
    id: 'doubao-seed-audio-1-5-261128',
    name: 'Seed Audio 1.5',
    kind: /** @type {'audio'} */ ('audio'),
    tag: 'AUDIO',
    description: '多模态音频生成、人声/音效/配乐分轨与 30 语种视频翻配，单次最长 6 分钟',
    maxReferences: 0,
    maxAudioReferences: 6,
    maxAudioSizeMB: 15,
    maxSeparateAudioSizeMB: 90,
    minAudioDuration: 2,
    maxAudioDuration: 30,
    maxTotalAudioDuration: 180,
    maxSeparateAudioDuration: 360,
    maxVideoReferences: 1,
    maxVideoSizeMB: 200,
    minVideoDuration: 4,
    maxVideoDuration: 360,
    outputFormats: /** @type {const} */ (['wav', 'mp3', 'pcm', 'ogg_opus']),
    sampleRates: /** @type {const} */ ([8000, 16000, 24000, 32000, 44100, 48000]),
  },
];
// 火山方舟 3D 生成模型能力表（来源：https://ark.volcengine.com/region:cn-beijing/docs/3d-generation）
export const MODEL_3D_MODELS = [
  {
    id: 'doubao-seed3d-2-0-260328',
    name: 'Seed3D 2.0',
    kind: /** @type {'3d'} */ ('3d'),
    provider: /** @type {'seed3d' | 'hyper3d' | 'hitem3d'} */ ('seed3d'),
    tag: 'SEED3D',
    description: '豆包图生 3D 模型，单图生成带纹理与 PBR 材质的 3D 资产（10万 / 50万 / 100万面），约 ¥2.40/次',
    supportsTextTo3d: false,
    supportsTextPrompt: false,
    maxPromptLength: 0,
    minImages: 1,
    maxReferences: 1,
    maxImageSizeMB: 30,
    imageFormats: /** @type {string[]} */ (['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
    imageDimensionRule: /** @type {'seed3d' | '4096sq'} */ ('seed3d'),
    fileFormats: /** @type {string[]} */ (['glb', 'obj', 'usd', 'usdz']),
    defaultFileFormat: 'glb',
    subdivisionLevels: /** @type {string[]} */ (['low', 'medium', 'high']),
    defaultSubdivisionLevel: 'medium',
    materials: /** @type {string[]} */ ([]),
    meshModes: /** @type {string[]} */ ([]),
    resolutions: /** @type {string[]} */ ([]),
    minFace: 0,
    maxFace: 0,
    defaultFace: 0,
    rpm: 300,
    maxConcurrency: 5,
    priceHint: '¥2.40/次',
  },
  {
    id: 'hyper3d-gen2-260112',
    name: 'Hyper3D Gen2 · 影眸',
    kind: /** @type {'3d'} */ ('3d'),
    provider: /** @type {'seed3d' | 'hyper3d' | 'hitem3d'} */ ('hyper3d'),
    tag: 'TEXT+IMG',
    description: '影眸 3D 生成，支持英文文生 3D 与 1–5 张多图生 3D，可选四边面/三角面、PBR/白模、4K 贴图与 T/A-Pose，约 ¥1.80/次',
    supportsTextTo3d: true,
    supportsTextPrompt: true,
    maxPromptLength: 400,
    minImages: 0,
    maxReferences: 5,
    maxImageSizeMB: 30,
    imageFormats: /** @type {string[]} */ (['image/jpeg', 'image/png']),
    imageDimensionRule: /** @type {'seed3d' | '4096sq'} */ ('4096sq'),
    fileFormats: /** @type {string[]} */ (['glb', 'obj', 'stl', 'fbx', 'usdz']),
    defaultFileFormat: 'glb',
    subdivisionLevels: /** @type {string[]} */ (['low', 'medium', 'high']),
    defaultSubdivisionLevel: 'medium',
    materials: /** @type {string[]} */ (['PBR', 'Shaded', 'All', 'None']),
    meshModes: /** @type {string[]} */ (['Quad', 'Raw']),
    resolutions: /** @type {string[]} */ ([]),
    minFace: 0,
    maxFace: 0,
    defaultFace: 0,
    rpm: 60,
    maxConcurrency: 3,
    priceHint: '¥1.80/次（30K token）',
  },
  {
    id: 'hitem3d-2-0-251223',
    name: 'Hitem3D 2.0 · 数美',
    kind: /** @type {'3d'} */ ('3d'),
    provider: /** @type {'seed3d' | 'hyper3d' | 'hitem3d'} */ ('hitem3d'),
    tag: 'PRO 3D',
    description: '数美 3D 生成，支持 1–4 张多视角图生 3D，最高 1536 Pro 与 200 万面雕刻级精度（可选白模或 PBR 纹理），¥5.80–¥13.05/次',
    supportsTextTo3d: false,
    supportsTextPrompt: false,
    maxPromptLength: 0,
    minImages: 1,
    maxReferences: 4,
    maxImageSizeMB: 10,
    imageFormats: /** @type {string[]} */ (['image/jpeg', 'image/png', 'image/webp']),
    imageDimensionRule: /** @type {'seed3d' | '4096sq'} */ ('4096sq'),
    fileFormats: /** @type {string[]} */ (['glb', 'obj', 'stl', 'fbx', 'usdz']),
    defaultFileFormat: 'glb',
    subdivisionLevels: /** @type {string[]} */ ([]),
    defaultSubdivisionLevel: 'medium',
    materials: /** @type {string[]} */ ([]),
    meshModes: /** @type {string[]} */ ([]),
    resolutions: /** @type {string[]} */ (['1536', '1536pro']),
    minFace: 100000,
    maxFace: 2000000,
    defaultFace: 2000000,
    rpm: 600,
    maxConcurrency: 30,
    priceHint: '¥5.80–¥13.05/次',
  },
];
// 数美 Hitem3D-2.0 文件格式数字枚举映射（--ff 1..5）
export const HITEM3D_FILEFORMAT_CODES = /** @type {Record<string, number>} */ ({
  obj: 1,
  glb: 2,
  stl: 3,
  fbx: 4,
  usdz: 5,
});
export const ALL_MODELS = [...MODELS, ...IMAGE_MODELS, ...AUDIO_MODELS, ...MODEL_3D_MODELS];
export const DEFAULT_MODEL = MODELS[0].id;
export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS[0].id;
export const DEFAULT_AUDIO_MODEL = AUDIO_MODELS[0].id;
export const DEFAULT_3D_MODEL = MODEL_3D_MODELS[0].id;
export function getModel(id) { return ALL_MODELS.find(model => model.id === id); }

// Seed Audio 1.5 视频翻配支持的 30 个目标语种（源视频支持中文 / 英文）
export const DUBBING_LANGUAGES = [
  { code: 'zh', label: '中文' },
  { code: 'en', label: '英语' },
  { code: 'ja', label: '日语' },
  { code: 'ko', label: '韩语' },
  { code: 'de', label: '德语' },
  { code: 'fr', label: '法语' },
  { code: 'es-ES', label: '西班牙语（西班牙）' },
  { code: 'es-MX', label: '西班牙语（墨西哥）' },
  { code: 'pt-BR', label: '葡萄牙语（巴西）' },
  { code: 'pt-PT', label: '葡萄牙语（葡萄牙）' },
  { code: 'it', label: '意大利语' },
  { code: 'ru', label: '俄语' },
  { code: 'ar', label: '阿拉伯语' },
  { code: 'th', label: '泰语' },
  { code: 'vi', label: '越南语' },
  { code: 'id', label: '印度尼西亚语' },
  { code: 'ms', label: '马来语' },
  { code: 'fil', label: '菲律宾语' },
  { code: 'hi', label: '印地语' },
  { code: 'tr', label: '土耳其语' },
  { code: 'nl', label: '荷兰语' },
  { code: 'pl', label: '波兰语' },
  { code: 'sv', label: '瑞典语' },
  { code: 'fi', label: '芬兰语' },
  { code: 'da', label: '丹麦语' },
  { code: 'no', label: '挪威语' },
  { code: 'cs', label: '捷克语' },
  { code: 'hu', label: '匈牙利语' },
  { code: 'el', label: '希腊语' },
  { code: 'ro', label: '罗马尼亚语' },
];

// 豆包语音合成模型 2.0 精选预置音色（使用 speaker:// 前缀引用）
export const PRESET_VOICES = [
  { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0', category: '通用 / 多语种', description: '自然清亮女声，支持中英日等多语种' },
  { id: 'zh_female_xiaohe_uranus_bigtts', name: '小何 2.0', category: '通用 / 多语种', description: '亲和自然女声，适合旁白与对话' },
  { id: 'zh_male_m191_uranus_bigtts', name: '云舟 2.0', category: '通用 / 多语种', description: '稳重清晰男声，适合解说与讲述' },
  { id: 'zh_male_taocheng_uranus_bigtts', name: '小天 2.0', category: '通用 / 多语种', description: '阳光自然男声，表现力丰富' },
  { id: 'zh_female_tianmeitaozi_uranus_bigtts', name: '甜美桃子 2.0', category: '通用场景', description: '甜美温柔女声，适合广告与轻故事' },
  { id: 'zh_female_cancan_uranus_bigtts', name: '知性灿灿 2.0', category: '角色扮演', description: '知性沉稳女声，适合广播剧与有声书' },
  { id: 'zh_female_qingxinnvsheng_uranus_bigtts', name: '清新女声 2.0', category: '通用场景', description: '清新明快女声，吐字清晰' },
  { id: 'zh_female_sophie_uranus_bigtts', name: '魅力苏菲 2.0', category: '通用场景', description: '大气优雅女声，适合品牌广告' },
  { id: 'zh_female_wenroumama_uranus_bigtts', name: '温柔妈妈 2.0', category: '通用场景', description: '温暖亲切成熟女声，适合家庭与绘本' },
  { id: 'zh_male_liufei_uranus_bigtts', name: '刘飞 2.0', category: '通用场景', description: '干练自然男声，适合播客与对谈' },
  { id: 'zh_male_ruyayichen_uranus_bigtts', name: '儒雅逸辰 2.0', category: '视频配音', description: '温润磁性男声，适合短剧与旁白' },
  { id: 'zh_male_jieshuoxiaoming_uranus_bigtts', name: '解说小明 2.0', category: '视频配音', description: '节奏明快男声，适合影视与科普解说' },
  { id: 'zh_male_shaonianzixin_uranus_bigtts', name: '少年梓辛 2.0', category: '通用场景', description: '清澈少年男声，适合动漫与青春角色' },
  { id: 'en_male_tim_uranus_bigtts', name: 'Tim', category: '外语音色', description: '美式英语男声，自然流畅' },
  { id: 'en_female_dacey_uranus_bigtts', name: 'Dacey', category: '外语音色', description: '美式英语女声，清晰温暖' },
  { id: 'en_female_stokie_uranus_bigtts', name: 'Stokie', category: '外语音色', description: '美式英语女声，富有表现力' },
];

// 音频分轨输出音轨类型说明
export const AUDIO_TRACK_TYPES = {
  speaker: '人声',
  sfx: '音效',
  bgm: '背景音乐',
  composite: '复合轨',
};

// Seedream 5.5's documented pixel presets. Explicit ratios use size=WxH;
// automatic composition sends only the resolution tier (e.g. size=2K).
export const IMAGE_SIZES = {
  '1K': { '1:1': '1024x1024', '4:3': '1152x864', '3:4': '864x1152', '16:9': '1424x800', '9:16': '800x1424', '3:2': '1248x832', '2:3': '832x1248', '21:9': '1568x672' },
  '1.5K': { '1:1': '1536x1536', '4:3': '1792x1344', '3:4': '1344x1792', '16:9': '2048x1152', '9:16': '1152x2048', '3:2': '1872x1248', '2:3': '1248x1872', '21:9': '2352x1008' },
  '2K': { '1:1': '2048x2048', '4:3': '2368x1776', '3:4': '1776x2368', '16:9': '2816x1584', '9:16': '1584x2816', '3:2': '2496x1664', '2:3': '1664x2496', '21:9': '3136x1344' },
};
