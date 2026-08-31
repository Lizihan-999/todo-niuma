<script setup lang="ts">
import { computed, reactive, ref } from 'vue';

import { useAuth } from '@/composables/useAuth';
import { loginComfortQuotes, pickRandom } from '@/data/quotes';

const { login, register } = useAuth();

type Mode = 'login' | 'register';

const mode = ref<Mode>('login');
const form = reactive({ username: '', password: '' });
const submitting = ref(false);
const errorText = ref('');
const comfort = ref('');

const isLogin = computed(() => mode.value === 'login');
const title = computed(() => (isLogin.value ? '牛马打卡处' : '新马报到处'));
const submitText = computed(() =>
	submitting.value ? '打卡机运转中…' : isLogin.value ? '打卡！🕐' : '入职！📝',
);

function switchMode(next: Mode): void {
	if (mode.value === next || submitting.value) return;
	mode.value = next;
	errorText.value = '';
}

function failWith(message: string): void {
	errorText.value = message;
	comfort.value = pickRandom(loginComfortQuotes);
}

/**
 * 登录/注册成功后不再 emit 事件：
 * useAuth 内部对 user 的赋值即响应式信号，由 App 层 watch(user) 统一驱动
 * 重置视图、欢迎梗语与数据拉取（事件链在组件卸载后会丢失，曾造成回归）。
 */
async function handleSubmit(): Promise<void> {
	if (submitting.value) return;
	errorText.value = '';
	const username = form.username.trim();
	if (!username) {
		failWith('工号不能是空气');
		return;
	}
	if (!form.password) {
		failWith('暗号不能为空');
		return;
	}
	submitting.value = true;
	try {
		const input = { username, password: form.password };
		if (isLogin.value) {
			await login(input);
		} else {
			await register(input);
		}
		form.password = '';
	} catch (err) {
		failWith(err instanceof Error && err.message ? err.message : '打卡机冒烟了，再试试');
	} finally {
		submitting.value = false;
	}
}
</script>

<template>
	<div class="login-stage">
		<span class="login-deco login-deco--ring" aria-hidden="true"></span>
		<span class="login-deco login-deco--square" aria-hidden="true"></span>
		<span class="login-deco login-deco--triangle" aria-hidden="true"></span>
		<span class="login-deco login-deco--squiggle" aria-hidden="true">〰️</span>

		<div class="login-card">
			<h1 class="login-title">{{ title }}</h1>
			<p class="login-sub">先打卡，再搬砖 · 每一块砖都有考勤 🧱</p>

			<div class="login-tabs" role="tablist" aria-label="登录或注册">
				<button
					type="button"
					role="tab"
					class="login-tab"
					:class="{ active: isLogin }"
					:aria-selected="isLogin"
					@click="switchMode('login')"
				>
					打卡登录
				</button>
				<button
					type="button"
					role="tab"
					class="login-tab"
					:class="{ active: !isLogin }"
					:aria-selected="!isLogin"
					@click="switchMode('register')"
				>
					新马注册
				</button>
			</div>

			<form class="form-grid" @submit.prevent="handleSubmit">
				<div class="field">
					<label for="login-username">工号（用户名）</label>
					<input
						id="login-username"
						v-model="form.username"
						class="input"
						autocomplete="username"
						placeholder="如：niuma001"
						:disabled="submitting"
					/>
				</div>
				<div class="field">
					<label for="login-password">暗号（密码）</label>
					<input
						id="login-password"
						v-model="form.password"
						class="input"
						type="password"
						:autocomplete="isLogin ? 'current-password' : 'new-password'"
						placeholder="悄悄话，别念出声"
						:disabled="submitting"
					/>
				</div>

				<div v-if="errorText" class="login-error">
					💥 {{ errorText }}
					<span class="login-comfort">{{ comfort }}</span>
				</div>

				<button
					class="btn login-submit"
					:class="isLogin ? 'btn--yellow' : 'btn--green'"
					type="submit"
					:disabled="submitting"
				>
					{{ submitText }}
				</button>

				<p class="login-switch">
					{{ isLogin ? '还没有工号？' : '已有工号？' }}
					<button
						type="button"
						class="link-btn"
						:disabled="submitting"
						@click="switchMode(isLogin ? 'register' : 'login')"
					>
						{{ isLogin ? '去注册一个 →' : '直接去打卡 →' }}
					</button>
				</p>
			</form>
		</div>

		<p class="login-hint">☁️ 数据已上云，换设备同账号同步</p>
	</div>
</template>

<style scoped>
.login-stage {
	position: relative;
	max-width: 470px;
	margin: 5vh auto 0;
	padding: 0 10px;
}

.login-card {
	position: relative;
	padding: 32px 28px 26px;
	background: var(--card-bg);
	border: 4px solid var(--ink);
	border-radius: 20px 8px 20px 8px;
	box-shadow: 8px 8px 0 var(--ink);
	transform: rotate(-0.8deg);
}

.login-title {
	margin: 0;
	font-family: var(--font-display);
	font-size: clamp(40px, 7vw, 54px);
	line-height: 1.1;
	letter-spacing: 3px;
	color: var(--pink);
	-webkit-text-stroke: 2px var(--ink);
	text-shadow: 5px 5px 0 var(--ink);
	transform: rotate(-1.2deg);
}

.login-sub {
	margin: 14px 0 20px;
	font-weight: 900;
	opacity: 0.82;
}

.login-tabs {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 12px;
	margin-bottom: 20px;
}

.login-tab {
	padding: 10px 0;
	font-family: var(--font-display);
	font-size: 17px;
	letter-spacing: 2px;
	color: var(--ink);
	background: #fff;
	border: 3px solid var(--ink);
	border-radius: 10px 3px 10px 3px;
	box-shadow: 4px 4px 0 var(--ink);
	cursor: pointer;
	transition:
		transform 0.12s ease,
		box-shadow 0.12s ease,
		background 0.12s ease;
}

.login-tab:hover {
	transform: translate(-1px, -1px);
	box-shadow: 5px 5px 0 var(--ink);
}

.login-tab:active {
	transform: translate(3px, 3px);
	box-shadow: 0 0 0 var(--ink);
}

.login-tab.active {
	background: var(--ink);
	color: var(--yellow);
}

.login-submit {
	width: 100%;
	padding: 13px 0;
	font-size: 20px;
}

.login-submit:disabled {
	cursor: wait;
	opacity: 0.75;
	transform: none;
}

.login-error {
	padding: 10px 14px;
	font-weight: 900;
	color: #fff;
	background: var(--red);
	border: 3px solid var(--ink);
	border-radius: 10px 3px 10px 3px;
	box-shadow: 4px 4px 0 var(--ink);
	animation: shake 2.4s ease-in-out infinite;
}

.login-comfort {
	display: block;
	margin-top: 5px;
	font-size: 13px;
	font-weight: 700;
	opacity: 0.92;
}

.login-switch {
	margin: 0;
	text-align: center;
	font-weight: 900;
}

.link-btn {
	font: inherit;
	font-weight: 900;
	color: var(--blue);
	background: none;
	border: none;
	padding: 0;
	cursor: pointer;
	text-decoration: underline;
	text-decoration-thickness: 2px;
	text-underline-offset: 3px;
}

.link-btn:hover {
	color: var(--pink);
}

.login-hint {
	margin: 20px 0 0;
	text-align: center;
	font-size: 13px;
	font-weight: 700;
	opacity: 0.75;
}

/* ---------------- 孟菲斯装饰 ---------------- */

.login-deco {
	position: absolute;
	pointer-events: none;
}

.login-deco--ring {
	width: 54px;
	height: 54px;
	border: 6px solid var(--blue);
	border-radius: 50%;
	right: -6px;
	top: -26px;
	transform: rotate(14deg);
}

.login-deco--square {
	width: 34px;
	height: 34px;
	background: var(--green);
	border: 3px solid var(--ink);
	box-shadow: 3px 3px 0 var(--ink);
	left: -14px;
	bottom: 46px;
	transform: rotate(-16deg);
}

.login-deco--triangle {
	width: 0;
	height: 0;
	border-left: 20px solid transparent;
	border-right: 20px solid transparent;
	border-bottom: 36px solid var(--yellow);
	left: -10px;
	top: -18px;
	transform: rotate(-18deg);
	filter: drop-shadow(3px 3px 0 var(--ink));
}

.login-deco--squiggle {
	right: -10px;
	bottom: 24px;
	font-size: 30px;
	transform: rotate(12deg);
}
</style>
