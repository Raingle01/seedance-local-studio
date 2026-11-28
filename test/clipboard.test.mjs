import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import { png } from './helpers.mjs';

// 通过内存转译加载 TypeScript 模块，直接测试前端剪贴板截图辅助逻辑。
async function loadClipboardModule() {
  const source = await readFile(fileURLToPath(new URL('../src/lib/clipboard.ts', import.meta.url)), 'utf8');
  const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const clipboard = await loadClipboardModule();

test('detectImageMime 可通过文件头魔数准确识别 PNG / JPEG / WEBP / GIF', () => {
  assert.equal(clipboard.detectImageMime(new Uint8Array(png())), 'image/png');
  const jpeg = new Uint8Array(20);
  jpeg.set([255, 216, 255, 224], 0);
  assert.equal(clipboard.detectImageMime(jpeg), 'image/jpeg');
  const webp = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 \x00\x00\x00\x00');
  assert.equal(clipboard.detectImageMime(new Uint8Array(webp)), 'image/webp');
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00');
  assert.equal(clipboard.detectImageMime(new Uint8Array(gif)), 'image/gif');
  assert.equal(clipboard.detectImageMime(new Uint8Array(Buffer.from('not an image'))), null);
});

test('makeImageFileName 为粘贴截图生成可读文件名，并保留明确原名', () => {
  const fixed = new Date(2026, 10, 28, 9, 5, 7);
  assert.equal(clipboard.makeImageFileName('image/png', 'image.png', true, fixed), '截图-090507.png');
  assert.equal(clipboard.makeImageFileName('image/png', '', true, fixed), '截图-090507.png');
  assert.equal(clipboard.makeImageFileName('image/jpeg', '风景.jpg', true, fixed), '风景.jpg');
  assert.equal(clipboard.makeImageFileName('image/png', '截图.bmp', true, fixed), '截图.png');
});

test('extractClipboardImages 兼容 items、files、空 MIME 与纯图片 HTML data URL', () => {
  const sample = png();
  const pastedPng = new File([sample], 'image.png', { type: 'image/png' });

  // 1. 常规截图：clipboardData.items 提供 image/png
  const fromItems = clipboard.extractClipboardImages({
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedPng }],
    files: [pastedPng],
    getData: () => '',
  });
  assert.equal(fromItems.length, 1);
  assert.equal(fromItems[0], pastedPng);

  // 2. 无 MIME 的原始剪贴板二进制图片
  const rawBlob = new File([sample], '', { type: '' });
  const fromUnnamed = clipboard.extractClipboardImages({
    items: [{ kind: 'file', type: '', getAsFile: () => rawBlob }],
    files: [],
    getData: () => '',
  });
  assert.equal(fromUnnamed.length, 1);

  // 3. items 为空时回退读取 clipboardData.files
  const fromFiles = clipboard.extractClipboardImages({
    items: [],
    files: [new File([sample], 'screen.tiff', { type: 'image/tiff' })],
    getData: () => '',
  });
  assert.equal(fromFiles.length, 1);
  assert.equal(fromFiles[0].name, 'screen.tiff');

  // 4. 仅含 HTML 内联 data:image 且无纯文本时提取截图
  const html = `<meta charset="utf-8"><img src="data:image/png;base64,${sample.toString('base64')}" />`;
  const fromHtml = clipboard.extractClipboardImages({
    items: [],
    files: [],
    getData: type => (type === 'text/html' ? html : ''),
  });
  assert.equal(fromHtml.length, 1);
  assert.equal(fromHtml[0].type, 'image/png');
  assert.equal(fromHtml[0].size, sample.length);

  // 5. 同时包含正文纯文本时不劫持 HTML 粘贴
  const richText = clipboard.extractClipboardImages({
    items: [],
    files: [],
    getData: type => (type === 'text/html' ? html : '普通正文内容'),
  });
  assert.equal(richText.length, 0);

  // 6. 非图片文件应被忽略
  const pdf = new File([Buffer.from('%PDF-1.4')], 'doc.pdf', { type: 'application/pdf' });
  const ignored = clipboard.extractClipboardImages({
    items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => pdf }],
    files: [pdf],
    getData: () => '',
  });
  assert.equal(ignored.length, 0);
});

test('shouldIgnoreGlobalPaste 在弹窗打开或其他输入框聚焦时忽略全局粘贴', () => {
  assert.equal(clipboard.shouldIgnoreGlobalPaste(null, true), true);
  assert.equal(clipboard.shouldIgnoreGlobalPaste({ id: 'prompt', closest: () => ({}) }, false), false);
  assert.equal(clipboard.shouldIgnoreGlobalPaste({ id: 'search', closest: () => ({}) }, false), true);
  assert.equal(clipboard.shouldIgnoreGlobalPaste({ id: '', closest: () => null }, false), false);
});

test('readImagesFromNavigatorClipboard 优先读取 PNG 截图', async () => {
  const sample = png();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        async read() {
          return [{
            types: ['text/plain', 'image/tiff', 'image/png'],
            async getType(type) {
              assert.equal(type, 'image/png');
              return new Blob([sample], { type: 'image/png' });
            },
          }];
        },
      },
    },
  });
  try {
    const files = await clipboard.readImagesFromNavigatorClipboard();
    assert.equal(files.length, 1);
    assert.equal(files[0].type, 'image/png');
    assert.equal(files[0].size, sample.length);
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  }
});
