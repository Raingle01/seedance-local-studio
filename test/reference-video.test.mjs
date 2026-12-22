import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, listen, png, request, waitForState } from './helpers.mjs';
import { DEFAULT_IMAGE_MODEL, getModel } from '../public/models.js';
import { validateGeneration } from '../server/app.mjs';
import { resolveTosAccessUrl, signTosPresignedGetUrl, signTosRequestHeaders } from '../server/tos.mjs';
import { resolveCosAccessUrl, signCosAuthorization, signCosPresignedGetUrl } from '../server/cos.mjs';
import { resolveOssAccessUrl, signOssPresignedGetUrl, signOssRequestHeaders } from '../server/oss.mjs';

// 构造合法的 MP4 (ISO BMFF ftyp box) 测试字节。
function mp4(extraBytes = 1024) {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  return Buffer.concat([ftyp, Buffer.alloc(extraBytes, 0x42)]);
}

// 本地模拟火山引擎 TOS 服务：记录 HEAD/PUT 请求并支持通过返回的访问链接 GET 下载。
async function mockTosServer({ failStatus = 0 } = {}) {
  const objects = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, `http://${req.headers.host}`);
    const pathname = parsed.pathname;
    if (req.method === 'HEAD') {
      requests.push({ method: 'HEAD', pathname, headers: { ...req.headers } });
      if (failStatus) { res.writeHead(failStatus); res.end(); return; }
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      requests.push({ method: 'PUT', pathname, headers: { ...req.headers }, size: body.length, body });
      if (failStatus) {
        res.writeHead(failStatus, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>AccessDenied</Code><Message>mock denied</Message></Error>');
        return;
      }
      objects.set(pathname, { body, contentType: req.headers['content-type'] || 'application/octet-stream' });
      res.writeHead(200, { ETag: `"${createHash('md5').update(body).digest('hex')}"` });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const item = objects.get(pathname);
      if (!item) { res.writeHead(404); res.end('NotFound'); return; }
      res.writeHead(200, { 'Content-Type': item.contentType, 'Content-Length': item.body.length });
      res.end(item.body);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  const baseUrl = await listen(server);
  return {
    baseUrl,
    objects,
    requests,
    close: () => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }),
  };
}

test('TOS V4 请求头签名与预签名 GET 链接符合 TOS4-HMAC-SHA256 规范', () => {
  const fixedDate = new Date('2026-11-28T12:00:00.000Z');
  const signed = signTosRequestHeaders({
    method: 'PUT',
    endpoint: 'tos-cn-beijing.volces.com',
    region: 'cn-beijing',
    bucket: 'demo-bucket',
    key: 'seedance-refs/20261128/clip 1.mp4',
    accessKeyId: 'AKLT_TEST_KEY',
    secretAccessKey: 'SECRET_TEST_KEY',
    contentType: 'video/mp4',
    payloadSha256: 'abc123',
    date: fixedDate,
  });
  assert.equal(signed.url, 'https://demo-bucket.tos-cn-beijing.volces.com/seedance-refs/20261128/clip%201.mp4');
  assert.equal(signed.headers['X-Tos-Date'], '20261128T120000Z');
  assert.equal(signed.headers['X-Tos-Content-Sha256'], 'abc123');
  assert.match(signed.headers.Authorization, /^TOS4-HMAC-SHA256 Credential=AKLT_TEST_KEY\/20261128\/cn-beijing\/tos\/request, SignedHeaders=content-type;host;x-tos-content-sha256;x-tos-date, Signature=[0-9a-f]{64}$/);

  // 独立重算签名，确保未错误附加 AWS4 前缀且签名算法无偏差。
  const kDate = createHmac('sha256', 'SECRET_TEST_KEY').update('20261128').digest();
  const kRegion = createHmac('sha256', kDate).update('cn-beijing').digest();
  const kService = createHmac('sha256', kRegion).update('tos').digest();
  const kSigning = createHmac('sha256', kService).update('request').digest();
  const expectedSig = createHmac('sha256', kSigning).update(signed.stringToSign).digest('hex');
  assert.equal(signed.signature, expectedSig);

  const presigned = signTosPresignedGetUrl({
    endpoint: 'tos-cn-beijing.volces.com',
    region: 'cn-beijing',
    bucket: 'demo-bucket',
    key: 'seedance-refs/test.mp4',
    accessKeyId: 'AKLT_TEST_KEY',
    secretAccessKey: 'SECRET_TEST_KEY',
    expires: 3600,
    date: fixedDate,
  });
  const parsed = new URL(presigned);
  assert.equal(parsed.origin, 'https://demo-bucket.tos-cn-beijing.volces.com');
  assert.equal(parsed.searchParams.get('X-Tos-Algorithm'), 'TOS4-HMAC-SHA256');
  assert.equal(parsed.searchParams.get('X-Tos-Credential'), 'AKLT_TEST_KEY/20261128/cn-beijing/tos/request');
  assert.equal(parsed.searchParams.get('X-Tos-Date'), '20261128T120000Z');
  assert.equal(parsed.searchParams.get('X-Tos-Expires'), '3600');
  assert.equal(parsed.searchParams.get('X-Tos-SignedHeaders'), 'host');
  assert.match(parsed.searchParams.get('X-Tos-Signature'), /^[0-9a-f]{64}$/);

  const customUrl = resolveTosAccessUrl({
    endpoint: 'tos-cn-beijing.volces.com',
    region: 'cn-beijing',
    bucket: 'demo-bucket',
    accessKeyId: 'AKLT_TEST_KEY',
    secretAccessKey: 'SECRET_TEST_KEY',
    publicBaseUrl: 'https://cdn.example.com/media',
  }, 'seedance-refs/test.mp4', fixedDate);
  assert.equal(customUrl, 'https://cdn.example.com/media/seedance-refs/test.mp4');
});

test('参考视频上传至 TOS、返回访问链接并提交至方舟 video_url', async t => {
  const tos = await mockTosServer(); t.after(() => tos.close());
  const f = await fixture(); t.after(() => f.close());
  const sampleVideo = mp4(2048);

  // 未配置 TOS 时上传参考视频应返回明确提示。
  const beforeConfig = await fetch(`${f.base}/api/uploads/video`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('demo.mp4') },
    body: sampleVideo,
  });
  assert.equal(beforeConfig.status, 400);

  // 配置 TOS 并确认 AK/SK 绝不泄露到响应与 /api/state。
  const saved = await request(f.base, '/api/settings', {
    tos: {
      accessKeyId: 'AKLT_PRIVATE_DEMO',
      secretAccessKey: 'SK_PRIVATE_DEMO_SECRET',
      bucket: 'video-refs',
      region: 'cn-beijing',
      endpoint: tos.baseUrl,
      prefix: 'studio-clips',
    },
  }, 'PUT');
  assert.equal(saved.status, 200);
  assert.equal(saved.data.tos.configured, true);
  assert.equal(saved.data.tos.bucket, 'video-refs');
  assert.equal(JSON.stringify(saved.data).includes('AKLT_PRIVATE_DEMO'), false);
  assert.equal(JSON.stringify(saved.data).includes('SK_PRIVATE_DEMO_SECRET'), false);
  const stateRaw = await (await fetch(`${f.base}/api/state`)).text();
  assert.equal(stateRaw.includes('SK_PRIVATE_DEMO_SECRET'), false);

  // 测试 TOS 连接（HeadBucket）。
  const tested = await request(f.base, '/api/tos/test', {});
  assert.equal(tested.status, 200);
  assert.equal(tested.data.ok, true);
  assert.equal(tos.requests[0].method, 'HEAD');
  assert.match(tos.requests[0].headers.authorization, /^TOS4-HMAC-SHA256 /);

  // 非法格式或损坏内容应被拒绝。
  const badMime = await fetch(`${f.base}/api/uploads/video`, { method: 'POST', headers: { 'Content-Type': 'video/webm' }, body: sampleVideo });
  assert.equal(badMime.status, 415);
  const badBytes = await fetch(`${f.base}/api/uploads/video`, { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: 'not-a-valid-mp4-video' });
  assert.equal(badBytes.status, 400);

  // 正常上传参考视频：服务端流式上传至 TOS 并返回可访问链接。
  const uploadRes = await fetch(`${f.base}/api/uploads/video`, {
    method: 'POST',
    headers: {
      'Content-Type': 'video/mp4',
      'X-File-Name': encodeURIComponent('运镜参考.mp4'),
      'X-Video-Duration': '6.5',
      'X-Video-Width': '1280',
      'X-Video-Height': '720',
    },
    body: sampleVideo,
  });
  assert.equal(uploadRes.status, 201);
  const videoAsset = await uploadRes.json();
  assert.equal(videoAsset.kind, 'video');
  assert.equal(videoAsset.name, '运镜参考.mp4');
  assert.equal(videoAsset.duration, 6.5);
  assert.equal(videoAsset.width, 1280);
  assert.equal(videoAsset.height, 720);
  assert.match(videoAsset.remoteUrl, /^http:\/\/127\.0\.0\.1:\d+\/video-refs\/studio-clips\/\d{8}\/.*\.mp4\?.*X-Tos-Algorithm=TOS4-HMAC-SHA256.*X-Tos-Signature=/);

  // 校验 TOS 收到的 PUT 请求与校验和，且返回的访问链接能实际读取视频内容。
  const putReq = tos.requests.find(r => r.method === 'PUT');
  assert.ok(putReq);
  assert.equal(putReq.headers['content-type'], 'video/mp4');
  assert.equal(putReq.headers['x-tos-content-sha256'], createHash('sha256').update(sampleVideo).digest('hex'));
  assert.equal(putReq.body.equals(sampleVideo), true);
  const fetchedFromTos = await fetch(videoAsset.remoteUrl);
  assert.equal(fetchedFromTos.status, 200);
  assert.equal(Buffer.from(await fetchedFromTos.arrayBuffer()).equals(sampleVideo), true);

  // 同时上传一张参考图，混合参考图 + 参考视频发起 Seedance 2.5 Flash 任务。
  const imgAsset = await (await fetch(`${f.base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png() })).json();
  const created = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '参考视频1的运镜和图片1的角色，生成一段电影感镜头',
    assetIds: [imgAsset.id, videoAsset.id],
    parameters: { mode: 'reference', omniTaskType: 'edit', ratio: '16:9', resolution: '720p', duration: 8, generate_audio: true, watermark: false },
  });
  assert.equal(created.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  const arkPayload = f.calls[0].body;
  assert.equal(arkPayload.omni_reference_task_type, 'edit');
  assert.equal(arkPayload.ratio, 'adaptive'); // 视频编辑模式自动锁定自适应比例
  assert.equal(arkPayload.duration, -1);      // 视频编辑模式自动保持原视频时长
  assert.equal(arkPayload.omniTaskType, undefined); // 内部字段不泄露到方舟顶层参数
  assert.equal(arkPayload.content[0].type, 'text');
  assert.equal(arkPayload.content[1].type, 'image_url');
  assert.equal(arkPayload.content[1].role, 'reference_image');
  assert.equal(arkPayload.content[2].type, 'video_url');
  assert.equal(arkPayload.content[2].role, 'reference_video');
  assert.match(arkPayload.content[2].video_url.url, /X-Tos-Signature=/);

  // 图片生成模型应拒绝参考视频。
  const imageReject = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: DEFAULT_IMAGE_MODEL,
    prompt: '测试图片模型拒绝视频',
    assetIds: [videoAsset.id],
  });
  assert.equal(imageReject.status, 400);

  // 清空会话记录时，本机缓存的参考视频副本也一并清理。
  await stat(join(f.dataDir, 'uploads', videoAsset.filename));
  const cleared = await request(f.base, '/api/conversations', undefined, 'DELETE');
  assert.equal(cleared.status, 200);
  await assert.rejects(stat(join(f.dataDir, 'uploads', videoAsset.filename)), { code: 'ENOENT' });

  // 移除已保存的 TOS 配置后恢复未配置状态。
  const clearedTos = await request(f.base, '/api/settings', { clearTos: true }, 'PUT');
  assert.equal(clearedTos.status, 200);
  assert.equal(clearedTos.data.tos.configured, false);
});

test('validateGeneration 按模型精确校验参考视频数量、大小、时长与任务类型约束', () => {
  const makeVideo = (id, overrides = {}) => ({
    id,
    kind: 'video',
    size: 10 * 1024 * 1024,
    duration: 5,
    remoteUrl: `https://demo.tos-cn-beijing.volces.com/${id}.mp4`,
    ...overrides,
  });
  const flash = getModel('doubao-seedance-2-5-flash-261115'); // 2.5 Flash: 最多 5 段, 200MB, 2-30s, 总时长 30s
  const seedance20 = getModel('doubao-seedance-2-0-260128');   // 2.0: 最多 3 段, 50MB, 2-15s, 总时长 15s
  const legacy = getModel('doubao-seedance-1-0-pro-250528');    // 1.0 Pro: 不支持参考视频

  // 1.0 系列拒绝参考视频
  assert.throws(() => validateGeneration({ prompt: '测试', assetIds: ['v1'] }, [makeVideo('v1')], legacy), /不支持参考视频/);
  // 首尾帧模式拒绝参考视频
  assert.throws(() => validateGeneration({ prompt: '测试', assetIds: ['v1'], parameters: { mode: 'frames' } }, [makeVideo('v1')], flash), /首尾帧模式不支持参考视频/);
  // 2.0 超出 3 段或 50MB 或总时长 15s
  const fourVideos = ['v1', 'v2', 'v3', 'v4'].map(id => makeVideo(id, { duration: 3 }));
  assert.throws(() => validateGeneration({ prompt: '测试', assetIds: fourVideos.map(v => v.id) }, fourVideos, seedance20), /最多支持 3 个参考视频/);
  assert.throws(() => validateGeneration({ prompt: '测试', assetIds: ['big'] }, [makeVideo('big', { size: 51 * 1024 * 1024 })], seedance20), /50MB/);
  assert.throws(() => validateGeneration({ prompt: '测试', assetIds: ['a', 'b'] }, [makeVideo('a', { duration: 9 }), makeVideo('b', { duration: 8 })], seedance20), /总时长不能超过 15 秒/);
  // 2.5 视频编辑要求单段 >= 4 秒，且自动锁定 ratio=adaptive、duration=-1
  assert.throws(() => validateGeneration({ prompt: '编辑', assetIds: ['short'], parameters: { omniTaskType: 'edit' } }, [makeVideo('short', { duration: 3 })], flash), /4–30 秒/);
  const edited = validateGeneration({ prompt: '编辑', assetIds: ['ok'], parameters: { omniTaskType: 'edit', ratio: '16:9', duration: 10 } }, [makeVideo('ok', { duration: 6 })], flash);
  assert.equal(edited.parameters.ratio, 'adaptive');
  assert.equal(edited.parameters.duration, -1);
  assert.equal(edited.parameters.omniTaskType, 'edit');
  // 2.5 视频延长锁定 ratio=adaptive，保留用户指定时长
  const extended = validateGeneration({ prompt: '延长', assetIds: ['ok'], parameters: { omniTaskType: 'extend', ratio: '16:9', duration: 12 } }, [makeVideo('ok', { duration: 6 })], flash);
  assert.equal(extended.parameters.ratio, 'adaptive');
  assert.equal(extended.parameters.duration, 12);
});

test('ve 统一登录模式免填 AK/SK：支持测试连接、上传参考视频并动态刷新预签名链接', async t => {
  const binDir = await mkdtemp(join(tmpdir(), 'seedance-mock-ve-'));
  t.after(() => rm(binDir, { recursive: true, force: true }));
  const logFile = join(binDir, 'calls.jsonl');
  const mockVePath = join(binDir, 've');
  const script = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const sub = args[1];
if (args[0] !== 've-tos-cli' || !args.includes('--auth-mode') || !args.includes('unified')) {
  console.log(JSON.stringify({ success: false, error: { code: 'BadArgs', message: 'unexpected args' } }));
  process.exit(1);
}
if (sub === 'stat') {
  console.log(JSON.stringify({ success: true, data: { bucket: 'demo-bucket', region: 'cn-beijing' } }));
} else if (sub === 'cp') {
  const bytes = readFileSync(args[2]);
  console.log(JSON.stringify({ success: true, data: { etag: 'mock-etag', size: bytes.length, dest: args[3] } }));
} else if (sub === 'presign') {
  const key = args[2].replace(/^tos:\\/\\/[^/]+\\//, '');
  console.log(JSON.stringify({ success: true, data: { method: 'GET', expires: 3600, url: 'https://demo-bucket.tos-cn-beijing.volces.com/' + key + '?X-Tos-Algorithm=TOS4-HMAC-SHA256&X-Tos-Signature=mock' } }));
}
`;
  await writeFile(mockVePath, script, 'utf8');
  await chmod(mockVePath, 0o755);

  const f = await fixture({ veBin: mockVePath }); t.after(() => f.close());
  const saved = await request(f.base, '/api/settings', {
    tos: {
      authMode: 've',
      bucket: 'demo-bucket',
      region: 'cn-beijing',
      endpoint: 'tos-cn-beijing.volces.com',
      prefix: 'seedance-refs',
    },
  }, 'PUT');
  assert.equal(saved.status, 200);
  assert.equal(saved.data.tos.configured, true);
  assert.equal(saved.data.tos.authMode, 've');
  assert.equal(saved.data.tos.hasAccessKey, false);

  const tested = await request(f.base, '/api/tos/test', {});
  assert.equal(tested.status, 200);
  assert.equal(tested.data.ok, true);
  assert.equal(tested.data.authMode, 've');

  const uploaded = await fetch(`${f.base}/api/uploads/video`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('clip.mp4'), 'X-Video-Duration': '5' },
    body: mp4(512),
  });
  assert.equal(uploaded.status, 201);
  const asset = await uploaded.json();
  assert.match(asset.remoteUrl, /^https:\/\/demo-bucket\.tos-cn-beijing\.volces\.com\/seedance-refs\/\d{8}\/.*\.mp4\?X-Tos-Algorithm=TOS4-HMAC-SHA256/);

  const gen = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '参考视频1的动作',
    assetIds: [asset.id],
  });
  assert.equal(gen.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal(f.calls[0].body.content[1].type, 'video_url');
  assert.equal(f.calls[0].body.content[1].role, 'reference_video');
  assert.match(f.calls[0].body.content[1].video_url.url, /^https:\/\/demo-bucket\.tos-cn-beijing\.volces\.com\//);

  const calls = (await readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(c => c[1]), ['stat', 'cp', 'presign', 'presign']);
});

test('历史生成视频 24 小时内免上传 TOS 直接复用，链接过期后自动回退上传 TOS', async t => {
  const tos = await mockTosServer(); t.after(() => tos.close());
  const generatedVideoBytes = mp4(4096);
  const f = await fixture({ video: generatedVideoBytes }); t.after(() => f.close());

  // 1. 先生成一段视频（此时未配置 TOS），等待自动保存到本机。
  const first = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '日出时的山谷延时摄影',
    parameters: { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 6, generate_audio: true, watermark: false },
  });
  assert.equal(first.status, 202);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  const firstRun = done.conversations[0].runs[0];

  // 2. 链接仍在有效期内：即使完全未配置 TOS，也应免上传直接复用方舟原链接。
  const directRef = await request(f.base, `/api/tasks/${firstRun.id}/reference`);
  assert.equal(directRef.status, 200);
  assert.equal(directRef.data.id, `generated-video-${firstRun.id}`);
  assert.equal(directRef.data.kind, 'video');
  assert.equal(directRef.data.remoteSource, 'ark');
  assert.equal(directRef.data.remoteUrl, firstRun.result.remoteUrl);
  assert.equal(directRef.data.tos, undefined);
  assert.equal(tos.requests.filter(r => r.method === 'PUT').length, 0);

  // 直接用方舟原链接发起下一轮视频延长生成，无需 TOS 上传。
  const directFollowUp = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    conversationId: first.data.conversationId,
    prompt: '向后延长视频1，镜头继续拉升露出雪山',
    assetIds: [directRef.data.id],
    parameters: { mode: 'reference', omniTaskType: 'extend', ratio: '16:9', resolution: '720p', duration: 8, generate_audio: true, watermark: false },
  });
  assert.equal(directFollowUp.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[1]?.result?.localUrl);
  assert.equal(f.calls[1].body.omni_reference_task_type, 'extend');
  assert.equal(f.calls[1].body.ratio, 'adaptive');
  assert.equal(f.calls[1].body.content[1].type, 'video_url');
  assert.equal(f.calls[1].body.content[1].role, 'reference_video');
  assert.equal(f.calls[1].body.content[1].video_url.url, firstRun.result.remoteUrl);
  assert.equal(tos.requests.filter(r => r.method === 'PUT').length, 0);

  // 3. 模拟方舟临时链接 24 小时后过期（返回 403）：未配置 TOS 时应提示配置 TOS。
  f.expireVideoUrl(true);
  const expiredNoTos = await request(f.base, `/api/tasks/${firstRun.id}/reference`);
  assert.equal(expiredNoTos.status, 400);
  assert.equal(expiredNoTos.data.error.code, 'TosRequiredForExpiredVideo');

  // 4. 配置 TOS 后，即使之前已直用过该素材，提交生成时发现原链接过期应自动补传本机副本到 TOS。
  await request(f.base, '/api/settings', {
    tos: {
      accessKeyId: 'AKLT_REF_TEST',
      secretAccessKey: 'SK_REF_TEST',
      bucket: 'video-refs',
      region: 'cn-beijing',
      endpoint: tos.baseUrl,
      prefix: 'from-history',
    },
  }, 'PUT');
  const upgradedFollowUp = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    conversationId: first.data.conversationId,
    prompt: '隔天再次引用视频1继续创作',
    assetIds: [directRef.data.id],
    parameters: { mode: 'reference', omniTaskType: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: true, watermark: false },
  });
  assert.equal(upgradedFollowUp.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[2]?.status === 'succeeded');
  const putRequests = tos.requests.filter(r => r.method === 'PUT');
  assert.equal(putRequests.length, 1);
  assert.equal(putRequests[0].body.equals(generatedVideoBytes), true);
  assert.match(f.calls[2].body.content[1].video_url.url, /from-history.*X-Tos-Signature=/);

  // 5. 补传完成后再次点击「作为参考视频」应幂等复用 TOS 对象，不重复上传。
  const refAfterUpgrade = await request(f.base, `/api/tasks/${firstRun.id}/reference`);
  assert.equal(refAfterUpgrade.status, 200);
  assert.equal(refAfterUpgrade.data.remoteSource, 'tos');
  assert.equal(tos.requests.filter(r => r.method === 'PUT').length, 1);
});

test('腾讯云 COS V5 签名与预签名 GET 链接符合 q-sign-algorithm=sha1 规范', () => {
  const nowSec = 1795868000;
  const signed = signCosAuthorization({
    method: 'PUT',
    endpoint: 'cos.ap-beijing.myqcloud.com',
    bucket: 'demo-1250000000',
    key: 'seedance-refs/20261128/clip 1.mp4',
    secretId: 'AKID_COS_TEST',
    secretKey: 'SK_COS_TEST',
    headers: { 'content-type': 'video/mp4' },
    expires: 3600,
    nowSec,
  });
  assert.equal(signed.url, 'https://demo-1250000000.cos.ap-beijing.myqcloud.com/seedance-refs/20261128/clip%201.mp4');
  assert.equal(signed.keyTime, `${nowSec - 60};${nowSec + 3600}`);
  assert.match(signed.authorization, /^q-sign-algorithm=sha1&q-ak=AKID_COS_TEST&q-sign-time=\d+;\d+&q-key-time=\d+;\d+&q-header-list=content-type;host&q-url-param-list=&q-signature=[0-9a-f]{40}$/);

  // 独立重算 HMAC-SHA1，验证签名计算字节级一致。
  const expectedSignKey = createHmac('sha1', 'SK_COS_TEST').update(signed.keyTime).digest('hex');
  const expectedStringToSign = `sha1\n${signed.keyTime}\n${createHash('sha1').update(signed.httpString).digest('hex')}\n`;
  const expectedSig = createHmac('sha1', expectedSignKey).update(expectedStringToSign).digest('hex');
  assert.equal(signed.signature, expectedSig);

  const presigned = signCosPresignedGetUrl({
    endpoint: 'cos.ap-beijing.myqcloud.com',
    bucket: 'demo-1250000000',
    key: 'seedance-refs/test.mp4',
    secretId: 'AKID_COS_TEST',
    secretKey: 'SK_COS_TEST',
    expires: 7200,
    nowSec,
  });
  const parsed = new URL(presigned);
  assert.equal(parsed.origin, 'https://demo-1250000000.cos.ap-beijing.myqcloud.com');
  assert.equal(parsed.searchParams.get('q-sign-algorithm'), 'sha1');
  assert.equal(parsed.searchParams.get('q-ak'), 'AKID_COS_TEST');
  assert.equal(parsed.searchParams.get('q-header-list'), 'host');
  assert.match(parsed.searchParams.get('q-signature'), /^[0-9a-f]{40}$/);

  const custom = resolveCosAccessUrl({
    endpoint: 'cos.ap-beijing.myqcloud.com',
    bucket: 'demo-1250000000',
    secretId: 'AKID_COS_TEST',
    secretKey: 'SK_COS_TEST',
    publicBaseUrl: 'https://cos-cdn.example.com/assets',
  }, 'seedance-refs/test.mp4', nowSec);
  assert.equal(custom, 'https://cos-cdn.example.com/assets/seedance-refs/test.mp4');
});

test('腾讯云 COS 端到端：保存配置、测试连接、上传参考视频、提交方舟与过期历史视频补传', async t => {
  const cosServer = await mockTosServer(); t.after(() => cosServer.close());
  const sampleVideo = mp4(3072);
  const f = await fixture({ video: sampleVideo }); t.after(() => f.close());

  // 配置腾讯云 COS（不配置 TOS 时自动选中 cos 作为当前对象存储）。
  const saved = await request(f.base, '/api/settings', {
    storageProvider: 'cos',
    cos: {
      secretId: 'AKID_PRIVATE_COS_ID',
      secretKey: 'SK_PRIVATE_COS_SECRET',
      bucket: 'studio-1250000000',
      region: 'ap-beijing',
      endpoint: cosServer.baseUrl,
      prefix: 'cos-clips',
    },
  }, 'PUT');
  assert.equal(saved.status, 200);
  assert.equal(saved.data.storage.provider, 'cos');
  assert.equal(saved.data.storage.configured, true);
  assert.equal(saved.data.cos.configured, true);
  assert.equal(saved.data.cos.bucket, 'studio-1250000000');
  assert.equal(JSON.stringify(saved.data).includes('AKID_PRIVATE_COS_ID'), false);
  assert.equal(JSON.stringify(saved.data).includes('SK_PRIVATE_COS_SECRET'), false);

  // 测试 COS 连接（HeadBucket）。
  const tested = await request(f.base, '/api/cos/test', {});
  assert.equal(tested.status, 200);
  assert.equal(tested.data.ok, true);
  assert.equal(tested.data.provider, 'cos');
  assert.match(cosServer.requests[0].headers.authorization, /^q-sign-algorithm=sha1&/);

  // 上传本地视频到腾讯云 COS，返回可读取的预签名链接。
  const uploadRes = await fetch(`${f.base}/api/uploads/video`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('cos参考.mp4'), 'X-Video-Duration': '7' },
    body: sampleVideo,
  });
  assert.equal(uploadRes.status, 201);
  const videoAsset = await uploadRes.json();
  assert.equal(videoAsset.remoteSource, 'cos');
  assert.equal(videoAsset.cos.bucket, 'studio-1250000000');
  assert.match(videoAsset.remoteUrl, /\/studio-1250000000\/cos-clips\/\d{8}\/.*\.mp4\?q-sign-algorithm=sha1&.*q-signature=/);
  const downloaded = await fetch(videoAsset.remoteUrl);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.from(await downloaded.arrayBuffer()).equals(sampleVideo), true);

  // 提交视频生成任务，确认方舟收到 COS 预签名 video_url。
  const gen = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '参考视频1的运镜风格',
    assetIds: [videoAsset.id],
  });
  assert.equal(gen.status, 202);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal(f.calls[0].body.content[1].type, 'video_url');
  assert.equal(f.calls[0].body.content[1].role, 'reference_video');
  assert.match(f.calls[0].body.content[1].video_url.url, /q-sign-algorithm=sha1/);

  // 历史生成视频原方舟链接过期后，自动回退上传到当前启用的腾讯云 COS。
  f.expireVideoUrl(true);
  const expiredRef = await request(f.base, `/api/tasks/${done.conversations[0].runs[0].id}/reference`);
  assert.equal(expiredRef.status, 200);
  assert.equal(expiredRef.data.remoteSource, 'cos');
  assert.match(expiredRef.data.remoteUrl, /q-sign-algorithm=sha1/);

  // 清除已保存 COS 配置。
  const cleared = await request(f.base, '/api/settings', { clearCos: true }, 'PUT');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.cos.configured, false);
});

test('阿里云 OSS V4 签名与预签名 GET 链接符合 OSS4-HMAC-SHA256 规范', () => {
  const fixedDate = new Date('2026-11-28T03:44:20.000Z');
  const signed = signOssRequestHeaders({
    method: 'PUT',
    endpoint: 'oss-cn-hangzhou.aliyuncs.com',
    region: 'oss-cn-hangzhou', // 兼容误带 oss- 前缀的 Region
    bucket: 'demo-oss-bucket',
    key: 'seedance-refs/20261128/clip 1.mp4',
    accessKeyId: 'LTAI_OSS_TEST',
    accessKeySecret: 'SK_OSS_TEST',
    contentType: 'video/mp4',
    date: fixedDate,
  });
  assert.equal(signed.url, 'https://demo-oss-bucket.oss-cn-hangzhou.aliyuncs.com/seedance-refs/20261128/clip%201.mp4');
  assert.equal(signed.headers['x-oss-date'], '20261128T034420Z');
  assert.equal(signed.headers['x-oss-content-sha256'], 'UNSIGNED-PAYLOAD');
  assert.match(signed.headers.Authorization, /^OSS4-HMAC-SHA256 Credential=LTAI_OSS_TEST\/20261128\/cn-hangzhou\/oss\/aliyun_v4_request,Signature=[0-9a-f]{64}$/);
  assert.equal(signed.canonicalRequest.split('\n')[1], '/demo-oss-bucket/seedance-refs/20261128/clip%201.mp4');

  // 按 aliyun_v4 密钥派生规范独立重算 HMAC-SHA256，验证字节级一致。
  const kDate = createHmac('sha256', 'aliyun_v4SK_OSS_TEST').update('20261128').digest();
  const kRegion = createHmac('sha256', kDate).update('cn-hangzhou').digest();
  const kService = createHmac('sha256', kRegion).update('oss').digest();
  const kSigning = createHmac('sha256', kService).update('aliyun_v4_request').digest();
  const expectedSig = createHmac('sha256', kSigning).update(signed.stringToSign).digest('hex');
  assert.equal(signed.signature, expectedSig);

  const presigned = signOssPresignedGetUrl({
    endpoint: 'oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'demo-oss-bucket',
    key: 'seedance-refs/test.mp4',
    accessKeyId: 'LTAI_OSS_TEST',
    accessKeySecret: 'SK_OSS_TEST',
    expires: 7200,
    date: fixedDate,
  });
  const parsed = new URL(presigned);
  assert.equal(parsed.origin, 'https://demo-oss-bucket.oss-cn-hangzhou.aliyuncs.com');
  assert.equal(parsed.searchParams.get('x-oss-signature-version'), 'OSS4-HMAC-SHA256');
  assert.equal(parsed.searchParams.get('x-oss-credential'), 'LTAI_OSS_TEST/20261128/cn-hangzhou/oss/aliyun_v4_request');
  assert.equal(parsed.searchParams.get('x-oss-date'), '20261128T034420Z');
  assert.equal(parsed.searchParams.get('x-oss-expires'), '7200');
  assert.match(parsed.searchParams.get('x-oss-signature'), /^[0-9a-f]{64}$/);

  const custom = resolveOssAccessUrl({
    endpoint: 'oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'demo-oss-bucket',
    accessKeyId: 'LTAI_OSS_TEST',
    accessKeySecret: 'SK_OSS_TEST',
    publicBaseUrl: 'https://oss-cdn.example.com/assets',
  }, 'seedance-refs/test.mp4', fixedDate);
  assert.equal(custom, 'https://oss-cdn.example.com/assets/seedance-refs/test.mp4');
});

test('阿里云 OSS 端到端：保存配置、测试连接、上传参考视频、提交方舟与过期历史视频补传', async t => {
  const ossServer = await mockTosServer(); t.after(() => ossServer.close());
  const sampleVideo = mp4(3072);
  const f = await fixture({ video: sampleVideo }); t.after(() => f.close());

  // 配置阿里云 OSS（自动规范化误带 oss- 前缀的 region，并严禁回传密钥）。
  const saved = await request(f.base, '/api/settings', {
    storageProvider: 'oss',
    oss: {
      accessKeyId: 'LTAI_PRIVATE_OSS_ID',
      accessKeySecret: 'SK_PRIVATE_OSS_SECRET',
      bucket: 'studio-oss-bucket',
      region: 'oss-cn-hangzhou',
      endpoint: ossServer.baseUrl,
      prefix: 'oss-clips',
    },
  }, 'PUT');
  assert.equal(saved.status, 200);
  assert.equal(saved.data.storage.provider, 'oss');
  assert.equal(saved.data.storage.configured, true);
  assert.equal(saved.data.oss.configured, true);
  assert.equal(saved.data.oss.bucket, 'studio-oss-bucket');
  assert.equal(saved.data.oss.region, 'cn-hangzhou');
  assert.equal(JSON.stringify(saved.data).includes('LTAI_PRIVATE_OSS_ID'), false);
  assert.equal(JSON.stringify(saved.data).includes('SK_PRIVATE_OSS_SECRET'), false);

  // 测试 OSS 连接（HeadBucket）。
  const tested = await request(f.base, '/api/oss/test', {});
  assert.equal(tested.status, 200);
  assert.equal(tested.data.ok, true);
  assert.equal(tested.data.provider, 'oss');
  assert.match(ossServer.requests[0].headers.authorization, /^OSS4-HMAC-SHA256 /);

  // 上传本地视频到阿里云 OSS，返回可读取的预签名链接。
  const uploadRes = await fetch(`${f.base}/api/uploads/video`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('oss参考.mp4'), 'X-Video-Duration': '7' },
    body: sampleVideo,
  });
  assert.equal(uploadRes.status, 201);
  const videoAsset = await uploadRes.json();
  assert.equal(videoAsset.remoteSource, 'oss');
  assert.equal(videoAsset.oss.bucket, 'studio-oss-bucket');
  assert.match(videoAsset.remoteUrl, /\/studio-oss-bucket\/oss-clips\/\d{8}\/.*\.mp4\?.*x-oss-signature-version=OSS4-HMAC-SHA256.*x-oss-signature=/);
  const downloaded = await fetch(videoAsset.remoteUrl);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.from(await downloaded.arrayBuffer()).equals(sampleVideo), true);

  // 提交视频生成任务，确认方舟收到 OSS 预签名 video_url。
  const gen = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '参考视频1的画面节奏',
    assetIds: [videoAsset.id],
  });
  assert.equal(gen.status, 202);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal(f.calls[0].body.content[1].type, 'video_url');
  assert.equal(f.calls[0].body.content[1].role, 'reference_video');
  assert.match(f.calls[0].body.content[1].video_url.url, /x-oss-signature-version=OSS4-HMAC-SHA256/);

  // 历史生成视频原方舟链接过期后，自动回退上传到当前启用的阿里云 OSS。
  f.expireVideoUrl(true);
  const expiredRef = await request(f.base, `/api/tasks/${done.conversations[0].runs[0].id}/reference`);
  assert.equal(expiredRef.status, 200);
  assert.equal(expiredRef.data.remoteSource, 'oss');
  assert.match(expiredRef.data.remoteUrl, /x-oss-signature-version=OSS4-HMAC-SHA256/);

  // 清除已保存 OSS 配置。
  const cleared = await request(f.base, '/api/settings', { clearOss: true }, 'PUT');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.oss.configured, false);
});

test('已配置对象存储时，视频生成参考图自动上传为 HTTPS 链接、复用缓存且支持超 64MB 多图组合', async t => {
  // 1. 校验逻辑：配置对象存储后，30 张大图合计超 64MB Base64 也可通过校验；未配置时仍拦截。
  const seedance26 = getModel('doubao-seedance-2-6-261215');
  const twentyBigImages = Array.from({ length: 20 }, (_, i) => ({
    id: `big-img-${i}`,
    size: 3 * 1024 * 1024, // 20 * 3MB = 60MB 原始，Base64 约 80MB > 64MB
    width: 1024,
    height: 1536,
  }));
  assert.throws(
    () => validateGeneration({ prompt: '未配对象存储超 64MB', assetIds: twentyBigImages.map(a => a.id) }, twentyBigImages, seedance26),
    /64MB/,
  );
  const allowedWithStorage = validateGeneration(
    { prompt: '已配对象存储允许超 64MB', assetIds: twentyBigImages.map(a => a.id) },
    twentyBigImages,
    seedance26,
    { storageConfigured: true },
  );
  assert.equal(allowedWithStorage.assets.length, 20);

  // 2. 端到端：COS 已配置时，视频编辑携带视频 + 多张参考图（含重复图片 ID）应自动并发上传至 COS 并以 URL 提交。
  const cosServer = await mockTosServer(); t.after(() => cosServer.close());
  const f = await fixture(); t.after(() => f.close());
  await request(f.base, '/api/settings', {
    storageProvider: 'cos',
    cos: {
      secretId: 'AKID_IMG_COS',
      secretKey: 'SK_IMG_COS',
      bucket: 'studio-1250000000',
      region: 'ap-guangzhou',
      endpoint: cosServer.baseUrl,
      prefix: 'edit-refs',
    },
  }, 'PUT');

  const sampleVideo = mp4(2048);
  const videoAsset = await (await fetch(`${f.base}/api/uploads/video`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('edit-base.mp4'), 'X-Video-Duration': '8' },
    body: sampleVideo,
  })).json();
  const imgBytes1 = png(600, 800);
  const imgBytes2 = png(700, 900);
  const imgBytes3 = png(800, 1000);
  const uploadImg = async (bytes, name) => (await fetch(`${f.base}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent(name) },
    body: bytes,
  })).json();
  const img1 = await uploadImg(imgBytes1, '01.png');
  const img2 = await uploadImg(imgBytes2, '02.png');
  const img3 = await uploadImg(imgBytes3, '03.png');

  // 提交视频编辑任务：1 视频 + 4 张图（其中 img1 重复一次用于验证去重与顺序保持）
  const run1 = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: 'doubao-seedance-2-6-261215',
    prompt: '按时间轴替换视频中的角色造型',
    assetIds: [videoAsset.id, img1.id, img2.id, img3.id, img1.id],
    parameters: { mode: 'reference', omniTaskType: 'edit', ratio: '16:9', resolution: '720p', duration: 8, generate_audio: true, watermark: false },
  });
  assert.equal(run1.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'succeeded');

  // 确认发往方舟的载荷全部为 COS URL，而非 Base64，且顺序严格一致
  const payload1 = f.calls[0].body;
  assert.equal(payload1.omni_reference_task_type, 'edit');
  assert.equal(payload1.content.length, 6); // 1 text + 1 video + 4 images
  assert.equal(payload1.content[1].type, 'video_url');
  assert.match(payload1.content[1].video_url.url, /q-sign-algorithm=sha1/);
  for (let i = 2; i <= 5; i++) {
    assert.equal(payload1.content[i].type, 'image_url');
    assert.equal(payload1.content[i].role, 'reference_image');
    assert.match(payload1.content[i].image_url.url, /^http:\/\/127\.0\.0\.1:\d+\/studio-1250000000\/edit-refs\/\d{8}\/.*\.png\?q-sign-algorithm=sha1/);
  }
  // 校验 COS 实际收到 1 次视频 PUT + 3 次图片 PUT（img1 去重未重复上传）
  const putCountAfterFirst = cosServer.requests.filter(r => r.method === 'PUT').length;
  assert.equal(putCountAfterFirst, 4);
  // 校验链接按顺序对应各自原图内容
  const fetchedImg2 = Buffer.from(await (await fetch(payload1.content[3].image_url.url)).arrayBuffer());
  assert.equal(fetchedImg2.equals(imgBytes2), true);
  assert.equal(payload1.content[2].image_url.url.split('?')[0], payload1.content[5].image_url.url.split('?')[0]);

  // 3. 复用相同素材再次提交（含重启服务后）：直接刷新预签名链接，不再触发任何新的 COS PUT。
  await f.restart();
  const run2 = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    conversationId: run1.data.conversationId,
    model: 'doubao-seedance-2-6-261215',
    prompt: '再次复用相同素材微调',
    assetIds: [videoAsset.id, img1.id, img2.id, img3.id],
    parameters: { mode: 'reference', omniTaskType: 'edit', ratio: 'adaptive', resolution: '720p', duration: -1, generate_audio: true, watermark: false },
  });
  assert.equal(run2.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[1]?.status === 'succeeded');
  assert.equal(cosServer.requests.filter(r => r.method === 'PUT').length, putCountAfterFirst);
  assert.match(f.calls[1].body.content[2].image_url.url, /q-sign-algorithm=sha1/);
});

test('对象存储上传图片失败时：小体量自动回退 Base64，大体量提交前明确失败且不调用方舟', async t => {
  const brokenCos = await mockTosServer({ failStatus: 403 }); t.after(() => brokenCos.close());
  const f = await fixture(); t.after(() => f.close());
  await request(f.base, '/api/settings', {
    storageProvider: 'cos',
    cos: {
      secretId: 'AKID_BROKEN',
      secretKey: 'SK_BROKEN',
      bucket: 'broken-1250000000',
      region: 'ap-guangzhou',
      endpoint: brokenCos.baseUrl,
      prefix: 'refs',
    },
  }, 'PUT');

  // 1. 小体量参考图（< 16MB Base64）：对象存储返回 403 时优雅回退为 Base64 提交成功。
  const smallPng = png(600, 600);
  const smallAsset = await (await fetch(`${f.base}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': 'small.png' },
    body: smallPng,
  })).json();
  const smallGen = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '小图回退 Base64 测试',
    assetIds: [smallAsset.id],
  });
  assert.equal(smallGen.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'succeeded');
  assert.match(f.calls[0].body.content[1].image_url.url, /^data:image\/png;base64,/);

  // 2. 大体量多图（>= 16MB Base64）：对象存储失败时在调用方舟前直接标为 failed，不产生未知计费风险。
  const paddedPng = Buffer.concat([png(600, 600), Buffer.alloc(3.5 * 1024 * 1024, 0)]);
  const bigAssetIds = [];
  for (let i = 0; i < 4; i++) {
    const uploaded = await (await fetch(`${f.base}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-File-Name': `big-${i}.png` },
      body: paddedPng,
    })).json();
    bigAssetIds.push(uploaded.id);
  }
  const bigGen = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '大体量多图上传失败前置拦截',
    assetIds: bigAssetIds,
  });
  assert.equal(bigGen.status, 202);
  const failedState = await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'failed');
  const failedRun = failedState.conversations[0].runs[0];
  assert.equal(failedRun.status, 'failed');
  assert.match(failedRun.error.message, /腾讯云 COS/);
  assert.equal(f.calls.length, 1); // 未新增对大图的方舟 POST 调用
});

test('视频任务提交方舟超时时：标记为 unknown 不自动重试，并返回可读 RequestTimeout 错误而非数字 23', async t => {
  const f = await fixture({ videoPostDelay: 250, videoSubmitTimeout: 60 }); t.after(() => f.close());
  const created = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    prompt: '测试视频提交超时错误码与提示',
  });
  assert.equal(created.status, 202);
  const timedOutState = await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'unknown');
  const run = timedOutState.conversations[0].runs[0];
  assert.equal(run.status, 'unknown');
  assert.equal(run.error.code, 'RequestTimeout');
  assert.match(run.error.message, /请求方舟超时/);
  await f.restart();
  assert.equal(f.calls.length, 1);
});
