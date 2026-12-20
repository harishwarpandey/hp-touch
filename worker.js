// HP Touch on Cloudflare: static app (public/) + one Durable Object "Hub" that holds the SQLite database,
// the REST API, chat, presence and WebRTC call signaling. No servers to manage, no sleeping, data persists.
import { DurableObject } from "cloudflare:workers";
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const eq = (a, b) => { const x = enc.encode(a), y = enc.encode(b); return x.length === y.length && crypto.subtle.timingSafeEqual(x, y); };
const err = (s, m) => Object.assign(new Error(m), { s });
const json = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

export default {
  async fetch(req, env) {
    const p = new URL(req.url).pathname;
    if (p.startsWith('/api/') || p === '/ws') return env.HUB.get(env.HUB.idFromName('main')).fetch(req);
    return env.ASSETS.fetch(req);
  }
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT,email TEXT UNIQUE,pw TEXT,role TEXT DEFAULT 'student',photo TEXT);
CREATE TABLE IF NOT EXISTS courses(id INTEGER PRIMARY KEY,title TEXT,descr TEXT,teacher INTEGER);
CREATE TABLE IF NOT EXISTS enroll(uid INTEGER,cid INTEGER,PRIMARY KEY(uid,cid));
CREATE TABLE IF NOT EXISTS lessons(id INTEGER PRIMARY KEY,cid INTEGER,title TEXT,body TEXT,ts INTEGER);
CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY,title TEXT,body TEXT,author TEXT,ts INTEGER);
CREATE TABLE IF NOT EXISTS msgs(id INTEGER PRIMARY KEY,room TEXT,uid INTEGER,name TEXT,text TEXT,img TEXT,ts INTEGER);`);
    let s = this.one("SELECT v FROM kv WHERE k='secret'");
    if (!s) { s = { v: b64(crypto.getRandomValues(new Uint8Array(32))) }; this.run("INSERT INTO kv VALUES('secret',?)", s.v); }
    this.secret = env.SECRET || s.v;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // keep-alive without waking the object
    this.routes = [];
    const R = (m, p, f, auth = true) => this.routes.push({ m, re: new RegExp('^' + p.replace(/:\w+/g, '(\\d+)') + '$'), f, auth });
    const staff = u => u.role === 'teacher' || u.role === 'admin', pub = u => ({ id: u.id, name: u.name, email: u.email, role: u.role, photo: u.photo });
    R('POST', '/register', async c => {
      const { name, email, password } = c.b;
      if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 6) throw err(400, 'Valid name, email and 6+ char password required');
      if (this.one('SELECT 1 x FROM users WHERE email=?', email.toLowerCase())) throw err(409, 'Email already registered');
      const first = !this.one('SELECT 1 x FROM users'); // first account becomes admin
      const id = this.ins('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', name.trim().slice(0, 60), email.toLowerCase(), await this.hash(password), first ? 'admin' : 'student');
      return { token: await this.sign(id), user: pub(this.user(id)) };
    }, false);
    R('POST', '/login', async c => {
      const u = this.one('SELECT * FROM users WHERE email=?', (c.b.email || '').toLowerCase());
      if (!u || !(await this.check(c.b.password || '', u.pw))) throw err(401, 'Wrong email or password');
      return { token: await this.sign(u.id), user: pub(u) };
    }, false);
    R('GET', '/me', c => pub(c.u));
    R('PUT', '/photo', c => { const p = c.b.photo; if (p !== null && !(typeof p === 'string' && p.startsWith('data:image/jpeg;base64,') && p.length < 80000)) throw err(400, 'Bad image'); this.run('UPDATE users SET photo=? WHERE id=?', p, c.u.id); return { ok: 1 }; });
    R('POST', '/password', async c => { if (!(await this.check(c.b.old || '', c.u.pw))) throw err(403, 'Current password is wrong'); if ((c.b.next || '').length < 6) throw err(400, 'New password needs 6+ characters');
      this.run('UPDATE users SET pw=? WHERE id=?', await this.hash(c.b.next), c.u.id); return { ok: 1 }; });
    R('GET', '/users', () => { const on = new Set(this.online()); return this.q('SELECT id,name,role,photo FROM users ORDER BY name').map(u => ({ ...u, online: on.has(u.id) })); });
    R('PATCH', '/users/:id', (c, id) => { if (c.u.role !== 'admin') throw err(403, 'Admin only'); if (!['student', 'teacher', 'admin'].includes(c.b.role)) throw err(400, 'Bad role'); this.run('UPDATE users SET role=? WHERE id=?', c.b.role, id); return { ok: 1 }; });
    R('GET', '/courses', c => this.q(`SELECT c.id,c.title,c.descr,u.name teacher,c.teacher tid,(SELECT COUNT(*) FROM enroll e WHERE e.cid=c.id) students,
      EXISTS(SELECT 1 FROM enroll e WHERE e.cid=c.id AND e.uid=?) enrolled FROM courses c LEFT JOIN users u ON u.id=c.teacher ORDER BY c.id DESC`, c.u.id));
    R('POST', '/courses', c => { if (!staff(c.u)) throw err(403, 'Teachers only'); if (!c.b.title?.trim()) throw err(400, 'Title required');
      return { id: this.ins('INSERT INTO courses(title,descr,teacher) VALUES(?,?,?)', c.b.title.trim().slice(0, 100), (c.b.descr || '').slice(0, 500), c.u.id) }; });
    R('POST', '/courses/:id/enroll', (c, id) => { if (!this.one('SELECT 1 x FROM courses WHERE id=?', id)) throw err(404, 'No such course'); this.run('INSERT OR IGNORE INTO enroll VALUES(?,?)', c.u.id, id); return { ok: 1 }; });
    R('GET', '/courses/:id/lessons', (c, id) => { if (!this.canRoom(c.u, 'c' + id)) throw err(403, 'Enroll first'); return this.q('SELECT * FROM lessons WHERE cid=? ORDER BY id', id); });
    R('POST', '/courses/:id/lessons', (c, id) => { const co = this.one('SELECT * FROM courses WHERE id=?', id);
      if (!co || (co.teacher !== c.u.id && c.u.role !== 'admin')) throw err(403, 'Not your course'); if (!c.b.title?.trim()) throw err(400, 'Title required');
      return { id: this.ins('INSERT INTO lessons(cid,title,body,ts) VALUES(?,?,?,?)', id, c.b.title.slice(0, 120), (c.b.body || '').slice(0, 5000), Date.now()) }; });
    R('GET', '/notices', () => this.q('SELECT * FROM notices ORDER BY id DESC LIMIT 50'));
    R('POST', '/notices', c => { if (!staff(c.u)) throw err(403, 'Teachers only'); if (!c.b.title?.trim()) throw err(400, 'Title required');
      const n = { title: c.b.title.slice(0, 120), body: (c.b.body || '').slice(0, 2000), author: c.u.name, ts: Date.now() };
      n.id = this.ins('INSERT INTO notices(title,body,author,ts) VALUES(?,?,?,?)', n.title, n.body, n.author, n.ts); this.all({ t: 'notice', n }); return n; });
    R('GET', '/messages', c => { const room = c.q.get('room') || 'general'; if (!this.canRoom(c.u, room)) throw err(403, 'No access');
      return this.q('SELECT * FROM msgs WHERE room=? ORDER BY id DESC LIMIT 100', room).reverse(); });
    R('GET', '/ice', () => { const s = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }]; // add TURN via env for stable calls on mobile data
      if (env.TURN_URL) s.push({ urls: env.TURN_URL.split(','), username: env.TURN_USER, credential: env.TURN_PASS }); return { iceServers: s }; });
    R('GET', '/academics', c => { // DEMO data per user. Replace with real marks/attendance tables later.
      let z = (c.u.id * 2654435761) % 2 ** 32; const rnd = () => (z = (z * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32, ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
      const SUB = [['Principles of Operating Systems', 'CAP213'], ['Fundamentals of Web Programming', 'CAP214'], ['Data Structures', 'CAP267'], ['Database Management Systems', 'CAP268'], ['Computer Networks', 'CAP301'], ['Software Engineering', 'CAP302']];
      const sems = [1, 2, 3, 4, 5].map(n => ({ n, gpa: n === 5 ? 0 : +(5 + rnd() * 2.5).toFixed(2) })), done = sems.filter(x => x.gpa);
      const row = (t, m, w) => { const g = ri(Math.floor(m * .4), m); return [t, g, m, Math.round(g * w / m), w]; };
      const marks = sems.slice(0, 4).map(x => ({ title: `Semester ${x.n}`, subjects: SUB.slice(x.n % 3, x.n % 3 + 4).map(([name, code]) => ({ name, code, rows: [row('Attendance Marks', 5, 5), row('Continuous Assessment', 100, 25), row('Theory Mid Term', 40, 20), row('Theory End Term', 70, 50)] })) }));
      const att = SUB.slice(0, 5).map(([name, code]) => { const held = ri(30, 45); return { name, code, held, got: ri(Math.floor(held * .55), held) }; });
      const day = new Date().getDay(), tt = day === 0 || day === 6 ? [] : [['09:00', SUB[0], 'A-101'], ['11:00', SUB[1], 'B-204'], ['14:00', SUB[2], 'Lab 3']].map(([time, s, room]) => ({ time, subject: s[0], room }));
      const exams = ['Mid Term', 'Mid Term', 'Practical', 'End Term', 'End Term'].map((t, i) => ({ name: SUB[i][0], code: SUB[i][1], type: t, date: new Date(Date.now() + (i + 3) * 864e5).toISOString().slice(0, 10) }));
      return { demo: true, cgpa: +(done.reduce((a, x) => a + x.gpa, 0) / done.length).toFixed(2), sems, marks, att, timetable: tt, exams }; });
    R('GET', '/health', () => ({ ok: 1, online: this.online().length }), false);
  }
  // ---- db helpers ----
  q(s, ...a) { return this.sql.exec(s, ...a).toArray(); } one(s, ...a) { return this.q(s, ...a)[0]; } run(s, ...a) { this.sql.exec(s, ...a); }
  ins(s, ...a) { return this.sql.exec(s + ' RETURNING id', ...a).one().id; } user(id) { return this.one('SELECT * FROM users WHERE id=?', id); }
  canRoom(u, room) { if (room === 'general') return true; const m = /^c(\d+)$/.exec(room); if (!m) return false; const c = +m[1];
    return u.role === 'admin' || !!this.one('SELECT 1 x FROM courses WHERE id=? AND teacher=?', c, u.id) || !!this.one('SELECT 1 x FROM enroll WHERE cid=? AND uid=?', c, u.id); }
  // ---- crypto ----
  async hmac(p) { const k = await crypto.subtle.importKey('raw', enc.encode(this.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return b64(await crypto.subtle.sign('HMAC', k, enc.encode(p))); }
  async sign(id) { const p = b64(enc.encode(JSON.stringify({ id, exp: Date.now() + 30 * 864e5 }))); return p + '.' + await this.hmac(p); }
  async verify(t) { try { const [p, s] = t.split('.'); if (!eq(s, await this.hmac(p))) return null; const d = JSON.parse(dec.decode(unb64(p))); return d.exp > Date.now() ? d.id : null; } catch { return null; } }
  async hash(pw, salt = crypto.getRandomValues(new Uint8Array(16))) { const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
    return b64(salt) + ':' + b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, k, 256)); }
  async check(pw, h) { return eq(await this.hash(pw, unb64(h.split(':')[0])), h); }
  // ---- realtime ----
  online(excl) { return [...new Set(this.ctx.getWebSockets().filter(w => w !== excl && w.readyState === 1).map(w => w.deserializeAttachment()?.uid).filter(Boolean))]; }
  all(o, excl) { const m = JSON.stringify(o); this.ctx.getWebSockets().forEach(w => { if (w !== excl) try { w.send(m); } catch {} }); }
  to(id, o) { const m = JSON.stringify(o); this.ctx.getWebSockets('u' + id).forEach(w => { try { w.send(m); } catch {} }); }
  presence(excl) { this.all({ t: 'presence', online: this.online(excl) }, excl); }

  async seed() { if (this.one('SELECT 1 x FROM users')) return; // preset admin (change the password inside the app after first login)
    this.ins('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Administrator', (this.env.ADMIN_EMAIL || 'admin@hptouch.com').toLowerCase(), await this.hash(this.env.ADMIN_PASSWORD || 'Admin@12345'), 'admin'); }
  async fetch(req) {
    await this.seed(); const url = new URL(req.url);
    if (url.pathname === '/ws') {
      const [c, s] = Object.values(new WebSocketPair());
      const id = await this.verify(url.searchParams.get('token') || ''), u = id && this.user(id);
      if (!u) { s.accept(); s.close(4001, 'auth'); return new Response(null, { status: 101, webSocket: c }); }
      this.ctx.acceptWebSocket(s, ['u' + u.id]); s.serializeAttachment({ uid: u.id }); this.presence();
      return new Response(null, { status: 101, webSocket: c });
    }
    try {
      const p = url.pathname.slice(4), text = await req.text();
      if (text.length > 2e5) throw err(413, 'Too large');
      for (const r of this.routes) { const m = r.re.exec(p); if (r.m !== req.method || !m) continue;
        const c = { q: url.searchParams, b: text ? JSON.parse(text) : {} };
        if (r.auth) { const id = await this.verify((req.headers.get('Authorization') || '').slice(7)); c.u = id && this.user(id); if (!c.u) throw err(401, 'Please sign in'); }
        return json(200, await r.f(c, ...m.slice(1).map(Number))); }
      return json(404, { error: 'Not found' });
    } catch (e) { return json(e.s || 500, { error: e.s ? e.message : 'Server error' }); }
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') return; let m; try { m = JSON.parse(raw); } catch { return; }
    const u = this.user(ws.deserializeAttachment()?.uid); if (!u) return;
    if (m.t === 'chat') { const text = String(m.text || '').trim().slice(0, 2000), img = typeof m.img === 'string' && m.img.startsWith('data:image/jpeg;base64,') && m.img.length < 600000 ? m.img : null;
      if ((!text && !img) || !this.canRoom(u, m.room)) return;
      const o = { id: 0, room: m.room, uid: u.id, name: u.name, text, img, ts: Date.now() };
      o.id = this.ins('INSERT INTO msgs(room,uid,name,text,img,ts) VALUES(?,?,?,?,?,?)', o.room, u.id, u.name, text, img, o.ts);
      for (const uid of this.online()) { const x = this.user(uid); if (x && this.canRoom(x, o.room)) this.to(uid, { t: 'chat', m: o }); }
    } else if (m.t === 'sig') { // call signaling relay: invite/accept/decline/busy/offer/answer/ice/end
      if (!this.online().includes(m.to)) return this.to(u.id, { t: 'sig', k: 'unavailable', from: m.to });
      this.to(m.to, { t: 'sig', k: m.k, d: m.d, video: m.video, from: u.id, name: u.name });
    }
  }
  webSocketClose(ws, code) { try { ws.close(code || 1000); } catch {} this.presence(ws); }
  webSocketError(ws) { this.presence(ws); }
}
