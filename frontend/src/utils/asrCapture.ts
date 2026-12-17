/**
 * 四期阶段 7：麦克风采集 → 16kHz·mono·16bit PCM WAV（base64）。
 * 框架无关、零依赖（只用浏览器原生 Web Audio / btoa），移植自陪伴项目 asrCapture.ts。
 *
 * 为什么不用 MediaRecorder：它产出的是 webm/opus，百炼语音识别不收；
 * 所以这里用 Web Audio 直接拉原始 PCM，降采样到 16kHz 单声道，自己写 44 字节 WAV 头，
 * 正好是后端 /api/ai/transcribe 期望的格式（wav / 16000Hz / mono / 16bit）。
 *
 * ScriptProcessorNode 虽已标记废弃，但兼容性最好、拉原始帧最省事；
 * 若将来要更低延迟可换 AudioWorklet，本文件的对外契约不变。
 */

/** 目标采样率：百炼 ASR 推荐 16kHz */
const TARGET_SAMPLE_RATE = 16000;

/** 采集缓冲块大小（样本数）：4096 在 48kHz 下约 85ms 一帧，够实时也不吃内存 */
const PROCESSOR_BUFFER_SIZE = 4096;

/** stop() 的产出：base64 WAV + mime + 实际录音秒数（用于前端超长/过短自检） */
export interface CapturedClip {
	base64: string;
	mime: string;
	seconds: number;
}

export class MicRecorder {
	private stream: MediaStream | null = null;
	private audioContext: AudioContext | null = null;
	private source: MediaStreamAudioSourceNode | null = null;
	private processor: ScriptProcessorNode | null = null;
	private chunks: Float32Array[] = [];
	private inputSampleRate = 44100;
	private capturedSamples = 0;

	get recording(): boolean {
		return this.processor !== null;
	}

	/** 已采集的秒数（按输入采样率折算，录音中实时可读，用于 60s 上限与可视化计时） */
	get elapsedSeconds(): number {
		return this.inputSampleRate > 0 ? this.capturedSamples / this.inputSampleRate : 0;
	}

	/** 申请麦克风并开始采集 PCM 帧；无权限/不支持会抛（由调用方降级为手输） */
	async start(): Promise<void> {
		this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		// 修复轮 C8（M7）：getUserMedia 成功后任何一步翻车（AudioContext 被策略拒绝/建节点失败）
		// 都必须释放已拿到的 MediaStream——否则麦克风指示灯常亮、设备被独占，然后原样上抛由调用方降级
		try {
			const Ctx =
				window.AudioContext ||
				(window as unknown as { webkitAudioContext: typeof AudioContext })
					.webkitAudioContext;
			this.audioContext = new Ctx();
			this.inputSampleRate = this.audioContext.sampleRate;
			this.source = this.audioContext.createMediaStreamSource(this.stream);
			this.processor = this.audioContext.createScriptProcessor(PROCESSOR_BUFFER_SIZE, 1, 1);
			this.chunks = [];
			this.capturedSamples = 0;
			this.processor.onaudioprocess = (e) => {
				// 必须拷贝：底层 buffer 会被音频线程复用
				const frame = new Float32Array(e.inputBuffer.getChannelData(0));
				this.chunks.push(frame);
				this.capturedSamples += frame.length;
			};
			this.source.connect(this.processor);
			// 接到 destination 才会被拉取（输出是静音的，不会外放）
			this.processor.connect(this.audioContext.destination);
		} catch (err) {
			await this.cleanup();
			throw err;
		}
	}

	/** 停止采集并返回 base64 WAV（16kHz·mono·16bit） */
	async stop(): Promise<CapturedClip> {
		const merged = mergeChunks(this.chunks);
		const seconds = this.elapsedSeconds;
		await this.cleanup();
		const resampled = resampleTo16k(merged, this.inputSampleRate);
		const wav = encodeWav(resampled, TARGET_SAMPLE_RATE);
		return { base64: arrayBufferToBase64(wav), mime: 'audio/wav', seconds };
	}

	/** 放弃本次录音（不产出音频），麦克风指示灯立刻熄灭（cleanup 是 fire-and-forget，指示灯随 track.stop() 即刻熄灭） */
	cancel(): void {
		void this.cleanup();
	}

	/** 释放全部采集资源（麦克风轨道/节点/AudioContext）；async 以便 start() 失败路径能 await close() 完成 */
	private async cleanup(): Promise<void> {
		this.processor?.disconnect();
		this.source?.disconnect();
		this.processor = null;
		this.source = null;
		this.stream?.getTracks().forEach((track) => {
			track.stop();
		});
		this.stream = null;
		if (this.audioContext && this.audioContext.state !== 'closed') {
			await this.audioContext.close().catch(() => {});
		}
		this.audioContext = null;
		this.chunks = [];
		this.capturedSamples = 0;
	}
}

/** 当前环境是否具备录音条件（不支持时前端直接隐藏/禁用麦克风按钮，绝不抛错） */
export function isMicSupported(): boolean {
	if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
	if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function')
		return false;
	const hasCtx =
		typeof window.AudioContext === 'function' ||
		typeof (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext ===
			'function';
	return hasCtx && typeof window.btoa === 'function';
}

function mergeChunks(chunks: Float32Array[]): Float32Array {
	let length = 0;
	for (const c of chunks) length += c.length;
	const out = new Float32Array(length);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.length;
	}
	return out;
}

/**
 * 线性插值降采样到 16kHz（输入通常是 44.1/48kHz）。
 *
 * 修复轮 C8（M8 抗混叠取舍，接受风险，仅文档化）：
 * 这里只做线性插值抽取，没有先过抗混叠低通滤波器——44.1/48kHz 中高于 8kHz（16kHz 的奈奎斯特频率）
 * 的成分会折叠回语音频段，理论上引入混叠失真。生产 ASR 冒烟已验证识别率可接受：
 * 语音有效能量集中在 4kHz 以下，线性插值本身对高频也有约 -6dB 的衰减作用；
 * 严格的多相（polyphase）低通 + 抽取滤波链本轮推迟，若后续实测出现高频噪声环境识别劣化再补。
 */
function resampleTo16k(samples: Float32Array, inputRate: number): Float32Array {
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
function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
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

/** 分块 btoa，避免大 buffer 一次性展开实参把调用栈撑爆 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary);
}
