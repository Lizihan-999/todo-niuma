import assert from 'node:assert/strict';
import test from 'node:test';
import { configureApiClient } from '@todo/api-core';
import { WxRequestAdapter } from '../src/api/adapter';
import { useAuth } from '../src/composables/useAuth';
import { useChat } from '../src/composables/useChat';

test('MP password credentials are stored, attached to requests, restored and cleared', async () => {
  const storage = new Map();
  const requests: any[] = [];
  let withToken = true;
  (globalThis as any).uni = {
    getStorageSync: (key:string) => storage.get(key),
    setStorageSync: (key:string,value:unknown) => storage.set(key,value),
    removeStorageSync: (key:string) => storage.delete(key),
    request: (opts:any) => {
      requests.push(opts);
      queueMicrotask(() => opts.success({statusCode:200,data: opts.url.endsWith('/me')
        ? {user:{id:'u',username:'test'}}
        : {user:{id:'u',username:'test'},...(withToken ? {token:'offline-token'} : {})}}));
      return {};
    },
  };
  configureApiClient(new WxRequestAdapter());
  const auth = useAuth();
  try {
    await auth.login({username:'test',password:'password'});
    assert.equal(requests[0].header['X-Auth-Mode'],'bearer');
    assert.equal(storage.get('token'),'offline-token');
    auth.user.value = null;
    await auth.checkSession();
    assert.equal(auth.user.value?.id,'u');
    assert.equal(requests[1].header.Authorization,'Bearer offline-token');
    await auth.logout();
    assert.equal(storage.has('token'),false);
    assert.equal(auth.user.value,null);
    withToken = false;
    await assert.rejects(auth.login({username:'test',password:'password'}),/缺少凭证/);
    assert.equal(auth.user.value,null);
  } finally { auth.markLoggedOut(); }
});

test('MP send promises settle for errors, fallback, cancellation and late frames', async () => {
  let options: any;
  let chunk: (data:{data:ArrayBuffer}) => void = () => {};
  (globalThis as any).uni = {
    getStorageSync: () => '',
    request: (opts:any) => {
      if (!opts.enableChunked) { queueMicrotask(() => opts.success({statusCode:200,data:[]})); return {}; }
      options = opts;
      return {onChunkReceived:(cb:any) => {chunk=cb;},abort:() => opts.fail({errMsg:'abort'})};
    },
  };
  configureApiClient(new WxRequestAdapter());
  const chat = useChat();
  chat.clear();
  for (const status of [401,402,500]) {
    const pending = chat.send('test');
    const rejected = assert.rejects(pending, /blocked/);
    options.success({statusCode:status,data:{error:'blocked',code:'AI_KEY_REQUIRED'}});
    await rejected;
    assert.equal(chat.streaming.value,false);
  }
  const ok = chat.send('fallback');
  options.success({statusCode:200,data:{sessionId:'s',reply:'reply',toolTrace:[]}});
  await ok;
  assert.equal(chat.messages.value.at(-1)?.content,'reply');
  const cancelled = chat.send('cancel');
  const staleChunk = chunk;
  chat.newSession();
  await cancelled;
  staleChunk({data:new TextEncoder().encode('event: done\ndata: {"sessionId":"stale"}\n\n').buffer});
  assert.equal(chat.currentSessionId.value,null);
  assert.deepEqual(chat.messages.value,[]);
  const broken = chat.send('broken');
  const rejected = assert.rejects(broken, /结束|中断|终帧|完整/);
  options.success({statusCode:200,data:''});
  await rejected;
  assert.equal(chat.streaming.value,false);
  chat.clear();
});
