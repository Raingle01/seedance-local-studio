import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, mp3, png, request, waitForState, wav } from './helpers.mjs';
import { validateGeneration } from '../server/app.mjs';
import { DEFAULT_MODEL, getModel } from '../public/models.js';

const SEEDANCE_26_ID = 'doubao-seedance-2-6-261215';
const SEEDANCE_26_FLASH_ID = 'doubao-seedance-2-6-flash-261215';

test('Seedance 2.6 模型规格与参数校验：不支持 480p，支持 720p/1080p/4K、30 图 / 10 视频 / 10 音频及 MOV/尾帧/联网搜索', () => {
  const spec = getModel(SEEDANCE_26_ID);
  assert.ok(spec);
  assert.equal(DEFAULT_MODEL, SEEDANCE_26_ID);
  assert.equal(spec.name, 'Seedance 2.6');
  assert.deepEqual(spec.resolutions, ['720p', '1080p', '4k']);
  assert.equal(spec.maxReferences, 30);
  assert.equal(spec.maxVideoReferences, 10);
  assert.equal(spec.maxAudioReferences, 10);
  assert.equal(spec.audioOnlyReference, true);
  assert.deepEqual(spec.outputFormats, ['mp4', 'mov']);

  const makeImage = id => ({ id, size: 1024, width: 800, height: 600 });
  const makeVideo = (id, overrides = {}) => ({
    id,
    kind: 'video',
    size: 10 * 1024 * 1024,
    duration: 3,
    remoteUrl: `https://demo.tos-cn-beijing.volces.com/${id}.mp4`,
    ...overrides,
  });
  const makeAudio = (id, overrides = {}) => ({
    id,
    kind: 'audio',
    mime: 'audio/wav',
    size: 512 * 1024,
    duration: 3,
    ...overrides,
  });

  // 拒绝 480p；允许 720p / 1080p / 4k
  assert.throws(() => validateGeneration({ prompt: '测试', parameters: { resolution: '480p' } }, [], spec), /仅支持/);
  for (const resolution of ['720p', '1080p', '4k']) {
    assert.equal(validateGeneration({ prompt: '测试', parameters: { resolution, duration: 30 } }, [], spec).parameters.resolution, resolution);
  }
  assert.equal(validateGeneration({ prompt: '测试', parameters: { duration: -1 } }, [], spec).parameters.duration, -1);
  assert.throws(() => validateGeneration({ prompt: '测试', parameters: { duration: 3 } }, [], spec), /4–30/);
  assert.throws(() => validateGeneration({ prompt: '测试', parameters: { duration: 31 } }, [], spec), /4–30/);

  // 30 张图片 + 10 个视频（总时长 30s）+ 10 段音频（总时长 30s）= 50 个全模态素材
  const images30 = Array.from({ length: 30 }, (_, i) => makeImage(`img-${i}`));
  const videos10 = Array.from({ length: 10 }, (_, i) => makeVideo(`vid-${i}`, { duration: 3 }));
  const audios10 = Array.from({ length: 10 }, (_, i) => makeAudio(`aud-${i}`, { duration: 3 }));
  const all50 = [...images30, ...videos10, ...audios10];
  const omni = validateGeneration({
    prompt: '全模态参考',
    assetIds: all50.map(a => a.id),
    parameters: { resolution: '1080p', output_format: 'mov', return_last_frame: true, web_search: true },
  }, all50, spec);
  assert.equal(omni.assets.length, 50);
  assert.equal(omni.parameters.output_format, 'mov');
  assert.equal(omni.parameters.return_last_frame, true);
  assert.equal(omni.parameters.web_search, true);

  // 超出数量或时长限制报错
  const audios11 = Array.from({ length: 11 }, (_, i) => makeAudio(`a-${i}`, { duration: 2 }));
  assert.throws(() => validateGeneration({ prompt: '超音频数', assetIds: audios11.map(a => a.id) }, audios11, spec), /最多支持 10 段参考音频/);
  assert.throws(() => validateGeneration({ prompt: '超音频总时长', assetIds: ['a1', 'a2'] }, [makeAudio('a1', { duration: 20 }), makeAudio('a2', { duration: 15 })], spec), /总时长不能超过 30 秒/);
  assert.throws(() => validateGeneration({ prompt: '超音频体积', assetIds: ['big'] }, [makeAudio('big', { size: 16 * 1024 * 1024 })], spec), /15MB/);
  assert.throws(() => validateGeneration({ prompt: '首尾帧禁用音频', assetIds: ['img-0', 'aud-0'], parameters: { mode: 'frames' } }, [images30[0], audios10[0]], spec), /首尾帧模式不支持参考音频/);

  // 2.6 支持纯音频参考；2.0 拒绝纯音频参考，但允许音频+图片；1.0 拒绝参考音频、MOV、尾帧和联网搜索
  const audioOnly26 = validateGeneration({ prompt: '根据这段配乐生成画面', assetIds: ['aud-0'] }, [audios10[0]], spec);
  assert.equal(audioOnly26.assets.length, 1);

  const seedance20 = getModel('doubao-seedance-2-0-260128');
  assert.throws(() => validateGeneration({ prompt: '2.0 纯音频', assetIds: ['aud-0'] }, [audios10[0]], seedance20), /不支持单独输入参考音频/);
  assert.equal(validateGeneration({ prompt: '2.0 图+音频', assetIds: ['img-0', 'aud-0'] }, [images30[0], audios10[0]], seedance20).assets.length, 2);
  assert.throws(() => validateGeneration({ prompt: '2.0 不支持 mov', parameters: { output_format: 'mov' } }, [], seedance20), /仅支持 MP4/);

  const legacy = getModel('doubao-seedance-1-0-pro-250528');
  assert.throws(() => validateGeneration({ prompt: '1.0 不支持音频', assetIds: ['aud-0'] }, [audios10[0]], legacy), /不支持参考音频/);
  assert.throws(() => validateGeneration({ prompt: '1.0 不支持尾帧', parameters: { return_last_frame: true } }, [], legacy), /不支持返回尾帧/);
  assert.throws(() => validateGeneration({ prompt: '1.0 不支持联网', parameters: { web_search: true } }, [], legacy), /不支持联网搜索/);

  // 首尾帧、视频编辑与视频延长特殊限制
  const framed = validateGeneration({ prompt: '', assetIds: ['img-0', 'img-1'], parameters: { mode: 'frames', ratio: '16:9' } }, images30.slice(0, 2), spec);
  assert.equal(framed.parameters.ratio, 'adaptive');
  assert.throws(() => validateGeneration({ prompt: '编辑', assetIds: ['short'], parameters: { omniTaskType: 'edit' } }, [makeVideo('short', { duration: 3 })], spec), /4–30 秒/);
  const edited = validateGeneration({ prompt: '编辑', assetIds: ['ok'], parameters: { omniTaskType: 'edit', ratio: '16:9', duration: 10 } }, [makeVideo('ok', { duration: 6 })], spec);
  assert.equal(edited.parameters.ratio, 'adaptive');
  assert.equal(edited.parameters.duration, -1);
});

test('Seedance 2.6 端到端：参考音频直传、MOV 高色准缓存、返回尾帧转首帧续接、联网搜索与彻底清理', async t => {
  const f = await fixture(); t.after(() => f.close());

  // 1. 上传 WAV 与 MP3 参考音频（无需配置对象存储即可内联提交）
  const wavRes = await fetch(`${f.base}/api/uploads/audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav', 'X-File-Name': encodeURIComponent('配乐.wav'), 'X-Audio-Duration': '6' },
    body: wav(2),
  });
  assert.equal(wavRes.status, 201);
  const wavAsset = await wavRes.json();

  const mp3Res = await fetch(`${f.base}/api/uploads/audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/mpeg', 'X-File-Name': encodeURIComponent('对白.mp3'), 'X-Audio-Duration': '5' },
    body: mp3(512),
  });
  assert.equal(mp3Res.status, 201);
  const mp3Asset = await mp3Res.json();

  // 2. 发起 Seedance 2.6 任务（纯音频参考 + MOV 输出 + 返回尾帧 + 联网搜索）
  const created = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: SEEDANCE_26_ID,
    prompt: '结合@音频1的旋律与@音频2的台词，呈现雨夜东京霓虹街头',
    assetIds: [wavAsset.id, mp3Asset.id],
    parameters: {
      mode: 'reference',
      ratio: '16:9',
      resolution: '1080p',
      duration: 8,
      generate_audio: true,
      watermark: false,
      output_format: 'mov',
      return_last_frame: true,
      web_search: true,
    },
  });
  assert.equal(created.status, 202);

  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  const run = done.conversations[0].runs[0];

  // 校验发往方舟的请求载荷
  const arkBody = f.calls[0].body;
  assert.equal(arkBody.model, SEEDANCE_26_ID);
  assert.equal(arkBody.resolution, '1080p');
  assert.equal(arkBody.output_format, 'mov');
  assert.equal(arkBody.return_last_frame, true);
  assert.deepEqual(arkBody.tools, [{ type: 'web_search' }]);
  assert.equal(arkBody.web_search, undefined);
  assert.equal(arkBody.omni_reference_task_type, 'reference');
  assert.equal(arkBody.content.length, 3);
  assert.equal(arkBody.content[1].type, 'audio_url');
  assert.equal(arkBody.content[1].role, 'reference_audio');
  assert.match(arkBody.content[1].audio_url.url, /^data:audio\/wav;base64,/);
  assert.equal(arkBody.content[2].type, 'audio_url');
  assert.equal(arkBody.content[2].role, 'reference_audio');
  assert.match(arkBody.content[2].audio_url.url, /^data:audio\/mp3;base64,/);

  // 校验本地缓存的 MOV 文件、尾帧图像与联网搜索用量
  assert.equal(run.result.output_format, 'mov');
  assert.equal(run.result.filename, `${run.id}.mov`);
  assert.equal(run.result.localUrl, `/media/videos/${run.id}.mov`);
  assert.equal(run.result.usage.tool_usage.web_search, 2);
  assert.ok(run.result.lastFrameFilename);
  assert.ok(run.result.lastFrameLocalUrl);

  const movRes = await fetch(`${f.base}${run.result.localUrl}`);
  assert.equal(movRes.status, 200);
  assert.equal(movRes.headers.get('content-type'), 'video/quicktime');

  const frameRes = await fetch(`${f.base}${run.result.lastFrameLocalUrl}`);
  assert.equal(frameRes.status, 200);
  assert.equal(frameRes.headers.get('content-type'), 'image/png');

  // 3. 引用 MOV 视频本身时保持 video/quicktime 扩展名与 MIME
  const refVid = await request(f.base, `/api/tasks/${run.id}/reference`);
  assert.equal(refVid.status, 200);
  assert.equal(refVid.data.mime, 'video/quicktime');
  assert.match(refVid.data.filename, /\.mov$/);

  // 4. 一键「尾帧作首帧」生成连续下一段视频
  const refFrame = await request(f.base, `/api/tasks/${run.id}/reference`, { kind: 'last_frame' });
  assert.equal(refFrame.status, 200);
  assert.equal(refFrame.data.mime, 'image/png');
  assert.ok(refFrame.data.width > 0 && refFrame.data.height > 0);

  const followUp = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    conversationId: created.data.conversationId,
    model: SEEDANCE_26_ID,
    prompt: '镜头继续向前推入咖啡馆内部',
    assetIds: [refFrame.data.id],
    parameters: { mode: 'frames', ratio: '16:9', resolution: '720p', duration: 6 },
  });
  assert.equal(followUp.status, 202);
  await waitForState(f, s => s.conversations[0]?.runs[1]?.result?.cacheStatus === 'saved');
  assert.equal(f.calls[1].body.ratio, 'adaptive');
  assert.equal(f.calls[1].body.content[1].role, 'first_frame');
  assert.equal(f.calls[1].body.output_format, undefined); // 默认 mp4 不额外发送 output_format
  assert.equal(f.calls[1].body.tools, undefined);

  // 5. 清空全部会话时，MOV 视频与尾帧图像均被清理
  const movPath = join(f.dataDir, 'videos', run.result.filename);
  const framePath = join(f.dataDir, 'videos', run.result.lastFrameFilename);
  await stat(movPath);
  await stat(framePath);
  const cleared = await request(f.base, '/api/conversations', undefined, 'DELETE');
  assert.equal(cleared.status, 200);
  await assert.rejects(stat(movPath), { code: 'ENOENT' });
  await assert.rejects(stat(framePath), { code: 'ENOENT' });
});

test('Seedance 2.6 Flash 模型规格、限制校验与端到端调用：支持 480p/720p/1080p、20 个全模态素材（10 图 / 5 视频 / 5 音频）并拒绝 4K', async t => {
  const spec = getModel(SEEDANCE_26_FLASH_ID);
  assert.ok(spec);
  assert.equal(spec.name, 'Seedance 2.6 Flash');
  assert.equal(spec.tag, 'FAST');
  assert.deepEqual(spec.resolutions, ['480p', '720p', '1080p']);
  assert.equal(spec.minDuration, 4);
  assert.equal(spec.maxDuration, 30);
  assert.equal(spec.autoDuration, true);
  assert.equal(spec.maxReferences, 10);
  assert.equal(spec.maxVideoReferences, 5);
  assert.equal(spec.maxAudioReferences, 5);
  assert.equal(spec.audioOnlyReference, true);
  assert.equal(spec.forceAdaptiveFrames, true);
  assert.equal(spec.omniType, true);
  assert.deepEqual(spec.outputFormats, ['mp4', 'mov']);

  const makeImage = id => ({ id, size: 1024, width: 800, height: 600 });
  const makeVideo = (id, overrides = {}) => ({
    id,
    kind: 'video',
    size: 10 * 1024 * 1024,
    duration: 5,
    remoteUrl: `https://demo.tos-cn-beijing.volces.com/${id}.mp4`,
    ...overrides,
  });
  const makeAudio = (id, overrides = {}) => ({
    id,
    kind: 'audio',
    mime: 'audio/wav',
    size: 512 * 1024,
    duration: 5,
    ...overrides,
  });

  // 支持 480p / 720p / 1080p，拒绝 4K
  for (const resolution of ['480p', '720p', '1080p']) {
    assert.equal(validateGeneration({ prompt: '测试', parameters: { resolution, duration: 30 } }, [], spec).parameters.resolution, resolution);
  }
  assert.throws(() => validateGeneration({ prompt: '测试', parameters: { resolution: '4k' } }, [], spec), /仅支持/);

  // 10 张图 + 5 段视频（总时长 25s）+ 5 段音频（总时长 25s）= 20 个全模态素材
  const images10 = Array.from({ length: 10 }, (_, i) => makeImage(`fimg-${i}`));
  const videos5 = Array.from({ length: 5 }, (_, i) => makeVideo(`fvid-${i}`, { duration: 5 }));
  const audios5 = Array.from({ length: 5 }, (_, i) => makeAudio(`faud-${i}`, { duration: 5 }));
  const all20 = [...images10, ...videos5, ...audios5];
  const omni = validateGeneration({
    prompt: 'Flash 全模态参考',
    assetIds: all20.map(a => a.id),
    parameters: { resolution: '1080p', output_format: 'mov', return_last_frame: true, web_search: true },
  }, all20, spec);
  assert.equal(omni.assets.length, 20);
  assert.equal(omni.parameters.output_format, 'mov');

  // 超出 10 图 / 5 视频 / 5 音频上限报错
  const images11 = [...images10, makeImage('fimg-extra')];
  const videos6 = [...videos5, makeVideo('fvid-extra', { duration: 2 })];
  const audios6 = [...audios5, makeAudio('faud-extra', { duration: 2 })];
  assert.throws(() => validateGeneration({ prompt: '超图', assetIds: images11.map(a => a.id) }, images11, spec), /最多支持 10 张参考图/);
  assert.throws(() => validateGeneration({ prompt: '超视频', assetIds: videos6.map(a => a.id) }, videos6, spec), /最多支持 5 个参考视频/);
  assert.throws(() => validateGeneration({ prompt: '超音频', assetIds: audios6.map(a => a.id) }, audios6, spec), /最多支持 5 段参考音频/);

  // 支持纯音频参考，首尾帧强制 adaptive，视频编辑锁定 adaptive 与 -1
  assert.equal(validateGeneration({ prompt: '纯音频驱动', assetIds: ['faud-0'] }, [audios5[0]], spec).assets.length, 1);
  assert.equal(validateGeneration({ prompt: '', assetIds: ['fimg-0', 'fimg-1'], parameters: { mode: 'frames', ratio: '16:9' } }, images10.slice(0, 2), spec).parameters.ratio, 'adaptive');
  const edited = validateGeneration({ prompt: '编辑视频', assetIds: ['fvid-0'], parameters: { omniTaskType: 'edit', ratio: '16:9', duration: 10 } }, [videos5[0]], spec);
  assert.equal(edited.parameters.ratio, 'adaptive');
  assert.equal(edited.parameters.duration, -1);

  // 端到端请求确认发送 doubao-seedance-2-6-flash-261215 与 480p / MOV / 尾帧参数
  const f = await fixture(); t.after(() => f.close());
  const imgAsset = await (await fetch(`${f.base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png() })).json();
  const created = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: SEEDANCE_26_FLASH_ID,
    prompt: '高速生成雨后森林阳光穿过树冠',
    assetIds: [imgAsset.id],
    parameters: { mode: 'reference', ratio: '16:9', resolution: '480p', duration: 6, output_format: 'mov', return_last_frame: true },
  });
  assert.equal(created.status, 202);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  assert.equal(f.calls[0].body.model, SEEDANCE_26_FLASH_ID);
  assert.equal(f.calls[0].body.resolution, '480p');
  assert.equal(f.calls[0].body.output_format, 'mov');
  assert.equal(f.calls[0].body.return_last_frame, true);
  assert.equal(f.calls[0].body.omni_reference_task_type, 'reference');
  assert.equal(done.conversations[0].runs[0].modelName, 'Seedance 2.6 Flash');
  assert.equal(done.conversations[0].runs[0].result.output_format, 'mov');
});
