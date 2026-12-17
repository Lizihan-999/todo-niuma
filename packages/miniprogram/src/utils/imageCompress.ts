/**
 * 小程序图片压缩：使用 uni.compressImage 替代浏览器 Canvas 方案。
 */
export async function compressImage(src: string, quality = 80): Promise<string> {
  return new Promise((resolve, reject) => {
    uni.compressImage({
      src,
      quality,
      success: (res: any) => resolve(res.tempFilePath),
      fail: (err: any) => reject(new Error(err.errMsg ?? '图片压缩失败')),
    });
  });
}
