import { beforeEach, expect, it, vi } from 'vitest';
import { assetDocId, collectAssetIds } from '../src/lib/asset';
import { buildExportPlan } from '../src/lib/export';
import { host } from '../src/lib/host';
import { prepareRestore, readBackup, writeRestore } from '../src/lib/restore';
import { loadBody, saveBody } from '../src/lib/storage';
import type { NodeMeta } from '../src/lib/types';
import { createZip, readExportZip, type ZipEntry } from '../src/lib/zip';
import { resetStorage } from './setup';

const encode = (text: string) => new TextEncoder().encode(text);
const doc = (path: string, text = '') => ({ path, bytes: encode(text) });
const image = new Uint8Array([1, 2, 3]);

function fixture(): ZipEntry[] {
  const meta = (id: string, parentId: string | null, name: string, type: NodeMeta['type'], order: number): NodeMeta =>
    ({ _id: 'meta@' + id, nodeId: id, parentId, name, type, createdAt: 10, updatedAt: 20, order });
  const plan = buildExportPlan([
    meta('a', null, '第一层', 'dir', 100),
    meta('b', 'a', '第二层', 'dir', 110),
    meta('empty', 'a', '空目录', 'dir', 105),
    { ...meta('c', 'b', '同名', 'doc', 9), keywordEnabled: true, keywords: ['检索'] },
    meta('d', 'b', '同名', 'doc', 4),
    meta('e', null, '顶层', 'doc', 2),
  ], null, {
    bodyOf: id => `# ${id}\n![共享](fundoc-asset://pic)`,
    assetOf: () => ({ bytes: image, mime: 'image/png' }),
  });
  return [
    { path: 'FunDoc/' },
    ...plan.dirs.map(path => ({ path: `FunDoc/${path}/` })),
    ...plan.files.map(file => ({
      path: 'FunDoc/' + file.path, bytes: file.kind === 'text' ? encode(file.text) : file.bytes,
    })),
  ];
}

beforeEach(resetStorage);

it('导出 ZIP、预览、恢复到新目录，保留重名文档、层级、空目录、顺序、时间、关键词及共享图片', async () => {
  const zip = createZip(fixture());
  const plan = await readBackup([new File([zip.slice()], '备份.zip')]);
  expect(host.db.allDocs('')).toEqual([]);
  expect(plan.missing).toEqual([]);
  expect(plan.warnings).toEqual([]);
  expect(plan.images.size).toBe(1);
  const saved = writeRestore(plan, []);
  const named = (name: string) => saved.find(m => m.name === name)!;
  expect(saved).toHaveLength(7);
  expect(named('空目录').parentId).toBe(named('第一层').nodeId);
  expect(named('第二层').parentId).toBe(named('第一层').nodeId);
  const docs = saved.filter(m => m.name === '同名');
  expect(docs.map(m => m.order)).toEqual([4, 9]);
  expect(docs[1]).toMatchObject({ parentId: named('第二层').nodeId, createdAt: 10,
    updatedAt: 20, keywordEnabled: true, keywords: ['检索'] });
  const id = collectAssetIds(await loadBody(named('顶层').nodeId))[0];
  expect(id).not.toBe('pic');
  expect(await loadBody(docs[1].nodeId)).toBe(`# c\n![共享](fundoc-asset://${id})`);
  expect(await loadBody(docs[0].nodeId)).toBe(`# d\n![共享](fundoc-asset://${id})`);
  expect(host.db.getAttachment(assetDocId(id))).toEqual(image);
  const again = writeRestore(prepareRestore(fixture().filter(e => e.bytes)), saved, false);
  expect(again[0].name).toBe('FunDoc (2)');
  expect(again.some(m => m.keywordEnabled)).toBe(false);
  expect(again.find(m => m.name === '空目录')).toBeTruthy();
});

it('坏清单退回目录导入，缺图单列，不串用同名附件，不改写外链、错误相对路径', async () => {
  const plan = prepareRestore([
    doc('库/fundoc.json', '{'), doc('库/子/标题.md', 'fundoc-asset://old ../assets/missing.jpg ../assets/pic.png https://a/assets/pic.png ../../assets/pic.png'),
    { path: '库/assets/pic.png', bytes: image },
  ]);
  expect(plan.missing).toEqual(['old', 'missing.jpg']);
  expect(plan.warnings[0]).toContain('清单');
  const saved = writeRestore(plan, []);
  const body = await loadBody(saved.at(-1)!.nodeId);
  expect(body).toMatch(/^fundoc-missing:\/\/old \.\.\/assets\/missing.jpg fundoc-asset:\/\/[\w-]+ https:\/\/a\/assets\/pic.png \.\.\/\.\.\/assets\/pic.png$/);
  expect(saved.at(-1)!.parentId).toBe(saved[1].nodeId);
});

it('拒绝危险、重复、过深和超限的路径以及损坏的 ZIP', () => {
  for (const path of ['/a.md', '库/../a.md', '库/a\\b.md', 'C:/a.md', '库//a.md', 'a/'.repeat(70) + 'a.md']) {
    expect(() => prepareRestore([doc(path)])).toThrow();
  }
  expect(() => prepareRestore([doc('库/a.md'), doc('库/a.md')])).toThrow('重复');
  expect(() => prepareRestore(Array(5001).fill(doc('库/a.md')))).toThrow('5000');
  expect(() => prepareRestore([{ path: '库/大.md', bytes: new Uint8Array(1024 * 1024) }])).toThrow('限制');
  const zip = createZip([doc('库/a.md', 'abc')]);
  for (const position of [0, 8, 39, zip.length - 24, zip.length - 12]) {
    const bad = zip.slice();
    bad[position] ^= 1;
    expect(() => readExportZip(bad)).toThrow('ZIP');
  }
  expect(() => readExportZip(zip.slice(0, -4))).toThrow('ZIP');
});

it('写入中断后仅回滚本次记录，旧文档和孤立正文不受影响', async () => {
  saveBody('c', '已有文档');
  const plan = prepareRestore(fixture());
  const original = host.db.put;
  const failed = plan.items.find(item => item.markdown)!.meta._id;
  const spy = vi.spyOn(host.db, 'put').mockImplementation(doc =>
    doc._id === failed ? { id: failed, error: true, message: '已满' } : original(doc));
  try {
    expect(() => writeRestore(plan, [])).toThrow('已满');
  } finally { spy.mockRestore(); }
  expect(host.db.allDocs('').map(m => m._id)).toEqual(['body@c']);
  saveBody(plan.items[1].meta.nodeId, '旧正文');
  expect(() => writeRestore(plan, [])).toThrow('同名');
  expect(host.db.allDocs('meta@')).toHaveLength(0);
  expect(host.db.allDocs('asset@')).toHaveLength(0);
  expect(await loadBody(plan.items[1].meta.nodeId)).toBe('旧正文');
  expect(await loadBody('c')).toBe('已有文档');
});
