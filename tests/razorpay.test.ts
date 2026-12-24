import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { db, one, run, insert, id, now, all } from '@/lib/db';
import { ensureBase } from '@/lib/bootstrap';
import { createWorkspace } from '@/lib/svc/core';
import { ctxFor } from '@/lib/svc/ctxfor';
import { verifyPaymentSignature, verifyWebhookSignature, createOrder, toPaise } from '@/lib/razorpay';
import { prepareOnlineCheckout, prepareInvoicePayment, attachOrder, settleCheckout, failCheckout, runBillingLifecycle, gst } from '@/lib/billing';
import { POST as webhook } from '@/app/api/webhooks/razorpay/route';

const hmac = (secret: string, data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');
let c: any, ws: string;
beforeAll(() => {
  db(); ensureBase(); process.env.PAYMENT_PROVIDER = 'razorpay'; process.env.RAZORPAY_KEY_ID = 'rzp_test_abc'; process.env.RAZORPAY_KEY_SECRET = 'key_secret_123'; process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_456';
  const uid = id('u_'); insert('users', { id: uid, email: 'o@r.test', name: 'Owner', pw_hash: 'x', email_verified: 1, notif_prefs: '{}', created_at: now() }); const w = createWorkspace({ id: uid, name: 'O' }, 'Rzp Co'); ws = w.wsId; c = ctxFor(uid, ws);
});
afterEach(() => vi.unstubAllGlobals());
const hook = (event: string, orderId: string, payId = 'pay_1', secret = 'whsec_456', extra: any = {}) => { const body = JSON.stringify({ event, payload: { payment: { entity: { id: payId, order_id: orderId, ...extra } } } }); return webhook(new Request('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'x-razorpay-signature': hmac(secret, body) } })); };

describe('razorpay signatures', () => {
  it('payment signature is HMAC_SHA256(order|payment, key_secret) and tampering fails', () => {
    const sig = hmac('key_secret_123', 'order_A|pay_B'); expect(verifyPaymentSignature('order_A', 'pay_B', sig)).toBe(true);
    expect(verifyPaymentSignature('order_A', 'pay_X', sig)).toBe(false); expect(verifyPaymentSignature('order_Z', 'pay_B', sig)).toBe(false); expect(verifyPaymentSignature('order_A', 'pay_B', sig.slice(0, -1) + '0')).toBe(false); expect(verifyPaymentSignature('order_A', 'pay_B', '')).toBe(false);
  });
  it('webhook signature covers the exact raw body', () => {
    const body = '{"event":"payment.captured"}'; expect(verifyWebhookSignature(body, hmac('whsec_456', body))).toBe(true); expect(verifyWebhookSignature(body + ' ', hmac('whsec_456', body))).toBe(false); expect(verifyWebhookSignature(body, null)).toBe(false);
    const old = process.env.RAZORPAY_WEBHOOK_SECRET; delete process.env.RAZORPAY_WEBHOOK_SECRET; expect(verifyWebhookSignature(body, hmac('', body))).toBe(false); process.env.RAZORPAY_WEBHOOK_SECRET = old; // no secret configured => nothing verifies
  });
});
describe('order creation', () => {
  it('sends paise, INR, receipt and basic auth; surfaces API errors without secrets', async () => {
    let seen: any; vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => { seen = { url, init }; return new Response(JSON.stringify({ id: 'order_123', amount: 59988 * 1 }), { status: 200 }); }));
    const o = await createOrder(599.88, 'INV-2026-00001', { workspace: 'x' }); expect(o.orderId).toBe('order_123'); expect(seen.url).toBe('https://api.razorpay.com/v1/orders'); const body = JSON.parse(seen.init.body); expect(body).toMatchObject({ amount: 59988, currency: 'INR', receipt: 'INV-2026-00001' });
    expect(seen.init.headers.authorization).toBe('Basic ' + Buffer.from('rzp_test_abc:key_secret_123').toString('base64')); expect(toPaise(0.29)).toBe(29);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { description: 'Authentication failed' } }), { status: 401 }))); await expect(createOrder(10, 'r', {})).rejects.toThrow(/401: Authentication failed/);
  });
});
describe('settling payments', () => {
  it('plan changes only after confirmation, exactly once, whichever signal arrives first', async () => {
    const p = prepareOnlineCheckout(c, 'plan_team', 'month', null); expect(p.total).toBe(4999 + gst(4999)); expect(one<any>('SELECT status FROM invoices WHERE id=?', p.invoiceId)!.status).toBe('pending'); expect(one<any>('SELECT status FROM subscriptions WHERE ws=?', ws)!.status).toBe('trialing');
    attachOrder(p.checkoutId, 'order_plan_1');
    const r1 = await hook('payment.captured', 'order_plan_1', 'pay_aaa'); expect(r1.status).toBe(200); expect(one<any>('SELECT status, plan_id FROM subscriptions WHERE ws=?', ws)).toMatchObject({ status: 'active', plan_id: 'plan_team' });
    const before = one<any>('SELECT period_end FROM subscriptions WHERE ws=?', ws)!.period_end;
    const r2 = await hook('payment.captured', 'order_plan_1', 'pay_aaa'); expect(r2.status).toBe(200); expect(settleCheckout('order_plan_1', 'pay_aaa').already).toBe(true);
    expect(one<any>('SELECT period_end FROM subscriptions WHERE ws=?', ws)!.period_end).toBe(before); expect(all('SELECT 1 FROM payments WHERE invoice_id=? AND status=\'succeeded\'', p.invoiceId)).toHaveLength(1); expect(one<any>('SELECT status, reference FROM invoices WHERE id=?', p.invoiceId)).toMatchObject({ status: 'paid', reference: 'pay_aaa' });
  });
  it('rejects forged webhooks, ignores unknown orders, records failures without touching the plan', async () => {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'p', order_id: 'order_plan_2' } } } });
    expect((await webhook(new Request('http://x', { method: 'POST', body, headers: { 'x-razorpay-signature': 'deadbeef' } }))).status).toBe(401); expect((await hook('payment.captured', 'order_unknown')).status).toBe(200);
    const p = prepareOnlineCheckout(c, 'plan_business', 'year', null); attachOrder(p.checkoutId, 'order_plan_2'); await hook('payment.failed', 'order_plan_2', 'pay_f', 'whsec_456', { error_description: 'Card declined' });
    expect(one<any>('SELECT status FROM invoices WHERE id=?', p.invoiceId)!.status).toBe('failed'); expect(one<any>('SELECT plan_id FROM subscriptions WHERE ws=?', ws)!.plan_id).toBe('plan_team'); expect(one<any>('SELECT failure FROM payments WHERE invoice_id=? AND status=\'failed\'', p.invoiceId)!.failure).toBe('Card declined');
    // a failed attempt can be retried on the same invoice and then settles
    const again = prepareInvoicePayment(c, p.invoiceId); attachOrder(again.checkoutId, 'order_plan_3'); await hook('payment.captured', 'order_plan_3', 'pay_ok'); expect(one<any>('SELECT plan_id FROM subscriptions WHERE ws=?', ws)!.plan_id).toBe('plan_business');
  });
  it('a failed payment after a success never undoes it', async () => {
    const p = prepareOnlineCheckout(c, 'plan_team', 'month', null); attachOrder(p.checkoutId, 'order_plan_4'); settleCheckout('order_plan_4', 'pay_z'); failCheckout('order_plan_4', 'late failure'); expect(one<any>('SELECT status FROM invoices WHERE id=?', p.invoiceId)!.status).toBe('paid');
  });
  it('renewals: raise a pending invoice + grace, then paying extends the period and reactivates', async () => {
    const sub = one<any>('SELECT * FROM subscriptions WHERE ws=?', ws)!; const ended = new Date(Date.now() - 864e5).toISOString(); run('UPDATE subscriptions SET period_end=? WHERE ws=?', ended, ws);
    const out = runBillingLifecycle(new Date()); expect(out.renewed).toBe(0); const s2 = one<any>('SELECT * FROM subscriptions WHERE ws=?', ws)!; expect(s2.status).toBe('past_due'); expect(s2.grace_until).toBeTruthy();
    const inv = one<any>(`SELECT i.* FROM invoices i JOIN checkouts k ON k.invoice_id=i.id WHERE k.ws=? AND k.kind='renewal' AND i.status='pending'`, ws)!; expect(inv).toBeTruthy(); expect(runBillingLifecycle(new Date()).renewed).toBe(0); expect(all(`SELECT 1 FROM checkouts WHERE ws=? AND kind='renewal'`, ws)).toHaveLength(1);
    const pay = prepareInvoicePayment(c, inv.id); attachOrder(pay.checkoutId, 'order_renew_1'); await hook('payment.captured', 'order_renew_1', 'pay_r'); const s3 = one<any>('SELECT * FROM subscriptions WHERE ws=?', ws)!; expect(s3.status).toBe('active'); expect(new Date(s3.period_end).getTime()).toBeGreaterThan(Date.now()); expect(one<any>('SELECT status FROM workspaces WHERE id=?', ws)!.status).toBe('active');
  });
});
