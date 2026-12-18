import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateModel3dGeneration } from '../server/app.mjs';
import { createZipBuffer, extractZipBuffer, isGlbBuffer, isZipBuffer, pickPrimary3dModel } from '../server/zip.mjs';
import { DEFAULT_3D_MODEL, MODEL_3D_MODELS } from '../public/models.js';
import { fixture, listen, minimalGlb, png, request, waitForState } from './helpers.mjs';

const SEED3D = MODEL_3D_MODELS.find(m => m.provider === 'seed3d');
const HYPER3D = MODEL_3D_MODELS.find(m => m.provider === 'hyper3d');
const HITEM3D = MODEL_3D_MODELS.find(m => m.provider === 'hitem3d');

test('validateModel3dGeneration 精确校验 Seed3D 2.0 / Hyper3D Gen2 / Hitem3D 2.0 约束与参数', () => {
  const okPng = { id: 'img-png', kind: 'image', mime: 'image/png', size: 2 * 1024 * 1024, width: 1024, height: 1024 };
  const okWebp = { id: 'img-webp', kind: 'image', mime: 'image/webp', size: 2 * 1024 * 1024, width: 1024, height: 1024 };
  const okGif = { id: 'img-gif', kind: 'image', mime: 'image/gif', size: 1024 * 1024, width: 600, height: 600 };
  const smallImg = { id: 'img-small', kind: 'image', mime: 'image/png', size: 1024 * 50, width: 200, height: 200 };
  const hugePixels = { id: 'img-huge', kind: 'image', mime: 'image/png', size: 4 * 1024 * 1024, width: 4096, height: 4096 };
  const heavyImg = { id: 'img-heavy', kind: 'image', mime: 'image/png', size: 12 * 1024 * 1024, width: 1024, height: 1024 };
  const videoAsset = { id: 'vid-1', kind: 'video', mime: 'video/mp4', size: 1024 * 1024 };
  const uploads = [okPng, okWebp, okGif, smallImg, hugePixels, heavyImg, videoAsset];

  // Seed3D 2.0：仅图生 3D、必传 1 张、拒绝提示词、尺寸 300-6000px、支持 glb/obj/usd/usdz
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: [], parameters: {} }, uploads, SEED3D), /至少需要上传 1 张/);
  assert.throws(() => validateModel3dGeneration({ prompt: 'a robot', assetIds: ['img-png'], parameters: {} }, uploads, SEED3D), /不支持文本提示词/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-png', 'img-webp'], parameters: {} }, uploads, SEED3D), /最多支持 1 张/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-small'], parameters: {} }, uploads, SEED3D), /300–6000px/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-png'], parameters: { fileformat: 'stl' } }, uploads, SEED3D), /仅支持 GLB、OBJ、USD、USDZ/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['vid-1'], parameters: {} }, uploads, SEED3D), /仅支持参考图片/);
  const seedOk = validateModel3dGeneration({ prompt: '', assetIds: ['img-png'], parameters: { fileformat: 'usdz', subdivisionlevel: 'high' } }, uploads, SEED3D);
  assert.equal(seedOk.parameters.fileformat, 'usdz');
  assert.equal(seedOk.parameters.subdivisionlevel, 'high');

  // Hyper3D Gen2：支持文生 3D 或 1-5 张 JPG/PNG、400 字符上限、Raw/Quad 面数范围、seed 与 bbox_condition
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: [], parameters: {} }, uploads, HYPER3D), /英文提示词/);
  assert.throws(() => validateModel3dGeneration({ prompt: 'a'.repeat(401), assetIds: [], parameters: {} }, uploads, HYPER3D), /400/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-webp'], parameters: {} }, uploads, HYPER3D), /仅支持 JPEG \/ PNG/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-huge'], parameters: {} }, uploads, HYPER3D), /4096 × 4096/);
  assert.throws(() => validateModel3dGeneration({ prompt: 'mech', assetIds: [], parameters: { mesh_mode: 'Quad', quality_override: 500000 } }, uploads, HYPER3D), /200,000/);
  assert.throws(() => validateModel3dGeneration({ prompt: 'mech', assetIds: [], parameters: { seed: 70000 } }, uploads, HYPER3D), /0–65535/);
  assert.throws(() => validateModel3dGeneration({ prompt: 'mech', assetIds: [], parameters: { bbox_condition: '100,200' } }, uploads, HYPER3D), /3 个正整数/);
  const hyperOk = validateModel3dGeneration({
    prompt: 'Quadrupedal mech robot',
    assetIds: ['img-png'],
    parameters: {
      fileformat: 'fbx',
      material: 'All',
      mesh_mode: 'Raw',
      quality_override: 300000,
      addons: 'HighPack',
      hd_texture: true,
      use_original_alpha: true,
      TAPose: true,
      seed: 8648,
      bbox_condition: '100, 120, 80',
    },
  }, uploads, HYPER3D);
  assert.equal(hyperOk.parameters.bbox_condition, '[100,120,80]');
  assert.equal(hyperOk.parameters.quality_override, 300000);
  assert.equal(hyperOk.parameters.seed, 8648);

  // Hitem3D 2.0：1-4 张 JPG/PNG/WEBP（≤10MB）、不支持文本提示词、resolution/face/request_type/multi_images_bit
  assert.throws(() => validateModel3dGeneration({ prompt: 'cat', assetIds: ['img-png'], parameters: {} }, uploads, HITEM3D), /不支持文本提示词/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-gif'], parameters: {} }, uploads, HITEM3D), /仅支持 JPEG \/ PNG \/ WEBP/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-heavy'], parameters: {} }, uploads, HITEM3D), /10MB/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-png', 'img-webp'], parameters: { multi_images_bit: '1110' } }, uploads, HITEM3D), /数量必须一致/);
  assert.throws(() => validateModel3dGeneration({ prompt: '', assetIds: ['img-png'], parameters: { face: 50000 } }, uploads, HITEM3D), /100,000–2,000,000/);
  const hitemOk = validateModel3dGeneration({
    prompt: '',
    assetIds: ['img-png', 'img-webp'],
    parameters: { fileformat: 'glb', resolution: '1536pro', request_type: 1, face: 1500000, multi_images_bit: '1010' },
  }, uploads, HITEM3D);
  assert.equal(hitemOk.parameters.resolution, '1536pro');
  assert.equal(hitemOk.parameters.multi_images_bit, '1010');
});

test('server/zip.mjs 支持 STORE/DEFLATE 解压、主模型识别，并拦截路径穿越与解压炸弹', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seed3d-zip-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const glb = minimalGlb();
  assert.equal(isGlbBuffer(glb), true);
  assert.equal(isZipBuffer(glb), false);

  const archive = createZipBuffer([
    { name: '__MACOSX/._model.glb', data: Buffer.from('junk') },
    { name: 'assets/mesh.obj', data: Buffer.from('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n') },
    { name: 'assets/model.glb', data: glb },
    { name: 'assets/albedo.png', data: png(32, 32) },
  ], { compress: true });
  assert.equal(isZipBuffer(archive), true);

  const extracted = await extractZipBuffer(archive, join(dir, 'ok'));
  assert.deepEqual(extracted.files.map(f => f.path), ['assets/albedo.png', 'assets/mesh.obj', 'assets/model.glb']);
  const primary = pickPrimary3dModel(extracted.files);
  assert.equal(primary?.path, 'assets/model.glb');
  assert.equal(primary?.format, 'glb');
  assert.deepEqual(await readFile(join(dir, 'ok', 'assets/model.glb')), glb);

  // 路径穿越攻击被拒绝
  const evilTraversal = createZipBuffer([{ name: '../escape.glb', data: glb }]);
  await assert.rejects(() => extractZipBuffer(evilTraversal, join(dir, 'evil1')), /不安全的相对路径/);

  // 绝对路径被拒绝
  const evilDrive = createZipBuffer([{ name: 'C:/Windows/evil.glb', data: glb }]);
  await assert.rejects(() => extractZipBuffer(evilDrive, join(dir, 'evil2')), /不安全的绝对路径/);

  // 超出解压总大小上限（解压炸弹防护）
  const big = createZipBuffer([{ name: 'huge.bin', data: Buffer.alloc(4096, 0x41) }]);
  await assert.rejects(() => extractZipBuffer(big, join(dir, 'bomb'), { maxTotalBytes: 1024 }), /超过安全上限/);
});

test('Doubao Seed3D 2.0 端到端：提交 Base64 图生 3D、轮询、自动解压 ZIP、提供预览与重启保留', async t => {
  const f = await fixture();
  t.after(() => f.close());

  const imgBytes = png(512, 512);
  const uploadRes = await fetch(`${f.base}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('figurine.png') },
    body: imgBytes,
  });
  assert.equal(uploadRes.status, 201);
  const imgAsset = await uploadRes.json();

  const created = await request(f.base, '/api/generations', {
    requestId: 'seed3d-e2e-request-0001',
    prompt: '',
    assetIds: [imgAsset.id],
    model: DEFAULT_3D_MODEL,
    parameters: { fileformat: 'glb', subdivisionlevel: 'high' },
  });
  assert.equal(created.status, 202);
  assert.equal(created.data.run.kind, '3d');

  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  const run = done.conversations[0].runs[0];
  assert.equal(run.status, 'succeeded');
  assert.equal(run.result.archive, true);
  assert.equal(run.result.previewFormat, 'glb');
  assert.equal(run.result.previewFile, 'model/asset.glb');
  assert.ok(run.result.localUrl.startsWith('/media/models3d/'));
  assert.ok(run.result.previewUrl.endsWith('/model/asset.glb'));
  assert.equal(run.result.files.length, 2);

  // 校验发往方舟的精确 payload
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, '/api/v3/contents/generations/tasks');
  assert.equal(f.calls[0].body.model, 'doubao-seed3d-2-0-260328');
  assert.deepEqual(f.calls[0].body.content[0], { type: 'text', text: '--subdivisionlevel high --fileformat glb' });
  assert.equal(f.calls[0].body.content[1].type, 'image_url');
  assert.ok(f.calls[0].body.content[1].image_url.url.startsWith('data:image/png;base64,'));

  // 校验 ZIP 下载头、解压出的 GLB 与贴图可访问、以及 3D 不可直接当视频引用
  const zipDownload = await fetch(`${f.base}${run.result.localUrl}?download=1`);
  assert.equal(zipDownload.status, 200);
  assert.match(zipDownload.headers.get('content-disposition'), /attachment; filename="seed3d-/);
  const glbRes = await fetch(`${f.base}${run.result.previewUrl}`);
  assert.equal(glbRes.status, 200);
  assert.equal(glbRes.headers.get('content-type'), 'model/gltf-binary');
  assert.equal(isGlbBuffer(Buffer.from(await glbRes.arrayBuffer())), true);

  const refDenied = await request(f.base, `/api/tasks/${run.id}/reference`, {});
  assert.equal(refDenied.status, 400);

  // 重启服务后 3D 记录与本地解压文件完好保留
  await f.restart();
  const afterRestart = await (await fetch(`${f.base}/api/state`)).json();
  assert.equal(afterRestart.conversations[0].runs[0].result.previewUrl, run.result.previewUrl);
  assert.equal((await fetch(`${f.base}${run.result.previewUrl}`)).status, 200);
});

test('Hyper3D Gen2 端到端：英文文生 3D 与完整参数命令行、seed 与直出 GLB 产物处理', async t => {
  const f = await fixture({ model3dArchive: false });
  t.after(() => f.close());

  const created = await request(f.base, '/api/generations', {
    requestId: 'hyper3d-e2e-request-0001',
    prompt: 'Quadrupedal mech robot with orange armor',
    assetIds: [],
    model: HYPER3D.id,
    parameters: {
      fileformat: 'glb',
      material: 'PBR',
      mesh_mode: 'Raw',
      quality_override: 500000,
      addons: 'HighPack',
      hd_texture: true,
      use_original_alpha: false,
      TAPose: true,
      seed: 8648,
      bbox_condition: '100, 120, 80',
    },
  });
  assert.equal(created.status, 202);

  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  const run = done.conversations[0].runs[0];
  assert.equal(run.result.archive, false);
  assert.equal(run.result.previewFormat, 'glb');
  assert.equal(run.result.localUrl, run.result.previewUrl);

  const sent = f.calls[0].body;
  assert.equal(sent.model, 'hyper3d-gen2-260112');
  assert.equal(sent.seed, 8648);
  assert.equal(sent.content.length, 1);
  const text = sent.content[0].text;
  assert.match(text, /^Quadrupedal mech robot with orange armor /);
  assert.match(text, /--fileformat glb/);
  assert.match(text, /--material PBR/);
  assert.match(text, /--mesh_mode Raw/);
  assert.match(text, /--quality_override 500000/);
  assert.doesNotMatch(text, /--subdivisionlevel/);
  assert.match(text, /--hd_texture true/);
  assert.match(text, /--addons HighPack/);
  assert.match(text, /--TAPose true/);
  assert.match(text, /--bbox_condition \[100,120,80\]/);
});

test('Hitem3D 2.0 端到端：多视角位图参数、数字 --ff 映射与已配置对象存储时自动上传图片链接', async t => {
  const cosUploads = [];
  const cosServer = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    cosUploads.push({ method: req.method, url: req.url, bytes: Buffer.concat(chunks).length });
    res.writeHead(200);
    res.end();
  });
  const cosBase = await listen(cosServer);
  const f = await fixture();
  t.after(async () => {
    await f.close();
    await new Promise(resolve => { cosServer.close(resolve); cosServer.closeIdleConnections(); });
  });

  // 配置腾讯云 COS（使用本地 mock endpoint），验证 Hitem3D 自动上传图片并传 HTTPS URL
  const saved = await request(f.base, '/api/settings', {
    storageProvider: 'cos',
    cos: {
      secretId: 'AKIDtest123456',
      secretKey: 'testSecretKeyForCos',
      bucket: 'my3dbucket-1250000000',
      region: 'ap-beijing',
      endpoint: cosBase,
      prefix: 'hitem3d-refs',
      publicBaseUrl: 'https://cdn.example.com/assets',
    },
  }, 'PUT');
  assert.equal(saved.status, 200);

  const up1 = await (await fetch(`${f.base}/api/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': 'front.png' }, body: png(600, 600),
  })).json();
  const up2 = await (await fetch(`${f.base}/api/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': 'left.png' }, body: png(600, 600),
  })).json();

  const created = await request(f.base, '/api/generations', {
    requestId: 'hitem3d-e2e-request-0001',
    prompt: '',
    assetIds: [up1.id, up2.id],
    model: HITEM3D.id,
    parameters: {
      fileformat: 'glb',
      resolution: '1536pro',
      request_type: 1,
      face: 1500000,
      multi_images_bit: '1010',
    },
  });
  assert.equal(created.status, 202);

  await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  assert.equal(cosUploads.length, 2);
  const sent = f.calls[0].body;
  assert.equal(sent.model, 'hitem3d-2-0-251223');
  assert.equal(sent.content[0].text, '--resolution 1536pro --request_type 1 --ff 2 --face 1500000 --multi_images_bit 1010');
  assert.match(sent.content[1].image_url.url, /^https:\/\/cdn\.example\.com\/assets\/hitem3d-refs\//);
  assert.match(sent.content[2].image_url.url, /^https:\/\/cdn\.example\.com\/assets\/hitem3d-refs\//);
});

test('3D 任务支持排队远端取消、运行中本地停止并恢复追踪、保存重试、自定义接入点及彻底清理目录', async t => {
  const f = await fixture({ pollInterval: 40 });
  t.after(() => f.close());

  const img = await (await fetch(`${f.base}/api/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': 'cube.png' }, body: png(512, 512),
  })).json();

  // 1. 排队中取消调用方舟 DELETE 接口
  f.hold('queued');
  const qRes = await request(f.base, '/api/generations', {
    requestId: 'seed3d-cancel-queued-001',
    prompt: '',
    assetIds: [img.id],
    model: DEFAULT_3D_MODEL,
    parameters: { fileformat: 'glb', subdivisionlevel: 'low' },
  });
  await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'queued');
  const cancelledQueued = await request(f.base, `/api/tasks/${qRes.data.run.id}/cancel`, {});
  assert.equal(cancelledQueued.status, 200);
  assert.equal(cancelledQueued.data.status, 'cancelled');
  assert.equal(cancelledQueued.data.cancelMode, 'remote');
  assert.equal(f.deleteCalls.length, 1);

  // 2. 运行中停止本地等待 -> 恢复追踪 -> 下载失败后重试保存
  f.hold('running');
  f.failModel3dDownload(true);
  const rRes = await request(f.base, '/api/generations', {
    requestId: 'seed3d-cancel-running-01',
    prompt: '',
    assetIds: [img.id],
    model: DEFAULT_3D_MODEL,
    parameters: { fileformat: 'glb', subdivisionlevel: 'medium' },
  });
  await waitForState(f, s => s.conversations.some(c => c.runs.some(r => r.id === rRes.data.run.id && r.status === 'running')));
  const stoppedRunning = await request(f.base, `/api/tasks/${rRes.data.run.id}/cancel`, {});
  assert.equal(stoppedRunning.data.status, 'cancelled');
  assert.equal(stoppedRunning.data.cancelMode, 'local');

  f.hold(false);
  const resumed = await request(f.base, `/api/tasks/${rRes.data.run.id}/recover`, { taskId: stoppedRunning.data.taskId });
  assert.equal(resumed.status, 200);
  await waitForState(f, s => s.conversations.some(c => c.runs.some(r => r.id === rRes.data.run.id && r.result?.cacheStatus === 'failed')));

  f.failModel3dDownload(false);
  const retry = await request(f.base, `/api/tasks/${rRes.data.run.id}/cache`, {});
  assert.equal(retry.status, 200);
  const savedState = await waitForState(f, s => s.conversations.some(c => c.runs.some(r => r.id === rRes.data.run.id && r.result?.cacheStatus === 'saved')));
  const savedRun = savedState.conversations.flatMap(c => c.runs).find(r => r.id === rRes.data.run.id);

  // 确认本地 ZIP 与解压目录存在
  const zipPath = join(f.dataDir, 'models3d', savedRun.result.filename);
  const extractDir = join(f.dataDir, 'models3d', savedRun.id);
  assert.ok((await stat(zipPath)).size > 0);
  assert.ok((await stat(extractDir)).isDirectory());

  // 3. 自定义 ep- 接入点按 3D modelProfile 路由
  const customCfg = await request(f.base, '/api/settings', { model: 'ep-seed3d-custom', modelProfile: DEFAULT_3D_MODEL }, 'PUT');
  assert.equal(customCfg.status, 200);
  assert.equal(customCfg.data.models.at(-1).kind, '3d');

  // 4. 清空全部记录时一并清理 .zip 与解压目录
  const cleared = await request(f.base, '/api/conversations', undefined, 'DELETE');
  assert.equal(cleared.status, 200);
  await assert.rejects(() => stat(zipPath), { code: 'ENOENT' });
  await assert.rejects(() => stat(extractDir), { code: 'ENOENT' });
});
