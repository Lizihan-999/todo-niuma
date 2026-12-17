import { ref } from 'vue';
import { aiApi } from '@todo/api-core';
import { createGeneration } from '@/composables/generation';
import { TARGET_SAMPLE_RATE, encodeWav, resampleTo16k } from '@/utils/asrCapture';

/**
 * 小程序语音输入状态机：使用 uni.getRecorderManager() 替代浏览器 MediaRecorder。
 * 状态流转：idle -> recording -> uploading -> idle/error
 *
 * 录音格式必须是 PCM，拿到裸样本后自己套 WAV 头（见 pcmToWavBase64）。
 * 后端 /api/ai/transcribe 的契约是「16kHz / mono / 16bit WAV 的纯 base64」，
 * backend/src/ai/asr.ts 会原样拼成 data:audio/wav;base64,... 递给百炼多模态端点。
 * 直接录 mp3 传上去的话，标签写着 wav、内容却是 mp3，识别端只能解出噪音。
 */

export type VoiceStatus = 'idle' | 'recording' | 'uploading' | 'error';

const MAX_RECORD_SECONDS = 60;
const MIN_RECORD_SECONDS = 0.8;
const TICK_MS = 200;

const status = ref<VoiceStatus>('idle');
const errorText = ref('');
const seconds = ref(0);
const transcript = ref<string | null>(null);
const lastError = ref<unknown>(null);
const supported = ref(true);

let recorderManager: UniApp.RecorderManager | null = null;
let maxTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let startTimestamp = 0;

const { stamp, isCurrent, bump } = createGeneration();

const EMPTY_TEXT_HINT = '军师只听清了空气 🌬️ 换个安静点的地方再说一遍';

function clearTimers(): void {
  if (maxTimer !== null) {
    clearTimeout(maxTimer);
    maxTimer = null;
  }
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function failLocal(message: string): void {
  clearTimers();
  status.value = 'error';
  errorText.value = message;
  lastError.value = new Error(message);
}

/**
 * uni.getRecorderManager() 在小程序里是全局单例，而 on* 回调是「叠加」不是「覆盖」：
 * 每录一次就重绑一遍的话，同一段录音会被转写好几次，
 * 还会把已经收尾的状态又改回 uploading。所以回调只在第一次拿 manager 时绑一次，
 * 之后 recorderManager 一律不置空（置空也没用，下一次拿回来的还是同一个对象）。
 */
let activeRecordGen = 0;

function getRecorder(): UniApp.RecorderManager {
  if (!recorderManager) {
    const rm = uni.getRecorderManager();
    rm.onStop((res: any) => {
      void handleRecorderStop(res);
    });
    rm.onError((err: any) => {
      clearTimers();
      status.value = 'error';
      errorText.value = '录音出错了：' + (err?.errMsg ?? '未知原因');
      lastError.value = new Error(err?.errMsg ?? 'recorder error');
    });
    recorderManager = rm;
  }
  return recorderManager;
}

async function handleRecorderStop(res: any): Promise<void> {
  clearTimers();
  const stopGen = activeRecordGen;
  if (status.value !== 'recording' || !isCurrent(stopGen)) return;

  const durationMs = Number(res?.duration ?? 0);
  const duration = durationMs / 1000;
  if (duration < MIN_RECORD_SECONDS) {
    failLocal('录得太短了，多说两句呗 🎙️');
    return;
  }

  status.value = 'uploading';
  seconds.value = Math.floor(duration);
  errorText.value = '';

  const gen = stamp();
  try {
    const pcm = await readPcm(res);
    const base64 = pcmToWavBase64(pcm, durationMs);

    const result = await aiApi.transcribe({ audio: base64 });
    if (!isCurrent(gen)) return;

    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    status.value = 'idle';
    if (text === '') {
      errorText.value = EMPTY_TEXT_HINT;
      transcript.value = null;
      return;
    }
    transcript.value = text;
  } catch (err) {
    if (!isCurrent(gen)) return;
    status.value = 'error';
    errorText.value = err instanceof Error && err.message ? err.message : '语音转写翻车了 🫠 先手打吧';
    lastError.value = err;
  }
}

/**
 * 取裸 PCM 字节：优先用 onStop 给的 frameBuffer（PCM 格式才有），
 * 拿不到就把临时文件按二进制读出来——PCM 的临时文件本身就是裸样本，没有头。
 */
async function readPcm(res: any): Promise<ArrayBuffer> {
  const frame = res?.frameBuffer;
  if (frame instanceof ArrayBuffer && frame.byteLength > 0) return frame;

  const tempFilePath = typeof res?.tempFilePath === 'string' ? res.tempFilePath : '';
  if (!tempFilePath) throw new Error('录音没留下数据 🎙️ 再说一遍');

  return new Promise<ArrayBuffer>((resolve, reject) => {
    uni.getFileSystemManager().readFile({
      filePath: tempFilePath,
      success: (r) => {
        const data = (r as { data?: string | ArrayBuffer }).data;
        if (data instanceof ArrayBuffer && data.byteLength > 0) resolve(data);
        else reject(new Error('录音文件读出来是空的 🎙️'));
      },
      fail: (err) => reject(new Error((err as { errMsg?: string })?.errMsg ?? '录音文件读不出来')),
    });
  });
}

/**
 * onStop 不回传真实采样率，但 PCM 是 16bit mono，用「样本数 / 秒数」就能反推。
 * 部分机型不老实按 16000 录（会给 44100），这时 WAV 头照 16000 写的话
 * 整段音频会变速、识别率直接崩，所以先按反推值拉回 16kHz 再套头。
 */
function inferSampleRate(byteLength: number, durationMs: number): number {
  if (byteLength <= 0 || durationMs <= 0) return TARGET_SAMPLE_RATE;
  const rate = Math.round(byteLength / 2 / (durationMs / 1000));
  // 反推值带抖动，只认落在常见档位附近的，其余一律当目标采样率处理
  const known = [8000, 16000, 44100, 48000];
  const hit = known.find((k) => Math.abs(rate - k) / k < 0.08);
  return hit ?? TARGET_SAMPLE_RATE;
}

/** 裸 PCM(16bit LE mono) → 16kHz/mono/16bit WAV → 纯 base64（不带 data: 前缀，后端自己拼） */
function pcmToWavBase64(pcm: ArrayBuffer, durationMs: number): string {
  const usable = pcm.byteLength - (pcm.byteLength % 2);
  if (usable <= 0) throw new Error('录音是空的 🎙️ 再说一遍');

  const src = new Int16Array(pcm, 0, usable / 2);
  const floats = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 1) floats[i] = src[i] / 32768;

  const resampled = resampleTo16k(floats, inferSampleRate(usable, durationMs));
  return arrayBufferToBase64(encodeWav(resampled, TARGET_SAMPLE_RATE));
}

/**
 * 小程序没有 btoa，uni.arrayBufferToBase64 在新基础库里也被标了废弃，
 * 所以自己撸一个纯算法版。60s 录音约 1.92MB、编完约 2.56MB，
 * 分块拼接，避开几十万次字符串 += 把主线程按在地上摩擦。
 */
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_FLUSH_AT = 24000;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = '';
  let chunk = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    chunk += B64_CHARS[b0 >> 2];
    chunk += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
    chunk += has1 ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    chunk += has2 ? B64_CHARS[b2 & 63] : '=';
    if (chunk.length >= B64_FLUSH_AT) {
      out += chunk;
      chunk = '';
    }
  }
  return out + chunk;
}

async function startVoice(): Promise<void> {
  if (status.value === 'recording' || status.value === 'uploading') return;

  clearTimers();
  errorText.value = '';
  transcript.value = null;
  lastError.value = null;
  seconds.value = 0;

  // 回调已经在 getRecorder() 里绑好了，这里只管开录
  const rm = getRecorder();

  try {
    activeRecordGen = stamp();
    // PCM 才有 frameBuffer，也才轮得到我们自己套 WAV 头；
    // encodeBitRate 对 PCM 没意义，不传。
    rm.start({
      duration: MAX_RECORD_SECONDS * 1000,
      sampleRate: TARGET_SAMPLE_RATE,
      numberOfChannels: 1,
      format: 'PCM',
    });
    status.value = 'recording';
    startTimestamp = Date.now();

    tickTimer = setInterval(() => {
      seconds.value = Math.min(MAX_RECORD_SECONDS, Math.floor((Date.now() - startTimestamp) / 1000));
    }, TICK_MS);

    maxTimer = setTimeout(() => {
      void stopVoice();
    }, MAX_RECORD_SECONDS * 1000);
  } catch {
    failLocal('录音启动失败，先手打吧 ⌨️');
  }
}

async function stopVoice(): Promise<void> {
  clearTimers();
  if (status.value !== 'recording') {
    status.value = 'idle';
    return;
  }
  const rm = getRecorder();
  rm.stop();
}

function cancelVoice(): void {
  clearTimers();
  bump();
  if (status.value === 'recording') {
    const rm = getRecorder();
    rm.stop();
  }
  status.value = 'idle';
  seconds.value = 0;
  errorText.value = '';
  transcript.value = null;
  lastError.value = null;
}

function consumeTranscript(): void {
  transcript.value = null;
}

function consumeError(): void {
  lastError.value = null;
}

function resetVoice(): void {
  cancelVoice();
}

export function useVoiceInput() {
  return {
    voiceSupported: supported,
    voiceStatus: status,
    voiceErrorText: errorText,
    voiceSeconds: seconds,
    voiceTranscript: transcript,
    voiceLastError: lastError,
    startVoice,
    stopVoice,
    cancelVoice,
    consumeTranscript,
    consumeError,
    resetVoice,
    MAX_RECORD_SECONDS,
  };
}
