// Plans, entitlements, proration and renewal state. Money is integer paise-free INR rupees; tax is 18% GST.
import { one, all, run, insert, update, id, now, J, tx } from './db';
import type { Ctx } from './ctx';
import { audit, auditSystem } from './audit';

export const GST = 0.18;
export const GRACE_DAYS = 7;
export const TRIAL_DAYS = 14;
export interface Limits { members: number; guests: number; storage_mb: number; databases: number; history_days: number }
export function planLimits(planId: string): Limits { return J<Limits>(one<any>('SELECT limits FROM plans WHERE id=?', planId)?.limits, { members: 5, guests: 2, storage_mb: 1024, databases: 5, history_days: 14 }); }
export const gst = (amount: number) => Math.round(amount * GST);
export const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN');

export function currentPlan(ws: string) {
  const sub = one<any>('SELECT * FROM subscriptions WHERE ws=?', ws); if (!sub) return null;
  // Historical billing is preserved: the plan row for the subscribed version, falling back to the live plan.
  const plan = one<any>('SELECT * FROM plans WHERE id=?', sub.plan_id);
  return { sub, plan, limits: J<Limits>(plan?.limits, planLimits(sub.plan_id)) };
}
export function usage(ws: string) {
  const members = one<any>(`SELECT COUNT(*) n FROM memberships WHERE ws=? AND status='active' AND is_guest=0`, ws)!.n;
  const guests = one<any>(`SELECT COUNT(*) n FROM memberships WHERE ws=? AND status='active' AND is_guest=1`, ws)!.n;
  const storage = one<any>('SELECT COALESCE(SUM(size),0) n FROM files WHERE ws=? AND deleted_at IS NULL', ws)!.n;
  const databases = one<any>('SELECT COUNT(*) n FROM databases WHERE ws=? AND archived=0', ws)!.n;
  const pages = one<any>('SELECT COUNT(*) n FROM pages WHERE ws=? AND deleted_at IS NULL', ws)!.n;
  const records = one<any>('SELECT COUNT(*) n FROM records WHERE ws=? AND deleted_at IS NULL', ws)!.n;
  return { members, guests, storage_mb: Math.round((storage / 1048576) * 10) / 10, databases, pages, records };
}
export type Entitlement = 'members' | 'guests' | 'databases' | 'storage';
/** Entitlement check used before every limit-bound create. Returns a human message if blocked. */
export function entitlementBlock(ws: string, what: Entitlement, adding = 1): string | null {
  const w = one<any>('SELECT status FROM workspaces WHERE id=?', ws);
  if (!w || ['suspended', 'closed', 'closing'].includes(w.status)) return 'This workspace is read-only because of its account status.';
  const cp = currentPlan(ws); if (!cp) return null;
  const u = usage(ws); const L = cp.limits; const extra = cp.sub.seats_extra || 0;
  if (what === 'members' && u.members + adding > L.members + extra) return `Your ${cp.plan.name} plan includes ${L.members + extra} members. Upgrade or remove a member to add more.`;
  if (what === 'guests' && u.guests + adding > L.guests) return `Your ${cp.plan.name} plan includes ${L.guests} guests. Upgrade or remove a guest first.`;
  if (what === 'databases' && u.databases + adding > L.databases) return `Your ${cp.plan.name} plan includes ${L.databases} databases. Archive one or upgrade.`;
  if (what === 'storage' && u.storage_mb + adding / 1048576 > L.storage_mb) return `Storage limit of ${L.storage_mb >= 1024 ? L.storage_mb / 1024 + ' GB' : L.storage_mb + ' MB'} reached. Delete files or upgrade.`;
  return null;
}
/** Proration for an upgrade in the middle of a period: credit unused part of the old plan, charge remaining part of the new plan. */
export function prorate(oldPrice: number, newPrice: number, periodStart: Date, periodEnd: Date, at = new Date()) {
  const total = periodEnd.getTime() - periodStart.getTime();
  const remain = Math.max(0, Math.min(total, periodEnd.getTime() - at.getTime()));
  const frac = total > 0 ? remain / total : 0;
  const credit = Math.round(oldPrice * frac), charge = Math.round(newPrice * frac);
  const net = Math.max(0, charge - credit);
  return { credit, charge, net, tax: gst(net), fraction: frac };
}
/** What would be over-limit after moving to `planId`. */
export function downgradeImpact(ws: string, planId: string) {
  const L = planLimits(planId); const u = usage(ws); const out: string[] = [];
  if (u.members > L.members) out.push(`${u.members - L.members} member(s) over the limit of ${L.members}. Suspend or remove them before the change.`);
  if (u.guests > L.guests) out.push(`${u.guests - L.guests} guest(s) over the limit of ${L.guests}.`);
  if (u.databases > L.databases) out.push(`${u.databases - L.databases} database(s) over the limit of ${L.databases}; archive extras.`);
  if (u.storage_mb > L.storage_mb) out.push(`Storage ${u.storage_mb} MB exceeds ${L.storage_mb} MB.`);
  return out;
}
export function nextInvoiceNumber() {
  const n = (one<any>('SELECT COUNT(*) n FROM invoices')!.n || 0) + 1;
  return `INV-${new Date().getUTCFullYear()}-${String(n).padStart(5, '0')}`;
}
export function addInterval(d: Date, interval: string) { const x = new Date(d); if (interval === 'year') x.setUTCFullYear(x.getUTCFullYear() + 1); else x.setUTCMonth(x.getUTCMonth() + 1); return x; }
export function priceFor(plan: any, interval: string, coupon?: { percent: number } | null) {
  const base = interval === 'year' ? plan.price_year : plan.price_month;
  const disc = coupon ? Math.round((base * coupon.percent) / 100) : 0;
  const amount = base - disc; return { base, disc, amount, tax: gst(amount), total: amount + gst(amount) };
}
export function findCoupon(code?: string | null) {
  if (!code) return null; const c = one<any>('SELECT * FROM coupons WHERE code=? AND active=1', code.trim().toUpperCase());
  if (!c || (c.max_uses && c.uses >= c.max_uses)) return null; return c;
}

/** Create a paid invoice + payment for a plan purchase. The payment provider is pluggable: PAYMENT_PROVIDER=manual records a pending payment; "test" auto-succeeds. */
export function chargeInvoice(wsId: string, description: string, amount: number, plan: any, opts: { simulateFail?: boolean; interval?: string } = {}) {
  const tax = gst(amount); const inv = id('i_'); const provider = process.env.PAYMENT_PROVIDER || 'test';
  const pm = one<any>('SELECT id FROM payment_methods WHERE ws=? AND is_default=1', wsId);
  const fail = opts.simulateFail || (provider !== 'test' && provider !== 'manual' ? false : false);
  const status = fail ? 'failed' : provider === 'manual' ? 'pending' : 'paid';
  insert('invoices', { id: inv, ws: wsId, number: nextInvoiceNumber(), description, amount, tax, status, plan_code: plan?.code, plan_version: plan?.version, issued_at: now(), reference: `${provider.toUpperCase()}-${id().slice(0, 8)}` });
  insert('payments', { id: id('p_'), ws: wsId, invoice_id: inv, amount: amount + tax, status: status === 'paid' ? 'succeeded' : status, provider, reference: `${provider}_${id().slice(0, 10)}`, failure: fail ? 'Card declined (simulated)' : null, created_at: now() });
  return { invoiceId: inv, status, hasMethod: !!pm };
}
/** Work out what a plan change costs (with proration) without charging anything. */
export function quoteCheckout(wsId: string, planId: string, interval: 'month' | 'year', couponCode?: string | null) {
  const plan = one<any>('SELECT * FROM plans WHERE id=? AND active=1', planId); if (!plan) throw new Error('That plan is not available.');
  const coupon = findCoupon(couponCode); if (couponCode && !coupon) throw new Error('That coupon is not valid.');
  const impact = downgradeImpact(wsId, planId); if (impact.length) throw new Error('Cannot switch yet: ' + impact.join(' '));
  const cur = currentPlan(wsId); const pr = priceFor(plan, interval, coupon); let amount = pr.amount; let desc = `${plan.name} plan (${interval === 'year' ? 'yearly' : 'monthly'})`;
  const ps = cur?.sub.period_start ? new Date(cur.sub.period_start) : null; const pe = cur?.sub.period_end ? new Date(cur.sub.period_end) : null;
  if (cur && cur.sub.status === 'active' && ps && pe && cur.plan.price_month < plan.price_month && cur.sub.interval === interval) { const pro = prorate(interval === 'year' ? cur.plan.price_year : cur.plan.price_month, pr.base, ps, pe); amount = pro.net; desc = `Upgrade to ${plan.name} (prorated)`; }
  return { plan, coupon, cur, amount, desc };
}
/** Make `plan` the workspace's active subscription starting now. */
function applyPlan(wsId: string, plan: any, interval: string, coupon: any, cur: any) {
  const start = new Date(); const end = addInterval(start, interval);
  const fields = { plan_id: plan.id, plan_version: plan.version, interval, status: 'active', period_start: start.toISOString(), period_end: end.toISOString(), grace_until: null, cancel_at_period_end: 0, coupon: coupon?.code ?? null };
  if (cur) update('subscriptions', cur.sub.id, null, fields); else insert('subscriptions', { id: id('sub_'), ws: wsId, ...fields, seats_extra: 0 });
  run(`UPDATE workspaces SET status='active' WHERE id=? AND status IN ('trial','past_due','expired')`, wsId); if (coupon) run('UPDATE coupons SET uses=uses+1 WHERE id=?', coupon.id);
}
export function startCheckout(c: Ctx, planId: string, interval: 'month' | 'year', couponCode?: string | null, opts: { simulateFail?: boolean } = {}) {
  const q = quoteCheckout(c.ws.id, planId, interval, couponCode);
  return tx(() => {
    const r = chargeInvoice(c.ws.id, q.desc, q.amount, q.plan, opts);
    if (r.status === 'failed') { audit(c, 'billing.payment_failed', 'invoice', r.invoiceId, { plan: q.plan.code }); run(`UPDATE subscriptions SET status='past_due', grace_until=? WHERE ws=?`, new Date(Date.now() + GRACE_DAYS * 864e5).toISOString(), c.ws.id); run(`UPDATE workspaces SET status='past_due' WHERE id=?`, c.ws.id); return { ...r, ok: false }; }
    applyPlan(c.ws.id, q.plan, interval, q.coupon, q.cur); audit(c, 'billing.plan_changed', 'subscription', c.ws.id, { from: q.cur?.plan.code ?? null, to: q.plan.code, interval }); return { ...r, ok: true };
  });
}
// ---------------- online payments (Razorpay): pending invoice -> order -> settled exactly once ----------------
/** Create a pending invoice + checkout intent for a plan change. The subscription changes only when the payment is confirmed. */
export function prepareOnlineCheckout(c: Ctx, planId: string, interval: 'month' | 'year', couponCode?: string | null) {
  const q = quoteCheckout(c.ws.id, planId, interval, couponCode); const total = q.amount + gst(q.amount); if (total < 1) throw new Error('Nothing to pay for this change.');
  const inv = id('i_'); const cid = id('co_');
  tx(() => { insert('invoices', { id: inv, ws: c.ws.id, number: nextInvoiceNumber(), description: q.desc, amount: q.amount, tax: gst(q.amount), status: 'pending', plan_code: q.plan.code, plan_version: q.plan.version, issued_at: now(), reference: 'RZP-pending' });
    insert('checkouts', { id: cid, ws: c.ws.id, invoice_id: inv, kind: 'plan', plan_id: planId, interval, coupon: q.coupon?.code ?? null, order_id: null, status: 'created', created_by: c.user.id, created_at: now() }); });
  return { invoiceId: inv, checkoutId: cid, total, number: one<any>('SELECT number FROM invoices WHERE id=?', inv)!.number as string };
}
/** Prepare payment of an existing pending invoice (e.g. a renewal). */
export function prepareInvoicePayment(c: Ctx, invoiceId: string) {
  const inv = one<any>(`SELECT * FROM invoices WHERE id=? AND ws=? AND status IN ('pending','failed')`, invoiceId, c.ws.id); if (!inv) throw new Error('That invoice cannot be paid.');
  let co = one<any>('SELECT * FROM checkouts WHERE invoice_id=?', invoiceId);
  if (!co) { const sub = one<any>('SELECT * FROM subscriptions WHERE ws=?', c.ws.id); co = { id: id('co_'), ws: c.ws.id, invoice_id: invoiceId, kind: 'renewal', plan_id: sub?.plan_id, interval: sub?.interval, coupon: sub?.coupon ?? null, order_id: null, status: 'created', created_by: c.user.id, created_at: now() }; insert('checkouts', co); }
  else if (co.status === 'paid') throw new Error('That invoice is already paid.'); else run(`UPDATE checkouts SET status='created', order_id=NULL WHERE id=?`, co.id);
  run(`UPDATE invoices SET status='pending' WHERE id=?`, invoiceId); return { invoiceId, checkoutId: co.id, total: inv.amount + inv.tax, number: inv.number as string };
}
export function attachOrder(checkoutId: string, orderId: string) { run(`UPDATE checkouts SET order_id=?, status='ordered' WHERE id=? AND status IN ('created','ordered')`, orderId, checkoutId); }
export function checkoutByOrder(orderId: string) { return one<any>('SELECT * FROM checkouts WHERE order_id=?', orderId); }
/** Confirm a payment. Idempotent: the Razorpay callback and the webhook can both arrive, in any order, any number of times. */
export function settleCheckout(orderId: string, paymentRef: string): { settled: boolean; already: boolean; ws?: string } {
  return tx(() => {
    const co = one<any>('SELECT * FROM checkouts WHERE order_id=?', orderId); if (!co) throw new Error('Unknown order.');
    if (co.status === 'paid') return { settled: false, already: true, ws: co.ws };
    const inv = one<any>('SELECT * FROM invoices WHERE id=?', co.invoice_id)!; run(`UPDATE invoices SET status='paid', reference=? WHERE id=?`, paymentRef, inv.id);
    run('INSERT INTO payments(id,ws,invoice_id,amount,status,provider,reference,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?)', id('p_'), co.ws, inv.id, inv.amount + inv.tax, 'succeeded', 'razorpay', paymentRef, null, now());
    const cur = currentPlan(co.ws);
    if (co.kind === 'plan') { const plan = one<any>('SELECT * FROM plans WHERE id=?', co.plan_id); applyPlan(co.ws, plan, co.interval, findCoupon(co.coupon), cur); }
    else if (cur) { const start = new Date(cur.sub.period_end); const next = addInterval(start, cur.sub.interval); run(`UPDATE subscriptions SET period_start=?, period_end=?, status='active', grace_until=NULL WHERE ws=?`, start.toISOString(), next.toISOString(), co.ws); run(`UPDATE workspaces SET status='active' WHERE id=? AND status IN ('past_due','suspended','expired')`, co.ws); }
    run(`UPDATE checkouts SET status='paid', payment_ref=?, settled_at=? WHERE id=?`, paymentRef, now(), co.id); auditSystem(co.ws, 'billing.payment_confirmed', 'invoice', inv.id, { provider: 'razorpay', kind: co.kind }); return { settled: true, already: false, ws: co.ws };
  });
}
export function failCheckout(orderId: string, reason: string) {
  const co = one<any>('SELECT * FROM checkouts WHERE order_id=?', orderId); if (!co || co.status === 'paid') return; run(`UPDATE checkouts SET status='failed' WHERE id=?`, co.id); run(`UPDATE invoices SET status='failed' WHERE id=?`, co.invoice_id);
  run('INSERT INTO payments(id,ws,invoice_id,amount,status,provider,reference,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?)', id('p_'), co.ws, co.invoice_id, 0, 'failed', 'razorpay', orderId, reason.slice(0, 200), now()); auditSystem(co.ws, 'billing.payment_failed', 'invoice', co.invoice_id, { provider: 'razorpay' });
}
/** Daily lifecycle: trial expiry, renewals, grace expiry. Safe to call repeatedly (idempotent). */
export function runBillingLifecycle(at = new Date()) {
  const t = at.toISOString(); const out = { trialsExpired: 0, renewed: 0, suspended: 0 };
  for (const w of all<any>(`SELECT id FROM workspaces WHERE status='trial' AND trial_ends<?`, t)) { run(`UPDATE workspaces SET status='expired' WHERE id=?`, w.id); auditSystem(w.id, 'billing.trial_expired'); out.trialsExpired++; }
  for (const s of all<any>(`SELECT * FROM subscriptions WHERE status='active' AND period_end<?`, t)) {
    if (s.cancel_at_period_end) { run(`UPDATE subscriptions SET status='cancelled' WHERE id=?`, s.id); run(`UPDATE workspaces SET status='expired' WHERE id=?`, s.ws); auditSystem(s.ws, 'billing.cancelled_at_period_end'); continue; }
    const plan = one<any>('SELECT * FROM plans WHERE id=?', s.plan_id); const coupon = findCoupon(s.coupon); const pr = priceFor(plan, s.interval, coupon);
    if ((process.env.PAYMENT_PROVIDER || 'test') === 'razorpay') {
      // Online payments need the customer present: raise a pending renewal invoice, ask the owners to pay, and start the grace period.
      const inv = id('i_'); insert('invoices', { id: inv, ws: s.ws, number: nextInvoiceNumber(), description: `${plan.name} renewal`, amount: pr.amount, tax: gst(pr.amount), status: 'pending', plan_code: plan.code, plan_version: plan.version, issued_at: now(), reference: 'RZP-pending' });
      insert('checkouts', { id: id('co_'), ws: s.ws, invoice_id: inv, kind: 'renewal', plan_id: s.plan_id, interval: s.interval, coupon: s.coupon, order_id: null, status: 'created', created_by: null, created_at: now() });
      run(`UPDATE subscriptions SET status='past_due', grace_until=? WHERE id=?`, new Date(at.getTime() + GRACE_DAYS * 864e5).toISOString(), s.id); run(`UPDATE workspaces SET status='past_due' WHERE id=?`, s.ws);
      for (const o of all<any>(`SELECT m.user_id FROM memberships m JOIN roles r ON r.id=m.role_id WHERE m.ws=? AND m.status='active' AND r.name='Owner'`, s.ws)) insert('notifications', { id: id('n_'), ws: s.ws, user_id: o.user_id, kind: 'reminder', resource_type: 'workspace', resource_id: s.ws, actor: null, read: 0, created_at: now() });
      auditSystem(s.ws, 'billing.renewal_invoice_raised', 'invoice', inv, { provider: 'razorpay' }); continue;
    }
    const hasPm = !!one('SELECT 1 FROM payment_methods WHERE ws=?', s.ws);
    if (!hasPm) { run(`UPDATE subscriptions SET status='past_due', grace_until=? WHERE id=?`, new Date(at.getTime() + GRACE_DAYS * 864e5).toISOString(), s.id); run(`UPDATE workspaces SET status='past_due' WHERE id=?`, s.ws); auditSystem(s.ws, 'billing.renewal_failed', 'subscription', s.id); continue; }
    chargeInvoice(s.ws, `${plan.name} renewal`, pr.amount, plan); const ns = new Date(s.period_end);
    run('UPDATE subscriptions SET period_start=?, period_end=? WHERE id=?', s.period_end, addInterval(ns, s.interval).toISOString(), s.id); out.renewed++;
  }
  for (const s of all<any>(`SELECT * FROM subscriptions WHERE status='past_due' AND grace_until<?`, t)) { run(`UPDATE workspaces SET status='suspended' WHERE id=?`, s.ws); auditSystem(s.ws, 'billing.suspended_after_grace', 'subscription', s.id); out.suspended++; }
  return out;
}
