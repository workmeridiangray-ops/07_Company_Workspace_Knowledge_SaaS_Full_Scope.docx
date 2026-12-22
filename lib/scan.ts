import net from 'node:net';
export type ScanResult = { ok: true; engine: 'builtin' | 'clamd+builtin'; note?: string } | { ok: false; reason: string; retryable?: boolean };
// The industry-standard harmless test string every scanner detects (https://www.eicar.org).
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/** Checks that need no external service. Blocks programs, macro-enabled Office files, launch-actions in PDFs and the EICAR test file. */
export function builtinScan(buf: Buffer, mime: string): string | null {
  const head = buf.subarray(0, 4);
  if (buf.includes(Buffer.from(EICAR))) return 'The file matches a known antivirus test signature.';
  if ((head[0] === 0x4d && head[1] === 0x5a) || head.toString('latin1') === '\x7fELF' || head.toString('hex') === 'cafebabe' || buf.subarray(0, 2).toString('latin1') === '#!') return 'The file looks like a program or script.';
  if (/openxmlformats/.test(mime) && (buf.includes(Buffer.from('vbaProject.bin')) || buf.includes(Buffer.from('macrosheets/')))) return 'Office files containing macros are not allowed.';
  if (mime === 'application/pdf') { const s = buf.toString('latin1'); if (/\/Launch\b/.test(s) || (/\/JavaScript\b|\/JS\b/.test(s) && /\/OpenAction\b|\/AA\b/.test(s))) return 'The PDF contains active content that runs when opened.'; }
  if (mime.startsWith('image/') && /<script|<\?php/i.test(buf.subarray(0, 4096).toString('latin1'))) return 'The image contains embedded script.';
  return null;
}
/** ClamAV INSTREAM protocol over TCP (clamd). */
export function clamdScan(buf: Buffer, host: string, port: number, timeoutMs = 10_000): Promise<{ clean: boolean; signature?: string }> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host, port }); let out = ''; const t = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, timeoutMs);
    s.on('error', e => { clearTimeout(t); reject(e); }); s.on('data', d => { out += d.toString(); });
    s.on('close', () => { clearTimeout(t); const line = out.replace(/\0/g, '').trim(); if (/OK$/.test(line)) resolve({ clean: true }); else if (/FOUND$/.test(line)) resolve({ clean: false, signature: line.replace(/^stream:\s*/, '').replace(/\s*FOUND$/, '') }); else reject(new Error('unexpected scanner reply: ' + line.slice(0, 80))); });
    s.write('zINSTREAM\0'); for (let i = 0; i < buf.length; i += 65536) { const c = buf.subarray(i, i + 65536); const l = Buffer.alloc(4); l.writeUInt32BE(c.length); s.write(l); s.write(c); } s.write(Buffer.alloc(4));
  });
}
/** Built-in checks always run. If CLAMD_HOST is set, ClamAV runs too; with CLAMD_REQUIRED=1 an unreachable scanner rejects the upload (fail closed). */
export async function scanUpload(buf: Buffer, mime: string): Promise<ScanResult> {
  const b = builtinScan(buf, mime); if (b) return { ok: false, reason: b };
  const host = process.env.CLAMD_HOST; if (!host) return { ok: true, engine: 'builtin' };
  try { const r = await clamdScan(buf, host, Number(process.env.CLAMD_PORT) || 3310); return r.clean ? { ok: true, engine: 'clamd+builtin' } : { ok: false, reason: `Virus scanner flagged the file (${r.signature}).` }; }
  catch (e: any) { if (process.env.CLAMD_REQUIRED === '1') return { ok: false, reason: 'The virus scanner is unavailable right now, so the upload was not accepted. Please try again shortly.', retryable: true }; return { ok: true, engine: 'builtin', note: 'scanner unreachable: ' + String(e.message).slice(0, 60) }; }
}
