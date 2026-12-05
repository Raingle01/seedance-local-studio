import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAtempoFilters,
  buildDuckingVolumeExpr,
  canUseSmartCopy,
  computeTimelineLayout,
  validateProjectPatch,
} from '../server/editor.mjs';
import { fixture, request, wav } from './helpers.mjs';

const execFileAsync = promisify(execFile);

async function makeTestMp4(durationSec = 3, withAudio = true) {
  const dir = await mkdtemp(join(tmpdir(), 'seedance-mp4-'));
  const out = join(dir, 'sample.mp4');
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=${durationSec}:size=320x180:rate=25`,
    ...(withAudio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSec}:sample_rate=44100`] : []),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ...(withAudio ? ['-c:a', 'aac', '-b:a', '96k'] : []),
    '-movflags', '+faststart',
    out,
  ];
  try {
    await execFileAsync('ffmpeg', args);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function probeBuffer(bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'seedance-probe-'));
  const file = join(dir, 'out.mp4');
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(file, bytes);
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      file,
    ]);
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForProject(base, projectId, predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/editor/projects/${projectId}`);
    const data = await res.json();
    if (predicate(data)) return data;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for editor project state');
}

test('剪辑核心纯函数：atempo 级联、原声闪避包络、Smart Copy 与工程校验', () => {
  assert.deepEqual(buildAtempoFilters(1), []);
  assert.deepEqual(buildAtempoFilters(1.25), ['atempo=1.2500']);
  assert.deepEqual(buildAtempoFilters(2.5), ['atempo=2.0', 'atempo=1.2500']);
  assert.deepEqual(buildAtempoFilters(0.4), ['atempo=0.5', 'atempo=0.8000']);

  assert.equal(buildDuckingVolumeExpr([]), null);
  const singleExpr = buildDuckingVolumeExpr([{ start: 1, end: 3, gain: 0.2 }]);
  assert.match(singleExpr, /^if\(between\(t,1,3\),max\(0\.2,/);
  const multiExpr = buildDuckingVolumeExpr([
    { start: 1, end: 3, gain: 0.2 },
    { start: 2, end: 4, gain: 0 },
  ]);
  assert.ok(multiExpr.startsWith('min('));

  const layout = computeTimelineLayout([
    { id: 'c1', mediaId: 'm1', sourceStart: 0.5, sourceEnd: 2.5, volume: 1, muted: false },
    { id: 'c2', mediaId: 'm1', sourceStart: 3, sourceEnd: 4.5, volume: 1, muted: false },
  ]);
  assert.equal(layout.totalDuration, 3.5);
  assert.equal(layout.items[0].timelineStart, 0);
  assert.equal(layout.items[0].timelineEnd, 2);
  assert.equal(layout.items[1].timelineStart, 2);
  assert.equal(layout.items[1].timelineEnd, 3.5);

  const mediaMap = new Map([['m1', { id: 'm1', filename: 'a.mp4', status: 'ready', duration: 5 }]]);
  assert.equal(canUseSmartCopy({ videoClips: [{ id: 'c1', mediaId: 'm1', sourceStart: 0, sourceEnd: 5 }] }, mediaMap), true);
  assert.equal(canUseSmartCopy({ videoClips: [{ id: 'c1', mediaId: 'm1', sourceStart: 0.5, sourceEnd: 5 }] }, mediaMap), false);
  assert.equal(canUseSmartCopy({
    videoClips: [
      { id: 'c1', mediaId: 'm1', sourceStart: 0, sourceEnd: 2 },
      { id: 'c2', mediaId: 'm1', sourceStart: 2, sourceEnd: 5 },
    ],
  }, mediaMap), false);

  const existing = {
    id: 'p1',
    title: '旧标题',
    media: [{ id: 'm1', duration: 10 }],
    videoClips: [{ id: 'v1', mediaId: 'm1', sourceStart: 0, sourceEnd: 10, volume: 1, muted: false }],
    dubClips: [{ id: 'd1', startTime: 1, targetStart: 1, targetEnd: 3, trimStart: 0, trimEnd: 2, playbackRate: 1, volume: 1, muted: false, duckingMode: 'duck', duckingLevel: 0.2, activeTakeId: 't1', takes: [{ id: 't1', duration: 2 }] }],
    exports: [],
  };
  const patched = validateProjectPatch({
    title: '新剪辑项目',
    dubClips: [{ id: 'd1', playbackRate: 1.35, duckingMode: 'mute', startTime: 1.5 }],
  }, existing);
  assert.equal(patched.title, '新剪辑项目');
  assert.equal(patched.dubClips[0].playbackRate, 1.35);
  assert.equal(patched.dubClips[0].duckingMode, 'mute');
  assert.throws(() => validateProjectPatch({ dubClips: [{ id: 'forged-id' }] }, existing), /不能直接伪造/);
});

test('剪辑工作台端到端：上传视频、预处理雪碧图与波形、AI 段落配音、变速贴合、Smart Copy 与硬件拼接导出', async () => {
  const mp4Bytes = await makeTestMp4(3, true);
  const dubAudioBytes = wav(2.4, 24000); // 2.4 秒配音，刻意超出 1.5 秒选区，验证自然语速与变速贴合
  const f = await fixture({ video: mp4Bytes, audio: dubAudioBytes, audioDelay: 20 });
  try {
    // 1. 硬件能力探测
    const capsRes = await fetch(`${f.base}/api/editor/capabilities`);
    assert.equal(capsRes.status, 200);
    const caps = await capsRes.json();
    assert.equal(caps.ffmpeg, true);
    assert.equal(caps.ffprobe, true);

    // 2. 创建项目并上传本地 MP4
    const created = await request(f.base, '/api/editor/projects', { title: '测试配音剪辑' });
    assert.equal(created.status, 201);
    const projectId = created.data.id;

    const uploadRes = await fetch(`${f.base}/api/editor/projects/${projectId}/media/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('demo.mp4') },
      body: mp4Bytes,
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();
    assert.equal(uploaded.media.width, 320);
    assert.equal(uploaded.media.height, 180);
    assert.equal(uploaded.media.hasAudio, true);
    assert.ok(Math.abs(uploaded.media.duration - 3) < 0.2);

    // 等待后台生成缩略图雪碧图和二进制波形峰值
    const readyMediaProject = await waitForProject(
      f.base,
      projectId,
      p => Boolean(p.media[0]?.filmstrip?.url && p.media[0]?.peaksUrl),
    );
    const spriteRes = await fetch(`${f.base}${readyMediaProject.media[0].filmstrip.url}`);
    assert.equal(spriteRes.status, 200);
    assert.ok((await spriteRes.arrayBuffer()).byteLength > 200);
    const peaksRes = await fetch(`${f.base}${readyMediaProject.media[0].peaksUrl}`);
    assert.equal(peaksRes.status, 200);
    assert.ok((await peaksRes.arrayBuffer()).byteLength >= 50);

    // 3. 选中 0.5s – 2.0s 段落，输入文字并选择预置音色生成配音
    const dubStart = await request(f.base, `/api/editor/projects/${projectId}/dub`, {
      startTime: 0.5,
      endTime: 2.0,
      text: '这段画面配上清晰自然的中文旁白。',
      voiceUri: 'speaker://zh_female_vv_uranus_bigtts',
      voiceName: 'Vivi 2.0',
      speechRate: 0,
      loudnessRate: 0,
      pitchRate: 0,
      duckingMode: 'duck',
      duckingLevel: 0.2,
    });
    assert.equal(dubStart.status, 202);
    const dubClipId = dubStart.data.clip.id;

    const dubbedProject = await waitForProject(
      f.base,
      projectId,
      p => p.dubClips.some(c => c.id === dubClipId && c.status === 'ready'),
    );
    const dubClip = dubbedProject.dubClips.find(c => c.id === dubClipId);
    assert.equal(dubClip.playbackRate, 1); // 默认保留自然语速
    assert.equal(dubClip.takes.length, 1);
    assert.ok(dubClip.takes[0].duration >= 2.2);
    assert.ok(dubClip.takes[0].peaksUrl);

    // 验证发往方舟 /contents/generations 的请求带上了音色与提示词
    const audioCall = f.calls.find(c => c.path === '/api/v3/contents/generations');
    assert.ok(audioCall);
    assert.ok(audioCall.body.content.some(item => item.role === 'reference_audio' && item.audio_url?.url === 'speaker://zh_female_vv_uranus_bigtts'));

    // 4. 模拟点击“一键变速贴合”（将 2.4s 贴合进 1.5s 选区 -> 1.6x）
    const fitRes = await request(f.base, `/api/editor/projects/${projectId}`, {
      dubClips: [{ ...dubClip, playbackRate: 1.6 }],
    }, 'PUT');
    assert.equal(fitRes.status, 200);
    assert.equal(fitRes.data.dubClips[0].playbackRate, 1.6);

    // 5. Smart Copy 零重编码视频直通 + 混音导出
    const exp1Start = await request(f.base, `/api/editor/projects/${projectId}/export`, { label: '无损直通成品' });
    assert.equal(exp1Start.status, 202);
    assert.equal(exp1Start.data.exportRecord.smartCopy, true);
    assert.equal(exp1Start.data.exportRecord.encoder, 'copy');

    const exp1Done = await waitForProject(
      f.base,
      projectId,
      p => p.exports.some(e => e.id === exp1Start.data.exportRecord.id && e.status === 'succeeded'),
    );
    const rec1 = exp1Done.exports.find(e => e.id === exp1Start.data.exportRecord.id);
    assert.ok(rec1.size > 1000);

    // 验证导出文件支持下载头与 Range 请求，并用 ffprobe 验证真实 MP4 完整性
    const dlRes = await fetch(`${f.base}${rec1.url}?download=1`);
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') || '', /attachment; filename="seedance-edit-/);
    const out1Bytes = Buffer.from(await dlRes.arrayBuffer());
    const probe1 = await probeBuffer(out1Bytes);
    assert.ok(probe1.streams.some(s => s.codec_type === 'video'));
    assert.ok(probe1.streams.some(s => s.codec_type === 'audio' && s.codec_name === 'aac'));
    assert.ok(Math.abs(Number(probe1.format.duration) - 3) < 0.25);

    const rangeRes = await fetch(`${f.base}${rec1.url}`, { headers: { Range: 'bytes=0-127' } });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 128);

    // 6. 分割裁切多片段拼接 + 硬件加速导出（两段各 1.0s -> 总长 2.0s）
    const origMediaId = exp1Done.media[0].id;
    const cutRes = await request(f.base, `/api/editor/projects/${projectId}`, {
      videoClips: [
        { id: 'seg-a', mediaId: origMediaId, sourceStart: 0.2, sourceEnd: 1.2, volume: 1, muted: false },
        { id: 'seg-b', mediaId: origMediaId, sourceStart: 1.8, sourceEnd: 2.8, volume: 0.8, muted: false },
      ],
    }, 'PUT');
    assert.equal(cutRes.status, 200);

    const exp2Start = await request(f.base, `/api/editor/projects/${projectId}/export`, { label: '多段剪辑成品' });
    assert.equal(exp2Start.status, 202);
    assert.equal(exp2Start.data.exportRecord.smartCopy, false);

    const exp2Done = await waitForProject(
      f.base,
      projectId,
      p => p.exports.some(e => e.id === exp2Start.data.exportRecord.id && e.status === 'succeeded'),
    );
    const rec2 = exp2Done.exports.find(e => e.id === exp2Start.data.exportRecord.id);
    const out2Bytes = Buffer.from(await (await fetch(`${f.base}${rec2.url}`)).arrayBuffer());
    const probe2 = await probeBuffer(out2Bytes);
    assert.ok(Math.abs(Number(probe2.format.duration) - 2.0) < 0.25);

    // 7. 服务重启后项目与历史导出完整持久化
    await f.restart();
    const afterRestart = await (await fetch(`${f.base}/api/editor/projects/${projectId}`)).json();
    assert.equal(afterRestart.exports.filter(e => e.status === 'succeeded').length, 2);

    // 8. 未登记的任意剪辑路径被拒绝（防越权）
    const illegalRes = await fetch(`${f.base}/media/editor/exports/nonexistent.mp4`);
    assert.equal(illegalRes.status, 404);

    // 9. 删除项目时清理专属文件
    const delRes = await request(f.base, `/api/editor/projects/${projectId}`, undefined, 'DELETE');
    assert.equal(delRes.status, 200);
    await assert.rejects(() => stat(join(f.dataDir, 'editor', 'exports', rec1.filename)));
  } finally {
    await f.close();
  }
});

test('从创作工作台历史视频一键零拷贝导入剪辑项目，删除项目不影响原视频', async () => {
  const mp4Bytes = await makeTestMp4(2, false); // 无原声视频，同时验证无音轨拼接补静音
  const f = await fixture({ video: mp4Bytes, pollInterval: 20 });
  try {
    // 在创作工作台生成一条视频
    const gen = await request(f.base, '/api/generations', {
      requestId: 'editor-import-run-test-001',
      prompt: '一段极简海边日落镜头',
      parameters: { mode: 'reference', ratio: '16:9', resolution: '720p', duration: 5, generate_audio: false, watermark: false },
    });
    assert.equal(gen.status, 202);
    const runId = gen.data.run.id;

    // 等待视频缓存到本机 .data/videos/
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = await (await fetch(`${f.base}/api/state`)).json();
      const run = state.conversations.flatMap(c => c.runs).find(r => r.id === runId);
      if (run?.result?.localUrl) break;
      await new Promise(r => setTimeout(r, 25));
    }

    // 创建剪辑项目并一键导入该历史视频
    const created = await request(f.base, '/api/editor/projects', { title: '导入历史视频测试', importRunId: runId });
    assert.equal(created.status, 201);
    assert.equal(created.data.media.length, 1);
    assert.equal(created.data.media[0].sourceType, 'run-video');
    assert.equal(created.data.media[0].hasAudio, false);
    assert.equal(created.data.videoClips.length, 1);

    // 无原声视频导出也应成功并输出规范化 MP4
    const exp = await request(f.base, `/api/editor/projects/${created.data.id}/export`, { label: '无声视频导出' });
    assert.equal(exp.status, 202);
    const expDone = await waitForProject(
      f.base,
      created.data.id,
      p => p.exports.some(e => e.id === exp.data.exportRecord.id && e.status === 'succeeded'),
    );
    assert.equal(expDone.exports[0].status, 'succeeded');

    // 删除剪辑项目后，创作工作台的原始视频文件必须完好无损
    const del = await request(f.base, `/api/editor/projects/${created.data.id}`, undefined, 'DELETE');
    assert.equal(del.status, 200);
    const origStat = await stat(join(f.dataDir, 'videos', `${runId}.mp4`));
    assert.equal(origStat.size, mp4Bytes.length);
  } finally {
    await f.close();
  }
});

test('音色试听：预置音色按需生成并永久本地缓存（并发去重 + 重启复用），注册克隆音色直接零费用试听原声', async () => {
  const sampleWav = wav(2.5, 16000);
  const f = await fixture({ audio: sampleWav, audioDelay: 30 });
  try {
    // 1. 非法 URI 拦截
    const invalid = await request(f.base, '/api/voices/preview', { uri: 'http://evil.com/a.mp3' });
    assert.equal(invalid.status, 400);

    // 2. 预置音色并发请求去重：两次并发只触发 1 次上游生成
    const uri = 'speaker://zh_female_vv_uranus_bigtts';
    const [p1, p2] = await Promise.all([
      request(f.base, '/api/voices/preview', { uri }),
      request(f.base, '/api/voices/preview', { uri }),
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.equal(p1.data.url, p2.data.url);
    assert.equal(f.calls.filter(c => c.path === '/api/v3/contents/generations').length, 1);

    // 校验音频可播放并支持 Range
    const audioRes = await fetch(`${f.base}${p1.data.url}`, { headers: { Range: 'bytes=0-63' } });
    assert.equal(audioRes.status, 206);
    assert.equal((await audioRes.arrayBuffer()).byteLength, 64);

    // 3. 二次调用与服务重启后均直接命中本地永久缓存（零重复上游调用）
    await f.restart();
    const p3 = await request(f.base, '/api/voices/preview', { uri });
    assert.equal(p3.status, 200);
    assert.equal(p3.data.cached, true);
    assert.equal(p3.data.url, p1.data.url);
    assert.equal(f.calls.filter(c => c.path === '/api/v3/contents/generations').length, 1);

    // 4. 注册自有克隆音色后，直接零 API 费用播放上传的原始人声样本
    const regRes = await fetch(`${f.base}/api/voices/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'X-File-Name': encodeURIComponent('my_voice.wav'),
        'X-Voice-Description': encodeURIComponent('测试克隆音色'),
        'X-Audio-Duration': '2.5',
      },
      body: sampleWav,
    });
    assert.equal(regRes.status, 201);
    const registered = await regRes.json();
    const customPreview = await request(f.base, '/api/voices/preview', { uri: registered.voice.uri });
    assert.equal(customPreview.status, 200);
    assert.equal(customPreview.data.cached, true);
    assert.equal(f.calls.filter(c => c.path === '/api/v3/contents/generations').length, 1);
    const customBytes = Buffer.from(await (await fetch(`${f.base}${customPreview.data.url}`)).arrayBuffer());
    assert.equal(customBytes.length, sampleWav.length);

    // 5. 删除注册音色时一并清理试听缓存文件
    const delVoice = await request(f.base, `/api/voices/${registered.voice.id}`, undefined, 'DELETE');
    assert.equal(delVoice.status, 200);
    const afterDel = await fetch(`${f.base}${customPreview.data.url}`);
    assert.equal(afterDel.status, 404);
  } finally {
    await f.close();
  }
});

test('上传自己的参考音色：支持音频直接上传、视频自动提取转码、从选区提取原声、用参考音色配音及删除清理', async () => {
  const mp4Bytes = await makeTestMp4(3.2, true);
  const shortWav = wav(1.0, 16000);
  const goodWav = wav(3.0, 16000);
  const f = await fixture({ video: mp4Bytes, audio: goodWav, audioDelay: 20 });
  try {
    // 1. 短于 2 秒的参考音色应被拒绝
    const tooShort = await fetch(`${f.base}/api/editor/ref-voices/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'X-File-Name': encodeURIComponent('short.wav') },
      body: shortWav,
    });
    assert.equal(tooShort.status, 400);

    // 2. 上传 3 秒合规 WAV 参考音色（零转码直存）
    const upWav = await fetch(`${f.base}/api/editor/ref-voices/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'X-File-Name': encodeURIComponent('my_narrator.wav'),
        'X-Voice-Name': encodeURIComponent('我的专属旁白'),
      },
      body: goodWav,
    });
    assert.equal(upWav.status, 201);
    const wavData = await upWav.json();
    assert.equal(wavData.voice.name, '我的专属旁白');
    assert.equal(wavData.converted, false);
    assert.equal(wavData.trimmed, false);
    assert.match(wavData.voice.uri, /^local-ref:\/\//);

    // 可直接 0 费用试听原声
    const playRes = await fetch(`${f.base}${wavData.voice.url}`);
    assert.equal(playRes.status, 200);
    assert.equal((await playRes.arrayBuffer()).byteLength, goodWav.length);

    // 3. 上传 MP4 视频文件自动提取人声转码为 MP3 参考音色
    const upVideo = await fetch(`${f.base}/api/editor/ref-voices/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'video/mp4',
        'X-File-Name': encodeURIComponent('interview.mp4'),
      },
      body: mp4Bytes,
    });
    assert.equal(upVideo.status, 201);
    const vidVoiceData = await upVideo.json();
    assert.equal(vidVoiceData.converted, true);
    assert.ok(vidVoiceData.voice.filename.endsWith('.mp3'));

    // 4. 在剪辑项目中使用上传的 local-ref:// 参考音色生成段落配音，验证以 Base64 reference_audio 发往方舟
    const proj = await request(f.base, '/api/editor/projects', { title: '参考音色配音测试' });
    const projectId = proj.data.id;
    const mediaUp = await fetch(`${f.base}/api/editor/projects/${projectId}/media/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('clip.mp4') },
      body: mp4Bytes,
    });
    assert.equal(mediaUp.status, 201);

    const dubRes = await request(f.base, `/api/editor/projects/${projectId}/dub`, {
      startTime: 0.2,
      endTime: 2.5,
      text: '这是使用我上传的参考音色生成的配音。',
      voiceUri: wavData.voice.uri,
      voiceName: wavData.voice.name,
    });
    assert.equal(dubRes.status, 202);
    const dubbed = await waitForProject(
      f.base,
      projectId,
      p => p.dubClips.some(c => c.id === dubRes.data.clip.id && c.status === 'ready'),
    );
    assert.equal(dubbed.dubClips[0].takes[0].voiceUri, wavData.voice.uri);
    const arkCall = f.calls.find(c => c.path === '/api/v3/contents/generations');
    assert.ok(arkCall);
    const refPart = arkCall.body.content.find(item => item.role === 'reference_audio');
    assert.ok(refPart?.audio_url?.url?.startsWith('data:audio/wav;base64,'));

    // 5. 从当前项目视频的 0.2s–2.6s 选区一键提取原声作为参考音色
    const extracted = await request(f.base, `/api/editor/projects/${projectId}/ref-voices/extract`, {
      startTime: 0.2,
      endTime: 2.6,
      name: '主角原声切片',
    });
    assert.equal(extracted.status, 201);
    assert.equal(extracted.data.voice.source, 'extract');
    assert.equal(extracted.data.voice.name, '主角原声切片');
    assert.ok(extracted.data.voice.duration >= 2.0);

    // 6. 重启后参考音色列表持久化，删除后彻底清理磁盘文件
    await f.restart();
    const listAfter = await (await fetch(`${f.base}/api/editor/ref-voices`)).json();
    assert.equal(listAfter.refVoices.length, 3);

    const delRef = await request(f.base, `/api/editor/ref-voices/${wavData.voice.id}`, undefined, 'DELETE');
    assert.equal(delRef.status, 200);
    const afterDelPlay = await fetch(`${f.base}${wavData.voice.url}`);
    assert.equal(afterDelPlay.status, 404);
  } finally {
    await f.close();
  }
});

