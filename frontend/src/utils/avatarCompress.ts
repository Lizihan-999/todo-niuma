/**
 * 头像上传前的本地压缩（imageCompress 的参数化变体，职责更严）：
 * - 只收 jpeg/png，原图 >10MB 拒收（头像头像，先压再传）
 * - 长边缩到 ≤256（头像尺寸），JPEG quality 0.8
 * - 白底垫底防透明区域转 JPEG 后发黑
 * - 输出 ≤120KB，超限直接梗式拒绝（后端 dataUrl 上限 200000 字符 ≈ 146KB）
 */
const ACCEPTED_TYPES = ['image/jpeg', 'image/png'];
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 120 * 1024;
const MAX_LONG_EDGE = 256;
const JPEG_QUALITY = 0.8;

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
 * 压缩入口：成功返回 'data:image/jpeg;base64,...'（≤120KB），失败抛出带梗文案的 Error。
 */
export async function compressAvatar(file: File): Promise<string> {
	if (!ACCEPTED_TYPES.includes(file.type)) {
		throw new Error('头像只认 JPEG/PNG（HEIC 等先转个格式再来 🙏）');
	}
	if (file.size > MAX_SOURCE_BYTES) {
		throw new Error('原图超过 10MB，头像搬不动，先瘦身再来 🏋️');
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
		throw new Error('头像压完还超 120KB，换张小图再试 🤏');
	}
	return dataUrl;
}
