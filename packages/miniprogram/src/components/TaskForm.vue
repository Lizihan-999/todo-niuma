<script setup lang="ts">
import { ref } from 'vue';
import type { Priority, Recurrence, Tag, Task, TaskCreateInput } from '@todo/shared';
import { tagColorOf } from '@/utils/tagColor';

const props = defineProps<{
  initial?: Task;
  tags: Tag[];
  submitText?: string;
}>();

const emit = defineEmits<{
  (e: 'submit', payload: TaskCreateInput): void;
  (e: 'cancel'): void;
}>();

const title = ref(props.initial?.title ?? '');
const description = ref(props.initial?.description ?? '');
const priority = ref<Priority>(props.initial?.priority ?? 'medium');
const dueDate = ref(props.initial?.dueDate ?? '');
const tagIds = ref<string[]>(props.initial?.tagIds ?? []);
const recurrence = ref<Recurrence>(props.initial?.recurrence ?? 'once');
const titleError = ref('');

const priorities: { value: Priority; label: string }[] = [
  { value: 'high', label: '火烧眉毛 🔥' },
  { value: 'medium', label: '正常搬砖 🧱' },
  { value: 'low', label: '不急，先摸鱼 🐟' },
];

function toggleTag(id: string): void {
  tagIds.value = tagIds.value.includes(id)
    ? tagIds.value.filter((t) => t !== id)
    : [...tagIds.value, id];
}

function onDateChange(e: any): void {
  dueDate.value = e.detail.value;
}

function handleSubmit(): void {
  const trimmed = title.value.trim();
  if (!trimmed) {
    titleError.value = '标题都不写，牛马无从下手啊！';
    return;
  }
  titleError.value = '';
  emit('submit', {
    title: trimmed,
    description: description.value.trim() || undefined,
    priority: priority.value,
    dueDate: dueDate.value || undefined,
    tagIds: tagIds.value,
    recurrence: recurrence.value,
  });
  if (!props.initial) {
    title.value = '';
    description.value = '';
    priority.value = 'medium';
    dueDate.value = '';
    tagIds.value = [];
    recurrence.value = 'once';
  }
}
</script>

<template>
  <view class="form-grid card">
    <view class="form-head">
      <text class="section-title">{{ initial ? '改活现场 🔧' : '领一个新活 📦' }}</text>
      <view v-if="initial" class="btn btn--mini" @tap="emit('cancel')">
        <text>不改了</text>
      </view>
    </view>

    <view class="field">
      <text class="field-label">标题（必填）</text>
      <input
        v-model="title"
        class="input"
        type="text"
        placeholder="这活叫什么？"
        @input="titleError = ''"
      />
      <text v-if="titleError" class="field-error">⚠️ {{ titleError }}</text>
    </view>

    <view class="field">
      <text class="field-label">描述</text>
      <textarea
        v-model="description"
        class="input textarea"
        placeholder="细节写一写，干起来不懵"
        :maxlength="2000"
      />
    </view>

    <view class="form-row">
      <view class="field">
        <text class="field-label">优先级</text>
        <view class="seg">
          <view
            v-for="p in priorities"
            :key="p.value"
            class="btn btn--mini"
            :class="{ active: priority === p.value }"
            @tap="priority = p.value"
          >
            <text>{{ p.label }}</text>
          </view>
        </view>
      </view>
      <view class="field">
        <text class="field-label">截止日期</text>
        <picker mode="date" :value="dueDate" @change="onDateChange">
          <view class="input date-picker">
            <text>{{ dueDate || '选择日期' }}</text>
          </view>
        </picker>
      </view>
    </view>

    <view class="field">
      <text class="field-label">重复</text>
      <view class="seg">
        <view
          class="btn btn--mini"
          :class="{ active: recurrence === 'once' }"
          @tap="!initial && (recurrence = 'once')"
        >
          <text>一次性</text>
        </view>
        <view
          class="btn btn--mini"
          :class="{ active: recurrence === 'daily' }"
          @tap="!initial && (recurrence = 'daily')"
        >
          <text>每日</text>
        </view>
      </view>
      <text v-if="initial" class="muted recur-hint">创建后不可更改</text>
    </view>

    <view class="field">
      <text class="field-label">标签</text>
      <text v-if="tags.length === 0" class="muted">还没有标签，先去标签车间造一个</text>
      <view v-else class="seg">
        <view
          v-for="tag in tags"
          :key="tag.id"
          class="chip"
          :class="{ active: tagIds.includes(tag.id) }"
          @tap="toggleTag(tag.id)"
        >
          <view class="dot" :style="{ background: tagColorOf(tag) }"></view>
          <text>{{ tag.name }}</text>
        </view>
      </view>
    </view>

    <view class="btn btn--yellow submit-btn" @tap="handleSubmit">
      <text>{{ submitText ?? '上架新活 📦' }}</text>
    </view>
  </view>
</template>

<style scoped>
.form-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 20rpx;
}
.field-label {
  display: block;
  font-size: 24rpx;
  font-weight: 900;
  margin-bottom: 8rpx;
  opacity: 0.8;
}
.form-row {
  display: flex;
  gap: 20rpx;
}
.form-row .field {
  flex: 1;
}
.textarea {
  height: 140rpx;
  padding: 16rpx 20rpx;
}
.date-picker {
  display: flex;
  align-items: center;
  height: 72rpx;
  font-size: 26rpx;
}
.recur-hint {
  margin-top: 8rpx;
  font-size: 22rpx;
}
.submit-btn {
  width: 100%;
  padding: 24rpx 0;
  font-size: 32rpx;
  text-align: center;
  margin-top: 12rpx;
}
</style>
