/**
 * 鉴权图片加载。
 *
 * 小程序 `<image>` 组件发请求时不会带 Authorization 头，而 `/api/profile/avatar`
 * 挂在 `requireAuth` 之后（无 token 一律 401），直接把它绑到 `<image src>` 必然加载失败。
 * 唯一可行路径：先用 `uni.downloadFile` 手动带上 Bearer token 把图拉到本地临时文件，
 * 再把临时路径交给 `<image>`。
 */

export class AuthedImageError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'AuthedImageError';
    this.statusCode = statusCode;
  }
}

/**
 * 下载需要鉴权的图片，返回可直接喂给 `<image src>` 的本地临时路径。
 * - 204：后端表示「没有这张图」
 * - ≥400：token 失效或资源不存在
 * 两种情况都 reject，由调用方决定是否退回占位图。
 */
export function downloadAuthedImage(url: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (!url) {
      reject(new AuthedImageError('图片地址是空的', 0));
      return;
    }
    const token = uni.getStorageSync('token');
    uni.downloadFile({
      url,
      header: token ? { Authorization: `Bearer ${token}` } : {},
      success: (res) => {
        if (res.statusCode === 204) {
          reject(new AuthedImageError('还没有头像', 204));
          return;
        }
        if (res.statusCode >= 400) {
          reject(new AuthedImageError(`头像加载失败（${res.statusCode}）`, res.statusCode));
          return;
        }
        if (!res.tempFilePath) {
          reject(new AuthedImageError('头像没落到本地', res.statusCode));
          return;
        }
        resolve(res.tempFilePath);
      },
      fail: (err) => {
        const msg = (err as { errMsg?: string })?.errMsg ?? '头像下载失败';
        reject(new AuthedImageError(msg, 0));
      },
    });
  });
}
