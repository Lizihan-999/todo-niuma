/**
 * 语音采样纯算法工具（从 frontend/src/utils/asrCapture.ts L137-178 提取）。
 *
 * 小程序端录音由 uni.getRecorderManager() 负责（见 composables/useVoiceInput.ts），
 * 这里只保留与平台无关的两段纯算法：
 * - resampleTo16k：线性插值降采样到 16kHz（后端 ASR 契约要求）
 * - encodeWav：单声道 Float32 样本 → 16bit PCM WAV（44 字节标准头）
 *
 * 不保留浏览器专属部分（AudioContext / getUserMedia / btoa 分块）。
 */

export const TARGET_SAMPLE_RATE = 16000;

/**
 * 线性插值降采样到 16kHz（输入通常是 44.1/48kHz）。
 *
 * 取舍说明（沿用 frontend 修复轮 C8 结论）：只做线性插值抽取，没有先过抗混叠低通滤波器——
 * 高于 8kHz（16kHz 奈奎斯特频率）的成分会折叠回语音频段，理论上引入混叠失真。
 * 生产 ASR 冒烟已验证识别率可接受：语音有效能量集中在 4kHz 以下，
 * 线性插值本身对高频也有约 -6dB 衰减；严格的多相低通抽取链按需再补。
 */
export function resampleTo16k(samples: Float32Array, inputRate: number): Float32Array {
  if (!samples.length || inputRate === TARGET_SAMPLE_RATE) return samples;
  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLength = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    out[i] = samples[i0] + (samples[i1] - samples[i0]) * (idx - i0);
  }
  return out;
}

/** 把单声道 Float32 样本编码为 16bit PCM WAV（44 字节标准头） */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, str: string): void => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate（mono × 16bit）
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return buffer;
}
