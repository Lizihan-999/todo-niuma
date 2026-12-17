const COLORS = ['#ffd700', '#ff6ec7', '#2979ff', '#00e676', '#ff3b3b'];
const PIECE_COUNT = 60;
const LIFETIME_MS = 1200;

interface Piece {
	el: HTMLSpanElement;
	x: number;
	y: number;
	vx: number;
	vy: number;
	rot: number;
	vr: number;
}

/** 手写撒花：彩色小方块/圆片，随机初速度 + 旋转，重力下落，1.2s 自清理。零依赖。 */
export function fireConfetti(originX?: number, originY?: number): void {
	const ox = originX ?? window.innerWidth / 2;
	const oy = originY ?? window.innerHeight * 0.3;
	const pieces: Piece[] = [];

	for (let i = 0; i < PIECE_COUNT; i++) {
		const el = document.createElement('span');
		const size = 6 + Math.random() * 8;
		el.style.cssText = [
			'position:fixed',
			'left:0',
			'top:0',
			`width:${size}px`,
			`height:${size}px`,
			`background:${COLORS[i % COLORS.length]}`,
			`border-radius:${Math.random() > 0.5 ? '50%' : '2px'}`,
			'border:2px solid #000',
			'z-index:9999',
			'pointer-events:none',
		].join(';');
		document.body.appendChild(el);

		const angle = Math.random() * Math.PI * 2;
		const speed = 4 + Math.random() * 8;
		pieces.push({
			el,
			x: ox,
			y: oy,
			vx: Math.cos(angle) * speed,
			vy: Math.sin(angle) * speed - 6,
			rot: Math.random() * 360,
			vr: (Math.random() - 0.5) * 24,
		});
	}

	const started = performance.now();

	const tick = (now: number): void => {
		const elapsed = now - started;
		for (const p of pieces) {
			p.vy += 0.45; // 重力
			p.x += p.vx;
			p.y += p.vy;
			p.rot += p.vr;
			p.el.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${p.rot}deg)`;
			if (elapsed > LIFETIME_MS - 300) p.el.style.opacity = '0';
		}
		if (elapsed < LIFETIME_MS) {
			requestAnimationFrame(tick);
		} else {
			pieces.forEach((p) => {
				p.el.remove();
			});
		}
	};

	requestAnimationFrame(tick);
}
