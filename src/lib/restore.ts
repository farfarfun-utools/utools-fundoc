import { nanoid } from 'nanoid';
import { ASSET_SCHEME, removeAssets, storeAsset } from './asset';
import { ASSET_DIR, uniqueSegment } from './export';
import { host } from './host';
import { MANIFEST_NAME, parseManifest, type ManifestNode } from './manifest';
import { bodyId, MAX_DOC_BYTES, metaId, removeBody, removeMeta, saveBody, saveMeta } from './storage';
import { ORDER_STEP } from './tree';
import type { NodeMeta } from './types';
import { readExportZip, type ZipEntry } from './zip';

const MAX_FILES = 5000;
const MAX_BYTES = 64 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const docExt = /\.(md|markdown)$/i;
const mimes = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
}));

type Item = { meta: NodeMeta; markdown?: string };
export type RestorePlan = {
  items: Item[];
  images: Map<string, { bytes: Uint8Array; mime: string }>;
  warnings: string[];
  missing: string[];
};

function checkSize(count: number, size: number): void {
  if (count > MAX_FILES || size > MAX_BYTES) throw new Error('每次最多恢复 5000 项、64 MB，请拆分后导入');
}

export async function readBackup(files: File[]): Promise<RestorePlan> {
  checkSize(files.length, files.reduce((n, f) => n + f.size, 0));
  if (files.length === 1 && !files[0].webkitRelativePath) {
    return prepareRestore(readExportZip(new Uint8Array(await files[0].arrayBuffer())));
  }
  const entries: ZipEntry[] = [];
  for (const file of files) {
    entries.push({ path: file.webkitRelativePath, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  return prepareRestore(entries);
}

function checkPath(path: string): void {
  const parts = path.split('/');
  if (path.length > 2048 || parts.length > 64 || /[\\:\p{Cc}]/u.test(path) ||
      parts.some(part => !part || part === '.' || part === '..')) throw new Error('备份路径无效，请检查目录层级和文件名');
}

// 只匹配导出时生成的当前层级相对路径，绝不访问包外的本地文件或网络。
function mapImages(markdown: string, depth: number, replace: (name: string) => string): string {
  return markdown.replace(/(?<![\w/.:\\-])((?:\.\.\/)*)assets\/([\w-]+\.[a-zA-Z0-9]{1,8})(?![\w./?%-])/g,
    (whole, prefix: string, name: string) => prefix.length === depth * 3 ? replace(name) : whole);
}

export function prepareRestore(entries: ZipEntry[]): RestorePlan {
  checkSize(entries.length, entries.reduce((n, e) => n + (e.bytes?.length ?? 0), 0));
  const root = entries[0]?.path.split('/')[0];
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  for (const entry of entries) {
    const dir = entry.path.endsWith('/');
    checkPath(dir ? entry.path.slice(0, -1) : entry.path);
    if (!entry.path.startsWith(`${root}/`)) throw new Error('请选择一个导出根目录');
    const path = entry.path.slice(root.length + 1).replace(/\/$/, '');
    if (files.has(path) || dirs.has(path)) throw new Error(`备份路径重复：${path}`);
    if (dir) dirs.add(path);
    else if (entry.bytes) files.set(path, entry.bytes);
  }

  const warnings: string[] = [];
  const missing = new Set<string>();
  const images: RestorePlan['images'] = new Map();
  const records = new Map<string, ManifestNode>();
  const manifestBytes = files.get(MANIFEST_NAME);
  let manifest = null;
  if (manifestBytes) {
    try { manifest = parseManifest(decoder.decode(manifestBytes)); } catch { /* 非 UTF-8 时按目录导入 */ }
  }
  if (manifest) {
    checkSize(manifest.nodes.length, 0);
    for (const node of manifest.nodes) {
      checkPath(node.path);
      if (records.has(node.path)) throw new Error(`清单路径重复：${node.path}`);
      if (node.type === 'dir') dirs.add(node.path);
      else if (!files.has(node.path)) warnings.push(`缺少文档：${node.path}`);
      records.set(node.path, node);
    }
  } else {
    warnings.push('清单缺失或无法读取，按目录和文件名导入，无法还原关键词和原顺序');
  }

  const items: Item[] = [];
  const now = Date.now();
  const add = (path: string, parentId: string | null, type: NodeMeta['type'], markdown?: string) => {
    checkSize(items.length + 1, 0);
    const data = records.get(path);
    const info = data?.type === type ? data : undefined;
    const name = path.split('/').pop() || root;
    const nodeId = nanoid();
    const meta: NodeMeta = {
      _id: metaId(nodeId), nodeId, parentId, type,
      name: info?.name.trim() || (type === 'doc' ? name.replace(docExt, '') : name) || '未命名',
      createdAt: info?.createdAt ?? now, updatedAt: info?.updatedAt ?? now,
      order: Number.isSafeInteger(info?.order) ? info!.order : (items.length + 1) * ORDER_STEP,
      ...(type === 'doc' && { keywordEnabled: !!info?.keywordEnabled, keywords: info?.keywords ?? [] }),
    };
    items.push({ meta, markdown });
    return nodeId;
  };
  const parents = new Map([['', add('', null, 'dir')]]);
  const ensureDir = (path: string): string => {
    const id = parents.get(path);
    if (id) return id;
    if (files.has(path)) throw new Error(`文件与目录重名：${path}`);
    const newId = add(path, ensureDir(path.slice(0, Math.max(0, path.lastIndexOf('/')))), 'dir');
    parents.set(path, newId);
    return newId;
  };
  for (const dir of dirs) {
    if (dir !== ASSET_DIR || records.has(dir)) ensureDir(dir);
  }
  for (const [path, bytes] of files) {
    if (!docExt.test(path)) continue;
    if (bytes.length > MAX_DOC_BYTES) throw new Error(`${path} 超出单篇文档大小限制`);
    const parts = path.split('/');
    parts.pop();
    const markdown = decoder.decode(bytes).replace(/fundoc-asset:\/\/([\w-]+)/g, (_, id: string) => {
      missing.add(id);
      return `fundoc-missing://${id}`;
    });
    mapImages(markdown, parts.length, name => {
      const image = files.get(`${ASSET_DIR}/${name}`);
      const mime = mimes.get(name.split('.').pop()!.toLowerCase());
      if (image?.length && mime) {
        if (image.length > 10 * 1024 * 1024) throw new Error(`${name} 超出附件 10 MB 上限`);
        images.set(name, { bytes: image, mime });
      } else missing.add(name);
      return name;
    });
    add(path, ensureDir(parts.join('/')), 'doc', markdown);
  }
  if (items.length === 1) throw new Error('没有可恢复的文档或目录');
  return { items, images, warnings, missing: [...missing] };
}

/** 仅创建新节点。先收集成功写入的记录，部分失败时逆序清理。 */
export function writeRestore(plan: RestorePlan, existing: NodeMeta[], enableKeywords = true): NodeMeta[] {
  const saved: NodeMeta[] = [];
  const bodies: string[] = [];
  const assets = new Map<string, string>();
  const depths = new Map<string, number>();
  const names = new Set(existing.filter(m => m.parentId === null).map(m => m.name.toLowerCase()));
  try {
    for (const [name, image] of plan.images) assets.set(name, storeAsset(image.bytes, image.mime));
    for (const { meta, markdown } of plan.items) {
      const { nodeId, parentId } = meta;
      if (host.db.get(meta._id) || host.db.get(bodyId(nodeId))) throw new Error('检测到同名记录，请重新选择备份');
      const next = { ...meta };
      if (!parentId) next.name = uniqueSegment(names, next.name);
      const depth = parentId ? (depths.get(parentId) ?? 0) : -1;
      depths.set(nodeId, depth + 1);
      if (markdown !== undefined) {
        const body = !assets.size ? markdown : mapImages(markdown, depth, name => assets.has(name)
          ? ASSET_SCHEME + assets.get(name) : '../'.repeat(depth) + ASSET_DIR + '/' + name);
        next.bodySize = saveBody(nodeId, body, true);
        bodies.push(nodeId);
        if (!enableKeywords) next.keywordEnabled = false;
      }
      saved.push(saveMeta(next, true));
    }
    return saved;
  } catch (error) {
    let failed = false;
    for (const meta of saved.reverse()) {
      try { removeMeta(meta.nodeId); } catch { failed = true; }
    }
    for (const id of bodies.reverse()) {
      try { removeBody(id); } catch { failed = true; }
    }
    try { removeAssets([...assets.values()]); } catch { failed = true; }
    if (failed) throw new Error('恢复中断，部分新记录未清理，请检查目录后再试');
    throw error;
  }
}
