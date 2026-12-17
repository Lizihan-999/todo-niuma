import { accumulateUsage } from '@todo/api-core';
import { ref } from 'vue';
import {
  chatApi,
  processFrame,
  EMPTY_REPLY_FALLBACK,
  ChatStreamError,
  type CarePayload,
  type ChatMessage,
  type ChatSession,
  type ChatToolTrace,
  type ChatUsage,
  type ChatJsonReply,
  type SessionUsage,
  type UserMemory,
  type SSEFrame,
  type StreamHandle,
} from '@todo/api-core';
import { createGeneration } from './generation';

/* ---------------- 状态 ---------------- */

const sessions = ref<ChatSession[]>([]);
const currentSessionId = ref<string | null>(null);
const messages = ref<ChatMessage[]>([]);
const streaming = ref(false);
const streamContent = ref('');
const toolEvents = ref<Array<{ type: string; name: string; brief: string }>>([]);
const usage = ref<ChatUsage | null>(null);
const sessionUsage = ref<SessionUsage | null>(null);
const loadingSessions = ref(false);
const loadingMessages = ref(false);
const error = ref('');
const care = ref<CarePayload | null>(null);

/* ---------------- 代际守卫 ---------------- */

const { stamp, isCurrent, bump } = createGeneration();
let streamHandle: StreamHandle | null = null;

function clear(): void {
  bump();
  streamHandle?.abort();
  streamHandle = null;
  sessions.value = [];
  currentSessionId.value = null;
  messages.value = [];
  streaming.value = false;
  streamContent.value = '';
  toolEvents.value = [];
  usage.value = null;
  sessionUsage.value = null;
  loadingSessions.value = false;
  loadingMessages.value = false;
  error.value = '';
  care.value = null;
  careFetched = false;
  memories.value = [];
}

/* ---------------- 会话管理 ---------------- */

async function fetchSessions(): Promise<void> {
  const gen = stamp();
  loadingSessions.value = true;
  error.value = '';
  try {
    const list = await chatApi.listSessions();
    if (isCurrent(gen)) sessions.value = list;
  } catch (err) {
    if (!isCurrent(gen)) return;
    error.value = err instanceof Error ? err.message : '会话列表拉取翻车';
    throw err;
  } finally {
    if (isCurrent(gen)) loadingSessions.value = false;
  }
}

async function selectSession(id: string): Promise<void> {
  stopStream();
  const gen = stamp();
  currentSessionId.value = id;
  loadingMessages.value = true;
  error.value = '';
  messages.value = [];
  streamContent.value = '';
  toolEvents.value = [];
  sessionUsage.value = null;
  try {
    const data = await chatApi.getSession(id);
    if (!isCurrent(gen)) return;
    messages.value = data.messages;
    sessionUsage.value = {
      ...data.usage,
      tokensIn: data.usage?.tokensIn ?? 0,
      tokensOut: data.usage?.tokensOut ?? 0,
    };
    usage.value = null;
  } catch (err) {
    if (!isCurrent(gen)) return;
    error.value = err instanceof Error ? err.message : '消息加载翻车';
    throw err;
  } finally {
    if (isCurrent(gen)) loadingMessages.value = false;
  }
}

async function removeSession(id: string): Promise<void> {
  const gen = stamp();
  await chatApi.deleteSession(id);
  if (!isCurrent(gen)) return;
  sessions.value = sessions.value.filter((s) => s.id !== id);
  if (currentSessionId.value === id) {
    stopStream();
    currentSessionId.value = null;
    messages.value = [];
    streamContent.value = '';
    toolEvents.value = [];
    usage.value = null;
    sessionUsage.value = null;
  }
}

function stopStream(): void {
  bump();
  streamHandle?.abort();
  streamHandle = null;
  streaming.value = false;
  loadingMessages.value = false;
  loadingSessions.value = false;
}

function newSession(): void {
  stopStream();
  currentSessionId.value = null;
  messages.value = [];
  streamContent.value = '';
  toolEvents.value = [];
  usage.value = null;
  sessionUsage.value = null;
  error.value = '';
}

/* ---------------- 发送消息 ---------------- */

let lastFrameError: ChatStreamError | null = null;

function handleFrame(frame: SSEFrame, gen: number): 'continue' | 'done' | 'error' {
  if (!isCurrent(gen)) return 'done';

  const events = processFrame(frame);
  for (const evt of events) {
    if (evt.type === 'tool') {
      toolEvents.value = [...toolEvents.value, { type: evt.eventType, name: evt.name, brief: evt.brief }];
    } else if (evt.type === 'delta') {
      streamContent.value += evt.text;
    } else if (evt.type === 'done') {
      const finalContent = streamContent.value.trim() ? streamContent.value : EMPTY_REPLY_FALLBACK;
      messages.value = [
        ...messages.value,
        {
          id: `local-${Date.now()}`,
          role: 'assistant',
          content: finalContent,
          toolCalls: evt.toolTrace.length > 0 ? evt.toolTrace : undefined,
          createdAt: new Date().toISOString(),
        },
      ];
      streamContent.value = '';
      toolEvents.value = [];
      currentSessionId.value = evt.sessionId;
      if (evt.usage) {
        usage.value = evt.usage;
        sessionUsage.value = accumulateUsage(sessionUsage.value, evt.usage);
      }
      streaming.value = false;
      return 'done';
    } else if (evt.type === 'error') {
      if (streamContent.value.trim()) {
        messages.value = [
          ...messages.value,
          {
            id: `local-${Date.now()}`,
            role: 'assistant',
            content: `${streamContent.value}\n\n（这条可能没存上，刷新后会消失）`,
            createdAt: new Date().toISOString(),
          },
        ];
      }
      error.value = evt.message;
      streaming.value = false;
      streamContent.value = '';
      toolEvents.value = [];
      lastFrameError = evt.code ? new ChatStreamError(evt.message, evt.code) : new ChatStreamError(evt.message);
      return 'error';
    }
  }
  return 'continue';
}

function send(message: string, model?: string, clientTurnId?: string): Promise<void> {
  if (!message.trim()) return Promise.resolve();

  stopStream();
  const gen = stamp();
  error.value = '';
  streaming.value = true;
  streamContent.value = '';
  toolEvents.value = [];
  usage.value = null;
  lastFrameError = null;

  messages.value = [
    ...messages.value,
    {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: message,
      createdAt: new Date().toISOString(),
    },
  ];

  return new Promise<void>((resolve, reject) => {
    const handle = chatApi.sendStream(
      {
        sessionId: currentSessionId.value ?? undefined,
        message,
        model,
		clientTurnId,
      },
      (frame) => {
        if (!isCurrent(gen)) { resolve(); return; }
        const result = handleFrame(frame, gen);
        if (result === 'done') {
          streamHandle = null;
          void fetchSessions().catch(() => {});
          resolve();
        } else if (result === 'error') {
          streamHandle = null;
          void fetchSessions().catch(() => {});
          reject(lastFrameError ?? new ChatStreamError(error.value || '军师翻车了'));
        }
      },
      (err) => {
        if (!isCurrent(gen)) { resolve(); return; }
        streamHandle = null;
        streaming.value = false;
        error.value = err.message;
        if (streamContent.value.trim()) {
          messages.value = [
            ...messages.value,
            {
              id: `local-${Date.now()}`,
              role: 'assistant',
              content: `${streamContent.value}\n\n（这条可能没存上，刷新后会消失）`,
              createdAt: new Date().toISOString(),
            },
          ];
        }
        streamContent.value = '';
        toolEvents.value = [];
        reject(err);
      },
    );
    streamHandle = handle;
  });
}

/* ---------------- 主动关怀 ---------------- */

let careFetched = false;

async function loadCare(): Promise<void> {
  if (careFetched) return;
  careFetched = true;
  const gen = stamp();
  const result = await chatApi.getCare();
  if (!isCurrent(gen)) return;
  care.value = result;
}

function dismissCare(): void {
  care.value = null;
}

/* ---------------- 记忆管理 ---------------- */

const memories = ref<UserMemory[]>([]);
const loadingMemories = ref(false);

async function fetchMemories(): Promise<void> {
  const gen = stamp();
  loadingMemories.value = true;
  try {
    const list = await chatApi.listMemories();
    if (!isCurrent(gen)) return;
    memories.value = list;
  } catch {
    // 静默降级
  } finally {
    if (isCurrent(gen)) loadingMemories.value = false;
  }
}

async function removeMemory(id: string): Promise<void> {
  const gen = stamp();
  await chatApi.deleteMemory(id);
  if (!isCurrent(gen)) return;
  memories.value = memories.value.filter((m) => m.id !== id);
}

/* ---------------- 导出 ---------------- */

export function useChat() {
  return {
    sessions,
    currentSessionId,
    messages,
    streaming,
    streamContent,
    toolEvents,
    usage,
    sessionUsage,
    loadingSessions,
    loadingMessages,
    error,
    fetchSessions,
    selectSession,
    removeSession,
    newSession,
    send,
    clear,
    care,
    loadCare,
    dismissCare,
    memories,
    loadingMemories,
    fetchMemories,
    removeMemory,
    stamp,
    isCurrent,
  };
}
