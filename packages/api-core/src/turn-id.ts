/** Stable ID for one client submission. Call once and reuse for transport retries. */
export function newClientTurnId(): string {
	const platformCrypto = (
		globalThis as {
			crypto?: {
				randomUUID?: () => string;
				getRandomValues?: (bytes: Uint8Array) => Uint8Array;
			};
		}
	).crypto;
	if (platformCrypto?.randomUUID) return platformCrypto.randomUUID();
	const bytes = new Uint8Array(16);
	if (platformCrypto?.getRandomValues) platformCrypto.getRandomValues(bytes);
	else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
