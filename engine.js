// محرك واتساب الإشارات — يشتغل على Termux
// بيراقب طلبات «الإشارات» الجديدة ويبعت رسالة الاستدعاء على واتساب لوحده
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import QRCodeImg from 'qrcode';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import pino from 'pino';
import { readFileSync, existsSync } from 'node:fs';

const API_KEY = 'AIzaSyCftEdSY2LSpkiMBZ-Y7FNiRaItcRkE3no';
const PROJECT = 'agenda-estedaa';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const POLL_MS = 30000;

const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const DEFAULT_TPL = 'السلام عليكم\nمعك النيابة الإدارية بملوي\nمطلوب حضور {الاسم} للتحقيق في القضية رقم {رقم القضية} لسنة {السنة}\nوذلك يوم {اليوم} الساعة {الساعة}\nيجب إحضار بطاقة الرقم القومي، وعدم التخلف عن الحضور';

function val(f) {
  if (!f) return '';
  if (f.stringValue !== undefined) return f.stringValue;
  if (f.booleanValue !== undefined) return f.booleanValue;
  if (f.integerValue !== undefined) return f.integerValue;
  if (f.timestampValue !== undefined) return f.timestampValue;
  return '';
}
function docToObj(d) {
  const o = { _id: d.name.split('/').pop() };
  for (const k in d.fields || {}) o[k] = val(d.fields[k]);
  return o;
}
async function fsGet(path) {
  const r = await fetch(`${BASE}/${path}?key=${API_KEY}`);
  if (!r.ok) throw new Error('Firestore ' + r.status);
  return r.json();
}
async function fsPatch(id, fields) {
  const mask = Object.keys(fields).map(k => 'updateMask.fieldPaths=' + k).join('&');
  const body = { fields: {} };
  for (const k in fields) {
    const v = fields[k];
    body.fields[k] = typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) };
  }
  const r = await fetch(`${BASE}/summons/${id}?${mask}&key=${API_KEY}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error('Patch ' + r.status);
}
function fmtDate(ds) {
  if (!ds) return '—';
  const d = new Date(ds + 'T00:00:00');
  if (isNaN(d)) return ds;
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${DAYS[d.getDay()]} ${dd}/${mm}/${d.getFullYear()}`;
}
function fmtTime(t) {
  if (!t) return '—';
  const p = t.split(':');
  let h = parseInt(p[0], 10);
  const m = p[1] || '00';
  if (isNaN(h)) return t;
  const suf = h >= 12 ? 'م' : 'ص';
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m} ${suf}`;
}
function applyTpl(tpl, e) {
  return tpl
    .split('{الاسم}').join(e.name || '—')
    .split('{الصفة}').join(e.kind || '—')
    .split('{رقم القضية}').join(e.caseNo || '—')
    .split('{السنة}').join(e.year || '—')
    .split('{اليوم}').join(fmtDate(e.date))
    .split('{الساعة}').join(fmtTime(e.time));
}
function toJid(phone) {
  let p = String(phone || '').replace(/\D/g, '');
  if (!p) return null;
  if (p.startsWith('0')) p = p.slice(1);
  if (!p.startsWith('20')) p = '20' + p;
  return p + '@s.whatsapp.net';
}
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

let sock = null;
let connected = false;
let busy = false;
let timerStarted = false;
let currentQr = '';

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (connected) {
    res.end('<html><body style="background:#111;color:#7f7;font-family:sans-serif;text-align:center;padding-top:40px"><h2>Connected to WhatsApp</h2></body></html>');
    return;
  }
  if (!currentQr) {
    res.end('<html><meta http-equiv="refresh" content="3"><body style="background:#111;color:#eee;font-family:sans-serif;text-align:center;padding-top:40px">Waiting for QR...</body></html>');
    return;
  }
  try {
    const img = await QRCodeImg.toDataURL(currentQr, { width: 340 });
    res.end('<html><meta http-equiv="refresh" content="15"><body style="background:#111;color:#eee;font-family:sans-serif;text-align:center;padding-top:24px"><h3>Scan with WhatsApp Business (spare phone)</h3><img src="' + img + '" style="background:#fff;padding:10px;border-radius:10px"></body></html>');
  } catch (e) { res.end('QR error'); }
});
server.listen(8080, () => {
  console.log('QR page is ready — open one of these on your OTHER phone:');
  const nets = networkInterfaces();
  for (const name in nets) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) console.log('  http://' + n.address + ':8080');
    }
  }
});

async function tick() {
  if (!connected || busy) return;
  busy = true;
  try {
    let tpl = DEFAULT_TPL;
    try {
      const s = await fsGet('settings/main');
      if (s.fields && s.fields.msgTpl && s.fields.msgTpl.stringValue) tpl = s.fields.msgTpl.stringValue;
    } catch (e) { /* نكمل بالقالب الافتراضي */ }
    const data = await fsGet('summons?pageSize=300');
    const docs = (data.documents || []).map(docToObj);
    const today = todayStr();
    const pending = docs.filter(e => e.phone && e.status === 'لم يُخطر' && e.waSent !== true && e.date && e.date >= today);
    for (const e of pending) {
      const jid = toJid(e.phone);
      if (!jid) continue;
      const text = applyTpl(tpl, e);
      await sock.sendMessage(jid, { text });
      await fsPatch(e._id, { waSent: true, waSentAt: new Date().toISOString() });
      console.log('[SENT]', e.name, e.phone);
    }
  } catch (err) {
    console.log('خطأ في الدورة:', err.message);
  }
  busy = false;
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  let waVersion = [2, 3000, 1023456789];
  try {
    const latest = await fetchLatestBaileysVersion();
    if (latest && latest.version) waVersion = latest.version;
  } catch (e) { /* use fallback version */ }
  console.log('WA version:', waVersion.join('.'));
  sock = makeWASocket({ auth: state, version: waVersion, logger: pino({ level: 'silent' }) });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      currentQr = qr;
      console.log('\n===== New QR is ready on the QR page =====\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      connected = true;
      currentQr = '';
      console.log('\n[OK] Engine connected to WhatsApp and watching for new requests.\n');
    }
    if (connection === 'close') {
      connected = false;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output ? lastDisconnect.error.output.statusCode : null;
      if (code === DisconnectReason.loggedOut) {
        console.log('[X] Logged out. Delete the auth folder and run again.');
        process.exit(0);
      }
      if (!state.creds.registered) {
        console.log('QR expired or closed (code ' + code + ') — refreshing...');
        setTimeout(start, 3000);
      } else {
        console.log('Connection closed — reconnecting...');
        setTimeout(start, 3000);
      }
    }
  });
  if (!timerStarted) { timerStarted = true; setInterval(tick, POLL_MS); }
}

start();
