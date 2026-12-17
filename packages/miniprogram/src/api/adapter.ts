import {
  configureApiClient,
  parseSSEChunk,
  ApiError,
  type HttpAdapter,
  type RequestOptions,
  type StreamHandle,
  type UploadResult,
  type SSEFrame,
} from '@todo/api-core';

/* ---------------- 配置 ---------------- */

let BASE_URL = '';

export function setBaseUrl(url: string): void {
  BASE_URL = url;
}

export function getBaseUrl(): string {
  return BASE_URL;
}

/* ---------------- UTF-8 增量解码器 ---------------- */

/**
 * 小程序 onChunkReceived 返回 ArrayBuffer，环境无 TextDecoder。
 * 实现一个简易 UTF-8 解码状态机：
 * - 维护 pending（未完成的多字节序列尾部）
 * - 每次 chunk 到达：拼接 pending + new → 逐字节解码 → 不完整序列存回 pending
 */
class Utf8Decoder {
  private pending: Uint8Array = new Uint8Array(0);

  /** 解码一个 chunk，返回可输出的字符串 */
  decode(chunk: ArrayBuffer): string {
    const incoming = new Uint8Array(chunk);
    const buf = new Uint8Array(this.pending.length + incoming.length);
    buf.set(this.pending);
    buf.set(incoming, this.pending.length);

    let result = '';
    let i = 0;

    while (i < buf.length) {
      const byte = buf[i];
      let seqLen: number;

      if (byte < 0x80) {
        seqLen = 1;
      } else if ((byte & 0xe0) === 0xc0) {
        seqLen = 2;
      } else if ((byte & 0xf0) === 0xe0) {
        seqLen = 3;
      } else if ((byte & 0xf8) === 0xf0) {
        seqLen = 4;
      } else {
        i++;
        continue;
      }

      if (i + seqLen > buf.length) {
        break;
      }

      let valid = true;
      for (let k = 1; k < seqLen; k += 1) {
        if ((buf[i + k] & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
      }
      if (!valid) {
        result += '\uFFFD';
        i += 1;
        continue;
      }

      let codePoint: number;
      if (seqLen === 1) {
        codePoint = byte;
      } else if (seqLen === 2) {
        codePoint = ((byte & 0x1f) << 6) | (buf[i + 1] & 0x3f);
        if (codePoint < 0x80) valid = false;
      } else if (seqLen === 3) {
        codePoint =
          ((byte & 0x0f) << 12) |
          ((buf[i + 1] & 0x3f) << 6) |
          (buf[i + 2] & 0x3f);
        if (codePoint < 0x800 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) valid = false;
      } else {
        codePoint =
          ((byte & 0x07) << 18) |
          ((buf[i + 1] & 0x3f) << 12) |
          ((buf[i + 2] & 0x3f) << 6) |
          (buf[i + 3] & 0x3f);
        if (codePoint < 0x10000 || codePoint > 0x10ffff) valid = false;
      }

      if (!valid) {
        result += '\uFFFD';
        i += 1;
        continue;
      }

      result += String.fromCodePoint(codePoint);
      i += seqLen;
    }

    this.pending = i < buf.length ? buf.slice(i) : new Uint8Array(0);
    return result;
  }

  reset(): void {
    this.pending = new Uint8Array(0);
  }
}

/* ---------------- WxRequestAdapter ---------------- */

export class WxRequestAdapter implements HttpAdapter {
  async request<T>(path: string, options?: RequestOptions): Promise<T> {
    const token = uni.getStorageSync('token');
    return new Promise<T>((resolve, reject) => {
      uni.request({
        url: BASE_URL + path,
        method: (options?.method ?? 'GET') as any,
        data: options?.body as any,
        header: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(options?.headers ?? {}),
        },
        timeout: options?.timeout ?? 15000,
        success: (res: any) => {
          if (res.statusCode === 204) {
            resolve(undefined as T);
            return;
          }
          if (res.statusCode >= 400) {
            const body = res.data as any;
            reject(
              new ApiError(
                body?.error ?? body?.message ?? '请求失败',
                res.statusCode,
                body?.code,
              ),
            );
            return;
          }
          resolve(res.data as T);
        },
        fail: (err: any) => {
          reject(new ApiError(err.errMsg ?? 'network error', 0, 'NETWORK_ERROR'));
        },
      });
    });
  }

  stream(
    path: string,
    body: unknown,
    onFrame: (frame: SSEFrame) => void,
    onError?: (err: Error) => void,
  ): StreamHandle {
    const token = uni.getStorageSync('token');
    const decoder = new Utf8Decoder();
    let buffer = '';
    let settled = false;
    let status = 200;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      onError?.(error);
    };
    const emit = (frame: SSEFrame) => {
      if (settled) return;
      if (frame.event === 'done' || frame.event === 'error') {
        try {
          const data = JSON.parse(frame.data);
          if (frame.event === 'done') {
            if (typeof data?.sessionId !== 'string') return;
          } else if (
            !data ||
            (typeof data.error !== 'string' && typeof data.message !== 'string' && data.error == null)
          ) {
            return;
          }
        } catch {
          return;
        }
        settled = true;
      }
      onFrame(frame);
    };
    const task = uni.request({
      url: BASE_URL + path,
      method: 'POST',
      data: body as any,
      enableChunked: true,
      header: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Request-Budget-Ms': '110000',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      timeout: 120000,
      success: (res: any) => {
        if (settled) return;
        if (status >= 200 && status < 300 && buffer.trim()) {
          const flushed = parseSSEChunk(`${buffer}\n\n`);
          buffer = flushed.remaining;
          for (const frame of flushed.frames) emit(frame);
          if (settled) return;
        }
        let data = res.data;
        if (data instanceof ArrayBuffer) data = new Utf8Decoder().decode(data);
        if (!data && buffer.trim()) data = buffer;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch { data = null; }
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          fail(new ApiError(data?.error ?? '请求失败', res.statusCode, data?.code));
        } else if (typeof data?.reply === 'string' && typeof data?.sessionId === 'string') {
          emit({data:JSON.stringify({delta:data.reply})});
          emit({event:'done',data:JSON.stringify(data)});
        } else {
          fail(new ApiError('连接已结束，但回复未完成，请重试', 0, 'STREAM_INCOMPLETE'));
        }
      },
      fail: (err: any) => fail(new ApiError(err.errMsg ?? 'stream failed', 0, 'STREAM_ERROR')),
    });
    (task as any).onHeadersReceived?.((res: any) => {status = res.statusCode;});
    (task as any).onChunkReceived((res: { data: ArrayBuffer }) => {
      if (settled) return;
      buffer += decoder.decode(res.data);
      if (status < 200 || status >= 300) return;
      const parsed = parseSSEChunk(buffer);
      buffer = parsed.remaining;
      for (const frame of parsed.frames) emit(frame);
    });
    return {
      abort() {
        fail(new ApiError('请求已取消', 0, 'ABORTED'));
        task.abort();
      },
    };
  }

  async upload(
    path: string,
    filePath: string,
    name: string,
    formData?: Record<string, string>,
  ): Promise<UploadResult> {
    const token = uni.getStorageSync('token');
    return new Promise<UploadResult>((resolve, reject) => {
      uni.uploadFile({
        url: BASE_URL + path,
        filePath,
        name,
        timeout: 60000,
        formData: formData as any,
        header: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        success: (res: any) => {
          let data: unknown;
          try {
            data = JSON.parse(res.data);
          } catch {
            data = res.data;
          }
          resolve({ statusCode: res.statusCode, data });
        },
        fail: (err: any) => {
          reject(new ApiError(err.errMsg ?? 'upload failed', 0, 'UPLOAD_ERROR'));
        },
      });
    });
  }
}

/* ---------------- 初始化入口 ---------------- */

/**
 * 初始化 API 客户端：注入 WxRequestAdapter 到 api-core。
 * 由 App.vue onLaunch 调用一次。
 */
export function initApi(baseUrl: string): void {
  setBaseUrl(baseUrl);
  configureApiClient(new WxRequestAdapter(), baseUrl);
}
