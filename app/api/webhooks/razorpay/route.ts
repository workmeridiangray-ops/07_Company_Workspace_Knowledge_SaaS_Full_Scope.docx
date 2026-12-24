import { NextResponse } from 'next/server';
import { verifyWebhookSignature } from '@/lib/razorpay';
import { settleCheckout, failCheckout, checkoutByOrder } from '@/lib/billing';
import { auditSystem } from '@/lib/audit';
export const dynamic = 'force-dynamic';
/** Configure in Razorpay Dashboard → Webhooks: events payment.captured, payment.failed, order.paid. Safe to receive duplicates and out-of-order events. */
export async function POST(req: Request) {
  const raw = await req.text(); if (!verifyWebhookSignature(raw, req.headers.get('x-razorpay-signature'))) return NextResponse.json({ error: 'bad signature' }, { status: 401 });
  let ev: any; try { ev = JSON.parse(raw); } catch { return NextResponse.json({ error: 'bad json' }, { status: 400 }); }
  const pay = ev?.payload?.payment?.entity; const orderId: string | undefined = pay?.order_id || ev?.payload?.order?.entity?.id;
  if (!orderId || !checkoutByOrder(orderId)) return NextResponse.json({ ok: true, ignored: true }); // not ours / unknown: acknowledge so Razorpay stops retrying
  try {
    if (ev.event === 'payment.captured' || ev.event === 'order.paid') { const co = checkoutByOrder(orderId)!; settleCheckout(orderId, pay?.id || `order:${orderId}`); void co; }
    else if (ev.event === 'payment.failed') failCheckout(orderId, pay?.error_description || 'Payment failed');
  } catch (e: any) { auditSystem(null, 'webhook.razorpay_error', 'order', orderId, { message: String(e.message).slice(0, 120) }); return NextResponse.json({ error: 'processing failed' }, { status: 500 }); } // 5xx => Razorpay retries
  return NextResponse.json({ ok: true });
}
