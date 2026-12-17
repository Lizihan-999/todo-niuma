/**
 * 微信隐私授权闸门（Spec 5.2）
 *
 * 为什么要有这个文件：
 * manifest.json 里开了 "__usePrivacyCheck__": true，微信基础库 2.32.3+ 会在任何
 * 「隐私接口」被调用前拦一道——本项目踩得到的有：录音（scope.record，语音转写）、
 * 相册/摄像头（uni.chooseImage、uni.chooseMedia，识图与头像）、文件选择、
 * 用户信息（微信一键登录）。
 *
 * 关键点：一旦开发者注册了 onNeedPrivacyAuthorization，微信自带的官方弹窗就不再出现，
 * 必须由我们自己弹框、自己调 resolve()，否则隐私接口会永久卡在等待里。
 * 所以「注册」和「弹框」必须成对存在，缺一不可。
 *
 * 三件事：
 * 1. registerPrivacyHandler() —— App 启动时注册一次（幂等），把微信给的 resolve 存住；
 * 2. ensurePrivacyAuthorized(scene) —— 进 AI / Chat / KB 页时主动问一次，
 *    已同意立刻返回 true，没同意就挂起等用户在弹窗上做选择；
 * 3. resolvePrivacy(event, buttonId) —— PrivacyDialog 的按钮回调，把结果交回微信。
 */
import { ref } from 'vue';

export type PrivacyEvent = 'agree' | 'disagree';

/** resolve() 的入参。buttonId 必须是那个 open-type="agreePrivacyAuthorization" 按钮的 id */
export interface PrivacyResolveResult {
  event: PrivacyEvent;
  buttonId?: string;
}

export type PrivacyResolve = (result: PrivacyResolveResult) => void;

/**
 * 隐私政策页地址（Spec 5.2：托管在已备案域名下）。
 * 小程序打不开站外链接，弹窗里只能展示 + 复制到剪贴板。
 * 上线前跟 App.vue 的 BASE_URL 一起换成正式域名。
 */
const ENV_API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, '');
const ENV_PRIVACY_URL = (import.meta.env.VITE_PRIVACY_POLICY_URL as string | undefined)?.trim();

export const PRIVACY_POLICY_URL =
  ENV_PRIVACY_URL || (ENV_API_BASE ? `${ENV_API_BASE}/privacy` : 'http://localhost:3301/privacy');

/** Spec 5.2 要求声明的收集范围，弹窗里逐条摊开给用户看 */
export const PRIVACY_COLLECTS: string[] = [
  '账号信息（用户名、昵称、头像）',
  '任务与执行记录（标题、描述、完成与阻塞原因）',
  '聊天、长期记忆与知识库文档（仅用于助手推理与检索）',
  'AI 密钥（加密后存放，仅用于代理调用模型）',
  '微信 openid（仅用于识别你的微信身份，可解除绑定或注销删除）',
];

const visible = ref(false);
const contractName = ref('');
const scene = ref('');
const needAuth = ref(false);
const refused = ref(false);

let pendingResolve: PrivacyResolve | null = null;
let registered = false;
let waiters: Array<(ok: boolean) => void> = [];
let inFlight: Promise<boolean> | null = null;

/** 弹窗组件读这份状态；全是模块级单例，跨页面共享同一份授权结果 */
export function usePrivacy() {
  return { visible, contractName, scene, needAuth, refused };
}

/** 老基础库 / 非微信端没有这套接口，此时不该拦业务 */
export function privacySupported(): boolean {
  return (
    typeof uni !== 'undefined' &&
    typeof uni.getPrivacySetting === 'function' &&
    typeof uni.onNeedPrivacyAuthorization === 'function'
  );
}

/**
 * uni 的类型声明把回调写成了 (res: GeneralCallbackResult) => void，
 * 漏了真实签名里的第一个参数 resolve 函数，这里自己取出来再断言一次。
 */
type PrivacyListener = Parameters<typeof uni.onNeedPrivacyAuthorization>[0];

export function registerPrivacyHandler(): void {
  if (registered || !privacySupported()) return;
  registered = true;
  const listener = ((resolve: PrivacyResolve) => {
    pendingResolve = resolve;
    visible.value = true;
  }) as unknown as PrivacyListener;
  uni.onNeedPrivacyAuthorization(listener);
}

function readSetting(): Promise<{ needAuthorization: boolean; privacyContractName: string }> {
  return new Promise((resolve) => {
    uni.getPrivacySetting({
      success: (res) =>
        resolve({
          needAuthorization: Boolean((res as { needAuthorization?: boolean }).needAuthorization),
          privacyContractName: String(
            (res as { privacyContractName?: string }).privacyContractName ?? '',
          ),
        }),
      // 问不出来就当不需要授权，别把用户挡在功能外面
      fail: () => resolve({ needAuthorization: false, privacyContractName: '' }),
    });
  });
}

/**
 * 进敏感页面前调一次。已同意 → 立刻 true；没同意 → 弹窗并挂起。
 * 多个页面（比如同时活着的 tab 页）一起调时共用同一次询问，
 * 免得对微信连着放好几发 requirePrivacyAuthorize。
 */
export function ensurePrivacyAuthorized(nextScene = ''): Promise<boolean> {
  if (!privacySupported()) return Promise.resolve(true);
  // 共享同一次询问时，场景文案以第一个调用方的为准
  if (nextScene && !inFlight) scene.value = nextScene;
  registerPrivacyHandler();
  if (inFlight) return inFlight;
  inFlight = ask().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function ask(): Promise<boolean> {
  const setting = await readSetting();
  if (setting.privacyContractName) contractName.value = setting.privacyContractName;
  needAuth.value = setting.needAuthorization;
  if (!setting.needAuthorization) {
    refused.value = false;
    visible.value = false;
    return true;
  }

  return new Promise<boolean>((done) => {
    let settled = false;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      done(ok);
    };
    waiters.push(settle);
    visible.value = true;
    try {
      uni.requirePrivacyAuthorize({
        success: () => settle(true),
        fail: () => settle(false),
      });
    } catch {
      // 基础库太老没有这个接口：弹窗已经挂上了，等用户点按钮走 resolvePrivacy
    }
  });
}

/** 用户在弹窗上做了选择：把结果交回微信，并唤醒所有等在这儿的调用方 */
export function resolvePrivacy(event: PrivacyEvent, buttonId?: string): void {
  visible.value = false;
  needAuth.value = false;
  refused.value = event === 'disagree';

  const resolve = pendingResolve;
  pendingResolve = null;
  if (resolve) {
    // 微信偶发重复 resolve（弹窗期间又有隐私接口被触发），炸了就忽略
    try {
      resolve({ event, buttonId });
    } catch {
      /* noop */
    }
  }

  const list = waiters;
  waiters = [];
  for (const done of list) done(event === 'agree');
}
