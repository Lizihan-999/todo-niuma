/**
 * 军师识图前的本地压缩：
 * - 只收 jpeg/png（HEIC 等浏览器解不动的格式直接友好拦截）
 * - 原图 >3MB 拒收；压缩后 >4MB 拒收（防请求体过大）
 * - 长边缩到 ≤1600，canvas 重编码为 JPEG quality 0.85，输出 data URL
 */
const ACCEPTED_TYPES = ['image/jpeg', 'image/png'];
const MAX_SOURCE_BYTES = 3 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_LONG_EDGE = 1600;
const JPEG_QUALITY = 0.85;

/** 估算 data URL 里 base64 段解码后的字节数 */
function dataUrlBytes(dataUrl: string): number {
	const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
	return Math.floor((base64.length * 3) / 4);
}

async function decode(file: File): Promise<HTMLImageElement> {
	const url = URL.createObjectURL(file);
	try {
		const img = new Image();
		img.decoding = 'async';
		img.src = url;
		await new Promise<void>((resolve, reject) => {
			img.onload = () => resolve();
			img.onerror = () =>
				reject(new Error('这张图牛马看不懂（浏览器解码失败），换张 JPEG/PNG 吧'));
		});
		// onload 后尺寸才可靠
		return img;
	} finally {
		// 延迟释放：部分浏览器解码完成仍需短暂持有对象 URL
		setTimeout(() => URL.revokeObjectURL(url), 10_000);
	}
}

/**
 * 压缩入口：成功返回 'data:image/jpeg;base64,...'，失败抛出带梗文案的 Error。
 */
export async function compressImage(file: File): Promise<string> {
	if (!ACCEPTED_TYPES.includes(file.type)) {
		throw new Error('军师只认 JPEG/PNG 图（HEIC 等格式先转个格式再来 🙏）');
	}
	if (file.size > MAX_SOURCE_BYTES) {
		throw new Error('原图超过 3MB，军师搬不动，先瘦身再来 🏋️');
	}

	const img = await decode(file);
	const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
	if (longEdge <= 0) {
		throw new Error('这张图尺寸为 0，像是张空气图 🌫️');
	}
	const scale = longEdge > MAX_LONG_EDGE ? MAX_LONG_EDGE / longEdge : 1;
	const width = Math.max(1, Math.round(img.naturalWidth * scale));
	const height = Math.max(1, Math.round(img.naturalHeight * scale));

	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext('2d');
	if (!ctx) {
		throw new Error('浏览器画布罢工了，换个浏览器试试 🫠');
	}
	// 白底垫底：PNG 透明区域转 JPEG 不会发黑
	ctx.fillStyle = '#ffffff';
	ctx.fillRect(0, 0, width, height);
	ctx.drawImage(img, 0, 0, width, height);

	const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
	if (dataUrlBytes(dataUrl) > MAX_OUTPUT_BYTES) {
		throw new Error('压完还有 4MB+，这图信息量太大，军师读不下 📚');
	}
	return dataUrl;
}
