'use client';
import { useState } from 'react';

declare global { interface Window { Razorpay?: any } }
function loadScript(): Promise<boolean> {
  return new Promise(res => { if (window.Razorpay) return res(true); const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = () => res(true); s.onerror = () => res(false); document.body.appendChild(s); });
}
/** Opens Razorpay Checkout for a plan change or an existing invoice. Access is only changed after the server verifies Razorpay's signature. */
export function RazorpayButton({ slug, plan, interval, coupon, invoice, label }: { slug: string; plan?: string; interval?: string; coupon?: string; invoice?: string; label: string }) {
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null);
  async function pay() {
    setBusy(true); setMsg(null);
    try {
      if (!(await loadScript())) throw new Error('Could not load the payment window. Check your connection or ad blocker and try again.');
      const r = await fetch('/api/payments/razorpay/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, plan, interval, coupon, invoice }) }); const o = await r.json(); if (!r.ok) throw new Error(o.error || 'Could not start the payment.');
      const rz = new window.Razorpay({ key: o.keyId, amount: o.amount, currency: o.currency, name: o.name, description: o.description, order_id: o.orderId, prefill: o.prefill, theme: { color: '#244B78' },
        handler: async (resp: any) => { setMsg({ tone: 'info', text: 'Confirming your payment…' }); const v = await fetch('/api/payments/razorpay/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(resp) }); const j = await v.json().catch(() => ({})); if (v.ok) { setMsg({ tone: 'ok', text: 'Payment received. Updating your plan…' }); setTimeout(() => window.location.reload(), 800); } else setMsg({ tone: 'bad', text: j.error || 'We could not confirm the payment yet.' }); setBusy(false); },
        modal: { ondismiss: () => { setBusy(false); setMsg({ tone: 'info', text: 'Payment window closed. Nothing was charged.' }); } } });
      rz.on('payment.failed', (e: any) => { setMsg({ tone: 'bad', text: e?.error?.description || 'The payment failed. You can try again.' }); setBusy(false); }); rz.open();
    } catch (e: any) { setMsg({ tone: 'bad', text: e.message }); setBusy(false); }
  }
  return (<div><button type="button" className="btn-primary" onClick={pay} disabled={busy} aria-busy={busy}>{busy ? 'Working…' : label}</button>{msg && <p role={msg.tone === 'bad' ? 'alert' : 'status'} className={`mt-2 text-sm ${msg.tone === 'bad' ? 'text-bad' : msg.tone === 'ok' ? 'text-ok' : 'text-muted'}`}>{msg.text}</p>}</div>);
}
