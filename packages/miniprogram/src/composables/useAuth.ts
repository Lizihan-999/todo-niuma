import { ref } from 'vue';
import type { AuthUser, LoginInput, RegisterInput } from '@todo/shared';
import { authApi, isUnauthorizedError } from '@todo/api-core';
import { getBaseUrl } from '../api/adapter';

/**
 * 登录态为模块级单例：小程序端 token 存 storage，
 * 任何组件调用 useAuth() 拿到的是同一份状态。
 */
const user = ref<AuthUser | null>(null);
const checking = ref(true);

export function useAuth() {
  async function checkSession(): Promise<void> {
    checking.value = true;
    const token = uni.getStorageSync('token');
    if (!token) {
      user.value = null;
      checking.value = false;
      return;
    }
    try {
      user.value = await authApi.me();
    } catch {
      user.value = null;
      uni.removeStorageSync('token');
    } finally {
      checking.value = false;
    }
  }

  async function login(input: LoginInput): Promise<AuthUser> {
    const data = await rawRequest<{ user: AuthUser; token?: string }>('/api/auth/login', {
      method: 'POST',
      body: input,
    });
    if (typeof data.token !== 'string' || !data.token || !data.user?.id) {
      throw new Error('登录响应缺少凭证，请重试');
    }
    uni.setStorageSync('token', data.token);
    user.value = data.user;
    return data.user;
  }

  async function register(input: RegisterInput): Promise<AuthUser> {
    const data = await rawRequest<{ user: AuthUser; token?: string }>('/api/auth/register', {
      method: 'POST',
      body: input,
    });
    if (typeof data.token !== 'string' || !data.token || !data.user?.id) {
      throw new Error('登录响应缺少凭证，请重试');
    }
    uni.setStorageSync('token', data.token);
    user.value = data.user;
    return data.user;
  }

  /** 微信一键登录 */
  async function wxLogin(): Promise<AuthUser> {
    const loginRes = await new Promise<UniApp.LoginRes>((resolve, reject) => {
      uni.login({
        provider: 'weixin',
        success: resolve,
        fail: reject,
      });
    });
    if (!loginRes.code) {
      throw new Error('微信登录失败：无法获取 code');
    }
    const data = await rawRequest<{ user: AuthUser; token: string }>('/api/auth/wx-login', {
      method: 'POST',
      body: { code: loginRes.code },
    });
    uni.setStorageSync('token', data.token);
    user.value = data.user;
    return data.user;
  }

  async function logout(): Promise<void> {
    try {
      await authApi.logout();
    } finally {
      user.value = null;
      uni.removeStorageSync('token');
    }
  }

  function markLoggedOut(): void {
    user.value = null;
    uni.removeStorageSync('token');
  }

  return { user, checking, checkSession, login, register, wxLogin, logout, markLoggedOut };
}

/** 内部 raw request（绕过 authApi 以拿到 token 字段） */
async function rawRequest<T>(path: string, opts: { method: string; body: unknown }): Promise<T> {
  const baseUrl = getBaseUrl();
  return new Promise<T>((resolve, reject) => {
    uni.request({
      url: baseUrl + path,
      method: opts.method as any,
      data: opts.body as any,
      header: { 'Content-Type': 'application/json', 'X-Auth-Mode': 'bearer' },
      success: (res: any) => {
        if (res.statusCode >= 400) {
          const body = res.data as any;
          reject(new Error(body?.error ?? body?.message ?? '请求失败'));
          return;
        }
        resolve(res.data as T);
      },
      fail: (err: any) => reject(new Error(err.errMsg ?? '网络错误')),
    });
  });
}
