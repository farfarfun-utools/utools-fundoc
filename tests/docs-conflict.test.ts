import { beforeEach, expect, it, vi } from 'vitest';
import { useDocs } from '../src/composables/useDocs';
import { assetDocId, storeAsset } from '../src/lib/asset';
import { host } from '../src/lib/host';
import { loadBody, MAX_DOC_BYTES, saveBody } from '../src/lib/storage';
import { resetStorage } from './setup';

const docs = useDocs();

beforeEach(() => {
  resetStorage();
  docs.deleted.value = [];
  docs.importResult.value = null;
  docs.state.metas = [{
    _id: 'meta@local', nodeId: 'local', type: 'doc', parentId: null, name: '笔记',
    order: 1, createdAt: 1, updatedAt: 1,
  }];
  docs.state.activeNodeId = 'local';
  docs.state.markdown = '本机草稿';
  docs.state.dirty = true;
  docs.state.conflict = { remoteMarkdown: '远端版本' };
});

it('副本保存失败时保留本机草稿与冲突，缩短正文后可以重试', async () => {
  docs.state.markdown = 'a'.repeat(MAX_DOC_BYTES);
  await docs.resolveConflictKeepBoth();

  expect(docs.state.markdown.length).toBe(MAX_DOC_BYTES);
  expect(docs.state.conflict?.remoteMarkdown).toBe('远端版本');
  expect(docs.state.dirty).toBe(true);
  expect(docs.state.notice).toContain('上限');

  docs.setMarkdown('缩短后的草稿');
  await docs.resolveConflictKeepBoth();
  const copy = docs.state.metas.find((meta) => meta.nodeId !== 'local')!;
  expect(await loadBody(copy.nodeId)).toBe('缩短后的草稿');
  expect(docs.state.markdown).toBe('远端版本');
  expect(docs.state.conflict).toBeNull();
});

it('删除副本时保护可撤销的图片，下一次删除才回收未引用附件', async () => {
  const shared = storeAsset(new Uint8Array([1]), 'image/png');
  const local = storeAsset(new Uint8Array([2]), 'image/png');
  const remote = `![图](fundoc-asset://${shared})`;
  saveBody('local', remote);
  docs.state.markdown = `${remote}\n![本地图](fundoc-asset://${local})`;
  docs.state.conflict = { remoteMarkdown: remote };
  await docs.resolveConflictKeepBoth();
  const copy = docs.state.metas.find((meta) => meta.nodeId !== 'local')!;

  await docs.deleteNode(copy.nodeId);

  expect(host.db.getAttachment(assetDocId(shared))).toEqual(new Uint8Array([1]));
  expect(await docs.cleanOrphanAssets()).toBe(0);
  expect(host.db.getAttachment(assetDocId(local))).toEqual(new Uint8Array([2]));
  const next = await docs.createNode('doc', null, { open: false });
  await docs.deleteNode(next!);
  expect(host.db.getAttachment(assetDocId(local))).toBeNull();
  expect(host.db.getAttachment(assetDocId(shared))).toEqual(new Uint8Array([1]));
});

it('清理图片时也保护冲突中尚未写入正文的图片', async () => {
  const draftImage = storeAsset(new Uint8Array([1]), 'image/png');
  storeAsset(new Uint8Array([2]), 'image/png');
  docs.state.markdown = `![本地图](fundoc-asset://${draftImage})`;

  expect(await docs.cleanOrphanAssets()).toBe(1);
  expect(host.db.getAttachment(assetDocId(draftImage))).toEqual(new Uint8Array([1]));
  expect(docs.state.dirty).toBe(true);
});

it('冲突未解决时不会自动覆盖远端或切走本机草稿', async () => {
  saveBody('local', '远端版本');
  saveBody('other', '另一篇');

  docs.flush();
  await docs.openNode('other');

  expect(await loadBody('local')).toBe('远端版本');
  expect(docs.state.activeNodeId).toBe('local');
  expect(docs.state.markdown).toBe('本机草稿');
  expect(docs.state.conflict?.remoteMarkdown).toBe('远端版本');
});

it('删除当前正在编辑的文档时先取消自动保存定时器，避免把已删文档复活', async () => {
  docs.state.conflict = null;
  docs.state.settings.autoSaveDelay = 20;
  saveBody('local', '初始内容');
  docs.setMarkdown('刚改过但马上要删的内容');

  await docs.deleteNode('local');
  await new Promise((resolve) => setTimeout(resolve, 60));

  expect(host.db.get('meta@local')).toBeNull();
  expect(host.db.get('body@local')).toBeNull();
});

it('新建文档写入元数据失败时会清理已写入的孤立正文', async () => {
  const originalPut = host.db.put;
  host.db.put = (doc) => {
    if (doc._id.startsWith('meta@')) return { id: doc._id, ok: false, error: true, message: 'meta write failed' };
    return originalPut(doc);
  };
  try {
    const id = await docs.createNode('doc', null, { name: '孤立测试', markdown: '孤立正文', open: false });
    expect(id).toBeNull();
    expect(host.db.allDocs('body@').some((doc) => doc.markdown === '孤立正文')).toBe(false);
  } finally {
    host.db.put = originalPut;
  }
});

it('快速连续切换文档时，先发起但后返回的 loadBody 不会覆盖后打开的文档正文', async () => {
  docs.state.conflict = null;
  docs.state.dirty = false;
  saveBody('docA', '文档 A 的正文');
  saveBody('docB', '文档 B 的正文');

  let resolveA!: (doc: DbDoc | null) => void;
  const originalGet = host.db.promises.get;
  host.db.promises.get = (id: string) => {
    if (id === 'body@docA') {
      return new Promise((resolve) => {
        resolveA = resolve;
      });
    }
    return originalGet(id);
  };

  try {
    const openingA = docs.openNode('docA');
    const openingB = docs.openNode('docB');
    await openingB;
    expect(docs.state.activeNodeId).toBe('docB');
    expect(docs.state.markdown).toBe('文档 B 的正文');

    resolveA({ _id: 'body@docA', markdown: '文档 A 的正文' });
    await openingA;
    expect(docs.state.activeNodeId).toBe('docB');
    expect(docs.state.markdown).toBe('文档 B 的正文');
  } finally {
    host.db.promises.get = originalGet;
  }
});

it('连续触发相同提示文案时会重置自动消失定时器，不被旧定时器提前清空', () => {
  vi.useFakeTimers();
  try {
    docs.notify('没有需要清理的图片');
    vi.advanceTimersByTime(3000);
    docs.notify('没有需要清理的图片');
    vi.advanceTimersByTime(2000);
    expect(docs.state.notice).toBe('没有需要清理的图片');
    vi.advanceTimersByTime(2100);
    expect(docs.state.notice).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('整棵目录可撤销且不覆盖新文档，最后一篇删除时清空编辑区', async () => {
  docs.state.conflict = null;
  docs.state.metas = [];
  docs.state.activeNodeId = null;
  docs.state.dirty = false;
  const dir = await docs.createNode('dir', null, { name: '资料' });
  const doc = await docs.createNode('doc', dir, { name: '原文', markdown: '修改前' });
  docs.setKeywords(doc!, true, ['关键词']);
  docs.setMarkdown('刚写完');
  expect(docs.currentRevisions.value[0].markdown).toBe('修改前');
  await docs.deleteNode(dir!);
  expect(docs.state.metas).toHaveLength(0);
  expect(docs.state.markdown).toBe('');
  expect(docs.deleted.value).toHaveLength(2);
  await docs.createNode('dir', null, { name: '资料' });
  docs.undoDelete();
  const folder = docs.state.metas.find(m => m.name === '资料 (2)')!;
  const child = docs.state.metas.find(m => m.parentId === folder.nodeId)!;
  expect(child.keywords).toEqual(['关键词']);
  expect(child.nodeId).not.toBe(doc);
  expect(await loadBody(child.nodeId)).toBe('刚写完');
  expect(docs.deleted.value).toHaveLength(0);
});

it('同步冲突时阻止删除，删除元数据出错也能还原正文', async () => {
  saveBody('local', '远端版本');
  await docs.deleteNode('local');
  expect(docs.state.markdown).toBe('本机草稿');
  expect(await loadBody('local')).toBe('远端版本');
  docs.resolveConflictKeepLocal();
  expect(docs.currentRevisions.value[0].markdown).toBe('远端版本');
  const original = host.db.remove;
  const spy = vi.spyOn(host.db, 'remove').mockImplementation(doc => {
    const id = typeof doc === 'string' ? doc : doc._id;
    return id.startsWith('meta@') ? { id, error: true } : original(doc);
  });
  try {
    await docs.deleteNode('local');
    expect(docs.state.notice).toContain('删除失败');
    expect(await loadBody('local')).toBe('本机草稿');
    expect(docs.deleted.value).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
});

it('导入明细允许仅重试失败文件', async () => {
  docs.state.conflict = null;
  const read = vi.fn().mockRejectedValueOnce(new Error('读取失败')).mockResolvedValue('乙');
  await docs.importDocuments([
    { name: '甲.md', read: async () => '甲' },
    { name: '别的.txt', read: async () => '跳过' },
    { name: '乙.markdown', read },
  ]);
  expect(docs.importResult.value).toMatchObject({ imported: ['甲.md'], skipped: ['别的.txt'] });
  await docs.importDocuments(docs.importResult.value!.failed);
  expect(docs.importResult.value).toMatchObject({ imported: ['乙.markdown'], failed: [] });
  expect(docs.state.metas.filter(m => m.name === '甲')).toHaveLength(1);
});

it('未同步到正文时取消导出，不生成空文档备份', async () => {
  docs.state.conflict = null;
  docs.state.dirty = false;
  await docs.exportNode(null);
  expect(docs.state.notice).toContain('正文不完整');
  expect(docs.state.notice).toContain('取消导出');
});
