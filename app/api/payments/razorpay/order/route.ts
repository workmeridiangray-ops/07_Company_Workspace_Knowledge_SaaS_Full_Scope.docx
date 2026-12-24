import { NextResponse } from 'next/server';
import { getSession, loadMembership, type Ctx } from '@/lib/ctx';
import { J } from '@/lib/db';
import { createOrder, razorpayConfigured, paymentProvider } from '@/lib/razorpay';
import { prepareOnlineCheckout, prepareInvoicePayment, attachOrder } from '@/lib/billing';
import { audit } from '@/lib/audit';
import { rateLimit } from '@/lib/security';
export const dynamic = 'force-dynamic';
/** Body: { slug, plan, interval, coupon? }  or  { slug, invoice }. Requires billing.manage in that workspace. */
export async function POST(req: Request) {
  if (paymentProvider() !== 'razorpay' || !razorpayConfigured()) return NextResponse.json({ error: 'Online payments are not enabled on this server.' }, { status: 501 });
  const s = await getSession(); if (!s || s.expired || s.pending2fa) return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 });
  const b = await req.json().catch(() => null); if (!b?.slug) return NextResponse.json({ error: 'Missing workspace.' }, { status: 400 });
  const m = loadMembership(s.user.id, String(b.slug)); const perms = new Set<string>(J<string[]>(m?.perms, []));
  if (!m || m.mstatus !== 'active' || !perms.has('billing.manage')) return NextResponse.json({ error: 'You do not have permission to manage billing.' }, { status: 403 });
  if (!rateLimit('rzp-order:' + s.user.id, 20, 600_000)) return NextResponse.json({ error: 'Too many payment attempts. Wait a few minutes.' }, { status: 429 });
  const c = { user: s.user, ws: { id: m.id, slug: m.slug, name: m.name, status: m.status, trial_ends: m.trial_ends, timezone: m.timezone, branding: m.branding, billing: m.billing, setup: m.setup }, role: { id: m.role_id, name: m.role_name }, perms, isGuest: !!m.is_guest, sessionId: s.sessionId } as Ctx;
  try {
    const prep = b.invoice ? prepareInvoicePayment(c, String(b.invoice)) : prepareOnlineCheckout(c, String(b.plan), b.interval === 'year' ? 'year' : 'month', b.coupon ? String(b.coupon) : null);
    const o = await createOrder(prep.total, prep.number, { workspace: c.ws.slug, invoice: prep.invoiceId, checkout: prep.checkoutId });
    attachOrder(prep.checkoutId, o.orderId); audit(c, 'billing.checkout_started', 'invoice', prep.invoiceId, { total: prep.total });
    return NextResponse.json({ orderId: o.orderId, keyId: o.keyId, amount: o.amountPaise, currency: 'INR', name: 'Fieldnote', description: prep.number, prefill: { name: s.user.name, email: s.user.email } });
  } catch (e: any) { return NextResponse.json({ error: String(e.message || 'Could not start payment.').slice(0, 200) }, { status: 422 }); }
}
