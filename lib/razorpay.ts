import crypto from 'node:crypto';
export const razorpayConfigured = () => !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
export const paymentProvider = () => (process.env.PAYMENT_PROVIDER || 'test');
const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const hex = (secret: string, data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');
/** Checkout success callback: signature = HMAC_SHA256(order_id + "|" + payment_id, key_secret). */
export function verifyPaymentSignature(orderId: string, paymentId: string, signature: string, secret = process.env.RAZORPAY_KEY_SECRET || '') {
  if (!secret || !orderId || !paymentId || !signature) return false; return eq(hex(secret, `${orderId}|${paymentId}`), signature);
}
/** Webhook: x-razorpay-signature = HMAC_SHA256(raw request body, webhook_secret). Must be verified on the exact raw bytes. */
export function verifyWebhookSignature(rawBody: string, signature: string | null, secret = process.env.RAZORPAY_WEBHOOK_SECRET || '') {
  if (!secret || !signature) return false; return eq(hex(secret, rawBody), signature);
}
export const toPaise = (rupees: number) => Math.round(rupees * 100);
/** Create a Razorpay order. Amounts are in paise. Throws a readable error; never logs credentials. */
export async function createOrder(totalRupees: number, receipt: string, notes: Record<string, string>) {
  if (!razorpayConfigured()) throw new Error('Razorpay is not configured on this server.');
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const r = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify({ amount: toPaise(totalRupees), currency: 'INR', receipt: receipt.slice(0, 40), notes }), signal: AbortSignal.timeout(10_000) }).catch(() => { throw new Error('Could not reach Razorpay. Please try again in a moment.'); });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.id) throw new Error(`Razorpay could not create the order (${r.status}${j?.error?.description ? ': ' + String(j.error.description).slice(0, 120) : ''}).`);
  return { orderId: j.id as string, amountPaise: j.amount as number, keyId: process.env.RAZORPAY_KEY_ID as string };
}
