import assert from 'node:assert/strict';
import test from 'node:test';
import { WxRequestAdapter } from '../src/api/adapter';

function setup() {
	let options: any; let onChunk: (data: {data:ArrayBuffer})=>void = ()=>{};
	(globalThis as any).uni = {getStorageSync:()=>'',request:(opts:any)=>{options=opts;return {onChunkReceived:(cb:any)=>{onChunk=cb;},abort:()=>options.fail({errMsg:'abort'})};}};
	const frames:any[]=[]; const errors:any[]=[];
	const handle=new WxRequestAdapter().stream('/api/chat/send',{},f=>frames.push(f),e=>errors.push(e));
	const chunk=(text:string)=>onChunk({data:new TextEncoder().encode(text).buffer});
	return {options,frames,errors,handle,chunk,bytes:(data:Uint8Array)=>onChunk({data:data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength) as ArrayBuffer})};
}
test('HTTP JSON errors terminate once and preserve status/code',()=>{
	for (const status of [401,402,500]) {
		const s=setup(); s.options.success({statusCode:status,data:{error:'failed',code:'AI_KEY_REQUIRED'}});
		assert.equal(s.errors.length,1); assert.equal(s.errors[0].status,status); assert.equal(s.errors[0].code,'AI_KEY_REQUIRED');
		s.options.fail({errMsg:'late'}); assert.equal(s.errors.length,1);
	}
});

test('UTF-8 Chinese characters survive byte boundaries and SSE errors settle once',()=>{
  const s=setup();
  const bytes=new TextEncoder().encode('data: {"delta":"你好🙂"}\n\nevent: done\ndata: {"sessionId":"s"}\n\n');
  for(let i=0;i<bytes.length;i++) s.bytes(bytes.slice(i,i+1));
  assert.equal(JSON.parse(s.frames[0].data).delta,'你好🙂');
  assert.equal(s.frames.at(-1).event,'done');
  const error=setup(); error.chunk('event: error\ndata: {"error":"blocked","code":"CONTENT_BLOCKED"}\n\n');
  error.options.success({statusCode:200,data:''});
  assert.equal(error.frames.length,1); assert.equal(error.errors.length,0);
});
test('JSON fallback emits delta and done; SSE handles duplicate terminals',()=>{
	const s=setup(); s.options.success({statusCode:200,data:{sessionId:'s',reply:'你好',toolTrace:[],usage:{prompt_tokens:1,completion_tokens:1}}});
	assert.equal(s.frames.length,2); assert.equal(s.frames[1].event,'done'); assert.equal(s.errors.length,0);
	const streamed=setup(); streamed.chunk('data: {"delta":"你'); streamed.chunk('好"}\r\n\r\nevent: done\r\ndata: {"sessionId":"s"}\r\n\r\n');
	streamed.chunk('event: done\ndata: {}\n\n'); streamed.options.success({statusCode:200,data:''});
	assert.equal(streamed.frames.length,2); assert.equal(streamed.errors.length,0);
});
test('missing terminal and abort settle, ignoring late frames',()=>{
	const s=setup(); s.chunk('data: {"delta":"partial"}\n\n'); s.options.success({statusCode:200,data:''});
	assert.equal(s.errors[0]?.code,'STREAM_INCOMPLETE');
	const cancelled=setup(); cancelled.handle.abort(); cancelled.chunk('event: done\ndata: {}\n\n');
	assert.equal(cancelled.errors.length,1); assert.equal(cancelled.errors[0].code,'ABORTED'); assert.equal(cancelled.frames.length,0);
});
