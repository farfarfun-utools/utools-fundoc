<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { useDocs } from '../composables/useDocs';
import { readBackup, type RestorePlan } from '../lib/restore';
import { buildTree } from '../lib/tree';
import type { TreeNode } from '../lib/types';
import Icon from './Icon.vue';

const {
  state, activeMeta, exportNode, printActive, copyActiveAsImage, exportActiveAsImage,
  createNode, importDocuments, importResult, restoreBackup, currentRevisions, deleted, undoDelete, notify,
} = useDocs();
const trigger = ref<HTMLButtonElement>();
const menu = ref<HTMLDialogElement>();
const panel = ref<HTMLDialogElement>();
const md = ref<HTMLInputElement>();
const directory = ref<HTMLInputElement>();
const zip = ref<HTMLInputElement>();
const loading = ref(false);
const plan = shallowRef<RestorePlan>();
const keywords = ref(true);
const error = ref('');
const mode = ref<'恢复预览' | '最近修订' | '导入明细'>('恢复预览');
const revision = ref(0);
const selected = computed(() => currentRevisions.value[revision.value]);
const rows = computed(() => {
  const result: TreeNode[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      result.push(node);
      walk(node.children);
    }
  };
  if (plan.value) walk(buildTree(plan.value.items.map(item => item.meta)).roots);
  return result;
});
const diff = computed(() => {
  const before = (selected.value?.markdown ?? '').split('\n');
  const after = state.markdown.split('\n');
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < Math.min(before.length, after.length) - start && before.at(-end - 1) === after.at(-end - 1)) end++;
  return { line: start + 1, before: before.slice(start, before.length - end), after: after.slice(start, after.length - end) };
});

function openMenu(): void {
  const el = menu.value!;
  const box = trigger.value!.getBoundingClientRect();
  el.style.top = `${box.bottom + 4}px`;
  el.style.right = `${Math.min(innerWidth - box.right, Math.max(4, innerWidth - 210))}px`;
  el.showModal();
}

async function show(title: typeof mode.value): Promise<void> {
  error.value = '';
  mode.value = title;
  revision.value = 0;
  await nextTick();
  panel.value?.showModal();
}

watch(importResult, result => {
  if (result && (result.failed.length || result.skipped.length)) void show('导入明细');
});

async function choose(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (!files.length || loading.value) return;
  loading.value = true;
  try {
    if (input === md.value) {
      await importDocuments(files.map(file => ({ name: file.name, read: () => file.text() })));
    } else {
      plan.value = await readBackup(files);
      keywords.value = true;
      await show('恢复预览');
    }
  } catch (cause) {
    notify(cause instanceof Error ? cause.message : '读取失败');
  } finally {
    loading.value = false;
  }
}

async function saveCopy(markdown: string): Promise<void> {
  const meta = activeMeta.value;
  if (!meta) return;
  const name = `${meta.name}（副本）`;
  if (!await createNode('doc', meta.parentId, { name, markdown, open: false })) {
    error.value = state.notice;
    return;
  }
  panel.value?.close();
  notify(`已另存为「${name}」`);
}

async function retry(): Promise<void> {
  if (!importResult.value) return;
  loading.value = true;
  try { await importDocuments(importResult.value.failed); } finally { loading.value = false; }
}

function restore(): void {
  if (!plan.value) return;
  if (restoreBackup(plan.value, keywords.value)) panel.value?.close();
  else error.value = state.notice;
}
</script>

<template>
  <button ref="trigger" class="icon-btn icon-btn-split" title="文件操作" aria-haspopup="dialog" :disabled="state.busy || loading" @click="openMenu">
    {{ loading ? '读取中' : '文件' }}<Icon name="chevron-down" class="icon-btn-caret" />
  </button>
  <input ref="md" type="file" accept=".md,.markdown,text/markdown" multiple hidden @change="choose" />
  <input ref="directory" type="file" webkitdirectory multiple hidden @change="choose" />
  <input ref="zip" type="file" accept=".zip,application/zip" hidden @change="choose" />

  <Teleport to="body">
    <dialog ref="menu" class="file-menu" aria-label="文件操作" @click.self="menu?.close()" @keydown.esc="menu?.close()">
      <div class="ctx-menu" @click="menu?.close()">
        <button class="ctx-item" @click="md?.click()"><Icon name="upload" />导入 Markdown</button>
        <button class="ctx-item" @click="directory?.click()"><Icon name="folder" />恢复导出目录</button>
        <button class="ctx-item" @click="zip?.click()"><Icon name="refresh" />恢复 ZIP</button>
        <button v-if="importResult" class="ctx-item" @click="show('导入明细')"><Icon name="list" />上次导入明细</button>
        <button v-if="deleted.length" class="ctx-item" :title="deleted[0].meta.name" @click="undoDelete"><Icon name="trash" />撤销删除（{{ deleted.length }} 项）</button>
        <template v-if="activeMeta">
          <div class="ctx-sep" />
          <button class="ctx-item" @click="saveCopy(state.markdown)"><Icon name="file" />另存为副本</button>
          <button class="ctx-item" @click="show('最近修订')"><Icon name="edit" />最近修订（{{ currentRevisions.length }}）</button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="copyActiveAsImage()"><Icon name="image" />复制为图片</button>
          <button class="ctx-item" @click="exportActiveAsImage()"><Icon name="download" />PNG 图片</button>
          <button class="ctx-item" @click="exportNode(state.activeNodeId)"><Icon name="markdown" />Markdown</button>
          <button class="ctx-item" @click="printActive()"><Icon name="printer" />打印 / 导出 PDF</button>
        </template>
        <button class="ctx-item" @click="exportNode(null)"><Icon name="folder" />导出整个资料库</button>
      </div>
    </dialog>
    <dialog ref="panel" class="dialog file-dialog" aria-labelledby="file-heading" @close="plan = undefined">
      <h2 id="file-heading" class="dialog-head">{{ mode }}</h2>
      <div class="dialog-body">
        <template v-if="mode === '恢复预览' && plan">
          <strong>将新建「{{ rows[0].name }}」目录，重名时自动编号</strong>
          <p>{{ rows.filter(n => n.type === 'doc').length }} 篇文档 · {{ rows.filter(n => n.type === 'dir').length }} 个目录 · {{ plan.images.size }} 张图片</p>
          <p v-for="(warning, i) in plan.warnings" :key="i" class="file-warning">{{ warning }}</p>
          <details v-if="plan.missing.length" open class="file-warning">
            <summary>缺少或不支持的图片（{{ plan.missing.length }}）</summary>
            <div v-for="item in plan.missing" :key="item">{{ item }}</div>
          </details>
          <label v-if="rows.some(n => n.keywordEnabled)">
            <input v-model="keywords" type="checkbox" /> 同时注册清单中的 uTools 全局关键词
          </label>
          <ul class="restore-tree">
            <li v-for="node in rows" :key="node.nodeId" :style="{ paddingLeft: Math.min(8, node.depth) * 14 + 'px' }">
              <Icon :name="node.type === 'dir' ? 'folder' : 'file'" />
              {{ node.name }} <small v-if="node.keywordEnabled">关键词 {{ node.keywords?.join('、') || node.name }}</small>
            </li>
          </ul>
        </template>
        <template v-else-if="mode === '最近修订'">
          <p class="field-hint">在本次会话中保留全库最近 10 次修订。仅显示本文的版本，另存副本会保留当前正文。</p>
          <template v-if="selected">
            <select v-model="revision" aria-label="选择修订" class="select">
              <option v-for="(item, i) in currentRevisions" :key="i" :value="i">{{ new Date(item.time).toLocaleString() }} · {{ item.label }}</option>
            </select>
            <template v-if="diff.before.length || diff.after.length">
              <p>变化范围从第 {{ diff.line }} 行开始</p>
              <strong>修订版本 · {{ diff.before.length }} 行</strong>
              <pre>{{ diff.before.join('\n') || '（空）' }}</pre>
              <strong>当前正文 · {{ diff.after.length }} 行</strong>
              <pre>{{ diff.after.join('\n') || '（空）' }}</pre>
            </template>
            <p v-else>与当前正文一致</p>
          </template>
          <p v-else>本文还没有修订记录</p>
        </template>
        <template v-else-if="mode === '导入明细' && importResult">
          <p>成功 {{ importResult.imported.length }} · 跳过 {{ importResult.skipped.length }} · 失败 {{ importResult.failed.length }}</p>
          <div v-for="(item, i) in importResult.failed" :key="'f'+i" class="file-warning">失败 · {{ item.name }}</div>
          <div v-for="(name, i) in importResult.skipped" :key="'s'+i">已跳过 · {{ name }}</div>
          <div v-for="(name, i) in importResult.imported" :key="'i'+i">已导入 · {{ name }}</div>
        </template>
        <p v-if="error" role="alert" class="file-warning">{{ error }}</p>
      </div>
      <div class="dialog-foot">
        <button class="btn" @click="panel?.close()">{{ mode === '恢复预览' ? '取消' : '关闭' }}</button>
        <button v-if="mode === '恢复预览'" class="btn btn-primary" @click="restore">恢复到新目录</button>
        <button v-if="mode === '最近修订' && selected" class="btn btn-primary" @click="saveCopy(selected.markdown)">另存为副本</button>
        <button v-if="mode === '导入明细' && importResult?.failed.length" class="btn btn-primary" :disabled="loading" @click="retry">仅重试失败项</button>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
dialog:not([open]) { display: none; }
dialog { color: var(--text); margin: auto; padding: 0; }
.file-menu { margin: 0 0 0 auto; background: transparent; border: 0; border-radius: var(--radius-lg); box-shadow: var(--float-shadow); }
.file-menu::backdrop { background: transparent; }
.file-menu .ctx-menu { position: static; max-height: calc(100vh - 100px); overflow: auto; width: 194px; }
.file-dialog { max-width: min(540px, 94vw); max-height: 88vh; font-size: 13px; line-height: 1.65; overflow-wrap: anywhere; }
.file-dialog::backdrop { background: rgb(0 0 0 / 35%); }
.file-dialog h2 { margin: 0; }
.file-dialog p { margin: 6px 0 12px; }
.file-dialog pre, .restore-tree { background: var(--fill-light); padding: 10px; border-radius: var(--radius); white-space: pre-wrap; list-style: none; }
.restore-tree li { padding-block: 3px; }
.restore-tree svg { display: inline; vertical-align: middle; width: 16px; height: 16px; color: var(--primary-strong); }
.restore-tree small { color: var(--muted); margin-inline-start: 6px; }
.file-warning { color: var(--danger); }
</style>
