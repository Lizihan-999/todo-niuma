import { ref } from 'vue';

import { aiApi } from '@/api/client';
import { isMicSupported, MicRecorder } from '@/utils/asrCapture';

/**
 * 四期阶段 7：语音输入状态机（模块级单例，与 useChat / useAiDrafts 同款）。
 *
 * 状态流转：idle → recording → uploading → idle（成功）/ error（失败）
 * 三条铁律：
 * 1. 绝不白屏、绝不抛未捕获异常——本地失败（无权限/不支持/收尾翻车）全部收敛成 errorText + lastError；
 * 2. 录音最长 60 秒自动收针——60s × 16kHz × 16bit mono ≈ 1.92MB，base64 后 ≈2.56MB，
 *    稳落在后端 /api/ai 的 4mb JSON 上限与 Vercel 4.5MB 请求体硬上限之内；
 * 3. 识别结果不自动发送——只写进 voiceTranscript，由面板填入输入框让用户改完再发。
 */

export type VoiceStatus = 'idle' | 'recording' | 'uploading' | 'error';

/** 最长录音秒数：到点自动停止并送识别（体积上限的硬约束，见上） */
const MAX_RECORD_SECONDS = 60;

/** 最短录音秒数：低于此判定为"只录到了空气"，不打上游（省一次计费调用） */
const MIN_RECORD_SECONDS = 0.8;

/** 计时器刷新间隔：200ms 足够让秒数看起来是跳动的，又不空转 CPU */
const TICK_MS = 200;

const status = ref<VoiceStatus>('idle');
/** 内联错误文案（录音条上直接显示） */
const errorText = ref('');
/** 已录秒数（向下取整，可视化用） */
const seconds = ref(0);
/** 识别结果：非 null 即表示"有一批新文字待面板消费"，消费后由面板置回 null */
const transcript = ref<string | null>(null);
/** 最近一次失败的原始错误（ApiError / Error）：面板据此走既有 fail() 分流（402 开设置中心 / toast） */
const lastError = ref<unknown>(null);

/** 环境是否支持录音：不支持时面板直接不渲染麦克风按钮（静默降级为手输） */
const supported = ref<boolean>(detectSupport());

let recorder: MicRecorder | null = null;
let maxTimer: number | null = null;
let tickTimer: number | null = null;

function detectSupport(): boolean {
	try {
		return isMicSupported();
	} catch {
		return false;
	}
}

function clearTimers(): void {
	if (maxTimer !== null) {
		window.clearTimeout(maxTimer);
		maxTimer = null;
	}
	if (tickTimer !== null) {
		window.clearInterval(tickTimer);
		tickTimer = null;
	}
}

/** 本地失败：不抛、不打上游，只落状态与文案 */
function failLocal(message: string): void {
	clearTimers();
	recorder = null;
	status.value = 'error';
	errorText.value = message;
	lastError.value = new Error(message);
}

/** 识别结果为空的提示（不是错误，上游正常返回 200） */
const EMPTY_TEXT_HINT = '军师只听清了空气 🌬️ 换个安静点的地方再说一遍';

async function startVoice(): Promise<void> {
	if (!supported.value) {
		failLocal('这个浏览器不支持录音，先手打吧 ⌨️');
		return;
	}
	if (recorder !== null || status.value === 'uploading') return;

	clearTimers();
	errorText.value = '';
	transcript.value = null;
	lastError.value = null;
	seconds.value = 0;

	const mic = new MicRecorder();
	try {
		await mic.start();
	} catch (err) {
		// NotAllowedError（拒授权）/ NotFoundError（没麦克风）/ NotReadableError（被占用）统一降级
		const name = err instanceof Error ? err.name : '';
		const message =
			name === 'NotAllowedError' || name === 'SecurityError'
				? '麦克风权限没开，去浏览器地址栏放行一下 🔓（先手打也行）'
				: name === 'NotFoundError' || name === 'DevicesNotFoundError'
					? '没找到麦克风 🎙️ 插一个或者先手打'
					: `录音起不来（${name || '未知原因'}），先手打吧 ⌨️`;
		recorder = null;
		status.value = 'error';
		errorText.value = message;
		lastError.value = err instanceof Error ? err : new Error(message);
		return;
	}

	recorder = mic;
	status.value = 'recording';

	// 可视化计时
	tickTimer = window.setInterval(() => {
		if (recorder === null) return;
		seconds.value = Math.min(MAX_RECORD_SECONDS, Math.floor(recorder.elapsedSeconds));
	}, TICK_MS);
	// 60s 到点自动收针（错误同样收敛进 lastError，面板 watch 后分流）
	maxTimer = window.setTimeout(() => {
		void stopVoice();
	}, MAX_RECORD_SECONDS * 1000);
}

/**
 * 停止录音 → 送识别 → 结果写进 transcript。
 * 绝不抛：上游错误（402 无钥匙 / 400 钥匙失效 / 503·504 上游翻车）落进 lastError，
 * 由面板 watch 后交给既有 fail() 分流，保证与文字对话同一套错误体验。
 */
async function stopVoice(): Promise<void> {
	clearTimers();
	const mic = recorder;
	recorder = null;
	if (mic === null) {
		status.value = 'idle';
		return;
	}

	let clip;
	try {
		clip = await mic.stop();
	} catch {
		failLocal('录音收尾翻车了 🫠 再录一次或者手打');
		return;
	}

	if (!clip.base64 || clip.seconds < MIN_RECORD_SECONDS) {
		failLocal('录得太短了，多说两句呗 🎙️');
		return;
	}

	status.value = 'uploading';
	seconds.value = Math.floor(clip.seconds);
	errorText.value = '';

	try {
		const result = await aiApi.transcribe({ audio: clip.base64 });
		const text = typeof result?.text === 'string' ? result.text.trim() : '';
		status.value = 'idle';
		if (text === '') {
			// 识别为空是正常业务结果：给提示，不写 transcript（面板不会往输入框塞空串）
			errorText.value = EMPTY_TEXT_HINT;
			transcript.value = null;
			return;
		}
		transcript.value = text;
	} catch (err) {
		status.value = 'error';
		errorText.value = err instanceof Error && err.message ? err.message : '语音转写翻车了 🫠 先手打吧';
		lastError.value = err;
	}
}

/** 放弃本次录音：麦克风指示灯立刻熄灭，不产生任何请求 */
function cancelVoice(): void {
	clearTimers();
	if (recorder !== null) {
		recorder.cancel();
		recorder = null;
	}
	status.value = 'idle';
	seconds.value = 0;
	errorText.value = '';
	transcript.value = null;
	lastError.value = null;
}

/** 面板消费完识别文字后调用：置回 null，避免同一段文字被重复填入 */
function consumeTranscript(): void {
	transcript.value = null;
}

/** 面板消费完错误后调用：避免同一次失败被重复 toast / 重复弹设置中心 */
function consumeError(): void {
	lastError.value = null;
}

/** 面板关闭/账号切换时复位（与 useChat.clear 同款语义：不留跨账号残影） */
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
