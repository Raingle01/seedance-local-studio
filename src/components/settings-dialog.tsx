import { useEffect, useState } from 'react';
import { Check, CloudUpload, ExternalLink, KeyRound, LoaderCircle, PlugZap } from 'lucide-react';
import { toast } from 'sonner';
import { ALL_MODELS, DEFAULT_MODEL, TOS_REGIONS } from '../../public/models.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { StudioSelect } from '@/components/studio-select';
import { api, errorMessage } from '@/lib/studio';
import type { Config } from '@/types';

const DEFAULT_ENDPOINTS = new Set(TOS_REGIONS.map(item => item.endpoint));

export function SettingsDialog({ open, onOpenChange, config, onSave }: { open: boolean; onOpenChange: (open: boolean) => void; config: Config; onSave: (config: Config) => void }) {
  const [apiKey, setApiKey] = useState('');
  const [selection, setSelection] = useState(config.model);
  const [endpoint, setEndpoint] = useState('');
  const [profile, setProfile] = useState(config.modelProfile || DEFAULT_MODEL);
  const [tosAuthMode, setTosAuthMode] = useState<'ve' | 'aksk'>(config.tos?.authMode || 've');
  const [tosAccessKey, setTosAccessKey] = useState('');
  const [tosSecretKey, setTosSecretKey] = useState('');
  const [tosBucket, setTosBucket] = useState('');
  const [tosRegion, setTosRegion] = useState('cn-beijing');
  const [tosEndpoint, setTosEndpoint] = useState('tos-cn-beijing.volces.com');
  const [tosPrefix, setTosPrefix] = useState('seedance-refs');
  const [tosPublicBaseUrl, setTosPublicBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [testingTos, setTestingTos] = useState(false);
  const [tosStatus, setTosStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setSelection(config.model.startsWith('ep-') ? 'custom' : config.model);
      setEndpoint(config.model.startsWith('ep-') ? config.model : '');
      setProfile(config.modelProfile || DEFAULT_MODEL);
      setTosAuthMode(config.tos?.authMode || (config.tos?.hasAccessKey ? 'aksk' : 've'));
      setTosBucket(config.tos?.bucket || '');
      setTosRegion(config.tos?.region || 'cn-beijing');
      setTosEndpoint(config.tos?.endpoint || 'tos-cn-beijing.volces.com');
      setTosPrefix(config.tos?.prefix || 'seedance-refs');
      setTosPublicBaseUrl(config.tos?.publicBaseUrl || '');
      setTosStatus(null);
      setError('');
    }
    setApiKey('');
    setTosAccessKey('');
    setTosSecretKey('');
  }, [open, config]);
  function handleRegionChange(nextRegion: string) {
    setTosRegion(nextRegion);
    const matched = TOS_REGIONS.find(item => item.id === nextRegion);
    if (matched && (!tosEndpoint.trim() || DEFAULT_ENDPOINTS.has(tosEndpoint.trim()))) {
      setTosEndpoint(matched.endpoint);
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
  async function save() {
    const tosPayload = buildTosPayload();
    if (!apiKey.trim() && !config.hasApiKey && !tosPayload?.bucket) { setError('请先输入 ARK API Key。'); return; }
    if (selection === 'custom' && !endpoint.trim().startsWith('ep-')) { setError('请填写以 ep- 开头的接入点 ID。'); return; }
    setBusy(true); setError('');
    try {
      const updated = await api<Config>('/api/settings', {
        method: 'PUT',
        body: {
          model: selection === 'custom' ? endpoint.trim() : selection,
          modelProfile: profile,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(tosPayload ? { tos: tosPayload } : {}),
        },
      });
      onSave(updated); setApiKey(''); setTosAccessKey(''); setTosSecretKey(''); onOpenChange(false); toast.success('设置已保存。');
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function testTos() {
    setTestingTos(true); setTosStatus(null); setError('');
    try {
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
      setTosStatus({ ok: true, message: `连接成功：${result.bucket}（${result.region}）` });
    } catch (error) {
      setTosStatus({ ok: false, message: errorMessage(error) });
    } finally { setTestingTos(false); }
  }
  async function clearKey() {
    setBusy(true);
    try { onSave(await api<Config>('/api/settings', { method: 'PUT', body: { clearKey: true } })); onOpenChange(false); toast.success('已移除本地设置中的密钥。'); }
    catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  async function clearTos() {
    setBusy(true);
    try {
      onSave(await api<Config>('/api/settings', { method: 'PUT', body: { clearTos: true } }));
      setTosAccessKey(''); setTosSecretKey(''); setTosStatus(null);
      toast.success('已移除本地保存的 TOS 配置。');
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={value => { if (!busy && !testingTos) onOpenChange(value); }}><DialogContent id="settings-dialog" className="max-h-[90dvh] max-w-[520px] overflow-y-auto rounded-xl border-border bg-card p-6 sm:p-7">
    <DialogHeader className="text-left"><span className="mb-3 flex size-10 items-center justify-center rounded-xl border border-primary/20 bg-primary/10"><KeyRound className="size-5 text-primary" /></span><DialogTitle className="text-xl font-medium">连接你的创作引擎</DialogTitle><DialogDescription className="pt-1 text-xs leading-6">配置火山方舟 API Key 即可生成图片与视频；配置火山引擎 TOS 后可上传参考视频。</DialogDescription></DialogHeader>
    <form onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-5">
      <div className="space-y-2.5"><div className="flex items-center justify-between"><Label htmlFor="api-key" className="text-xs font-medium">ARK API Key</Label><Button asChild variant="link" className="h-auto p-0 text-[10px] text-muted-foreground"><a href="https://ark.volcengine.com/region:cn-beijing/apiKey" target="_blank" rel="noreferrer">获取密钥<ExternalLink className="!size-3" /></a></Button></div><Input id="api-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={config.hasApiKey ? '已配置 · 留空保持原密钥' : '输入 API Key'} className="h-10 bg-background/50 text-xs" /><p className="text-[10px] leading-5 text-muted-foreground">{config.keySource === 'environment' ? '已从环境变量读取密钥，填写新值后优先使用本地设置。' : '密钥仅保存在本机服务端，不写入浏览器存储。'}</p></div>
      <div className="space-y-2.5"><Label htmlFor="default-model" className="text-xs font-medium">默认模型</Label><StudioSelect id="default-model" label="默认模型" value={selection} onChange={setSelection} options={[...ALL_MODELS.map(m => ({ value: m.id, label: m.name + (m.tag === 'LEGACY' ? ' · 即将下线' : '') })), { value: 'custom', label: '自定义接入点…' }]} className="h-10 bg-background/50" /><p className="text-[10px] leading-5 text-muted-foreground">每次生成时，都可以在输入框上方切换模型。</p></div>
      {selection === 'custom' ? <><div className="space-y-2.5"><Label htmlFor="model-id" className="text-xs">接入点 ID</Label><Input id="model-id" value={endpoint} onChange={e => setEndpoint(e.target.value)} placeholder="ep-…" spellCheck={false} autoComplete="off" className="h-10 bg-background/50 font-mono text-xs" /></div><div className="space-y-2.5"><Label htmlFor="model-profile" className="text-xs">接入点实际使用的模型</Label><StudioSelect id="model-profile" label="接入点实际使用的模型" value={profile} onChange={setProfile} options={ALL_MODELS.map(m => ({ value: m.id, label: m.name }))} className="h-10 bg-background/50" /><p className="text-[10px] leading-5 text-muted-foreground">用于匹配图片或视频接口，以及对应的参数限制。</p></div></> : null}

      <Separator />

      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CloudUpload className="size-4 text-primary" />
            <span className="text-xs font-medium">火山引擎 TOS 对象存储（参考视频）</span>
            <Badge variant={config.tos?.configured ? 'secondary' : 'outline'} className="rounded px-1.5 py-0.5 text-[9px] font-normal">
              {config.tos?.configured ? '已配置' : '未配置'}
            </Badge>
          </div>
          <Button asChild variant="link" className="h-auto p-0 text-[10px] text-muted-foreground"><a href="https://docs.volcengine.com/docs/torch-object-storage/overview-1?lang=zh" target="_blank" rel="noreferrer">TOS 文档<ExternalLink className="!size-3" /></a></Button>
        </div>
        <p className="text-[10px] leading-5 text-muted-foreground">上传参考视频时会先推送至你的 TOS 存储桶并生成访问链接供方舟读取。</p>
        <div className="space-y-1.5">
          <Label htmlFor="tos-auth-mode" className="text-[11px] font-medium">鉴权方式</Label>
          <StudioSelect id="tos-auth-mode" label="TOS 鉴权方式" value={tosAuthMode} onChange={value => { setTosAuthMode(value as 've' | 'aksk'); setTosStatus(null); }} options={[{ value: 've', label: '火山引擎 CLI 统一登录（ve login，免填 AK/SK）' }, { value: 'aksk', label: '手动填写 Access Key / Secret Key' }]} className="h-9 bg-background/50 text-xs" />
          {tosAuthMode === 've' ? <p className="text-[10px] leading-5 text-muted-foreground">复用本机 `ve login` 会话通过 `ve-tos-cli` 上传并生成临时预签名链接，无需在本项目保存 AK / SK。</p> : null}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {tosAuthMode === 'aksk' ? <>
            <div className="space-y-1.5"><Label htmlFor="tos-ak" className="text-[11px] font-medium">Access Key (AK)</Label><Input id="tos-ak" type="password" autoComplete="off" spellCheck={false} value={tosAccessKey} onChange={e => setTosAccessKey(e.target.value)} placeholder={config.tos?.hasAccessKey ? '已配置 · 留空保持原值' : '输入 AK'} className="h-9 bg-background/50 font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label htmlFor="tos-sk" className="text-[11px] font-medium">Secret Key (SK)</Label><Input id="tos-sk" type="password" autoComplete="off" spellCheck={false} value={tosSecretKey} onChange={e => setTosSecretKey(e.target.value)} placeholder={config.tos?.hasSecretKey ? '已配置 · 留空保持原值' : '输入 SK'} className="h-9 bg-background/50 font-mono text-xs" /></div>
          </> : null}
          <div className="space-y-1.5"><Label htmlFor="tos-bucket" className="text-[11px] font-medium">Bucket（存储桶）</Label><Input id="tos-bucket" autoComplete="off" spellCheck={false} value={tosBucket} onChange={e => setTosBucket(e.target.value)} placeholder="my-seedance-bucket" className="h-9 bg-background/50 font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label htmlFor="tos-region" className="text-[11px] font-medium">Region（地域）</Label><StudioSelect id="tos-region" label="TOS 地域" value={TOS_REGIONS.some(r => r.id === tosRegion) ? tosRegion : 'cn-beijing'} onChange={handleRegionChange} options={TOS_REGIONS.map(r => ({ value: r.id, label: r.label }))} className="h-9 bg-background/50 text-xs" /></div>
          <div className="space-y-1.5"><Label htmlFor="tos-endpoint" className="text-[11px] font-medium">Endpoint（接入域名）</Label><Input id="tos-endpoint" autoComplete="off" spellCheck={false} value={tosEndpoint} onChange={e => setTosEndpoint(e.target.value)} placeholder="tos-cn-beijing.volces.com" className="h-9 bg-background/50 font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label htmlFor="tos-prefix" className="text-[11px] font-medium">对象目录前缀</Label><Input id="tos-prefix" autoComplete="off" spellCheck={false} value={tosPrefix} onChange={e => setTosPrefix(e.target.value)} placeholder="seedance-refs" className="h-9 bg-background/50 font-mono text-xs" /></div>
        </div>
        <div className="space-y-1.5"><Label htmlFor="tos-public-url" className="text-[11px] font-medium">自定义访问域名（可选）</Label><Input id="tos-public-url" autoComplete="off" spellCheck={false} value={tosPublicBaseUrl} onChange={e => setTosPublicBaseUrl(e.target.value)} placeholder="留空自动生成 24 小时有效的 TOS 预签名 HTTPS 链接（支持私有桶）" className="h-9 bg-background/50 font-mono text-xs" /></div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="outline" size="sm" id="test-tos" className="h-8 gap-1.5 text-[11px]" disabled={busy || testingTos} onClick={() => void testTos()}>{testingTos ? <LoaderCircle className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}测试 TOS 连接</Button>
          {config.tos?.source === 'settings' ? <Button id="clear-tos" type="button" variant="ghost" className="h-8 px-0 text-[10px] text-destructive hover:bg-transparent hover:text-destructive" disabled={busy || testingTos} onClick={() => void clearTos()}>移除已保存 TOS 配置</Button> : null}
        </div>
        {tosStatus ? <p role="status" className={`text-[11px] leading-5 ${tosStatus.ok ? 'text-primary' : 'text-destructive'}`}>{tosStatus.message}</p> : null}
      </div>

      <div className="flex flex-wrap gap-2">{['北京区域', 'Seedance / Seedream', 'TOS 参考视频', '本地保存'].map(text => <Badge key={text} variant="secondary" className="rounded px-2 py-1 text-[9px] font-normal text-muted-foreground">{text}</Badge>)}</div>
      {error ? <p role="alert" className="text-xs leading-5 text-destructive">{error}</p> : null}
      <DialogFooter className="flex-row items-center justify-end gap-3 pt-2">{config.keySource === 'settings' ? <Button id="clear-key" type="button" variant="ghost" className="mr-auto h-8 px-0 text-[10px] text-destructive hover:bg-transparent hover:text-destructive" disabled={busy || testingTos} onClick={clearKey}>移除已保存密钥</Button> : null}<Button id="save-settings" type="submit" className="gap-3 text-xs" disabled={busy || testingTos}>{busy ? <LoaderCircle className="animate-spin" /> : <Check />}保存设置</Button></DialogFooter>
    </form>
  </DialogContent></Dialog>;
}
