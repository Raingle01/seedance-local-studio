import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import { DEFAULT_IMAGE_MODEL, MODELS } from '../public/models.js';
import { fixture, png, request, waitForState } from './helpers.mjs';

// 通过内存转译直接加载前端历史图片聚合与筛选模块进行单元测试。
async function loadHistoryImagesModule() {
  const source = await readFile(fileURLToPath(new URL('../src/lib/history-images.ts', import.meta.url)), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const historyImages = await loadHistoryImagesModule();

test('collectHistoryImages 按本会话与全局正确聚合、去重并倒序排列生成图与上传图', () => {
  const uploadedA = {
    id: 'upload-a',
    filename: 'upload-a.png',
    name: '山谷参考.png',
    mime: 'image/png',
    size: 20480,
    width: 1280,
    height: 720,
    url: '/media/uploads/upload-a.png',
  };
  const uploadedB = {
    id: 'upload-b',
    filename: 'upload-b.jpg',
    name: '海边角色.jpg',
    mime: 'image/jpeg',
    size: 40960,
    width: 800,
    height: 800,
    url: '/media/uploads/upload-b.jpg',
  };
  const refVideo = {
    id: 'video-1',
    kind: 'video',
    filename: 'video-1.mp4',
    name: '运镜.mp4',
    mime: 'video/mp4',
    size: 500000,
    duration: 5,
    url: '/media/uploads/video-1.mp4',
    remoteUrl: 'https://example.com/video-1.mp4',
  };
  const generatedRefAsset = {
    id: 'generated-run-gen-1',
    filename: 'generated-run-gen-1.png',
    name: '生成图片-run-gen-.png',
    mime: 'image/png',
    size: 51200,
    width: 1024,
    height: 1024,
    url: '/media/uploads/generated-run-gen-1.png',
  };

  const conversations = [
    {
      id: 'conv-1',
      title: '山谷短片',
      createdAt: '2026-11-28T08:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
      runs: [
        {
          id: 'run-gen-1',
          requestId: 'req-1',
          kind: 'image',
          prompt: '晨雾中的赛博朋克猫',
          assets: [uploadedA],
          parameters: { ratio: '1:1', resolution: '1K', output_format: 'png', background: 'auto', watermark: false },
          model: DEFAULT_IMAGE_MODEL,
          status: 'succeeded',
          createdAt: '2026-11-28T08:10:00.000Z',
          updatedAt: '2026-11-28T08:11:00.000Z',
          result: {
            remoteUrl: 'https://example.com/gen-1.png',
            localUrl: '/media/images/run-gen-1.png',
            filename: 'run-gen-1.png',
            output_format: 'png',
            width: 1024,
            height: 1024,
            size: '1024x1024',
            cacheStatus: 'saved',
          },
        },
        {
          // 未保存到本机的生成图不应出现在可复用列表中
          id: 'run-gen-uncached',
          requestId: 'req-uncached',
          kind: 'image',
          prompt: '未缓存图片',
          assets: [],
          parameters: { ratio: '1:1', resolution: '1K', output_format: 'png', background: 'auto', watermark: false },
          model: DEFAULT_IMAGE_MODEL,
          status: 'succeeded',
          createdAt: '2026-11-28T08:12:00.000Z',
          updatedAt: '2026-11-28T08:12:00.000Z',
          result: { remoteUrl: 'https://example.com/uncached.png', output_format: 'png', cacheStatus: 'failed' },
        },
        {
          // 在同一会话再次引用了 run-gen-1、uploadedA 和一段参考视频
          id: 'run-video-1',
          requestId: 'req-2',
          kind: 'video',
          prompt: '让画面中的猫动起来',
          assets: [generatedRefAsset, uploadedA, refVideo],
          parameters: { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: true, watermark: false },
          model: MODELS[0].id,
          status: 'succeeded',
          createdAt: '2026-11-28T09:00:00.000Z',
          updatedAt: '2026-11-28T09:01:00.000Z',
        },
      ],
    },
    {
      id: 'conv-2',
      title: '海边故事',
      createdAt: '2026-11-28T11:00:00.000Z',
      updatedAt: '2026-11-28T12:00:00.000Z',
      runs: [
        {
          // 在另一个会话中跨会话复用了 conv-1 的生成图，并新上传了 uploadedB
          id: 'run-video-2',
          requestId: 'req-3',
          kind: 'video',
          prompt: '海边日落长镜头',
          assets: [uploadedB, generatedRefAsset],
          parameters: { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: true, watermark: false },
          model: MODELS[0].id,
          status: 'succeeded',
          createdAt: '2026-11-28T11:30:00.000Z',
          updatedAt: '2026-11-28T11:31:00.000Z',
        },
      ],
    },
  ];

  // 1. 本会话筛选（conv-1）：应包含去重后的生成图与上传图，不含视频与未缓存图，也不含 conv-2 的图片
  const conv1Items = historyImages.collectHistoryImages(conversations, 'current', 'conv-1');
  assert.equal(conv1Items.length, 2);
  assert.deepEqual(conv1Items.map(i => i.key), ['generated-run-gen-1', 'upload-a']);
  assert.equal(conv1Items[0].source, 'generated');
  assert.equal(conv1Items[0].sourceRunId, 'run-gen-1');
  assert.equal(conv1Items[0].prompt, '晨雾中的赛博朋克猫');
  assert.equal(conv1Items[0].asset?.id, 'generated-run-gen-1');
  assert.equal(conv1Items[1].source, 'uploaded');
  assert.equal(conv1Items[1].name, '山谷参考.png');

  // 2. 本会话筛选（conv-2）：跨会话复用的生成图仍能还原生成来源与原提示词
  const conv2Items = historyImages.collectHistoryImages(conversations, 'current', 'conv-2');
  assert.equal(conv2Items.length, 2);
  assert.equal(conv2Items[0].key, 'generated-run-gen-1');
  assert.equal(conv2Items[0].source, 'generated');
  assert.equal(conv2Items[0].sourceRunId, 'run-gen-1');
  assert.equal(conv2Items[0].prompt, '晨雾中的赛博朋克猫');
  assert.equal(conv2Items[1].key, 'upload-b');
  assert.equal(conv2Items[1].source, 'uploaded');

  // 3. 全局筛选：跨会话去重，共 3 张唯一图片，最近使用/生成的排在最前
  const globalItems = historyImages.collectHistoryImages(conversations, 'global', 'conv-1');
  assert.equal(globalItems.length, 3);
  assert.deepEqual(globalItems.map(i => i.key), ['generated-run-gen-1', 'upload-b', 'upload-a']);

  // 4. 新创作首页（activeConversationId = null）：本会话返回空，全局返回全部 3 张
  assert.equal(historyImages.collectHistoryImages(conversations, 'current', null).length, 0);
  assert.equal(historyImages.collectHistoryImages(conversations, 'global', null).length, 3);

  // 5. 来源过滤与关键词搜索（支持提示词、文件名、会话标题）
  assert.equal(historyImages.filterHistoryImages(globalItems, 'generated', '').length, 1);
  assert.equal(historyImages.filterHistoryImages(globalItems, 'uploaded', '').length, 2);
  assert.deepEqual(historyImages.filterHistoryImages(globalItems, 'all', '赛博朋克').map(i => i.key), ['generated-run-gen-1']);
  assert.deepEqual(historyImages.filterHistoryImages(globalItems, 'all', '山谷参考').map(i => i.key), ['upload-a']);
  assert.deepEqual(historyImages.filterHistoryImages(globalItems, 'all', '海边故事').map(i => i.key), ['generated-run-gen-1', 'upload-b']);
});

test('getHistoryImageCompatibility 按视频与图片模型精确校验尺寸、宽高比与体积限制', () => {
  const videoModel = MODELS[0];
  const imageModel = { kind: 'image' };

  assert.equal(historyImages.getHistoryImageCompatibility({ width: 1024, height: 1024, size: 1024 }, videoModel).compatible, true);
  assert.equal(historyImages.getHistoryImageCompatibility({ width: 100, height: 100, size: 1024 }, videoModel).compatible, false);
  assert.equal(historyImages.getHistoryImageCompatibility({ width: 100, height: 100, size: 1024 }, imageModel).compatible, true);
  assert.equal(historyImages.getHistoryImageCompatibility({ width: 3000, height: 400, size: 1024 }, videoModel).compatible, false);
  assert.equal(historyImages.getHistoryImageCompatibility({ width: 3000, height: 400, size: 1024 }, imageModel).compatible, true);
  assert.equal(historyImages.getHistoryImageCompatibility({ width: 1024, height: 1024, size: 30 * 1024 * 1024 }, videoModel).compatible, false);
});

test('视频生成可直接复用历史会话中生成与上传的图片（含本会话、跨会话全局复用及并发/自愈校验）', async t => {
  const generatedPng = png(1024, 1024, false);
  const uploadedPng = png(640, 480, false);
  const smallPng = png(100, 100, false);
  const f = await fixture({ image: generatedPng }); t.after(() => f.close());

  // 1. 会话一：上传一张符合视频尺寸的图片 + 生成一张 Seedream 图片
  const upRes = await fetch(`${f.base}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('主角设定.png') },
    body: uploadedPng,
  });
  assert.equal(upRes.status, 201);
  const uploadedAsset = await upRes.json();
  assert.ok(uploadedAsset.uploadedAt);

  const imgGen = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: DEFAULT_IMAGE_MODEL,
    prompt: '霓虹雨夜的街头武士',
    assetIds: [uploadedAsset.id],
  });
  assert.equal(imgGen.status, 202);
  const afterImage = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  const conv1Id = imgGen.data.conversationId;
  const imageRun = afterImage.conversations[0].runs[0];

  // 2. 并发调用 /api/tasks/:id/reference 将生成图转为参考图，应幂等返回同一素材
  const [ref1, ref2] = await Promise.all([
    request(f.base, `/api/tasks/${imageRun.id}/reference`),
    request(f.base, `/api/tasks/${imageRun.id}/reference`),
  ]);
  assert.equal(ref1.status, 200);
  assert.equal(ref2.status, 200);
  assert.equal(ref1.data.id, `generated-${imageRun.id}`);
  assert.equal(ref2.data.id, ref1.data.id);

  // 3. 若 uploads 下的引用副本意外缺失，再次请求引用应自动从 images 目录自愈恢复
  await unlink(join(f.dataDir, 'uploads', ref1.data.filename));
  const healed = await request(f.base, `/api/tasks/${imageRun.id}/reference`);
  assert.equal(healed.status, 200);
  assert.equal(healed.data.id, ref1.data.id);

  // 4. 在同一会话（本会话复用）中，混合复用该生成图与上传图发起视频生成（多图参考模式）
  const sameConvVideo = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    conversationId: conv1Id,
    model: MODELS[0].id,
    prompt: '让图片1和图片2的场景融合并缓慢推进镜头',
    assetIds: [healed.data.id, uploadedAsset.id],
    parameters: { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: true, watermark: false },
  });
  assert.equal(sameConvVideo.status, 202);
  await waitForState(f, s => s.conversations.find(c => c.id === conv1Id)?.runs[1]?.result?.localUrl);
  const videoCall1 = f.calls[1].body;
  assert.equal(videoCall1.content[1].role, 'reference_image');
  assert.equal(videoCall1.content[2].role, 'reference_image');
  assert.equal(Buffer.from(videoCall1.content[1].image_url.url.split(',')[1], 'base64').equals(generatedPng), true);
  assert.equal(Buffer.from(videoCall1.content[2].image_url.url.split(',')[1], 'base64').equals(uploadedPng), true);

  // 5. 新建会话二（全局复用）：跨会话直接复用会话一中的上传图（首帧）与生成图（尾帧）
  const crossConvVideo = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: MODELS[0].id,
    prompt: '从图1平滑过渡到图2',
    assetIds: [uploadedAsset.id, healed.data.id],
    parameters: { mode: 'frames', ratio: '16:9', resolution: '720p', duration: 6, generate_audio: true, watermark: false },
  });
  assert.equal(crossConvVideo.status, 202);
  assert.notEqual(crossConvVideo.data.conversationId, conv1Id);
  await waitForState(f, s => s.conversations.length === 2 && s.conversations.find(c => c.id === crossConvVideo.data.conversationId)?.runs[0]?.result?.localUrl);
  const videoCall2 = f.calls[2].body;
  assert.equal(videoCall2.content[1].role, 'first_frame');
  assert.equal(videoCall2.content[2].role, 'last_frame');
  assert.equal(Buffer.from(videoCall2.content[1].image_url.url.split(',')[1], 'base64').equals(uploadedPng), true);
  assert.equal(Buffer.from(videoCall2.content[2].image_url.url.split(',')[1], 'base64').equals(generatedPng), true);

  // 6. 仅适用于生图的超小图片（100×100）用于视频参考图时，服务端也应严格拒绝
  const smallAsset = await (await fetch(`${f.base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: smallPng })).json();
  const rejectSmall = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: MODELS[0].id,
    prompt: '尺寸不合视频要求',
    assetIds: [smallAsset.id],
  });
  assert.equal(rejectSmall.status, 400);
});
