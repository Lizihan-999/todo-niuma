<script setup lang="ts">
import { ref } from 'vue';
import type { Tag } from '@todo/shared';
import { tagColorOf } from '@/utils/tagColor';

defineProps<{
  tags: Tag[];
  activeTagId?: string;
}>();

const emit = defineEmits<{
  (e: 'select', id: string | undefined): void;
  (e: 'create', name: string): void;
  (e: 'rename', id: string, name: string): void;
  (e: 'remove', id: string): void;
}>();

const newName = ref('');
const editingId = ref<string | null>(null);
const draft = ref('');

function submitCreate(): void {
  const name = newName.value.trim();
  if (!name) return;
  emit('create', name);
  newName.value = '';
}

function startRename(tag: Tag): void {
  editingId.value = tag.id;
  draft.value = tag.name;
}

function commitRename(id: string): void {
  if (editingId.value !== id) return;
  const name = draft.value.trim();
  editingId.value = null;
  if (name) emit('rename', id, name);
}

function cancelRename(): void {
  editingId.value = null;
}

function removeTag(tag: Tag): void {
  uni.showModal({
    title: '确认',
    content: `确定把标签「${tag.name}」撕掉？`,
    success: (res) => {
      if (res.confirm) {
        emit('remove', tag.id);
      }
    },
  });
}
</script>

<template>
  <view class="tag-manager">
    <text class="section-title">标签车间 🏷️</text>

    <view
      class="chip"
      :class="{ active: !activeTagId }"
      @tap="emit('select', undefined)"
    >
      <text>全部任务</text>
    </view>

    <view v-if="tags.length > 0" class="tag-list">
      <view
        v-for="tag in tags"
        :key="tag.id"
        class="tag-row"
        :class="{ active: tag.id === activeTagId }"
      >
        <template v-if="editingId === tag.id">
          <input
            v-model="draft"
            class="input tag-edit-input"
            type="text"
            @confirm="commitRename(tag.id)"
            @blur="commitRename(tag.id)"
          />
        </template>
        <template v-else>
          <view class="tag-name-btn" @tap="emit('select', tag.id)">
            <view class="dot" :style="{ background: tagColorOf(tag) }"></view>
            <text>{{ tag.name }}</text>
          </view>
          <view class="icon-btn" @tap="startRename(tag)">
            <text>✏️</text>
          </view>
          <view class="icon-btn" @tap="removeTag(tag)">
            <text>🗑️</text>
          </view>
        </template>
      </view>
    </view>
    <text v-else class="tag-empty muted">还没有标签，下面造一个 👇</text>

    <view class="tag-add">
      <input
        v-model="newName"
        class="input"
        type="text"
        placeholder="新标签名…"
        @confirm="submitCreate"
      />
      <view class="btn btn--blue" @tap="submitCreate">
        <text>贴！</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.tag-manager {
  padding: 4rpx 0;
}
.tag-list {
  margin-top: 16rpx;
}
.tag-row {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 12rpx 0;
  border-bottom: 2rpx dashed rgba(0, 0, 0, 0.1);
}
.tag-row.active {
  background: rgba(255, 215, 0, 0.1);
  border-radius: 8rpx;
  padding: 12rpx 8rpx;
}
.tag-name-btn {
  display: flex;
  align-items: center;
  gap: 10rpx;
  flex: 1;
  font-weight: 700;
  font-size: 26rpx;
}
.tag-edit-input {
  flex: 1;
}
.tag-empty {
  display: block;
  margin: 16rpx 0;
}
.tag-add {
  display: flex;
  align-items: center;
  gap: 12rpx;
  margin-top: 20rpx;
}
.tag-add .input {
  flex: 1;
}
</style>
