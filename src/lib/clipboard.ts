// 剪贴板截图与图片提取、格式识别及转码工具。

export type SupportedImageMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

const MIME_EXTENSIONS: Record<SupportedImageMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const IMAGE_NAME_PATTERN = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|heic|heif)$/i;
const GENERIC_PASTE_NAME = /^(image|blob|clipboard|screenshot|pasted[-_ ]?image)(\.[a-z0-9]+)?$/i;
const DATA_IMAGE_SRC_PATTERN = /<img\b[^>]*\bsrc=["'](data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+))["']/gi;

// 通过文件头魔数识别服务端支持的 4 种图片格式，避免剪贴板 MIME 缺失或与实际内容不一致。
export function detectImageMime(bytes: Uint8Array): SupportedImageMime | null {
  if (bytes.length > 24 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
    return 'image/png';
  }
  if (bytes.length > 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (bytes.length > 12 && bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) {
    return 'image/webp';
  }
  if (bytes.length > 10 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56 && (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97) {
    return 'image/gif';
  }
  return null;
}

export function extensionForMime(mime: SupportedImageMime): string {
  return MIME_EXTENSIONS[mime];
}

// 为粘贴的截图生成可读文件名；若已有明确文件名则保留原名（转码时同步更新后缀）。
export function makeImageFileName(mime: SupportedImageMime, originalName = '', pasted = false, now = new Date()): string {
  const ext = MIME_EXTENSIONS[mime];
  const trimmed = originalName.trim();
  if (!trimmed || (pasted && GENERIC_PASTE_NAME.test(trimmed))) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${pasted ? '截图' : '参考图片'}-${stamp}.${ext}`;
  }
  if (!trimmed.includes('.')) return `${trimmed}.${ext}`;
  const currentExt = trimmed.slice(trimmed.lastIndexOf('.') + 1).toLowerCase();
  const matches = currentExt === ext || (ext === 'jpg' && currentExt === 'jpeg');
  return matches ? trimmed : `${trimmed.slice(0, trimmed.lastIndexOf('.'))}.${ext}`;
}

function isLikelyImageFile(file: File, itemType = ''): boolean {
  if (itemType.startsWith('image/') || file.type.startsWith('image/')) return true;
  if (IMAGE_NAME_PATTERN.test(file.name)) return true;
  // 部分系统或截图工具在剪贴板中不带 MIME 与扩展名，仅提供原始二进制图片数据。
  return !itemType && !file.type && file.size > 0 && !file.name.includes('.');
}

function decodeDataUrlToFile(mime: string, base64: string, index: number): File | null {
  try {
    const cleaned = base64.replace(/\s+/g, '');
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const normalized = mime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mime.toLowerCase();
    const detected = detectImageMime(bytes);
    const finalMime = detected || normalized;
    const ext = detected ? MIME_EXTENSIONS[detected] : 'png';
    return new File([bytes], `截图-${index + 1}.${ext}`, { type: finalMime });
  } catch {
    return null;
  }
}

// 从 paste 事件的 clipboardData 提取截图与图片文件，兼容 items、files 以及纯图片 HTML data URL。
export function extractClipboardImages(clipboardData: Pick<DataTransfer, 'items' | 'files' | 'getData'> | null | undefined): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];

  if (clipboardData.items?.length) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && isLikelyImageFile(file, item.type)) files.push(file);
    }
  }

  if (!files.length && clipboardData.files?.length) {
    for (const file of Array.from(clipboardData.files)) {
      if (isLikelyImageFile(file)) files.push(file);
    }
  }

  // 仅当剪贴板没有纯文本时才从 HTML 提取内联截图，避免干扰正常富文本粘贴。
  if (!files.length && typeof clipboardData.getData === 'function') {
    const plain = (clipboardData.getData('text/plain') || '').trim();
    const html = clipboardData.getData('text/html') || '';
    if (!plain && html) {
      DATA_IMAGE_SRC_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = DATA_IMAGE_SRC_PATTERN.exec(html)) !== null) {
        const decoded = decodeDataUrlToFile(match[2], match[3], files.length);
        if (decoded) files.push(decoded);
      }
    }
  }

  return files;
}

// 判断全局粘贴事件是否应被忽略（例如当前正在弹窗或搜索框等其他输入框中操作）。
export function shouldIgnoreGlobalPaste(target: EventTarget | null, hasOpenDialog = false): boolean {
  if (hasOpenDialog) return true;
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  if (element.id === 'prompt') return false;
  if (typeof element.closest === 'function' && element.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

// 将浏览器可解码但服务端不直接接收的截图格式（如 macOS TIFF、BMP 等）转换为 PNG。
export async function transcodeImageToPng(file: Blob, name: string): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('浏览器无法初始化图片转换画布。');
    context.drawImage(image, 0, 0);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('截图转换为 PNG 失败。'))), 'image/png');
    });
    return new File([pngBlob], name, { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 通过 Async Clipboard API 读取剪贴板中的截图，供「粘贴截图」按钮使用。
export async function readImagesFromNavigatorClipboard(): Promise<File[]> {
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    throw new Error('当前浏览器不支持按钮读取剪贴板，请直接按 ⌘V / Ctrl+V 粘贴截图。');
  }
  let items: ClipboardItems;
  try {
    items = await navigator.clipboard.read();
  } catch (error) {
    if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
      throw new Error('未获得剪贴板访问权限，请在浏览器中允许访问，或直接按 ⌘V / Ctrl+V 粘贴截图。');
    }
    throw error;
  }
  const preferredOrder = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const files: File[] = [];
  for (const item of items) {
    const imageTypes = item.types.filter(type => type.startsWith('image/'));
    if (!imageTypes.length) continue;
    const chosen = preferredOrder.find(type => imageTypes.includes(type)) || imageTypes[0];
    const blob = await item.getType(chosen);
    const ext = chosen in MIME_EXTENSIONS ? MIME_EXTENSIONS[chosen as SupportedImageMime] : 'png';
    files.push(new File([blob], `image.${ext}`, { type: blob.type || chosen }));
  }
  return files;
}
