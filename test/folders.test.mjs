import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, listen, png, request, waitForState } from './helpers.mjs';
import { createApp } from '../server/app.mjs';

const input = (prompt = '雾中的山谷', extra = {}) => ({ requestId: randomUUID(), prompt, ...extra });
const state = async f => (await request(f.base, '/api/state', undefined, 'GET')).data;

test('folders: create, rename and validate names', async t => {
  const f = await fixture(); t.after(() => f.close());
  const created = await request(f.base, '/api/folders', { name: ' 项目 ' });
  assert.equal(created.status, 201);
  assert.equal(created.data.name, '项目');
  assert.equal(typeof created.data.id, 'string');
  assert.equal(typeof created.data.createdAt, 'string');
  assert.equal(typeof created.data.updatedAt, 'string');
  const snapshot = await state(f);
  assert.equal(snapshot.folders.length, 1);
  assert.equal(snapshot.folders[0].name, '项目');
  assert.equal(Array.isArray(snapshot.conversations), true);
  for (const bad of [{ name: '   ' }, { name: 'x'.repeat(81) }, {}, { name: 5 }])
    assert.equal((await request(f.base, '/api/folders', bad)).status, 400);
  await new Promise(resolve => setTimeout(resolve, 10));
  const renamed = await request(f.base, `/api/folders/${created.data.id}`, { name: '已完成项目' }, 'PATCH');
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.name, '已完成项目');
  assert.ok(renamed.data.updatedAt > renamed.data.createdAt);
  const missing = await request(f.base, `/api/folders/${randomUUID()}`, { name: '幽灵' }, 'PATCH');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.message, '文件夹不存在。');
  assert.equal((await request(f.base, `/api/folders/${created.data.id}`, { name: '' }, 'PATCH')).status, 400);
});

test('conversations move into and out of folders; the folder must exist', async t => {
  const f = await fixture(); t.after(() => f.close());
  const created = await request(f.base, '/api/generations', input('海边的灯塔'));
  assert.equal(created.status, 202);
  const id = created.data.conversationId;
  const before = await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  const updatedAt = before.conversations.find(c => c.id === id).updatedAt;
  const folder = await request(f.base, '/api/folders', { name: '灯塔集' });
  const moved = await request(f.base, `/api/conversations/${id}`, { folderId: folder.data.id }, 'PATCH');
  assert.equal(moved.status, 200);
  assert.equal(moved.data.folderId, folder.data.id);
  let snapshot = await state(f);
  assert.equal(snapshot.conversations.find(c => c.id === id).folderId, folder.data.id);
  assert.equal(snapshot.conversations.find(c => c.id === id).updatedAt, updatedAt); // 移动是元数据，不改 updatedAt
  assert.equal((await request(f.base, `/api/conversations/${id}`, { folderId: folder.data.id }, 'PATCH')).status, 200); // 重复移入仍成功
  assert.equal((await request(f.base, `/api/conversations/${id}`, { title: '新标题' }, 'PATCH')).status, 200); // 仅改名称不受影响
  snapshot = await state(f);
  assert.equal(snapshot.conversations.find(c => c.id === id).title, '新标题');
  assert.equal(snapshot.conversations.find(c => c.id === id).folderId, folder.data.id);
  const out = await request(f.base, `/api/conversations/${id}`, { folderId: null }, 'PATCH');
  assert.equal(out.status, 200);
  assert.equal(out.data.folderId, undefined);
  snapshot = await state(f);
  assert.equal(snapshot.conversations.find(c => c.id === id).folderId, undefined);
  const onDisk = JSON.parse(await readFile(join(f.dataDir, 'history.json'), 'utf8'));
  assert.equal('folderId' in onDisk.conversations.find(c => c.id === id), false); // 磁盘上也不留键
  assert.equal((await request(f.base, `/api/conversations/${id}`, { folderId: randomUUID() }, 'PATCH')).status, 404);
  assert.equal((await request(f.base, `/api/conversations/${id}`, { folderId: 123 }, 'PATCH')).status, 404);
  assert.equal((await request(f.base, `/api/conversations/${id}`, {}, 'PATCH')).status, 400);
});

test('deleting a folder removes its conversations and files but keeps shared uploads', async t => {
  const f = await fixture(); t.after(() => f.close());
  const upload = async () => (await fetch(`${f.base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png() })).json();
  const shared = await upload(); // 被两个会话共用的参考图
  const first = await request(f.base, '/api/generations', input('使用共享素材一', { assetIds: [shared.id] }));
  const second = await request(f.base, '/api/generations', input('使用共享素材二', { assetIds: [shared.id] }));
  await waitForState(f, s => s.conversations.length === 2 && s.conversations.every(c => c.runs[0]?.result?.localUrl));
  const folder = await request(f.base, '/api/folders', { name: '要删的文件夹' });
  assert.equal((await request(f.base, `/api/conversations/${first.data.conversationId}`, { folderId: folder.data.id }, 'PATCH')).status, 200);
  const removed = await request(f.base, `/api/folders/${folder.data.id}`, undefined, 'DELETE');
  assert.equal(removed.status, 200);
  assert.equal(removed.data.ok, true);
  assert.equal(removed.data.conversations, 1);
  assert.equal(removed.data.files, 1); // 只删除文件夹内会话的视频；共享参考图保留
  let snapshot = await state(f);
  assert.equal(snapshot.folders.length, 0);
  assert.equal(snapshot.conversations.length, 1);
  assert.equal(snapshot.conversations[0].id, second.data.conversationId);
  await assert.rejects(stat(join(f.dataDir, 'videos', `${first.data.run.id}.mp4`))); // 文件夹内会话的视频已删
  assert.equal((await stat(join(f.dataDir, 'uploads', shared.filename))).isFile(), true); // 仍被引用的上传文件保留
  const onDisk = JSON.parse(await readFile(join(f.dataDir, 'history.json'), 'utf8'));
  assert.equal(onDisk.folders.length, 0);
  assert.equal(onDisk.conversations.length, 1);
  assert.ok(onDisk.uploads.some(a => a.id === shared.id));
  const empty = await request(f.base, '/api/folders', { name: '空文件夹' });
  const removedEmpty = await request(f.base, `/api/folders/${empty.data.id}`, undefined, 'DELETE');
  assert.equal(removedEmpty.status, 200);
  assert.deepEqual(removedEmpty.data, { ok: true, conversations: 0, files: 0 });
});

test('folder deletion waits for active runs; unrelated empty folders can be deleted', async t => {
  const f = await fixture(); t.after(() => f.close());
  f.hold(true);
  const created = await request(f.base, '/api/generations', input('还在生成'));
  await waitForState(f, s => s.conversations[0]?.runs[0]?.status === 'running');
  const folder = await request(f.base, '/api/folders', { name: '生成中' });
  assert.equal((await request(f.base, `/api/conversations/${created.data.conversationId}`, { folderId: folder.data.id }, 'PATCH')).status, 200);
  const blocked = await request(f.base, `/api/folders/${folder.data.id}`, undefined, 'DELETE');
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.message, '文件夹内仍有任务在生成或保存，请完成后再删除。');
  const snapshot = await state(f);
  assert.equal(snapshot.folders.length, 1);
  assert.equal(snapshot.conversations.length, 1); // 会话未被删除
  const idle = await request(f.base, '/api/folders', { name: '空文件夹' });
  assert.equal((await request(f.base, `/api/folders/${idle.data.id}`, undefined, 'DELETE')).status, 200); // 守卫只看成员会话
  f.hold(false);
  await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  assert.equal((await request(f.base, `/api/folders/${folder.data.id}`, undefined, 'DELETE')).status, 200);
});

test('folders and moves persist across restart; SSE carries folders', async t => {
  const f = await fixture(); t.after(() => f.close());
  const created = await request(f.base, '/api/generations', input('重启前创作'));
  const folder = await request(f.base, '/api/folders', { name: '跨重启' });
  await request(f.base, `/api/conversations/${created.data.conversationId}`, { folderId: folder.data.id }, 'PATCH');
  await waitForState(f, s => s.conversations[0]?.runs[0]?.result?.localUrl);
  await f.restart();
  let snapshot = await state(f);
  assert.equal(snapshot.folders.length, 1);
  assert.equal(snapshot.folders[0].name, '跨重启');
  assert.equal(snapshot.conversations.find(c => c.id === created.data.conversationId)?.folderId, folder.data.id);
  const onDisk = JSON.parse(await readFile(join(f.dataDir, 'history.json'), 'utf8'));
  assert.equal(onDisk.folders.length, 1);
  assert.equal(onDisk.conversations.find(c => c.id === created.data.conversationId).folderId, folder.data.id);
  const controller = new AbortController();
  const response = await fetch(`${f.base}/api/events`, { signal: controller.signal });
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /event: state/);
  assert.match(first, /"folders":\[/);
  assert.match(first, /跨重启/);
  await request(f.base, '/api/folders', { name: '广播新夹' });
  const next = new TextDecoder().decode((await reader.read()).value);
  assert.match(next, /广播新夹/);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test('legacy history.json without folders migrates; orphan folderIds are dropped', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seedance-folders-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = new Date().toISOString();
  const legacy = { conversations: [{ id: 'legacy-conversation', title: '旧记录', createdAt: now, updatedAt: now, folderId: 'ghost', runs: [{ id: 'legacy-run', status: 'succeeded', prompt: '旧提示词', assets: [], parameters: {}, createdAt: now, result: { remoteUrl: 'https://example.com/v.mp4', localUrl: '/media/videos/legacy-run.mp4', cacheStatus: 'saved' } }] }], uploads: [] };
  await writeFile(join(dir, 'history.json'), JSON.stringify(legacy));
  const app = await createApp({ dataDir: dir });
  const base = await listen(app.server);
  t.after(() => app.close());
  const snapshot = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(snapshot.folders, []);
  assert.equal(snapshot.conversations[0].folderId, undefined);
  const onDisk = JSON.parse(await readFile(join(dir, 'history.json'), 'utf8')); // 启动 save 已把迁移写盘
  assert.deepEqual(onDisk.folders, []);
  assert.equal('folderId' in onDisk.conversations[0], false);
});

test('clearing all history also clears folders', async t => {
  const f = await fixture(); t.after(() => f.close());
  await request(f.base, '/api/folders', { name: '夹一' });
  await request(f.base, '/api/folders', { name: '夹二' });
  assert.equal((await request(f.base, '/api/conversations', undefined, 'DELETE')).status, 200);
  assert.deepEqual((await state(f)).folders, []);
  const onDisk = JSON.parse(await readFile(join(f.dataDir, 'history.json'), 'utf8'));
  assert.deepEqual(onDisk.folders, []);
});
