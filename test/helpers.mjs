import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createApp } from '../server/app.mjs';
import { createZipBuffer } from '../server/zip.mjs';
import { MODEL_3D_MODELS } from '../public/models.js';

const MODEL_3D_IDS = new Set(MODEL_3D_MODELS.map(m => m.id));

// 构造合法的最小二进制 GLB（包含 1 个三角形网格），可用于测试解析与真实 Three.js 渲染。
export function minimalGlb() {
  const vertices = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const binRaw = Buffer.from(vertices.buffer);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunkData = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const jsonObj = {
    asset: { version: '2.0', generator: 'seedance-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: binRaw.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binRaw.length, target: 34962 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
  };
  const jsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunkData = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const totalLength = 12 + 8 + jsonChunkData.length + 8 + binChunkData.length;
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonChunkData.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4); // JSON
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunkData.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4); // BIN
  return Buffer.concat([header, jsonHeader, jsonChunkData, binHeader, binChunkData]);
}

export async function listen(server, port = 0) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}
export function png(width = 400, height = 400, alpha = false) {
  const crc32 = bytes => {
    let crc = -1;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ -1) >>> 0;
  };
  const chunk = (type, data) => {
    const content = Buffer.concat([Buffer.from(type), data]);
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length, 0); content.copy(result, 4); result.writeUInt32BE(crc32(content), result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = alpha ? 6 : 2;
  const channels = alpha ? 4 : 3;
  const pixels = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * (width * channels + 1) + 1 + x * channels;
    pixels[i] = 60 + Math.round(80 * x / width); pixels[i + 1] = 100 + Math.round(75 * y / height); pixels[i + 2] = 75;
    if (alpha) pixels[i + 3] = (x - width / 2) ** 2 + (y - height / 2) ** 2 < (Math.min(width, height) * .36) ** 2 ? 220 : 0;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
export function wav(durationSec = 3, sampleRate = 8000) {
  const numSamples = Math.max(16, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}
export function mp3(extraBytes = 512) {
  return Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.alloc(extraBytes, 0x55)]);
}
export async function fixture({ pollInterval = 30, port = 0, video = Buffer.from('test-video-bytes-for-range-requests'), keepData = false, image = png(1024, 1024, true), audio = wav(1), model3dGlb = minimalGlb(), model3dArchive = true, imageDelay = 40, audioDelay = 40, videoPostDelay = 0, videoSubmitTimeout = 180000, imageTimeout = 300000, audioTimeout = 900000, veBin = '' } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'seedance-test-'));
  const calls = [];
  const deleteCalls = [];
  const fileCalls = [];
  const tasks = new Map();
  const files = new Map();
  const model3dZip = createZipBuffer([
    { name: 'model/asset.glb', data: model3dGlb },
    { name: 'model/preview.png', data: png(64, 64) },
  ]);
  let mediaDownloads = 0;
  let imageDownloads = 0;
  let audioDownloads = 0;
  let model3dDownloads = 0;
  let imageAborts = 0;
  let audioAborts = 0;
  let videoPostAborts = 0;
  let brokenImageDownload = false;
  let brokenAudioDownload = false;
  let brokenModel3dDownload = false;
  let expiredVideoUrl = false;
  let rejectDelete = false;
  let imagePolls = 0;
  let hold = false;
  let url;
  const sampleSrt = '1\n00:00:00,000 --> 00:00:02,500\n欢迎体验 Seed Audio 1.5\n';
  const sampleSourceSrt = '1\n00:00:00,000 --> 00:00:02,500\nWelcome to Seed Audio 1.5\n';
  const sampleJsonl = '{"text":"欢迎体验 Seed Audio 1.5","start_ms":0,"end_ms":2500}\n';
  const currentTaskStatus = task => {
    if (task.cancelled) return 'cancelled';
    if (typeof hold === 'string') return hold;
    if (hold) return 'running';
    return task.count < 2 ? 'queued' : task.count < 4 ? 'running' : task.prompt.includes('[fail]') ? 'failed' : 'succeeded';
  };
  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/fixture.mp4' || req.url === '/fixture.mov') {
      if (expiredVideoUrl) { res.writeHead(403); res.end('Expired'); return; }
      const mime = req.url === '/fixture.mov' ? 'video/quicktime' : 'video/mp4';
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': mime, 'Content-Length': video.length }); res.end(); return; }
      mediaDownloads++; res.writeHead(200, { 'Content-Type': mime, 'Content-Length': video.length }); res.end(video); return;
    }
    if (req.url === '/fixture-last-frame.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': image.length });
      res.end(image);
      return;
    }
    if (req.url === '/fixture.png') { imageDownloads++; res.writeHead(brokenImageDownload ? 503 : 200, { 'Content-Type': 'image/png' }); res.end(brokenImageDownload ? 'temporarily unavailable' : image); return; }
    if (req.url?.startsWith('/fixture-audio') || req.url === '/fixture.wav') {
      audioDownloads++;
      res.writeHead(brokenAudioDownload ? 503 : 200, { 'Content-Type': 'audio/wav', 'Content-Length': brokenAudioDownload ? 23 : audio.length });
      res.end(brokenAudioDownload ? 'temporarily unavailable' : audio);
      return;
    }
    if (req.url === '/fixture.srt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(sampleSrt); return; }
    if (req.url === '/fixture-source.srt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(sampleSourceSrt); return; }
    if (req.url === '/fixture.jsonl') { res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' }); res.end(sampleJsonl); return; }
    if (req.url === '/fixture-3d.zip') {
      model3dDownloads++;
      res.writeHead(brokenModel3dDownload ? 503 : 200, { 'Content-Type': 'application/zip', 'Content-Length': brokenModel3dDownload ? 23 : model3dZip.length });
      res.end(brokenModel3dDownload ? 'temporarily unavailable' : model3dZip);
      return;
    }
    if (req.url === '/fixture-3d.glb') {
      model3dDownloads++;
      res.writeHead(brokenModel3dDownload ? 503 : 200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': brokenModel3dDownload ? 23 : model3dGlb.length });
      res.end(brokenModel3dDownload ? 'temporarily unavailable' : model3dGlb);
      return;
    }
    if (req.url === '/api/v3/files' && req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const id = `file-v-test-${files.size + 1}`;
      const purposeMatch = raw.match(/name="purpose"\r\n\r\n([^\r\n]+)/);
      const modelMatch = raw.match(/name="model"\r\n\r\n([^\r\n]+)/);
      const descMatch = raw.match(/name="description"\r\n\r\n([^\r\n]+)/);
      const filenameMatch = raw.match(/filename="([^"]+)"/);
      const record = {
        object: 'file',
        id,
        purpose: purposeMatch?.[1] || 'voice',
        model: modelMatch?.[1] || 'doubao-seed-audio-1-5-261128',
        description: descMatch?.[1] || '',
        filename: filenameMatch?.[1] || 'voice.wav',
        bytes: Buffer.concat(chunks).length,
        mime_type: 'audio/wav',
        created_at: Math.floor(Date.now() / 1000),
        expire_at: -1,
        status: 'active',
      };
      files.set(id, record);
      fileCalls.push({ method: 'POST', path: req.url, authorization: req.headers.authorization, record });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(record));
      return;
    }
    const fileDeleteMatch = req.url?.match(/^\/api\/v3\/files\/([a-zA-Z0-9._-]+)$/);
    if (fileDeleteMatch && req.method === 'DELETE') {
      const id = fileDeleteMatch[1];
      fileCalls.push({ method: 'DELETE', path: req.url, authorization: req.headers.authorization, id });
      files.delete(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, deleted: true }));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const prompt = body.prompt || body.content?.find(c => c.type === 'text')?.text || '';
      calls.push({ body, path: req.url, authorization: req.headers.authorization });
      if (prompt.includes('[reject]')) { res.writeHead(400); res.end(JSON.stringify({ error: { code: 'InvalidParameter', message: '参考参数不合法' } })); return; }
      if (prompt.includes('[uncertain]')) { req.socket.destroy(); return; }
      if (req.url === '/api/v3/contents/generations') {
        let finished = false;
        await new Promise(resolve => {
          const timer = setTimeout(() => { finished = true; resolve(); }, audioDelay);
          res.once('close', () => { clearTimeout(timer); if (!finished) audioAborts++; resolve(); });
        });
        if (res.destroyed || !finished) return;
        if (prompt.includes('[fail]')) { res.end(JSON.stringify({ error: { code: 'AudioGenerationFailed', message: '测试：音频生成失败' } })); return; }
        const isSeparate = body.content?.some(c => c.role === 'separate_audio');
        const isDubbing = body.content?.some(c => c.role === 'dubbing_video');
        const include = Array.isArray(body.include) ? body.include : [];
        const hasCustomSub = Boolean(body.dubbing_config?.custom_subtitle);
        const audios = isSeparate
          ? [
            { url: `${url}/fixture-audio-1.wav`, type: 'speaker', description: '人声对白' },
            { url: `${url}/fixture-audio-2.wav`, type: 'bgm', description: '背景音乐' },
            { url: `${url}/fixture-audio-3.wav`, type: 'sfx', description: '环境音效' },
          ]
          : [{ url: `${url}/fixture.wav` }];
        const subtitles = [];
        if (!isSeparate && !hasCustomSub) {
          if (include.includes('subtitles.srt')) subtitles.push({ format: 'srt', url: `${url}/fixture.srt` });
          if (include.includes('subtitles.jsonl')) subtitles.push({ format: 'jsonl', url: `${url}/fixture.jsonl` });
        }
        const subtitles_source = [];
        if (isDubbing && !hasCustomSub) {
          if (include.includes('subtitles_source.srt')) subtitles_source.push({ format: 'srt', url: `${url}/fixture-source.srt` });
          if (include.includes('subtitles_source.jsonl')) subtitles_source.push({ format: 'jsonl', url: `${url}/fixture.jsonl` });
        }
        const content = {
          audios,
          ...(include.includes('video_url') ? { video_url: `${url}/fixture.mp4` } : {}),
          ...(subtitles.length ? { subtitles } : {}),
          ...(subtitles_source.length ? { subtitles_source } : {}),
        };
        res.end(JSON.stringify({
          id: `cga-test-${calls.length}`,
          model: body.model,
          created: Math.floor(Date.now() / 1000),
          output_format: body.output_format || 'wav',
          audio_config: body.audio_config || { sample_rate: 44100 },
          ...(body.dubbing_config ? { dubbing_config: { target_language: body.dubbing_config.target_language } } : {}),
          content,
          usage: { duration_ms: isSeparate ? 15000 : 5000, final_duration_ms: isSeparate ? 15000 : 5200 },
        }));
        return;
      }
      if (req.url === '/api/v3/images/generations') {
        let finished = false;
        await new Promise(resolve => {
          const timer = setTimeout(() => { finished = true; resolve(); }, imageDelay);
          res.once('close', () => { clearTimeout(timer); if (!finished) imageAborts++; resolve(); });
        });
        if (res.destroyed || !finished) return;
        if (prompt.includes('[fail]')) { res.end(JSON.stringify({ data: [{ error: { code: 'ImageGenerationFailed', message: '测试：图片生成失败' } }] })); return; }
        res.end(JSON.stringify({ model: body.model, created: Math.floor(Date.now() / 1000), data: [{ url: `${url}/fixture.png`, size: '1024x1024', output_format: 'png', background: body.background === 'auto' ? 'opaque' : body.background }], usage: { generated_images: 1, input_images: body.image ? [].concat(body.image).length : 0, total_tokens: 4096 } })); return;
      }
      if (videoPostDelay > 0) {
        let finished = false;
        await new Promise(resolve => {
          const timer = setTimeout(() => { finished = true; resolve(); }, videoPostDelay);
          res.once('close', () => { clearTimeout(timer); if (!finished) videoPostAborts++; resolve(); });
        });
        if (res.destroyed || !finished) return;
      }
      const id = `cgt-test-${calls.length}`;
      tasks.set(id, { count: 0, prompt, body, cancelled: false });
      res.end(JSON.stringify({ id })); return;
    }
    const id = req.url.split('/').pop();
    if (req.url.startsWith('/api/v3/images/')) imagePolls++;
    const task = tasks.get(id);
    if (!task) { res.writeHead(404); res.end(JSON.stringify({ error: { code: 'NotFound', message: '任务不存在' } })); return; }
    if (req.method === 'DELETE') {
      const statusBefore = currentTaskStatus(task);
      deleteCalls.push({ id, path: req.url, statusBefore, authorization: req.headers.authorization });
      if (rejectDelete || statusBefore === 'running') {
        res.writeHead(400);
        res.end(JSON.stringify({ error: { code: 'InvalidTaskState', message: '运行中的任务不支持取消' } }));
        return;
      }
      if (statusBefore === 'queued') {
        task.cancelled = true;
        res.end(JSON.stringify({}));
        return;
      }
      tasks.delete(id);
      res.end(JSON.stringify({}));
      return;
    }
    task.count++;
    if (task.prompt.includes('[transient]') && task.count === 2) { res.writeHead(429); res.end(JSON.stringify({ error: { code: 'RateLimit', message: '查询限流，请重试' } })); return; }
    const status = currentTaskStatus(task);
    const is3d = MODEL_3D_IDS.has(task.body.model) || (typeof task.body.model === 'string' && task.body.model.includes('3d'));
    if (is3d) {
      const ffMatch = /--(?:fileformat|ff)\s+(\S+)/.exec(task.prompt);
      const slMatch = /--subdivisionlevel\s+(\S+)/.exec(task.prompt);
      const ffMap = { '1': 'obj', '2': 'glb', '3': 'stl', '4': 'fbx', '5': 'usdz' };
      const fileformat = ffMatch ? (ffMap[ffMatch[1]] || ffMatch[1]) : 'glb';
      res.end(JSON.stringify({
        id,
        model: task.body.model,
        status,
        ...(status === 'failed' ? { error: { code: 'GenerationFailed', message: '测试：3D 生成失败' } } : {}),
        ...(status === 'succeeded' ? {
          content: { file_url: `${url}/${model3dArchive ? 'fixture-3d.zip' : 'fixture-3d.glb'}` },
          fileformat,
          ...(slMatch ? { subdivisionlevel: slMatch[1] } : {}),
          usage: { completion_tokens: 30000, total_tokens: 30000 },
        } : {}),
      }));
      return;
    }
    const outputFormat = task.body.output_format === 'mov' ? 'mov' : 'mp4';
    const hasWebSearch = Array.isArray(task.body.tools) && task.body.tools.some(t => t?.type === 'web_search');
    res.end(JSON.stringify({
      id,
      status,
      ...(status === 'failed' ? { error: { code: 'GenerationFailed', message: '测试：内容生成失败' } } : {}),
      ...(status === 'succeeded' ? {
        content: {
          video_url: `${url}/fixture.${outputFormat}`,
          ...(task.body.return_last_frame ? { last_frame_url: `${url}/fixture-last-frame.png` } : {}),
        },
        output_format: outputFormat,
        duration: task.body.duration === -1 ? 7 : task.body.duration,
        ratio: task.body.ratio === 'adaptive' ? '1:1' : task.body.ratio,
        resolution: task.body.resolution,
        ...(hasWebSearch ? { tools: [{ type: 'web_search' }] } : {}),
        usage: {
          total_tokens: 12345,
          ...(hasWebSearch ? { tool_usage: { web_search: 2 } } : {}),
        },
      } : {}),
    }));
  });
  url = await listen(upstream);
  let app = await createApp({ dataDir, apiBase: `${url}/api/v3`, apiKey: 'test-key-not-real', pollInterval, videoSubmitTimeout, imageTimeout, audioTimeout, veBin });
  let base = await listen(app.server, port);
  return {
    dataDir, calls, deleteCalls, fileCalls, tasks, files,
    get base() { return base; },
    get mediaDownloads() { return mediaDownloads; },
    get imageDownloads() { return imageDownloads; },
    get audioDownloads() { return audioDownloads; },
    get model3dDownloads() { return model3dDownloads; },
    get imageAborts() { return imageAborts; },
    get audioAborts() { return audioAborts; },
    get videoPostAborts() { return videoPostAborts; },
    get imagePolls() { return imagePolls; },
    failImageDownload(value) { brokenImageDownload = value; },
    failAudioDownload(value) { brokenAudioDownload = value; },
    failModel3dDownload(value) { brokenModel3dDownload = value; },
    expireVideoUrl(value) { expiredVideoUrl = value; },
    rejectDelete(value) { rejectDelete = value; },
    hold(value) { hold = value; },
    async restart() { await app.close(); app = await createApp({ dataDir, apiBase: `${url}/api/v3`, apiKey: 'test-key-not-real', pollInterval, videoSubmitTimeout, imageTimeout, audioTimeout, veBin }); base = await listen(app.server, port); },
    async close() { await app.close(); await new Promise(resolve => { upstream.close(resolve); upstream.closeIdleConnections(); }); if (!keepData) await rm(dataDir, { recursive: true, force: true }); },
  };
}
export async function request(base, path, body, method = 'POST') {
  const response = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
export async function waitForState(f, predicate, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const response = await fetch(`${f.base}/api/state`);
    const state = await response.json();
    if (predicate(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for test state');
}
