import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DEFAULT_IMAGE_MODEL } from '../public/models.js';
import { fixture, request, waitForState } from './helpers.mjs';

const videoInput = (prompt = '海边落日慢镜头', extra = {}) => ({ requestId: randomUUID(), prompt, ...extra });
const imageInput = (prompt = '清晨森林中的木屋', extra = {}) => ({ requestId: randomUUID(), model: DEFAULT_IMAGE_MODEL, prompt, ...extra });

test('queued video task cancels remotely via Ark DELETE API, stops polling and survives restart', async t => {
  const f = await fixture(); t.after(() => f.close());
  f.hold('queued');
  const created = await request(f.base, '/api/generations', videoInput());
  assert.equal(created.status, 202);
  const queuedState = await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'queued' && s.conversations[0]?.runs[0]?.taskId);
  const run = queuedState.conversations[0].runs[0];

  const cancelled = await request(f.base, `/api/tasks/${run.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.cancelMode, 'remote');
  assert.equal(f.deleteCalls.length, 1);
  assert.equal(f.deleteCalls[0].path, `/api/v3/contents/generations/tasks/${run.taskId}`);
  assert.equal(f.deleteCalls[0].authorization, 'Bearer test-key-not-real');
  assert.equal(f.tasks.get(run.taskId).cancelled, true);

  // 重复取消保持幂等，不再重复发 DELETE
  const again = await request(f.base, `/api/tasks/${run.id}/cancel`);
  assert.equal(again.status, 200);
  assert.equal(again.data.status, 'cancelled');
  assert.equal(f.deleteCalls.length, 1);

  // 远程已取消的任务不允许走 recover
  const recover = await request(f.base, `/api/tasks/${run.id}/recover`, { taskId: run.taskId });
  assert.equal(recover.status, 400);

  // 停止轮询：释放 hold 后短等待，轮询次数不再增长且状态保持 cancelled
  const pollsAfterCancel = f.tasks.get(run.taskId).count;
  f.hold(false);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(f.tasks.get(run.taskId).count, pollsAfterCancel);

  // 重启后保持 cancelled，且会话可正常删除
  await f.restart();
  const restored = (await request(f.base, '/api/state', undefined, 'GET')).data;
  assert.equal(restored.conversations[0].runs[0].status, 'cancelled');
  assert.equal(restored.conversations[0].runs[0].cancelMode, 'remote');
  assert.equal((await request(f.base, `/api/conversations/${created.data.conversationId}`, undefined, 'DELETE')).status, 200);
});

test('running video task stops locally without calling Ark DELETE, and can resume tracking with saved taskId', async t => {
  const f = await fixture(); t.after(() => f.close());
  f.hold('running');
  const created = await request(f.base, '/api/generations', videoInput('城市夜景航拍'));
  const runningState = await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'running' && s.conversations[0]?.runs[0]?.taskId);
  const run = runningState.conversations[0].runs[0];

  const cancelled = await request(f.base, `/api/tasks/${run.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.cancelMode, 'local');
  assert.equal(cancelled.data.taskId, run.taskId);
  // 方舟不支持取消 running 任务，绝不调用 DELETE
  assert.equal(f.deleteCalls.length, 0);

  // 停止本地轮询
  const pollsAfterCancel = f.tasks.get(run.taskId).count;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(f.tasks.get(run.taskId).count, pollsAfterCancel);

  // 可以通过保存的 taskId 一键继续追踪，最终成功拿到视频
  f.hold(false);
  const resumed = await request(f.base, `/api/tasks/${run.id}/recover`, {});
  assert.equal(resumed.status, 200);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal(done.conversations[0].runs[0].status, 'succeeded');
  assert.equal(done.conversations[0].runs[0].cancelMode, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(created.data.conversationId, done.conversations[0].id);
});

test('cancelling a queued video task that already succeeded preserves the video instead of calling DELETE', async t => {
  const f = await fixture({ pollInterval: 5000 }); t.after(() => f.close());
  f.hold('queued');
  await request(f.base, '/api/generations', videoInput('雪山延时摄影'));
  const queuedState = await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'queued' && s.conversations[0]?.runs[0]?.taskId);
  const run = queuedState.conversations[0].runs[0];

  // 本地还停留在 queued，但云端此刻刚好已经完成
  f.hold('succeeded');
  const cancelled = await request(f.base, `/api/tasks/${run.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'succeeded');
  assert.equal(f.deleteCalls.length, 0);
  const saved = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal(saved.conversations[0].runs[0].status, 'succeeded');
});

test('queued video cancel gracefully degrades to local stop if Ark rejects DELETE after state race', async t => {
  const f = await fixture({ pollInterval: 5000 }); t.after(() => f.close());
  f.hold('queued');
  await request(f.base, '/api/generations', videoInput('极光下的湖面'));
  const queuedState = await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'queued' && s.conversations[0]?.runs[0]?.taskId);
  const run = queuedState.conversations[0].runs[0];

  // 模拟 GET 返回 queued 后、DELETE 到达时任务恰好切入 running 被方舟拒绝
  f.rejectDelete(true);
  const cancelled = await request(f.base, `/api/tasks/${run.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.cancelMode, 'local');
  assert.equal(cancelled.data.taskId, run.taskId);
  assert.equal(f.deleteCalls.length, 1);
  assert.match(cancelled.data.cancelMessage, /运行中的任务不支持取消/);
});

test('cancelling a video task during in-flight POST aborts the HTTP request and allows manual recovery', async t => {
  const f = await fixture({ videoPostDelay: 4000 }); t.after(() => f.close());
  const created = await request(f.base, '/api/generations', videoInput('长镜头穿越森林'));
  await waitForState(f, () => f.calls.length === 1);
  const runId = created.data.run.id;

  const cancelled = await request(f.base, `/api/tasks/${runId}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.cancelMode, 'local_submit');
  assert.equal(cancelled.data.taskId, undefined);
  await waitForState(f, () => f.videoPostAborts === 1);

  // 若用户在控制台查到了任务 ID，仍可通过 recover 恢复追踪
  f.tasks.set('cgt-manual-recover', { count: 3, prompt: '长镜头穿越森林', body: { duration: 5, ratio: '16:9', resolution: '720p' }, cancelled: false });
  const recover = await request(f.base, `/api/tasks/${runId}/recover`, { taskId: 'cgt-manual-recover' });
  assert.equal(recover.status, 200);
  const done = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal(done.conversations[0].runs[0].status, 'succeeded');
});

test('cancelling an in-flight image generation aborts the synchronous HTTP request and unlocks deletion', async t => {
  const f = await fixture({ imageDelay: 5000 }); t.after(() => f.close());
  const created = await request(f.base, '/api/generations', imageInput());
  assert.equal(created.status, 202);
  await waitForState(f, s => f.calls.length === 1 && s.conversations[0]?.runs[0]?.status === 'running');
  const runId = created.data.run.id;

  const cancelled = await request(f.base, `/api/tasks/${runId}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.cancelMode, 'local');
  assert.match(cancelled.data.cancelMessage, /同步请求/);
  await waitForState(f, () => f.imageAborts === 1);
  assert.equal(f.calls.length, 1);

  // 重启后仍保持 cancelled（不会变成 unknown），且不会重试
  await f.restart();
  const restored = (await request(f.base, '/api/state', undefined, 'GET')).data;
  assert.equal(restored.conversations[0].runs[0].status, 'cancelled');
  assert.equal(f.calls.length, 1);

  // 会话此时可以立即删除
  assert.equal((await request(f.base, `/api/conversations/${created.data.conversationId}`, undefined, 'DELETE')).status, 200);
});

test('finished tasks reject cancel with 409', async t => {
  const f = await fixture(); t.after(() => f.close());
  const img = await request(f.base, '/api/generations', imageInput());
  await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal((await request(f.base, `/api/tasks/${img.data.run.id}/cancel`)).status, 409);

  const failed = await request(f.base, '/api/generations', videoInput('[fail] 立即失败'));
  await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'failed');
  assert.equal((await request(f.base, `/api/tasks/${failed.data.run.id}/cancel`)).status, 409);
});
