// نظام كراج الإبداع المتكامل — خادم بدون مكتبات خارجية (Node 22+)
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILES = path.join(DATA, 'files');
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(FILES, { recursive: true });

const P = f => path.join(DATA, f);
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(P(f), 'utf8')); } catch { return d; } };
function writeJSON(f, v) { const t = P(f) + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, P(f)); }

let config = readJSON('config.json', {});          // ownerPin, staffPin (hashed), openaiKey, anthropicKey
let store = readJSON('state.json', { ver: 0, state: null });
let sessions = readJSON('sessions.json', {});      // token -> {role, at}

const hash = pin => crypto.createHash('sha256').update('garage:' + pin).digest('hex');
const saveConfig = () => writeJSON('config.json', config);
function saveState() {
  writeJSON('state.json', store);
  const day = new Date().toISOString().slice(0, 10);           // نسخة احتياطية يومية
  const b = P('backup-' + day + '.json');
  if (!fs.existsSync(b)) fs.copyFileSync(P('state.json'), b);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.webm': 'audio/webm', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.webmanifest': 'application/manifest+json' };
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'audio/webm': '.webm', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.m4a', 'audio/ogg': '.ogg', 'audio/wav': '.wav', 'audio/mpeg': '.mp3', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function body(req, max = 70e6) {
  return new Promise((ok, no) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { no(new Error('too_big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks))); req.on('error', no);
  });
}
const jsonBody = async req => JSON.parse((await body(req, 5e6)).toString() || '{}');
function who(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{48})/);
  const s = m && sessions[m[1]];
  return s ? s.role : null;
}
async function saveFile(buf, type) {
  const base = (type || '').split(';')[0].trim();
  const ext = EXT[base] || '.bin';
  const name = crypto.randomBytes(12).toString('hex') + ext;
  await fsp.writeFile(path.join(FILES, name), buf);
  return { name, url: '/files/' + name, type: base };
}

// ---- الذكاء الاصطناعي ----
async function transcribe(file) {
  if (!config.openaiKey) throw new Error('no_openai_key');
  const buf = await fsp.readFile(path.join(FILES, file.name));
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: file.type }), 'voice' + path.extname(file.name));
  fd.append('model', 'whisper-1');
  fd.append('prompt', 'كراج سيارات في الكويت. شانجان، جيلي، هافال، MG، DFM، شيري. دينمو، راديتر، كمبريسور، سفايف، معاونات، كي نت، ومض، كاش، شغل اليد، كفالة.');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + config.openaiKey }, body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('openai: ' + (j.error?.message || r.status));
  return j.text || '';
}
async function askOpenAI(prompt, imageName) {
  const content = [{ type: 'text', text: prompt + '\n\nأجب بـ JSON فقط بدون أي شرح.' }];
  if (imageName) {
    const f = path.join(FILES, path.basename(imageName));
    const data = (await fsp.readFile(f)).toString('base64');
    content.push({ type: 'image_url', image_url: { url: 'data:' + (MIME[path.extname(f)] || 'image/jpeg') + ';base64,' + data } });
  }
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + config.openaiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.openaiModel || 'gpt-4o-mini', response_format: { type: 'json_object' }, messages: [{ role: 'user', content }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('openai: ' + (j.error?.message || r.status));
  return j.choices?.[0]?.message?.content || '';
}
async function askClaude(prompt, imageName) {
  if (!config.anthropicKey) { if (config.openaiKey) return askOpenAI(prompt, imageName); throw new Error('no_ai_key'); }
  const content = [];
  if (imageName) {
    const f = path.join(FILES, path.basename(imageName));
    const data = (await fsp.readFile(f)).toString('base64');
    content.push({ type: 'image', source: { type: 'base64', media_type: MIME[path.extname(f)] || 'image/jpeg', data } });
  }
  content.push({ type: 'text', text: prompt + '\n\nأجب بـ JSON فقط بدون أي شرح.' });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.model || 'claude-haiku-5-5', max_tokens: 1500, messages: [{ role: 'user', content }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('claude: ' + (j.error?.message || r.status));
  return (j.content || []).map(c => c.text || '').join('');
}

// ---- الطلبات ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p.startsWith('/api/')) {
      const role = who(req);
      if (p === '/api/status') return send(res, 200, { setup: !config.ownerPin, role, ai: { voice: !!config.openaiKey, claude: !!(config.anthropicKey || config.openaiKey) } });

      if (p === '/api/setup' && req.method === 'POST') {
        if (config.ownerPin) return send(res, 403, { error: 'already_setup' });
        const b = await jsonBody(req);
        if (!/^\d{4,8}$/.test(b.ownerPin || '') || !/^\d{4,8}$/.test(b.staffPin || '') || b.ownerPin === b.staffPin) return send(res, 400, { error: 'bad_pin' });
        config.ownerPin = hash(b.ownerPin); config.staffPin = hash(b.staffPin); saveConfig();
        return send(res, 200, { ok: true });
      }
      if (p === '/api/login' && req.method === 'POST') {
        const b = await jsonBody(req); const h = hash(String(b.pin || ''));
        const r = h === config.ownerPin ? 'owner' : h === config.staffPin ? 'staff' : null;
        if (!r) { await new Promise(z => setTimeout(z, 800)); return send(res, 401, { error: 'bad_pin' }); }
        const t = crypto.randomBytes(24).toString('hex'); sessions[t] = { role: r, at: Date.now() }; writeJSON('sessions.json', sessions);
        return send(res, 200, { role: r }, undefined, { 'Set-Cookie': `sid=${t}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${180 * 86400}` });
      }
      if (p === '/api/logout') {
        const m = (req.headers.cookie || '').match(/sid=([a-f0-9]{48})/); if (m) { delete sessions[m[1]]; writeJSON('sessions.json', sessions); }
        return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': 'sid=; Path=/; Max-Age=0' });
      }
      if (!role) return send(res, 401, { error: 'login' });

      if (p === '/api/state' && req.method === 'GET') return send(res, 200, store);
      if (p === '/api/state' && req.method === 'PUT') {
        const b = await jsonBody(req);
        if (b.base !== store.ver) return send(res, 409, store);
        store = { ver: store.ver + 1, state: b.state, by: role, at: Date.now() }; saveState();
        return send(res, 200, { ver: store.ver });
      }
      if (p === '/api/upload' && req.method === 'POST') {
        const f = await saveFile(await body(req), req.headers['content-type']);
        return send(res, 200, f);
      }
      if (p === '/api/voice' && req.method === 'POST') {
        const f = await saveFile(await body(req, 30e6), req.headers['content-type']);
        let text = '', error = null;
        try { text = await transcribe(f); } catch (e) { error = e.message; }
        console.log('voice', f.name, f.type, (await fsp.stat(path.join(FILES, f.name))).size, 'bytes', error ? 'ERROR ' + error : 'ok ' + text.length + ' chars');
        return send(res, 200, { ...f, text, error });
      }
      if (p === '/api/understand' && req.method === 'POST') {
        const b = await jsonBody(req);
        try { return send(res, 200, { text: await askClaude(String(b.prompt || '').slice(0, 20000), b.image ? path.basename(b.image) : null) }); }
        catch (e) { console.log('understand ERROR', e.message); return send(res, 502, { error: e.message }); }
      }
      if (p === '/api/settings') {
        if (role !== 'owner') return send(res, 403, { error: 'owner_only' });
        if (req.method === 'POST') {
          const b = await jsonBody(req);
          if (b.openaiKey) config.openaiKey = String(b.openaiKey).trim();
          if (b.anthropicKey) config.anthropicKey = String(b.anthropicKey).trim();
          if (b.clearOpenai) delete config.openaiKey;
          if (b.clearAnthropic) delete config.anthropicKey;
          if (b.ownerPin) { if (!/^\d{4,8}$/.test(b.ownerPin)) return send(res, 400, { error: 'bad_pin' }); config.ownerPin = hash(b.ownerPin); }
          if (b.staffPin) {
            if (!/^\d{4,8}$/.test(b.staffPin)) return send(res, 400, { error: 'bad_pin' });
            config.staffPin = hash(b.staffPin);
            for (const [t, s] of Object.entries(sessions)) if (s.role === 'staff') delete sessions[t];   // تغيير رمز الموظف يطلّعه
            writeJSON('sessions.json', sessions);
          }
          saveConfig();
        }
        return send(res, 200, { openai: !!config.openaiKey, anthropic: !!config.anthropicKey });
      }
      return send(res, 404, { error: 'not_found' });
    }

    if (p.startsWith('/files/')) {
      if (!who(req)) return send(res, 401, 'login', 'text/plain');
      const f = path.join(FILES, path.basename(p));
      const st = await fsp.stat(f).catch(() => null);
      if (!st) return send(res, 404, 'not found', 'text/plain');
      const type = MIME[path.extname(f)] || 'application/octet-stream';
      const range = req.headers.range;                       // مهم لتشغيل الصوت والفيديو على الآيفون
      if (range) {
        const [a, b] = range.replace('bytes=', '').split('-');
        const start = +a || 0, end = b ? +b : st.size - 1;
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'private, max-age=31536000' });
        return fs.createReadStream(f, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=31536000' });
      return fs.createReadStream(f).pipe(res);
    }

    const f = path.join(PUB, p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (f.startsWith(PUB) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      return send(res, 200, await fsp.readFile(f), MIME[path.extname(f)] || 'application/octet-stream', { 'Cache-Control': 'no-cache' });
    }
    return send(res, 200, await fsp.readFile(path.join(PUB, 'index.html')), MIME['.html']);
  } catch (e) {
    console.error(e);
    send(res, e.message === 'too_big' ? 413 : 500, { error: e.message });
  }
});
server.listen(PORT, () => console.log('garage on', PORT));
