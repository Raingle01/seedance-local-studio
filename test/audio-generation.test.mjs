import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAudioGeneration } from '../server/app.mjs';
import { AUDIO_MODELS, DEFAULT_AUDIO_MODEL, DEFAULT_IMAGE_MODEL, MODELS } from '../public/models.js';
import { fixture, mp3, png, request, waitForState, wav } from './helpers.mjs';

const audioInput = (extra = {}) => ({
  requestId: randomUUID(),
  model: DEFAULT_AUDIO_MODEL,
  prompt: '温柔女声说道：“欢迎来到即刻声音工作台。”背景伴随轻柔的钢琴配乐。',
  ...extra,
});

async function uploadAudio(f, bytes = wav(3), mime = 'audio/wav', filename = 'sample.wav', duration = 5) {
  const response = await fetch(`${f.base}/api/uploads/audio`, {
    method: 'POST',
    headers: { 'Content-Type': mime, 'X-File-Name': encodeURIComponent(filename), 'X-Audio-Duration': String(duration) },
    body: bytes,
  });
  return { status: response.status, data: await response.json() };
}

test('validateAudioGeneration 严格校验四类任务约束、互斥素材、采样率与翻配配置', () => {
  const img = { id: 'img-1', kind: 'image', size: 1024 * 1024, width: 800, height: 800 };
  const bigImg = { id: 'img-big', kind: 'image', size: 11 * 1024 * 1024, width: 800, height: 800 };
  const vid = { id: 'vid-1', kind: 'video', size: 10 * 1024 * 1024, duration: 12, width: 1280, height: 720, remoteUrl: 'https://example.com/clip.mp4' };
  const shortVid = { id: 'vid-short', kind: 'video', size: 2 * 1024 * 1024, duration: 2, width: 1280, height: 720, remoteUrl: 'https://example.com/short.mp4' };
  const auds = Array.from({ length: 7 }, (_, i) => ({ id: `aud-${i}`, kind: 'audio', size: 1024 * 1024, duration: 10 }));
  const longAud = { id: 'aud-long', kind: 'audio', size: 20 * 1024 * 1024, duration: 120 };
  const voice = { id: 'voice-1', kind: 'voice', voiceUri: 'speaker://zh_female_vv_uranus_bigtts', size: 0 };
  const uploads = [img, bigImg, vid, shortVid, ...auds, longAud, voice];

  // 文生音频默认参数
  const t2a = validateAudioGeneration(audioInput(), uploads);
  assert.equal(t2a.parameters.taskType, 'generate');
  assert.equal(t2a.parameters.output_format, 'wav');
  assert.equal(t2a.parameters.sample_rate, 44100);

  // 文生音频必填提示词
  assert.throws(() => validateAudioGeneration(audioInput({ prompt: '' }), uploads), /提示词/);

  // 图片不能与音频、音色或视频同时传入
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['img-1', 'aud-0'] }), uploads), /不能与/);
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['img-1', 'voice-1'] }), uploads), /不能与/);
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['img-1', 'vid-1'] }), uploads), /不能与/);
  // 图片超过 10MB 拒绝
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['img-big'] }), uploads), /10MB/);
  // 音频 + 音色合计超过 6 段拒绝
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['aud-0', 'aud-1', 'aud-2', 'aud-3', 'aud-4', 'aud-5', 'voice-1'] }), uploads), /6 段/);
  // TAV2A（1 视频 + 5 音频 + 1 音色）合法
  assert.equal(validateAudioGeneration(audioInput({ assetIds: ['vid-1', 'aud-0', 'aud-1', 'aud-2', 'aud-3', 'aud-4', 'voice-1'] }), uploads).assets.length, 7);
  // 参考视频不足 4 秒拒绝
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['vid-short'] }), uploads), /4–360/);

  // ogg_opus 仅支持 48000 Hz
  assert.equal(validateAudioGeneration(audioInput({ parameters: { output_format: 'ogg_opus' } }), uploads).parameters.sample_rate, 48000);
  assert.throws(() => validateAudioGeneration(audioInput({ parameters: { output_format: 'ogg_opus', sample_rate: 44100 } }), uploads), /48000/);

  // 输出成品视频时禁止调整语速
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['vid-1'], parameters: { include_video: true, speech_rate: 15 } }), uploads), /音画不同步/);

  // 音频分轨：允许大体积/长音频（≤90MB、2–360s），拒绝图片/音色/语速调节/字幕
  const sep = validateAudioGeneration(audioInput({ assetIds: ['aud-long'], parameters: { taskType: 'separate' } }), uploads);
  assert.equal(sep.parameters.taskType, 'separate');
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['voice-1'], parameters: { taskType: 'separate' } }), uploads), /音频分轨/);
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['aud-long'], parameters: { taskType: 'separate', speech_rate: 10 } }), uploads), /不支持调节/);
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['aud-long'], parameters: { taskType: 'separate', include_subtitles_srt: true } }), uploads), /不支持输出字幕/);

  // 视频翻配：不允许文本提示词，必须 1 视频 + 有效目标语种，glossaries 与 custom_subtitle 互斥
  const dub = validateAudioGeneration({
    requestId: randomUUID(),
    model: DEFAULT_AUDIO_MODEL,
    prompt: '',
    assetIds: ['vid-1'],
    parameters: { taskType: 'dubbing', target_language: 'fr', dialogue_enhancement: 'medium', glossaries: [{ source: '火山方舟', target: 'ModelArk' }], include_video: true, include_subtitles_srt: true, include_subtitles_source_srt: true },
  }, uploads);
  assert.equal(dub.parameters.target_language, 'fr');
  assert.equal(dub.parameters.glossaries.length, 1);
  assert.throws(() => validateAudioGeneration(audioInput({ assetIds: ['vid-1'], parameters: { taskType: 'dubbing', target_language: 'fr' } }), uploads), /不支持传入文本提示词/);
  assert.throws(() => validateAudioGeneration({ requestId: randomUUID(), prompt: '', assetIds: ['vid-1'], parameters: { taskType: 'dubbing', target_language: 'xx' } }, uploads), /目标语言/);
  assert.throws(() => validateAudioGeneration({
    requestId: randomUUID(),
    prompt: '',
    assetIds: ['vid-1'],
    parameters: { taskType: 'dubbing', target_language: 'en', glossaries: [{ source: '方舟' }], custom_subtitle_url: 'https://example.com/sub.srt' },
  }, uploads), /互斥/);
});

test('文生音频端到端：调用同步 /contents/generations、保存本地音频与字幕、支持 Range 与重启恢复', async t => {
  const sampleWav = wav(2);
  const f = await fixture({ audio: sampleWav }); t.after(() => f.close());
  const body = audioInput({
    parameters: {
      taskType: 'generate',
      output_format: 'wav',
      sample_rate: 44100,
      speech_rate: 10,
      loudness_rate: 5,
      pitch_rate: -2,
      include_subtitles_srt: true,
      include_subtitles_jsonl: true,
      watermark: true,
    },
  });
  const created = await request(f.base, '/api/generations', body);
  assert.equal(created.status, 202);
  assert.equal(created.data.run.kind, 'audio');
  // 相同 requestId 保持幂等
  assert.equal((await request(f.base, '/api/generations', body)).data.run.id, created.data.run.id);

  const state = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  const run = state.conversations[0].runs[0];
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, '/api/v3/contents/generations');
  assert.equal(f.calls[0].authorization, 'Bearer test-key-not-real');
  assert.deepEqual(f.calls[0].body, {
    model: DEFAULT_AUDIO_MODEL,
    content: [{ type: 'text', text: body.prompt }],
    output_format: 'wav',
    audio_config: { sample_rate: 44100, speech_rate: 10, loudness_rate: 5, pitch_rate: -2 },
    include: ['subtitles.srt', 'subtitles.jsonl'],
    watermark: true,
  });
  assert.equal(run.status, 'succeeded');
  assert.equal(run.taskId, undefined);
  assert.equal(run.result.audios.length, 1);
  assert.equal(run.result.subtitles.length, 2);
  assert.equal(run.result.usage.final_duration_ms, 5200);

  // 下载本地音频、校验字节、权限与 Range 播放支持
  const download = await fetch(`${f.base}${run.result.audios[0].localUrl}?download=1`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'audio/wav');
  assert.match(download.headers.get('content-disposition'), /attachment; filename="seedaudio-/);
  assert.equal(Buffer.from(await download.arrayBuffer()).equals(sampleWav), true);
  assert.equal((await stat(join(f.dataDir, 'audios', run.result.audios[0].filename))).mode & 0o777, 0o600);

  const rangeRes = await fetch(`${f.base}${run.result.audios[0].localUrl}`, { headers: { Range: 'bytes=0-15' } });
  assert.equal(rangeRes.status, 206);
  assert.equal((await rangeRes.arrayBuffer()).byteLength, 16);

  // 字幕文件本地可读
  const srtRes = await fetch(`${f.base}${run.result.subtitles[0].localUrl}`);
  assert.equal(srtRes.status, 200);
  assert.match(await srtRes.text(), /Seed Audio 1\.5/);

  // 重启后记录完整保留，不重复请求方舟
  await f.restart();
  const restored = (await request(f.base, '/api/state', undefined, 'GET')).data;
  assert.equal(restored.conversations[0].runs[0].result.audios[0].localUrl, run.result.audios[0].localUrl);
  assert.equal(f.calls.length, 1);
});

test('音频上传、预置音色、Files API 注册音色与多模态参考生音频（含音频复用）', async t => {
  const f = await fixture(); t.after(() => f.close());

  // 拒绝非法音频 MIME 或伪造文件头
  const badMime = await fetch(`${f.base}/api/uploads/audio`, { method: 'POST', headers: { 'Content-Type': 'audio/flac' }, body: wav(1) });
  assert.equal(badMime.status, 415);
  const badHeader = await fetch(`${f.base}/api/uploads/audio`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: 'not-a-wav-file' });
  assert.equal(badHeader.status, 400);

  // 上传 WAV 和 MP3 参考音频
  const wavUpload = await uploadAudio(f, wav(2), 'audio/wav', 'host.wav', 6.5);
  assert.equal(wavUpload.status, 201);
  assert.equal(wavUpload.data.kind, 'audio');
  const mp3Upload = await uploadAudio(f, mp3(256), 'audio/mpeg', 'guest.mp3', 4.2);
  assert.equal(mp3Upload.status, 201);

  // 添加预置音色 speaker://
  const preset = await request(f.base, '/api/uploads/voice', { uri: 'speaker://zh_female_vv_uranus_bigtts', name: 'Vivi 2.0' });
  assert.equal(preset.status, 201);
  assert.equal(preset.data.kind, 'voice');
  assert.equal(preset.data.voiceUri, 'speaker://zh_female_vv_uranus_bigtts');

  // 通过方舟 Files API 注册永久自有音色 file-v-...
  const regRes = await fetch(`${f.base}/api/voices/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'audio/wav',
      'X-File-Name': encodeURIComponent('narrator.wav'),
      'X-Voice-Description': encodeURIComponent('中文青年女性，温柔'),
      'X-Audio-Duration': '8',
    },
    body: wav(2),
  });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  assert.match(reg.voice.id, /^file-v-/);
  assert.equal(reg.asset.voiceUri, `file://${reg.voice.id}`);
  assert.equal(f.fileCalls.length, 1);
  assert.equal(f.fileCalls[0].record.purpose, 'voice');

  // 确认 /api/state 返回已注册音色
  const stateWithVoice = (await request(f.base, '/api/state', undefined, 'GET')).data;
  assert.equal(stateWithVoice.voices.length, 1);

  // 组合提交：本地 WAV + MP3 + 预置音色 + 自有注册音色
  const created = await request(f.base, '/api/generations', audioInput({
    prompt: '@音频1、@音频2、@音频3、@音频4 轮流打招呼：“大家好！”',
    assetIds: [wavUpload.data.id, mp3Upload.data.id, preset.data.id, reg.asset.id],
  }));
  assert.equal(created.status, 202);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  const content = f.calls[0].body.content;
  assert.equal(content.length, 5);
  assert.equal(content[0].type, 'text');
  assert.match(content[1].audio_url.url, /^data:audio\/wav;base64,/);
  assert.equal(content[1].role, 'reference_audio');
  assert.match(content[2].audio_url.url, /^data:audio\/mp3;base64,/);
  assert.equal(content[2].role, 'reference_audio');
  assert.equal(content[3].audio_url.url, 'speaker://zh_female_vv_uranus_bigtts');
  assert.equal(content[4].audio_url.url, `file://${reg.voice.id}`);

  // 图片与视频模型应拒绝音频与音色素材
  assert.equal((await request(f.base, '/api/generations', { requestId: randomUUID(), model: DEFAULT_IMAGE_MODEL, prompt: 'test', assetIds: [wavUpload.data.id] })).status, 400);
  assert.equal((await request(f.base, '/api/generations', { requestId: randomUUID(), model: MODELS[0].id, prompt: 'test', assetIds: [preset.data.id] })).status, 400);

  // 将生成的音频转为参考音频继续复用
  const run = done.conversations[0].runs[0];
  const refAudio = await request(f.base, `/api/tasks/${run.id}/reference`, { kind: 'audio', trackIndex: 0 });
  assert.equal(refAudio.status, 200);
  assert.equal(refAudio.data.kind, 'audio');
  assert.equal(refAudio.data.mime, 'audio/wav');

  // 删除已注册的自有音色会同步调用方舟 DELETE /files/:id
  const delVoice = await request(f.base, `/api/voices/${reg.voice.id}`, undefined, 'DELETE');
  assert.equal(delVoice.status, 200);
  assert.equal(f.fileCalls.at(-1).method, 'DELETE');
  assert.equal((await request(f.base, '/api/state', undefined, 'GET')).data.voices.length, 0);
});

test('音频分轨输出多条分类音轨并支持单轨引用，且不发送语速/音量/音调参数', async t => {
  const f = await fixture(); t.after(() => f.close());
  const uploaded = await uploadAudio(f, wav(3), 'audio/wav', 'mix.wav', 45);
  assert.equal(uploaded.status, 201);

  const created = await request(f.base, '/api/generations', audioInput({
    prompt: '请将这段音频分成三轨：人声一轨；背景音乐一轨；音效一轨。',
    assetIds: [uploaded.data.id],
    parameters: { taskType: 'separate', output_format: 'wav', sample_rate: 48000 },
  }));
  assert.equal(created.status, 202);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  const payload = f.calls[0].body;
  assert.equal(payload.content[1].role, 'separate_audio');
  assert.deepEqual(payload.audio_config, { sample_rate: 48000 });
  assert.equal(payload.include, undefined);

  const run = done.conversations[0].runs[0];
  assert.equal(run.result.audios.length, 3);
  assert.deepEqual(run.result.audios.map(a => a.type), ['speaker', 'bgm', 'sfx']);
  assert.ok(run.result.audios.every(a => a.localUrl && a.filename));

  // 引用第 2 条分轨（bgm）
  const refTrack = await request(f.base, `/api/tasks/${run.id}/reference`, { kind: 'audio', trackIndex: 1 });
  assert.equal(refTrack.status, 200);
  assert.equal(refTrack.data.kind, 'audio');
});

test('Seedance 视频一键对接 Seed Audio 1.5 视频翻配（输出翻配视频与双语字幕）并支持彻底清理文件', async t => {
  const f = await fixture(); t.after(() => f.close());
  // 1. 先生成一条 Seedance 视频
  const vidCreated = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    model: MODELS[0].id,
    prompt: '海边日出，一位青年微笑着介绍咖啡',
    parameters: { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 6, generate_audio: true, watermark: false },
  });
  assert.equal(vidCreated.status, 202);
  const vidDone = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  const videoRun = vidDone.conversations[0].runs[0];

  // 2. 通过 /reference 获取 24 小时内免上传对象存储的方舟直用视频引用
  const vidRef = await request(f.base, `/api/tasks/${videoRun.id}/reference`);
  assert.equal(vidRef.status, 200);
  assert.equal(vidRef.data.remoteSource, 'ark');

  // 3. 在同一会话发起 Seed Audio 1.5 视频翻配任务（中文 -> 法语）
  const dubCreated = await request(f.base, '/api/generations', {
    requestId: randomUUID(),
    conversationId: vidCreated.data.conversationId,
    model: DEFAULT_AUDIO_MODEL,
    prompt: '',
    assetIds: [vidRef.data.id],
    parameters: {
      taskType: 'dubbing',
      target_language: 'fr',
      dialogue_enhancement: 'medium',
      glossaries: [{ source: '火山方舟', target: 'ModelArk' }],
      output_format: 'wav',
      sample_rate: 44100,
      include_video: true,
      include_subtitles_srt: true,
      include_subtitles_source_srt: true,
      watermark: false,
    },
  });
  assert.equal(dubCreated.status, 202);
  const dubDone = await waitForState(f, s => s.conversations[0]?.runs[1]?.result?.cacheStatus === 'saved');
  const dubCall = f.calls.find(c => c.path === '/api/v3/contents/generations');
  assert.ok(dubCall);
  // 视频翻配不包含 text 元素，仅传 dubbing_video
  assert.equal(dubCall.body.content.length, 1);
  assert.equal(dubCall.body.content[0].type, 'video_url');
  assert.equal(dubCall.body.content[0].role, 'dubbing_video');
  assert.deepEqual(dubCall.body.dubbing_config, {
    target_language: 'fr',
    dialogue_enhancement: 'medium',
    glossaries: [{ source: '火山方舟', target: 'ModelArk' }],
  });
  assert.deepEqual(dubCall.body.include, ['video_url', 'subtitles.srt', 'subtitles_source.srt']);
  assert.deepEqual(dubCall.body.audio_config, { sample_rate: 44100 });

  const dubRun = dubDone.conversations[0].runs[1];
  assert.ok(dubRun.result.videoLocalUrl);
  assert.equal(dubRun.result.subtitles.length, 1);
  assert.equal(dubRun.result.subtitlesSource.length, 1);

  // 确认本地音频、翻配视频、译文/原文字幕文件均已落地并可通过本地服务访问
  const audioPath = join(f.dataDir, 'audios', dubRun.result.audios[0].filename);
  const videoPath = join(f.dataDir, 'audios', dubRun.result.videoFilename);
  const subPath = join(f.dataDir, 'audios', dubRun.result.subtitles[0].filename);
  const srcSubPath = join(f.dataDir, 'audios', dubRun.result.subtitlesSource[0].filename);
  for (const filePath of [audioPath, videoPath, subPath, srcSubPath]) await stat(filePath);
  assert.equal((await fetch(`${f.base}${dubRun.result.videoLocalUrl}`)).status, 200);
  assert.equal((await fetch(`${f.base}${dubRun.result.subtitlesSource[0].localUrl}`)).status, 200);

  // 清空全部记录应一并删除所有 .data/audios/ 产物
  const cleared = await request(f.base, '/api/conversations', undefined, 'DELETE');
  assert.equal(cleared.status, 200);
  for (const filePath of [audioPath, videoPath, subPath, srcSubPath]) {
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
  }
});

test('音频中断、超时、保存重试、自定义接入点与重启保护', async t => {
  // 1. 手动中断进行中的音频生成会中止 HTTP 请求并解锁会话删除
  const fCancel = await fixture({ audioDelay: 5000 }); t.after(() => fCancel.close());
  const c = await request(fCancel.base, '/api/generations', audioInput());
  await waitForState(fCancel, s => fCancel.calls.length === 1 && s.conversations[0]?.runs[0]?.status === 'running');
  const cancelled = await request(fCancel.base, `/api/tasks/${c.data.run.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.cancelMode, 'local');
  assert.match(cancelled.data.cancelMessage, /同步请求/);
  await waitForState(fCancel, () => fCancel.audioAborts === 1);
  assert.equal((await request(fCancel.base, `/api/conversations/${c.data.conversationId}`, undefined, 'DELETE')).status, 200);

  // 2. 超时不重试且不支持视频任务 ID 恢复或轮询刷新
  const fTimeout = await fixture({ audioDelay: 250, audioTimeout: 60 }); t.after(() => fTimeout.close());
  await request(fTimeout.base, '/api/generations', audioInput());
  const timedOut = await waitForState(fTimeout, s => s.conversations[0]?.runs[0]?.status === 'unknown');
  const runId = timedOut.conversations[0].runs[0].id;
  assert.equal((await request(fTimeout.base, `/api/tasks/${runId}/recover`, { taskId: 'cgt-test' })).status, 400);
  assert.equal((await request(fTimeout.base, `/api/tasks/${runId}/refresh`)).status, 400);
  await fTimeout.restart();
  assert.equal(fTimeout.calls.length, 1);

  // 3. 保存失败后重试 /cache 仅重新下载，不重新调用生成接口；自定义 ep- 接入点按音频模型路由
  const fCache = await fixture(); t.after(() => fCache.close());
  fCache.failAudioDownload(true);
  const cfg = await request(fCache.base, '/api/settings', { model: 'ep-audio-custom', modelProfile: DEFAULT_AUDIO_MODEL }, 'PUT');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.models.at(-1).kind, 'audio');
  await request(fCache.base, '/api/generations', audioInput({ model: 'ep-audio-custom' }));
  const failedCache = await waitForState(fCache, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'failed');
  assert.equal(fCache.calls[0].body.model, 'ep-audio-custom');
  assert.equal(fCache.calls[0].path, '/api/v3/contents/generations');
  fCache.failAudioDownload(false);
  await request(fCache.base, `/api/tasks/${failedCache.conversations[0].runs[0].id}/cache`);
  await waitForState(fCache, s => s.conversations[0]?.runs[0]?.result?.cacheStatus === 'saved');
  assert.equal(fCache.calls.length, 1);
  assert.equal(fCache.audioDownloads, 2);

  // 4. 明确业务错误返回 failed
  const fErr = await fixture(); t.after(() => fErr.close());
  await request(fErr.base, '/api/generations', audioInput({ prompt: '[fail] 测试失败' }));
  const errState = await waitForState(fErr, s => s.conversations[0]?.runs[0]?.status === 'failed');
  assert.equal(errState.conversations[0].runs[0].error.code, 'AudioGenerationFailed');
});
