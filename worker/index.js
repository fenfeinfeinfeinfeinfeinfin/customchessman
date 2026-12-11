// Custom Chess, Man — Workshop + Accounts server (Cloudflare Worker + KV binding named "KV" + Durable Object binding named "LOBBY")
// MODERATORS: only these usernames (case-insensitive) get moderator powers. Add more names to the list.
const MODS = ["customchessman"];   // the owner: always a moderator, and the only one who can add/remove other moderators

const CORS = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Methods":"GET,POST,OPTIONS","Access-Control-Allow-Headers":"Content-Type,Accept"};
const J = (o, s = 200) => new Response(JSON.stringify(o), {status: s, headers: {...CORS, "Content-Type": "application/json"}});
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const kj = async (env, k) => { const v = await env.KV.get(k); return v ? JSON.parse(v) : null; };
const kp = (env, k, v, o) => env.KV.put(k, JSON.stringify(v), o);
const nameOk = u => /^[A-Za-z0-9_-]{2,20}$/.test(u);
const isMod = l => MODS.includes(l);
const isModA = async (env, l) => MODS.includes(l) || (((await kj(env, "mods")) || []).includes(l));
const banWhy = async (env, l) => (((await kj(env, "banr")) || {})[l]) || "";
async function hashPw(p, salt) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(p), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations: 100000, hash: "SHA-256"}, k, 256));
}
async function auth(env, t) {
  if (!t || typeof t !== "string") return null;
  const s = await kj(env, "s:" + t); if (!s) return null;
  const a = await kj(env, "u:" + s.u); if (!a) return null;
  const bans = (await kj(env, "bans")) || [];
  a.l = s.u; a.banned = !!a.banned || bans.includes(s.u); a.mod = await isModA(env, s.u);
  return a;
}
const pub = a => ({ok: true, u: a.name, mod: a.mod, data: a.data || {}, likes: a.likes || []});
async function newSession(env, l) { const t = rnd(32); await kp(env, "s:" + t, {u: l}, {expirationTtl: 60 * 86400}); return t; }

export default {
  async fetch(req, env) {
    if (req.headers.get("Upgrade") === "websocket") return env.LOBBY.get(env.LOBBY.idFromName("main")).fetch(req);
    if (req.method === "OPTIONS") return new Response(null, {headers: CORS});
    if (req.method === "GET") return J((await kj(env, "doc")) || {v: 1, items: []});
    if (req.method !== "POST") return J({err: "method"}, 405);
    let b; try { b = await req.json(); } catch (e) { return J({err: "bad"}, 400); }
    try { return await act(b || {}, env); } catch (e) { return J({err: "server", msg: String(e)}, 500); }
  }
};

async function act(b, env) {
  const a0 = b.a;
  if (a0 === "chk") {
    const u = String(b.u || "").trim();
    if (!nameOk(u)) return J({ok: true, free: false, why: "2–20 characters: letters, numbers, _ or -"});
    const l = u.toLowerCase();
    if (await env.KV.get("u:" + l)) return J({ok: true, free: false, why: "taken"});
    if (((await kj(env, "bans")) || []).includes(l)) return J({ok: true, free: false, why: "unavailable"});
    return J({ok: true, free: true});
  }
  if (a0 === "reg") {
    const u = String(b.u || "").trim(), p = String(b.p || "");
    if (!nameOk(u)) return J({err: "badname"}, 400);
    if (p.length < 6 || p.length > 100) return J({err: "badpass"}, 400);
    const l = u.toLowerCase();
    if (await env.KV.get("u:" + l)) return J({err: "taken"}, 409);
    if (((await kj(env, "bans")) || []).includes(l)) return J({err: "banned", why: await banWhy(env, l)}, 403);
    const salt = rnd(16);
    const acct = {name: u, salt, hash: await hashPw(p, salt), created: Date.now(), data: {}, likes: []};
    await kp(env, "u:" + l, acct);
    const t = await newSession(env, l);
    return J({...pub({...acct, mod: await isModA(env, l)}), t});
  }
  if (a0 === "login") {
    const u = String(b.u || "").trim(), p = String(b.p || ""), l = u.toLowerCase();
    if (!nameOk(u)) return J({err: "badlogin"}, 401);
    const fk = "f:" + l, fails = parseInt((await env.KV.get(fk)) || "0", 10);
    if (fails >= 8) return J({err: "slow"}, 429);
    const a = await kj(env, "u:" + l);
    if (!a || (await hashPw(p, a.salt)) !== a.hash) { await env.KV.put(fk, String(fails + 1), {expirationTtl: 600}); return J({err: "badlogin"}, 401); }
    const bans = (await kj(env, "bans")) || [];
    if (a.banned || bans.includes(l)) return J({err: "banned", why: await banWhy(env, l)}, 403);
    if (fails) await env.KV.delete(fk);
    const t = await newSession(env, l);
    return J({...pub({...a, mod: await isModA(env, l)}), t});
  }
  if (a0 === "logout") { if (b.t) await env.KV.delete("s:" + b.t); return J({ok: true}); }

  // ---- everything below needs (or may use) a session ----
  const a = await auth(env, b.t);
  if (a0 === "me") { if (!a) return J({err: "login"}, 401); if (a.banned) return J({err: "banned", why: await banWhy(env, a.l)}, 403); return J(pub(a)); }
  if (a0 === "save") {
    if (!a) return J({err: "login"}, 401); if (a.banned) return J({err: "banned", why: await banWhy(env, a.l)}, 403);
    const d = b.data; if (!d || typeof d !== "object") return J({err: "bad"}, 400);
    if (JSON.stringify(d).length > 150000) return J({err: "full"}, 413);
    a.data = d; const {l, banned, mod, ...store} = a; await kp(env, "u:" + a.l, store); return J({ok: true});
  }
  const doc = (await kj(env, "doc")) || {v: 1, items: []};
  const saveDoc = () => kp(env, "doc", doc);
  const find = id => doc.items.find(x => x.id === id);
  if (a0 === "ws") {
    return J({ok: true, items: doc.items.map(({rp, ...x}) => ({...x, rep: (rp || []).length})), likes: a ? a.likes || [] : [], u: a ? a.name : null, mod: a ? a.mod : false, banned: a ? a.banned : false});
  }
  if (a0 === "dl") { const x = find(b.id); if (x) { x.dl = (x.dl | 0) + 1; await saveDoc(); } return J({ok: true});}
  if (!a) return J({err: "login"}, 401);
  if (a.banned) return J({err: "banned", why: await banWhy(env, a.l)}, 403);
  if (a0 === "pub") {
    const it = b.item || {};
    if (!(it.kind === "piece" || it.kind === "setup") || !it.data || typeof it.name !== "string") return J({err: "bad"}, 400);
    const item = {id: "w" + Date.now().toString(36) + rnd(2), kind: it.kind, name: it.name.slice(0, 30), by: a.name, uid: a.l, desc: String(it.desc || "").slice(0, 160), t: Date.now(), dl: 0, lk: 0, rp: [], data: it.data};
    if (JSON.stringify(item).length > 90000) return J({err: "toobig"}, 413);
    if (doc.items.filter(x => x.uid === a.l).length >= 60) return J({err: "limit"}, 429);
    doc.items.push(item);
    if (JSON.stringify(doc).length > 950000) { doc.items.pop(); return J({err: "full"}, 413); }
    await saveDoc(); return J({ok: true, id: item.id});
  }
  if (a0 === "like") {
    const x = find(b.id); if (!x) return J({err: "gone"}, 404);
    a.likes = a.likes || [];
    if (a.likes.includes(x.id)) return J({ok: true, already: true, lk: x.lk | 0});
    a.likes.push(x.id); if (a.likes.length > 3000) a.likes.shift();
    x.lk = (x.lk | 0) + 1;
    const {l, banned, mod, ...store} = a; await kp(env, "u:" + a.l, store); await saveDoc();
    return J({ok: true, lk: x.lk});
  }
  if (a0 === "rep") {
    const x = find(b.id); if (!x) return J({err: "gone"}, 404);
    x.rp = x.rp || []; if (!x.rp.includes(a.l)) { x.rp.push(a.l); await saveDoc(); }
    return J({ok: true, rep: x.rp.length});
  }
  if (a0 === "del") {
    const x = find(b.id); if (!x) return J({ok: true});
    if (x.uid !== a.l && !a.mod) return J({err: "forbidden"}, 403);
    doc.items = doc.items.filter(y => y.id !== x.id); await saveDoc(); return J({ok: true});
  }
  if (a0 === "modlist") { if (!MODS.includes(a.l)) return J({err: "forbidden"}, 403); return J({ok: true, mods: (await kj(env, "mods")) || []}); }
  if (a0 === "setmod") {
    if (!MODS.includes(a.l)) return J({err: "forbidden"}, 403);
    const u = String(b.u || "").trim(), l = u.toLowerCase();
    if (!nameOk(u)) return J({err: "badname"}, 400);
    if (MODS.includes(l)) return J({err: "owner"}, 400);
    let mods = (await kj(env, "mods")) || [];
    if (b.on) { if (!mods.includes(l)) mods.push(l); } else mods = mods.filter(x => x !== l);
    await kp(env, "mods", mods);
    return J({ok: true, mods, existed: !!(await kj(env, "u:" + l))});
  }
  if (a0 === "banlist") { if (!a.mod) return J({err: "forbidden"}, 403); return J({ok: true, bans: (await kj(env, "bans")) || [], why: (await kj(env, "banr")) || {}}); }
  if (a0 === "ban") {
    if (!a.mod) return J({err: "forbidden"}, 403);
    const u = String(b.u || "").trim(), l = u.toLowerCase();
    if (!nameOk(u)) return J({err: "badname"}, 400);
    if (await isModA(env, l)) return J({err: "modtarget"}, 400);
    let bans = (await kj(env, "bans")) || [];
    if (b.on) { if (!bans.includes(l)) bans.push(l); } else bans = bans.filter(x => x !== l);
    await kp(env, "bans", bans);
    const why = (await kj(env, "banr")) || {};
    if (b.on) { const r = String(b.why || "").trim().slice(0, 200); if (r) why[l] = r; else delete why[l]; } else delete why[l];
    await kp(env, "banr", why);
    const t = await kj(env, "u:" + l);
    if (t) { t.banned = !!b.on; await kp(env, "u:" + l, t); }
    return J({ok: true, bans, why, existed: !!t});
  }
  return J({err: "unknown"}, 400);
}

/* ═════════════════════ MATCHMAKING (Durable Object, WebSocket) ═════════════════════
   One global "Lobby" object. Players connect with a WebSocket, send {t:"hi",tok}, then {t:"find",mode}.
   The server pairs two players waiting in the same timer mode and just relays their moves. */
const MODES = ["none", "bullet", "blitz", "rapid"];
export class Lobby {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(req) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", {status: 426});
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({});
    return new Response(null, {status: 101, webSocket: pair[0]});
  }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  put(ws, a) { try { ws.serializeAttachment(a); } catch (e) {} }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  peers(room, except) { return this.state.getWebSockets().filter(w => w !== except && this.att(w).room === room); }
  online() { return this.state.getWebSockets().filter(w => this.att(w).u).length; }
  async webSocketMessage(ws, raw) {
    let m; try { m = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m.t !== "string") return;
    const a = this.att(ws);
    if (m.t === "hi") {
      const s = typeof m.tok === "string" ? await this.env.KV.get("s:" + m.tok) : null;
      const sess = s ? JSON.parse(s) : null;
      const acc = sess ? await this.env.KV.get("u:" + sess.u) : null;
      if (!acc) return this.send(ws, {t:"err", e:"login"});
      const bans = JSON.parse((await this.env.KV.get("bans")) || "[]");
      if (bans.includes(sess.u) || JSON.parse(acc).banned) return this.send(ws, {t:"err", e:"banned"});
      for (const o of this.state.getWebSockets()) if (o !== ws && this.att(o).u === sess.u) { this.leave(o); try { o.close(4000, "another login"); } catch (e) {} }
      this.put(ws, {u: sess.u, name: JSON.parse(acc).name});
      return this.send(ws, {t:"ok", name: JSON.parse(acc).name, online: this.online()});
    }
    if (!a.u) return this.send(ws, {t:"err", e:"login"});
    if (m.t === "find") {
      const mode = (MODES.includes(m.mode) ? m.mode : "none") + (m.kind === "custom" ? "+c" : "");
      if (a.room) return;
      const other = this.state.getWebSockets().filter(w => w !== ws).map(w => [w, this.att(w)]).filter(([w, x]) => x.q === mode && x.u && x.u !== a.u && !x.room).sort((p, q) => p[1].qt - q[1].qt)[0];
      if (!other) { this.put(ws, {...a, q: mode, qt: Date.now()}); return this.send(ws, {t:"wait", online: this.online()}); }
      const room = crypto.randomUUID().slice(0, 12), whiteIsMe = Math.random() < 0.5;
      const ox = other[1];
      this.put(ws, {u: a.u, name: a.name, room, color: whiteIsMe ? "w" : "b", mode});
      this.put(other[0], {u: ox.u, name: ox.name, room, color: whiteIsMe ? "b" : "w", mode});
      this.send(ws, {t:"match", room, mode: mode.replace("+c", ""), color: whiteIsMe ? "w" : "b", opp: ox.name});
      this.send(other[0], {t:"match", room, mode: mode.replace("+c", ""), color: whiteIsMe ? "b" : "w", opp: a.name});
      return;
    }
    if (m.t === "cancel") { const {q, qt, ...rest} = a; this.put(ws, rest); return; }
    if (!a.room) return;
    if (m.t === "mv") {
      const mv = m.m || {};
      const ok = Number.isInteger(mv.f) && Number.isInteger(mv.to) && mv.f >= 0 && mv.f < 64 && mv.to >= 0 && mv.to < 64;
      if (!ok) return;
      const o = m.o && typeof m.o === "object" && JSON.stringify(m.o).length < 3000 ? m.o : undefined;
      for (const p of this.peers(a.room, ws)) this.send(p, {t:"mv", m:{f: mv.f, to: mv.to, pr: typeof mv.pr === "string" ? mv.pr.slice(0, 1) : ""}, o, ms: Number(m.ms) || 0});
      return;
    }
    if (m.t === "setup") {
      const owner = String(a.u || "").toLowerCase() === "customchessman";
      if (!Array.isArray(m.p) || m.p.length > 40 || JSON.stringify(m.p).length > 12000) return;
      /* classic rooms only carry setups sent by CustomChessMan; Custom rooms carry both sides' */
      if (!(a.mode || "").endsWith("+c") && !owner) return;
      for (const p of this.peers(a.room, ws)) this.send(p, {t:"setup", p: m.p});
      return;
    }
    if (m.t === "resign" || m.t === "flag") {
      for (const p of this.peers(a.room, ws)) this.send(p, {t: m.t});
      return;
    }
    if (m.t === "draw" || m.t === "drawok" || m.t === "drawno") { for (const p of this.peers(a.room, ws)) this.send(p, {t: m.t}); return; }
    if (m.t === "done") { const {room, color, mode, ...rest} = a; this.put(ws, rest); return; }
  }
  leave(ws) {
    const a = this.att(ws);
    if (a.room) for (const p of this.peers(a.room, ws)) this.send(p, {t:"left"});
  }
  async webSocketClose(ws) { this.leave(ws); }
  async webSocketError(ws) { this.leave(ws); }
}
