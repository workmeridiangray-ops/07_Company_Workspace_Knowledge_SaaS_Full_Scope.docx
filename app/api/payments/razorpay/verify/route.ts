import { NextResponse } from 'next/server';
import { getSession, loadMembership } from '@/lib/ctx';
import { J, one } from '@/lib/db';
import { verifyPaymentSignature } from '@/lib/razorpay';
import { settleCheckout, checkoutByOrder } from '@/lib/billing';
export const dynamic = 'force-dynamic';
/** Called by the browser after Razorpay Checkout succeeds. The signature proves Razorpay (not the browser) says it was paid. */
export async function POST(req: Request) {
  const s = await getSession(); if (!s || s.expired || s.pending2fa) return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 });
  const b = await req.json().catch(() => null); const orderId = String(b?.razorpay_order_id || ''), paymentId = String(b?.razorpay_payment_id || ''), sig = String(b?.razorpay_signature || '');
  if (!verifyPaymentSignature(orderId, paymentId, sig)) return NextResponse.json({ error: 'Payment signature could not be verified. If you were charged, it will be confirmed automatically within minutes.' }, { status: 400 });
  const co = checkoutByOrder(orderId); if (!co) return NextResponse.json({ error: 'Unknown order.' }, { status: 404 });
  const m = loadMembership(s.user.id, one<any>('SELECT slug FROM workspaces WHERE id=?', co.ws)!.slug);
  if (!m || m.mstatus !== 'active' || !J<string[]>(m.perms, []).includes('billing.manage')) return NextResponse.json({ error: 'Not allowed.' }, { status: 403 });
  const r = settleCheckout(orderId, paymentId); return NextResponse.json({ ok: true, already: r.already });
}
