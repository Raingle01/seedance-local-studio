import { useEffect, useState } from 'react';
import { Check, CloudUpload, ExternalLink, KeyRound, LoaderCircle, PlugZap } from 'lucide-react';
import { toast } from 'sonner';
import { ALL_MODELS, COS_REGIONS, DEFAULT_MODEL, OSS_REGIONS, TOS_REGIONS } from '../../public/models.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { StudioSelect } from '@/components/studio-select';
import { api, errorMessage } from '@/lib/studio';
import type { Config, StorageProvider } from '@/types';

const DEFAULT_TOS_ENDPOINTS = new Set(TOS_REGIONS.map(item => item.endpoint));
const DEFAULT_COS_ENDPOINTS = new Set(COS_REGIONS.map(item => item.endpoint));
const DEFAULT_OSS_ENDPOINTS = new Set(OSS_REGIONS.map(item => item.endpoint));

export function SettingsDialog({ open, onOpenChange, config, onSave }: { open: boolean; onOpenChange: (open: boolean) => void; config: Config; onSave: (config: Config) => void }) {
  const [apiKey, setApiKey] = useState('');
  const [selection, setSelection] = useState(config.model);
  const [endpoint, setEndpoint] = useState('');
  const [profile, setProfile] = useState(config.modelProfile || DEFAULT_MODEL);
  const [storageProvider, setStorageProvider] = useState<StorageProvider>(config.storage?.provider || 'tos');
  // 火山引擎 TOS 表单状态
  const [tosAuthMode, setTosAuthMode] = useState<'ve' | 'aksk'>(config.tos?.authMode || 'aksk');
  const [tosAccessKey, setTosAccessKey] = useState('');
  const [tosSecretKey, setTosSecretKey] = useState('');
  const [tosBucket, setTosBucket] = useState('');
  const [tosRegion, setTosRegion] = useState('cn-beijing');
  const [tosEndpoint, setTosEndpoint] = useState('tos-cn-beijing.volces.com');
  const [tosPrefix, setTosPrefix] = useState('seedance-refs');
  const [tosPublicBaseUrl, setTosPublicBaseUrl] = useState('');
  // 腾讯云 COS 表单状态
  const [cosSecretId, setCosSecretId] = useState('');
  const [cosSecretKey, setCosSecretKey] = useState('');
  const [cosBucket, setCosBucket] = useState('');
  const [cosRegion, setCosRegion] = useState('ap-beijing');
  const [cosEndpoint, setCosEndpoint] = useState('cos.ap-beijing.myqcloud.com');
  const [cosPrefix, setCosPrefix] = useState('seedance-refs');
  const [cosPublicBaseUrl, setCosPublicBaseUrl] = useState('');
  // 阿里云 OSS 表单状态
  const [ossAccessKeyId, setOssAccessKeyId] = useState('');
  const [ossAccessKeySecret, setOssAccessKeySecret] = useState('');
  const [ossBucket, setOssBucket] = useState('');
  const [ossRegion, setOssRegion] = useState('cn-hangzhou');
  const [ossEndpoint, setOssEndpoint] = useState('oss-cn-hangzhou.aliyuncs.com');
  const [ossPrefix, setOssPrefix] = useState('seedance-refs');
  const [ossPublicBaseUrl, setOssPublicBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [testingStorage, setTestingStorage] = useState(false);
  const [storageStatus, setStorageStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setSelection(config.model.startsWith('ep-') ? 'custom' : config.model);
      setEndpoint(config.model.startsWith('ep-') ? config.model : '');
      setProfile(config.modelProfile || DEFAULT_MODEL);
      setStorageProvider(config.storage?.provider || 'tos');
      setTosAuthMode(config.tos?.authMode || (config.tos?.hasAccessKey ? 'aksk' : 've'));
      setTosBucket(config.tos?.bucket || '');
      setTosRegion(config.tos?.region || 'cn-beijing');
      setTosEndpoint(config.tos?.endpoint || 'tos-cn-beijing.volces.com');
      setTosPrefix(config.tos?.prefix || 'seedance-refs');
      setTosPublicBaseUrl(config.tos?.publicBaseUrl || '');
      setCosBucket(config.cos?.bucket || '');
      setCosRegion(config.cos?.region || 'ap-beijing');
      setCosEndpoint(config.cos?.endpoint || 'cos.ap-beijing.myqcloud.com');
      setCosPrefix(config.cos?.prefix || 'seedance-refs');
      setCosPublicBaseUrl(config.cos?.publicBaseUrl || '');
      setOssBucket(config.oss?.bucket || '');
      setOssRegion(config.oss?.region || 'cn-hangzhou');
      setOssEndpoint(config.oss?.endpoint || 'oss-cn-hangzhou.aliyuncs.com');
      setOssPrefix(config.oss?.prefix || 'seedance-refs');
      setOssPublicBaseUrl(config.oss?.publicBaseUrl || '');
      setStorageStatus(null);
      setError('');
    }
    setApiKey('');
    setTosAccessKey('');
    setTosSecretKey('');
    setCosSecretId('');
    setCosSecretKey('');
    setOssAccessKeyId('');
    setOssAccessKeySecret('');
  }, [open, config]);
  function handleTosRegionChange(nextRegion: string) {
    setTosRegion(nextRegion);
    const matched = TOS_REGIONS.find(item => item.id === nextRegion);
    if (matched && (!tosEndpoint.trim() || DEFAULT_TOS_ENDPOINTS.has(tosEndpoint.trim()))) {
      setTosEndpoint(matched.endpoint);
    }
  }
  function handleCosRegionChange(nextRegion: string) {
    setCosRegion(nextRegion);
    const matched = COS_REGIONS.find(item => item.id === nextRegion);
    if (matched && (!cosEndpoint.trim() || DEFAULT_COS_ENDPOINTS.has(cosEndpoint.trim()))) {
      setCosEndpoint(matched.endpoint);
    }
  }
  function handleOssRegionChange(nextRegion: string) {
    setOssRegion(nextRegion);
    const matched = OSS_REGIONS.find(item => item.id === nextRegion);
    if (matched && (!ossEndpoint.trim() || DEFAULT_OSS_ENDPOINTS.has(ossEndpoint.trim()))) {
      setOssEndpoint(matched.endpoint);
    }
  }
  function buildTosPayload() {
    const hasAnyInput = Boolean(
      tosAccessKey.trim() || tosSecretKey.trim() || tosBucket.trim() || tosPublicBaseUrl.trim()
      || tosAuthMode !== (config.tos?.authMode || 'aksk')
      || tosRegion !== (config.tos?.region || 'cn-beijing')
      || tosEndpoint.trim() !== (config.tos?.endpoint || 'tos-cn-beijing.volces.com')
      || tosPrefix.trim() !== (config.tos?.prefix || 'seedance-refs')
      || config.tos?.configured,
    );
    if (!hasAnyInput) return undefined;
    return {
      authMode: tosAuthMode,
      ...(tosAuthMode === 'aksk' && tosAccessKey.trim() ? { accessKeyId: tosAccessKey.trim() } : {}),
      ...(tosAuthMode === 'aksk' && tosSecretKey.trim() ? { secretAccessKey: tosSecretKey.trim() } : {}),
      bucket: tosBucket.trim(),
      region: tosRegion.trim() || 'cn-beijing',
      endpoint: tosEndpoint.trim(),
      prefix: tosPrefix.trim(),
      publicBaseUrl: tosPublicBaseUrl.trim(),
    };
  }
  function buildCosPayload() {
    const hasAnyInput = Boolean(
      cosSecretId.trim() || cosSecretKey.trim() || cosBucket.trim() || cosPublicBaseUrl.trim()
      || cosRegion !== (config.cos?.region || 'ap-beijing')
      || cosEndpoint.trim() !== (config.cos?.endpoint || 'cos.ap-beijing.myqcloud.com')
      || cosPrefix.trim() !== (config.cos?.prefix || 'seedance-refs')
      || config.cos?.configured,
    );
    if (!hasAnyInput) return undefined;
    return {
      ...(cosSecretId.trim() ? { secretId: cosSecretId.trim() } : {}),
      ...(cosSecretKey.trim() ? { secretKey: cosSecretKey.trim() } : {}),
      bucket: cosBucket.trim(),
      region: cosRegion.trim() || 'ap-beijing',
      endpoint: cosEndpoint.trim(),
      prefix: cosPrefix.trim(),
      publicBaseUrl: cosPublicBaseUrl.trim(),
    };
  }
  function buildOssPayload() {
    const hasAnyInput = Boolean(
      ossAccessKeyId.trim() || ossAccessKeySecret.trim() || ossBucket.trim() || ossPublicBaseUrl.trim()
      || ossRegion !== (config.oss?.region || 'cn-hangzhou')
      || ossEndpoint.trim() !== (config.oss?.endpoint || 'oss-cn-hangzhou.aliyuncs.com')
      || ossPrefix.trim() !== (config.oss?.prefix || 'seedance-refs')
      || config.oss?.configured,
    );
    if (!hasAnyInput) return undefined;
    return {
      ...(ossAccessKeyId.trim() ? { accessKeyId: ossAccessKeyId.trim() } : {}),
      ...(ossAccessKeySecret.trim() ? { accessKeySecret: ossAccessKeySecret.trim() } : {}),
      bucket: ossBucket.trim(),
      region: ossRegion.trim() || 'cn-hangzhou',
      endpoint: ossEndpoint.trim(),
      prefix: ossPrefix.trim(),
      publicBaseUrl: ossPublicBaseUrl.trim(),
    };
  }
  async function save() {
    const tosPayload = buildTosPayload();
    const cosPayload = buildCosPayload();
    const ossPayload = buildOssPayload();
    if (!apiKey.trim() && !config.hasApiKey && !tosPayload?.bucket && !cosPayload?.bucket && !ossPayload?.bucket) { setError('请先输入 ARK API Key。'); return; }
    if (selection === 'custom' && !endpoint.trim().startsWith('ep-')) { setError('请填写以 ep- 开头的接入点 ID。'); return; }
    setBusy(true); setError('');
    try {
      const updated = await api<Config>('/api/settings', {
        method: 'PUT',
        body: {
          model: selection === 'custom' ? endpoint.trim() : selection,
          modelProfile: profile,
          storageProvider,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(tosPayload ? { tos: tosPayload } : {}),
          ...(cosPayload ? { cos: cosPayload } : {}),
          ...(ossPayload ? { oss: ossPayload } : {}),
        },
      });
      onSave(updated); setApiKey(''); setTosAccessKey(''); setTosSecretKey(''); setCosSecretId(''); setCosSecretKey(''); setOssAccessKeyId(''); setOssAccessKeySecret(''); onOpenChange(false); toast.success('设置已保存。');
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function testStorage() {
    setTestingStorage(true); setStorageStatus(null); setError('');
    try {
      if (storageProvider === 'cos') {
        const result = await api<{ ok: boolean; bucket: string; region: string }>('/api/cos/test', {
          method: 'POST',
          body: {
            cos: {
              ...(cosSecretId.trim() ? { secretId: cosSecretId.trim() } : {}),
              ...(cosSecretKey.trim() ? { secretKey: cosSecretKey.trim() } : {}),
              bucket: cosBucket.trim(),
              region: cosRegion.trim() || 'ap-beijing',
              endpoint: cosEndpoint.trim(),
            },
          },
        });
        setStorageStatus({ ok: true, message: `腾讯云 COS 连接成功：${result.bucket}（${result.region}）` });
      } else if (storageProvider === 'oss') {
        const result = await api<{ ok: boolean; bucket: string; region: string }>('/api/oss/test', {
          method: 'POST',
          body: {
            oss: {
              ...(ossAccessKeyId.trim() ? { accessKeyId: ossAccessKeyId.trim() } : {}),
              ...(ossAccessKeySecret.trim() ? { accessKeySecret: ossAccessKeySecret.trim() } : {}),
              bucket: ossBucket.trim(),
              region: ossRegion.trim() || 'cn-hangzhou',
              endpoint: ossEndpoint.trim(),
            },
          },
        });
        setStorageStatus({ ok: true, message: `阿里云 OSS 连接成功：${result.bucket}（${result.region}）` });
      } else {
        const result = await api<{ ok: boolean; bucket: string; region: string }>('/api/tos/test', {
          method: 'POST',
          body: {
            tos: {
              authMode: tosAuthMode,
              ...(tosAuthMode === 'aksk' && tosAccessKey.trim() ? { accessKeyId: tosAccessKey.trim() } : {}),
              ...(tosAuthMode === 'aksk' && tosSecretKey.trim() ? { secretAccessKey: tosSecretKey.trim() } : {}),
              bucket: tosBucket.trim(),
              region: tosRegion.trim() || 'cn-beijing',
              endpoint: tosEndpoint.trim(),
            },
          },
        });
        setStorageStatus({ ok: true, message: `火山引擎 TOS 连接成功：${result.bucket}（${result.region}）` });
      }
    } catch (error) {
      setStorageStatus({ ok: false, message: errorMessage(error) });
    } finally { setTestingStorage(false); }
  }
  async function clearKey() {
    setBusy(true);
    try { onSave(await api<Config>('/api/settings', { method: 'PUT', body: { clearKey: true } })); onOpenChange(false); toast.success('已移除本地设置中的密钥。'); }
    catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function clearActiveStorage() {
    setBusy(true);
    try {
      const body = storageProvider === 'cos' ? { clearCos: true } : storageProvider === 'oss' ? { clearOss: true } : { clearTos: true };
      onSave(await api<Config>('/api/settings', { method: 'PUT', body }));
      if (storageProvider === 'cos') { setCosSecretId(''); setCosSecretKey(''); }
      else if (storageProvider === 'oss') { setOssAccessKeyId(''); setOssAccessKeySecret(''); }
      else { setTosAccessKey(''); setTosSecretKey(''); }
      setStorageStatus(null);
      toast.success(storageProvider === 'cos' ? '已移除本地保存的腾讯云 COS 配置。' : storageProvider === 'oss' ? '已移除本地保存的阿里云 OSS 配置。' : '已移除本地保存的火山引擎 TOS 配置。');
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  const activeConfigured = storageProvider === 'cos' ? Boolean(config.cos?.configured) : storageProvider === 'oss' ? Boolean(config.oss?.configured) : Boolean(config.tos?.configured);
  const activeSavedInSettings = storageProvider === 'cos' ? config.cos?.source === 'settings' : storageProvider === 'oss' ? config.oss?.source === 'settings' : config.tos?.source === 'settings';
  const storageDocHref = storageProvider === 'cos'
    ? 'https://cloud.tencent.com/document/product/436/7751'
    : storageProvider === 'oss'
      ? 'https://help.aliyun.com/zh/oss/user-guide/what-is-oss'
      : 'https://docs.volcengine.com/docs/torch-object-storage/overview-1?lang=zh';
  const storageDocLabel = storageProvider === 'cos' ? 'COS 文档' : storageProvider === 'oss' ? 'OSS 文档' : 'TOS 文档';
  const storageShortName = storageProvider === 'cos' ? 'COS' : storageProvider === 'oss' ? 'OSS' : 'TOS';
  return <Dialog open={open} onOpenChange={value => { if (!busy && !testingStorage) onOpenChange(value); }}><DialogContent id="settings-dialog" className="max-h-[90dvh] max-w-[520px] overflow-y-auto rounded-xl border-border bg-card p-6 sm:p-7">
    <DialogHeader className="text-left"><span className="mb-3 flex size-10 items-center justify-center rounded-xl border border-primary/20 bg-primary/10"><KeyRound className="size-5 text-primary" /></span><DialogTitle className="text-xl font-medium">连接你的创作引擎</DialogTitle><DialogDescription className="pt-1 text-xs leading-6">配置火山方舟 API Key 即可生成图片、视频、音频与 3D 资产；配置对象存储（火山引擎 TOS、腾讯云 COS 或阿里云 OSS）后可上传参考视频、翻配视频、大体积音频与 Hitem3D 多视角图片链接。</DialogDescription></DialogHeader>
    <form onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-5">
      <div className="space-y-2.5"><div className="flex items-center justify-between"><Label htmlFor="api-key" className="text-xs font-medium">ARK API Key</Label><Button asChild variant="link" className="h-auto p-0 text-[10px] text-muted-foreground"><a href="https://ark.volcengine.com/region:cn-beijing/apiKey" target="_blank" rel="noreferrer">获取密钥<ExternalLink className="!size-3" /></a></Button></div><Input id="api-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={config.hasApiKey ? '已配置 · 留空保持原密钥' : '输入 API Key'} className="h-10 bg-background/50 text-xs" /><p className="text-[10px] leading-5 text-muted-foreground">{config.keySource === 'environment' ? '已从环境变量读取密钥，填写新值后优先使用本地设置。' : '密钥仅保存在本机服务端，不写入浏览器存储。'}</p></div>
      <div className="space-y-2.5"><Label htmlFor="default-model" className="text-xs font-medium">默认模型</Label><StudioSelect id="default-model" label="默认模型" value={selection} onChange={setSelection} options={[...ALL_MODELS.map(m => ({ value: m.id, label: m.name + (m.tag === 'LEGACY' ? ' · 即将下线' : '') })), { value: 'custom', label: '自定义接入点…' }]} className="h-10 bg-background/50" /><p className="text-[10px] leading-5 text-muted-foreground">每次生成时，都可以在输入框上方切换模型。</p></div>
      {selection === 'custom' ? <><div className="space-y-2.5"><Label htmlFor="model-id" className="text-xs">接入点 ID</Label><Input id="model-id" value={endpoint} onChange={e => setEndpoint(e.target.value)} placeholder="ep-…" spellCheck={false} autoComplete="off" className="h-10 bg-background/50 font-mono text-xs" /></div><div className="space-y-2.5"><Label htmlFor="model-profile" className="text-xs">接入点实际使用的模型</Label><StudioSelect id="model-profile" label="接入点实际使用的模型" value={profile} onChange={setProfile} options={ALL_MODELS.map(m => ({ value: m.id, label: m.name }))} className="h-10 bg-background/50" /><p className="text-[10px] leading-5 text-muted-foreground">用于匹配图片或视频接口，以及对应的参数限制。</p></div></> : null}

      <Separator />

      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CloudUpload className="size-4 text-primary" />
            <span className="text-xs font-medium">对象存储（参考视频上传）</span>
            <Badge variant={activeConfigured ? 'secondary' : 'outline'} className="rounded px-1.5 py-0.5 text-[9px] font-normal">
              {activeConfigured ? '已配置' : '未配置'}
            </Badge>
          </div>
          <Button asChild variant="link" className="h-auto p-0 text-[10px] text-muted-foreground">
            <a href={storageDocHref} target="_blank" rel="noreferrer">
              {storageDocLabel}<ExternalLink className="!size-3" />
            </a>
          </Button>
        </div>
        <p className="text-[10px] leading-5 text-muted-foreground">上传参考视频时会先推送至所选对象存储并生成访问链接供方舟读取（密钥仅保存在本机服务端）。</p>
        <div className="space-y-1.5">
          <Label htmlFor="storage-provider" className="text-[11px] font-medium">对象存储服务商</Label>
          <StudioSelect id="storage-provider" label="对象存储服务商" value={storageProvider} onChange={value => { setStorageProvider(value as StorageProvider); setStorageStatus(null); }} options={[{ value: 'tos', label: `火山引擎 TOS${config.tos?.configured ? ' · 已配置' : ''}` }, { value: 'cos', label: `腾讯云 COS${config.cos?.configured ? ' · 已配置' : ''}` }, { value: 'oss', label: `阿里云 OSS${config.oss?.configured ? ' · 已配置' : ''}` }]} className="h-9 bg-background/50 text-xs" />
        </div>

        {storageProvider === 'tos' ? <>
          <div className="space-y-1.5">
            <Label htmlFor="tos-auth-mode" className="text-[11px] font-medium">TOS 鉴权方式</Label>
            <StudioSelect id="tos-auth-mode" label="TOS 鉴权方式" value={tosAuthMode} onChange={value => { setTosAuthMode(value as 've' | 'aksk'); setStorageStatus(null); }} options={[{ value: 've', label: '火山引擎 CLI 统一登录（ve login，免填 AK/SK）' }, { value: 'aksk', label: '手动填写 Access Key / Secret Key' }]} className="h-9 bg-background/50 text-xs" />
            {tosAuthMode === 've' ? <p className="text-[10px] leading-5 text-muted-foreground">复用本机 `ve login` 会话通过 `ve-tos-cli` 上传并生成临时预签名链接，无需在本项目保存 AK / SK。</p> : null}
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {tosAuthMode === 'aksk' ? <>
              <div className="space-y-1.5"><Label htmlFor="tos-ak" className="text-[11px] font-medium">Access Key (AK)</Label><Input id="tos-ak" type="password" autoComplete="off" spellCheck={false} value={tosAccessKey} onChange={e => setTosAccessKey(e.target.value)} placeholder={config.tos?.hasAccessKey ? '已配置 · 留空保持原值' : '输入 AK'} className="h-9 bg-background/50 font-mono text-xs" /></div>
              <div className="space-y-1.5"><Label htmlFor="tos-sk" className="text-[11px] font-medium">Secret Key (SK)</Label><Input id="tos-sk" type="password" autoComplete="off" spellCheck={false} value={tosSecretKey} onChange={e => setTosSecretKey(e.target.value)} placeholder={config.tos?.hasSecretKey ? '已配置 · 留空保持原值' : '输入 SK'} className="h-9 bg-background/50 font-mono text-xs" /></div>
            </> : null}
            <div className="space-y-1.5"><Label htmlFor="tos-bucket" className="text-[11px] font-medium">Bucket（存储桶）</Label><Input id="tos-bucket" autoComplete="off" spellCheck={false} value={tosBucket} onChange={e => setTosBucket(e.target.value)} placeholder="my-seedance-bucket" className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="tos-region" className="text-[11px] font-medium">Region（地域）</Label><StudioSelect id="tos-region" label="TOS 地域" value={TOS_REGIONS.some(r => r.id === tosRegion) ? tosRegion : 'cn-beijing'} onChange={handleTosRegionChange} options={TOS_REGIONS.map(r => ({ value: r.id, label: r.label }))} className="h-9 bg-background/50 text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="tos-endpoint" className="text-[11px] font-medium">Endpoint（接入域名）</Label><Input id="tos-endpoint" autoComplete="off" spellCheck={false} value={tosEndpoint} onChange={e => setTosEndpoint(e.target.value)} placeholder="tos-cn-beijing.volces.com" className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="tos-prefix" className="text-[11px] font-medium">对象目录前缀</Label><Input id="tos-prefix" autoComplete="off" spellCheck={false} value={tosPrefix} onChange={e => setTosPrefix(e.target.value)} placeholder="seedance-refs" className="h-9 bg-background/50 font-mono text-xs" /></div>
          </div>
          <div className="space-y-1.5"><Label htmlFor="tos-public-url" className="text-[11px] font-medium">自定义访问域名（可选）</Label><Input id="tos-public-url" autoComplete="off" spellCheck={false} value={tosPublicBaseUrl} onChange={e => setTosPublicBaseUrl(e.target.value)} placeholder="留空自动生成 24 小时有效的 TOS 预签名 HTTPS 链接（支持私有桶）" className="h-9 bg-background/50 font-mono text-xs" /></div>
        </> : storageProvider === 'cos' ? <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label htmlFor="cos-secret-id" className="text-[11px] font-medium">SecretId</Label><Input id="cos-secret-id" type="password" autoComplete="off" spellCheck={false} value={cosSecretId} onChange={e => setCosSecretId(e.target.value)} placeholder={config.cos?.hasSecretId ? '已配置 · 留空保持原值' : '输入腾讯云 SecretId'} className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="cos-secret-key" className="text-[11px] font-medium">SecretKey</Label><Input id="cos-secret-key" type="password" autoComplete="off" spellCheck={false} value={cosSecretKey} onChange={e => setCosSecretKey(e.target.value)} placeholder={config.cos?.hasSecretKey ? '已配置 · 留空保持原值' : '输入腾讯云 SecretKey'} className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="cos-bucket" className="text-[11px] font-medium">Bucket（含 -APPID）</Label><Input id="cos-bucket" autoComplete="off" spellCheck={false} value={cosBucket} onChange={e => setCosBucket(e.target.value)} placeholder="mybucket-1250000000" className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="cos-region" className="text-[11px] font-medium">Region（地域）</Label><StudioSelect id="cos-region" label="COS 地域" value={COS_REGIONS.some(r => r.id === cosRegion) ? cosRegion : 'ap-beijing'} onChange={handleCosRegionChange} options={COS_REGIONS.map(r => ({ value: r.id, label: r.label }))} className="h-9 bg-background/50 text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="cos-endpoint" className="text-[11px] font-medium">Endpoint（接入域名）</Label><Input id="cos-endpoint" autoComplete="off" spellCheck={false} value={cosEndpoint} onChange={e => setCosEndpoint(e.target.value)} placeholder="cos.ap-beijing.myqcloud.com" className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="cos-prefix" className="text-[11px] font-medium">对象目录前缀</Label><Input id="cos-prefix" autoComplete="off" spellCheck={false} value={cosPrefix} onChange={e => setCosPrefix(e.target.value)} placeholder="seedance-refs" className="h-9 bg-background/50 font-mono text-xs" /></div>
          </div>
          <div className="space-y-1.5"><Label htmlFor="cos-public-url" className="text-[11px] font-medium">自定义访问域名（可选）</Label><Input id="cos-public-url" autoComplete="off" spellCheck={false} value={cosPublicBaseUrl} onChange={e => setCosPublicBaseUrl(e.target.value)} placeholder="留空自动生成 24 小时有效的 COS 预签名 HTTPS 链接（支持私有桶）" className="h-9 bg-background/50 font-mono text-xs" /></div>
        </> : <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label htmlFor="oss-ak-id" className="text-[11px] font-medium">AccessKey ID</Label><Input id="oss-ak-id" type="password" autoComplete="off" spellCheck={false} value={ossAccessKeyId} onChange={e => setOssAccessKeyId(e.target.value)} placeholder={config.oss?.hasAccessKeyId ? '已配置 · 留空保持原值' : '输入阿里云 AccessKey ID'} className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="oss-ak-secret" className="text-[11px] font-medium">AccessKey Secret</Label><Input id="oss-ak-secret" type="password" autoComplete="off" spellCheck={false} value={ossAccessKeySecret} onChange={e => setOssAccessKeySecret(e.target.value)} placeholder={config.oss?.hasAccessKeySecret ? '已配置 · 留空保持原值' : '输入阿里云 AccessKey Secret'} className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="oss-bucket" className="text-[11px] font-medium">Bucket（存储桶）</Label><Input id="oss-bucket" autoComplete="off" spellCheck={false} value={ossBucket} onChange={e => setOssBucket(e.target.value)} placeholder="my-oss-bucket" className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="oss-region" className="text-[11px] font-medium">Region（地域）</Label><StudioSelect id="oss-region" label="OSS 地域" value={OSS_REGIONS.some(r => r.id === ossRegion) ? ossRegion : 'cn-hangzhou'} onChange={handleOssRegionChange} options={OSS_REGIONS.map(r => ({ value: r.id, label: r.label }))} className="h-9 bg-background/50 text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="oss-endpoint" className="text-[11px] font-medium">Endpoint（接入域名）</Label><Input id="oss-endpoint" autoComplete="off" spellCheck={false} value={ossEndpoint} onChange={e => setOssEndpoint(e.target.value)} placeholder="oss-cn-hangzhou.aliyuncs.com" className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="oss-prefix" className="text-[11px] font-medium">对象目录前缀</Label><Input id="oss-prefix" autoComplete="off" spellCheck={false} value={ossPrefix} onChange={e => setOssPrefix(e.target.value)} placeholder="seedance-refs" className="h-9 bg-background/50 font-mono text-xs" /></div>
          </div>
          <div className="space-y-1.5"><Label htmlFor="oss-public-url" className="text-[11px] font-medium">自定义访问域名（可选）</Label><Input id="oss-public-url" autoComplete="off" spellCheck={false} value={ossPublicBaseUrl} onChange={e => setOssPublicBaseUrl(e.target.value)} placeholder="留空自动生成 24 小时有效的 OSS 预签名 HTTPS 链接（支持私有桶）" className="h-9 bg-background/50 font-mono text-xs" /></div>
        </>}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="outline" size="sm" id="test-storage" className="h-8 gap-1.5 text-[11px]" disabled={busy || testingStorage} onClick={() => void testStorage()}>{testingStorage ? <LoaderCircle className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}测试 {storageShortName} 连接</Button>
          {activeSavedInSettings ? <Button id="clear-storage" type="button" variant="ghost" className="h-8 px-0 text-[10px] text-destructive hover:bg-transparent hover:text-destructive" disabled={busy || testingStorage} onClick={() => void clearActiveStorage()}>移除已保存 {storageShortName} 配置</Button> : null}
        </div>
        {storageStatus ? <p role="status" className={`text-[11px] leading-5 ${storageStatus.ok ? 'text-primary' : 'text-destructive'}`}>{storageStatus.message}</p> : null}
      </div>

      <div className="flex flex-wrap gap-2">{['北京区域', 'Seedance / Seedream / Seed Audio / 3D', 'TOS / COS / OSS 媒体上传', '本地保存'].map(text => <Badge key={text} variant="secondary" className="rounded px-2 py-1 text-[9px] font-normal text-muted-foreground">{text}</Badge>)}</div>
      {error ? <p role="alert" className="text-xs leading-5 text-destructive">{error}</p> : null}
      <DialogFooter className="flex-row items-center justify-end gap-3 pt-2">{config.keySource === 'settings' ? <Button id="clear-key" type="button" variant="ghost" className="mr-auto h-8 px-0 text-[10px] text-destructive hover:bg-transparent hover:text-destructive" disabled={busy || testingStorage} onClick={clearKey}>移除已保存密钥</Button> : null}<Button id="save-settings" type="submit" className="gap-3 text-xs" disabled={busy || testingStorage}>{busy ? <LoaderCircle className="animate-spin" /> : <Check />}保存设置</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>;
}
