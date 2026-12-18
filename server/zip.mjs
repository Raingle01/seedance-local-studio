import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, posix, resolve, sep } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MODEL_PRIORITY = ['.glb', '.gltf', '.obj', '.stl', '.fbx', '.usdz', '.usd'];

// 判断缓冲区是否为 ZIP 归档（PK\x03\x04 或空归档 PK\x05\x06）。
export function isZipBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length >= 4
    && buffer[0] === 0x50
    && buffer[1] === 0x4b
    && ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06));
}

// 判断缓冲区是否为二进制 glTF（GLB）文件。
export function isGlbBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'glTF';
}

function sanitizeZipPath(rawName) {
  if (typeof rawName !== 'string' || !rawName || rawName.includes('\0')) {
    throw new Error('压缩包包含无效的文件路径。');
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.endsWith('/')) return null;
  if (/^[a-zA-Z]:/.test(normalized)) throw new Error('压缩包包含不安全的绝对路径。');
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) {
    if (part === '.' || part === '..' || /[\r\n\t]/.test(part)) {
      throw new Error('压缩包包含不安全的相对路径，已拒绝解压。');
    }
  }
  // 忽略 macOS 打包附带的元数据目录与隐藏索引文件
  if (parts[0] === '__MACOSX' || parts.at(-1) === '.DS_Store' || parts.at(-1) === 'Thumbs.db') return null;
  return posix.join(...parts);
}

function parseZip64Extra(extra, needUncompressed, needCompressed, needOffset) {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    cursor += 4;
    if (cursor + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let fieldPos = cursor;
      const result = {};
      if (needUncompressed && fieldPos + 8 <= cursor + dataSize) {
        result.uncompressedSize = Number(extra.readBigUInt64LE(fieldPos));
        fieldPos += 8;
      }
      if (needCompressed && fieldPos + 8 <= cursor + dataSize) {
        result.compressedSize = Number(extra.readBigUInt64LE(fieldPos));
        fieldPos += 8;
      }
      if (needOffset && fieldPos + 8 <= cursor + dataSize) {
        result.localHeaderOffset = Number(extra.readBigUInt64LE(fieldPos));
      }
      return result;
    }
    cursor += dataSize;
  }
  return {};
}

// 解析 ZIP 中央目录并安全解压至指定目录（纯 Node 实现，跨平台无外部命令依赖，内置路径穿越与解压炸弹防护）。
export async function extractZipBuffer(buffer, destDir, { maxFiles = 200, maxTotalBytes = 512 * 1024 * 1024 } = {}) {
  if (!isZipBuffer(buffer) || buffer.length < 22) {
    throw new Error('文件不是有效的 ZIP 压缩包。');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error('无法定位 ZIP 归档目录（EOCD 缺失）。');

  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdSize = buffer.readUInt32LE(eocdOffset + 12);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  // 兼容 ZIP64 格式大体积 3D 压缩包
  if ((totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdOffset >= 20) {
    const locatorOffset = eocdOffset - 20;
    if (buffer.readUInt32LE(locatorOffset) === ZIP64_LOCATOR_SIG) {
      const zip64EocdOffset = Number(buffer.readBigUInt64LE(locatorOffset + 8));
      if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= buffer.length && buffer.readUInt32LE(zip64EocdOffset) === ZIP64_EOCD_SIG) {
        totalEntries = Number(buffer.readBigUInt64LE(zip64EocdOffset + 32));
        cdSize = Number(buffer.readBigUInt64LE(zip64EocdOffset + 40));
        cdOffset = Number(buffer.readBigUInt64LE(zip64EocdOffset + 48));
      }
    }
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > buffer.length) {
    throw new Error('ZIP 中央目录偏移超出文件范围。');
  }

  const rootDir = resolve(destDir);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  await mkdir(rootDir, { recursive: true, mode: 0o700 });

  const files = [];
  let totalWritten = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('ZIP 中央目录条目已损坏。');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    let localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > buffer.length) throw new Error('ZIP 条目元数据超出文件边界。');

    const rawName = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    const extra = buffer.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
    cursor = entryEnd;

    if (flags & 0x01) throw new Error('暂不支持解压加密的 ZIP 压缩包。');
    const safePath = sanitizeZipPath(rawName);
    if (!safePath) continue;

    if (files.length >= maxFiles) {
      throw new Error(`压缩包内文件数量超过上限（最多 ${maxFiles} 个文件）。`);
    }

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      const z64 = parseZip64Extra(extra, uncompressedSize === 0xffffffff, compressedSize === 0xffffffff, localHeaderOffset === 0xffffffff);
      if (z64.uncompressedSize !== undefined) uncompressedSize = z64.uncompressedSize;
      if (z64.compressedSize !== undefined) compressedSize = z64.compressedSize;
      if (z64.localHeaderOffset !== undefined) localHeaderOffset = z64.localHeaderOffset;
    }

    if (uncompressedSize > maxTotalBytes || totalWritten + uncompressedSize > maxTotalBytes) {
      throw new Error('压缩包解压后体积超过安全上限。');
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error(`ZIP 文件头损坏：${safePath}`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) throw new Error(`ZIP 文件内容截断：${safePath}`);

    const compressed = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      const remaining = maxTotalBytes - totalWritten;
      try {
        data = inflateRawSync(compressed, { maxOutputLength: remaining });
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error('压缩包解压后体积超过安全上限。');
        }
        throw new Error(`无法解压 ZIP 条目 ${safePath}：${error?.message || '数据损坏'}`);
      }
    } else {
      throw new Error(`不支持的 ZIP 压缩算法（method=${method}）。`);
    }

    totalWritten += data.length;
    if (totalWritten > maxTotalBytes) {
      throw new Error('压缩包解压后体积超过安全上限。');
    }

    const targetPath = resolve(rootDir, safePath);
    if (!targetPath.startsWith(rootPrefix)) {
      throw new Error('检测到越界文件路径，已拒绝解压。');
    }
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    await writeFile(targetPath, data, { mode: 0o600 });
    files.push({ path: safePath, size: data.length });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, totalBytes: totalWritten };
}

// 从解压结果中按可预览优先级挑选主 3D 模型文件。
export function pickPrimary3dModel(files) {
  if (!Array.isArray(files) || !files.length) return null;
  let best = null;
  let bestRank = Infinity;
  for (const file of files) {
    const ext = extname(file.path).toLowerCase();
    const rank = MODEL_PRIORITY.indexOf(ext);
    if (rank < 0) continue;
    if (rank < bestRank || (rank === bestRank && file.size > (best?.size || 0))) {
      best = { path: file.path, format: ext.slice(1), size: file.size };
      bestRank = rank;
    }
  }
  return best;
}

// CRC32 计算，用于生成测试或打包用的标准 ZIP 缓冲区。
function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}

// 将内存中的文件名与内容打包为标准 ZIP Buffer（支持 deflate 压缩，供测试与工具复用）。
export function createZipBuffer(entries, { compress = true } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressedBuf = compress ? deflateRawSync(rawBuf) : rawBuf;
    const method = compress ? 8 : 0;
    const crc = crc32(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compressedBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8); // UTF-8
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressedBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + compressedBuf.length;
  }

  const cdSize = cdParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...cdParts, eocd]);
}
