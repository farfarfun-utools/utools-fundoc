<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useDocs } from '../composables/useDocs';
import { CODE_THEMES, MODE_LABELS } from '../composables/useEditor';
import { formatKeys, SHORTCUTS } from '../composables/useShortcuts';
import type { EditorMode, ThemeMode } from '../lib/types';

const emit = defineEmits<{ close: [] }>();

const { state, cleanOrphanAssets } = useDocs();

const MODES: EditorMode[] = ['ir', 'wysiwyg', 'sv'];
const THEMES: Array<{ value: ThemeMode; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

const cleaning = ref(false);

const stats = computed(() => ({
  docs: state.metas.filter((m) => m.type === 'doc').length,
  dirs: state.metas.filter((m) => m.type === 'dir').length,
  keywords: state.metas.filter((m) => m.keywordEnabled).length,
}));

async function clean(): Promise<void> {
  cleaning.value = true;
  try {
    await cleanOrphanAssets();
  } catch {
    state.notice = '清理未完成，请检查同步状态';
  } finally {
    cleaning.value = false;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
  }
}

onMounted(() => globalThis.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => globalThis.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div class="mask" @click.self="emit('close')">
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="settings-dialog-title">
      <div id="settings-dialog-title" class="dialog-head">设置</div>

      <div class="dialog-body">
        <div class="field">
          <div class="field-label"><span>编辑模式</span></div>
          <select v-model="state.settings.mode" class="select">
            <option v-for="mode in MODES" :key="mode" :value="mode">{{ MODE_LABELS[mode] }}</option>
          </select>
          <p class="field-hint">
            即时渲染是单屏、边写边渲染；分屏预览是左右两栏。切换会重建编辑器。
          </p>
        </div>

        <div class="field">
          <div class="field-label"><span>外观</span></div>
          <select v-model="state.settings.theme" class="select">
            <option v-for="item in THEMES" :key="item.value" :value="item.value">
              {{ item.label }}
            </option>
          </select>
        </div>

        <div class="field">
          <div class="field-label"><span>代码块配色</span></div>
          <select v-model="state.settings.codeTheme" class="select">
            <option v-for="item in CODE_THEMES" :key="item.value" :value="item.value">
              {{ item.label }}
            </option>
          </select>
          <p class="field-hint">
            「跟随界面」只借用 GitHub 的语法着色，底色跟着亮 / 暗主题走。
            选具体主题时底色归主题自己管 —— Monokai、Nord 没有亮色版本，
            亮色界面里也是深色代码块。打印和导出的图片不受这里影响，一律按亮色出。
          </p>
        </div>

        <div class="field">
          <label class="field-label">
            <span>用正文首个标题作为文档名</span>
            <button
              type="button"
              role="switch"
              :aria-checked="state.settings.syncTitleFromHeading"
              class="switch"
              :class="{ on: state.settings.syncTitleFromHeading }"
              @click="state.settings.syncTitleFromHeading = !state.settings.syncTitleFromHeading"
            />
          </label>
          <p class="field-hint">
            打开后，保存时会把正文里第一个标题同步成左边树上的文档名。
          </p>
        </div>

        <div class="field">
          <label class="field-label">
            <span>标题自动编号</span>
            <button
              type="button"
              role="switch"
              :aria-checked="state.settings.headingNumber"
              class="switch"
              :class="{ on: state.settings.headingNumber }"
              @click="state.settings.headingNumber = !state.settings.headingNumber"
            />
          </label>
          <p class="field-hint">
            给大纲和正文里的标题标上 1 / 1.1 / 1.2 这样的章节号，打印的 PDF 里也有。
            数字只画在屏幕上，不会写进 Markdown，导出的 .md 还是原样。
            正文里已经手写了编号的文档会显示两组数字，那就关掉它。
          </p>
        </div>

        <div class="field">
          <div class="field-label">
            <span>自动保存延迟</span>
            <span class="doc-state">{{ state.settings.autoSaveDelay }} ms</span>
          </div>
          <input
            v-model.number="state.settings.autoSaveDelay"
            class="input"
            type="range"
            min="300"
            max="3000"
            step="100"
          />
          <p class="field-hint">
            停止输入这么久后写入数据库。切换文档和退出插件时无论如何都会立刻保存。
          </p>
        </div>

        <div class="field">
          <div class="field-label"><span>数据</span></div>
          <p class="field-hint">
            共 {{ stats.docs }} 篇文档、{{ stats.dirs }} 个目录，{{ stats.keywords }} 篇配了关键词。
            内容存在 uTools 数据库里，开通会员后会自动跨设备同步。
          </p>
          <button class="btn btn-sm" style="margin-top: 8px" :disabled="cleaning" @click="clean">
            {{ cleaning ? '清理中…' : '清理无引用的图片' }}
          </button>
          <p class="field-hint">
            删文档、同步冲突都可能留下没人引用的图片。它们不会自动回收，可以在这里手动清掉。
          </p>
        </div>

        <div class="field">
          <div class="field-label"><span>快捷键</span></div>
          <ul class="keymap">
            <li v-for="item in SHORTCUTS" :key="item.action">
              <span>{{ item.label }}</span>
              <kbd>{{ formatKeys(item.keys) }}</kbd>
            </li>
          </ul>
          <p class="field-hint">
            编辑器内部的加粗、链接、撤销等快捷键由 Vditor 提供，上面这些是整个应用级的。
          </p>
        </div>
      </div>

      <div class="dialog-foot">
        <button class="btn btn-primary" @click="emit('close')">完成</button>
      </div>
    </div>
  </div>
</template>
