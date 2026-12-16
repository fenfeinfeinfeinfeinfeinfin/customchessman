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
const pub = a => ({ok: true, u: a.name, mod: a.mod, data: a.data || {}, likes: a.likes || [], elo: a.elo || {}, av: a.av || ""});
async function newSession(env, l) { const t = rnd(32); await kp(env, "s:" + t, {u: l}, {expirationTtl: 60 * 86400}); return t; }


const getClans = async env => (await kj(env, "clans")) || [];
const getClan = async (env, id) => (await getClans(env)).find(c => c.id === id) || null;
const clanBrief = async (env, id) => { if (!id) return null; const c = await getClan(env, id); return c ? {id: c.id, tag: c.tag, name: c.name, emoji: c.emoji, thumb: c.thumb, desc: c.desc} : null; };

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
  // ---- public profile / clan listing (no login needed) ----
  if (a0 === "prof") {
    const l = String(b.u || "").trim().toLowerCase(); if (!nameOk(l)) return J({err: "badname"}, 400);
    const t = await kj(env, "u:" + l); if (!t) return J({err: "none"}, 404);
    return J({ok: true, name: t.name, av: t.av || "", elo: t.elo || {}, created: t.created || 0, mod: await isModA(env, l), clan: await clanBrief(env, t.clan)});
  }
  if (a0 === "psearch") {
    const q = String(b.q || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20); if (!q) return J({ok: true, list: []});
    const ks = await env.KV.list({prefix: "u:" + q, limit: 12}); const out = [];
    for (const k of ks.keys) { const t = await kj(env, k.name); if (t) out.push({name: t.name, clan: (await clanBrief(env, t.clan) || {}).tag || "", hasAv: !!t.av}); }
    return J({ok: true, list: out});
  }
  if (a0 === "clans") {
    const C = await getClans(env);
    return J({ok: true, list: C.map(c => ({id: c.id, tag: c.tag, name: c.name, desc: c.desc, emoji: c.emoji, thumb: c.thumb, n: c.members.length, priv: !!c.priv, owner: c.owner}))});
  }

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

  /* ---------- avatar + clans (login needed) ---------- */
  const saveA = async () => { const {l, banned, mod, ...store} = a; await kp(env, "u:" + a.l, store); };
  if (a0 === "setav") {
    const img = String(b.img || "");
    if (img && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) return J({err: "bad"}, 400);
    if (img.length > 40000) return J({err: "toobig"}, 413);
    a.av = img; await saveA(); return J({ok: true});
  }
  if (a0 === "clanme") {
    const c = a.clan ? await getClan(env, a.clan) : null; const note = a.cnote || null;
    if (note) { delete a.cnote; await saveA(); }
    const reqs = await kj(env, "clanreqs") || []; const mine = reqs.find(r => r.by === a.l);
    return J({ok: true, clan: c ? {...c, code: c.priv ? c.code : undefined, mine: c.owner === a.l, members: c.members.map(l => l)} : null, pending: mine ? {tag: mine.tag, name: mine.name} : null, note});
  }
  if (a0 === "clancreate") {
    if (a.clan) return J({err: "inclan"}, 400);
    const tag = String(b.tag || "").trim().toUpperCase(), name = String(b.name || "").trim().slice(0, 30), desc = String(b.desc || "").trim().slice(0, 160), emoji = String(b.emoji || "").trim().slice(0, 8), thumb = String(b.thumb || "");
    if (!/^[A-Z]{2,6}$/.test(tag)) return J({err: "badtag"}, 400);
    if (name.length < 3) return J({err: "badclanname"}, 400);
    if (!emoji) return J({err: "noemoji"}, 400);
    if (thumb && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(thumb) || thumb.length > 40000)) return J({err: "badthumb"}, 400);
    const C = await getClans(env), reqs = (await kj(env, "clanreqs")) || [];
    if (C.some(c => c.tag === tag) || reqs.some(r => r.tag === tag)) return J({err: "tagtaken"}, 409);
    if (C.length >= 300) return J({err: "full"}, 429);
    const rec = {id: "c" + Date.now().toString(36) + rnd(2), tag, name, desc, emoji, thumb, priv: !!b.priv, owner: a.l, members: [a.l], code: rnd(3).toUpperCase(), t: Date.now()};
    if (a.mod) { C.push(rec); await kp(env, "clans", C); a.clan = rec.id; await saveA(); return J({ok: true, created: true, id: rec.id}); }
    if (reqs.some(r => r.by === a.l)) return J({err: "haspending"}, 400);
    if (reqs.length >= 60) return J({err: "full"}, 429);
    reqs.push({...rec, by: a.l, byName: a.name, members: undefined}); await kp(env, "clanreqs", reqs);
    return J({ok: true, pending: true});
  }
  if (a0 === "clanreqs") { if (!MODS.includes(a.l)) return J({err: "forbidden"}, 403); return J({ok: true, list: (await kj(env, "clanreqs")) || []}); }
  if (a0 === "clandecide") {
    if (!MODS.includes(a.l)) return J({err: "forbidden"}, 403);
    let reqs = (await kj(env, "clanreqs")) || []; const r = reqs.find(x => x.id === b.id); if (!r) return J({err: "gone"}, 404);
    reqs = reqs.filter(x => x.id !== r.id); await kp(env, "clanreqs", reqs);
    const u = await kj(env, "u:" + r.by);
    if (b.ok && u && !u.clan) {
      const C = await getClans(env);
      if (C.some(c => c.tag === r.tag)) return J({err: "tagtaken"}, 409);
      const {by, byName, ...rec} = r; rec.members = [r.by]; C.push(rec); await kp(env, "clans", C);
      u.clan = rec.id; u.cnote = {ok: true, name: r.name}; await kp(env, "u:" + r.by, u);
    } else if (u) { u.cnote = {ok: false, name: r.name, why: String(b.why || "").slice(0, 160)}; await kp(env, "u:" + r.by, u); }
    return J({ok: true});
  }
  if (a0 === "clanjoin") {
    if (a.clan) return J({err: "inclan"}, 400);
    const C = await getClans(env); let c = null;
    if (b.code) c = C.find(x => x.priv && x.code === String(b.code).trim().toUpperCase()); else c = C.find(x => x.id === b.id);
    if (!c) return J({err: b.code ? "badcode" : "gone"}, 404);
    if (c.priv && !b.code) return J({err: "private"}, 403);
    if (c.members.length >= 100) return J({err: "clanfull"}, 429);
    c.members.push(a.l); await kp(env, "clans", C); a.clan = c.id; await saveA(); return J({ok: true, id: c.id});
  }
  if (a0 === "clanleave") {
    if (!a.clan) return J({ok: true});
    const C = await getClans(env), c = C.find(x => x.id === a.clan);
    if (c) { c.members = c.members.filter(x => x !== a.l); if (!c.members.length) C.splice(C.indexOf(c), 1); else if (c.owner === a.l) c.owner = c.members[0]; await kp(env, "clans", C); }
    a.clan = ""; await saveA(); return J({ok: true});
  }
  if (a0 === "clandel") {
    const C = await getClans(env), c = C.find(x => x.id === b.id); if (!c) return J({ok: true});
    if (!MODS.includes(a.l) && c.owner !== a.l) return J({err: "forbidden"}, 403);
    for (const l of c.members) { const t = await kj(env, "u:" + l); if (t && t.clan === c.id) { t.clan = ""; await kp(env, "u:" + l, t); } }
    await kp(env, "clans", C.filter(x => x.id !== c.id)); return J({ok: true});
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
      const kindC = m.kind === "custom", mode0 = MODES.includes(m.mode) ? m.mode : "none", ranked = !!m.ranked;
      const mode = mode0 + (kindC ? "+c" : "") + (ranked ? "+r" : "");
      if (a.room) return;
      let elo = 1000;
      if (ranked) { const acc = JSON.parse((await this.env.KV.get("u:" + a.u)) || "{}"); elo = ((acc.elo || {})[(kindC ? "c" : "s") + "-" + mode0]) || 1000; }
      const now = Date.now();
      const cands = this.state.getWebSockets().filter(w => w !== ws).map(w => [w, this.att(w)]).filter(([w, x]) => x.q === mode && x.u && x.u !== a.u && !x.room);
      let other;
      if (!ranked) other = cands.sort((p, q) => p[1].qt - q[1].qt)[0];
      else other = cands.filter(([w, x]) => Math.abs((x.elo || 1000) - elo) <= 250 || now - x.qt >= 5000).sort((p, q) => Math.abs((p[1].elo || 1000) - elo) - Math.abs((q[1].elo || 1000) - elo))[0];
      if (!other) { this.put(ws, {...a, q: mode, qt: now, elo}); if (ranked) await this.state.storage.setAlarm(Date.now() + 5100); return this.send(ws, {t:"wait", online: this.online(), ranked}); }
      return this.pair(ws, {...a, elo}, other[0], other[1], mode);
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
    if (m.t === "res") { if (!a.ranked) return; const rec = await this.state.storage.get("r:" + a.room); if (!rec || rec.done) return; if (["w", "b", "d"].includes(m.r)) { rec.rep[a.u] = m.r; await this.state.storage.put("r:" + a.room, rec); await this.maybeFinal(a.room, null); } return; }
    if (m.t === "done") { const {room, color, mode, ranked, ...rest} = a; this.put(ws, rest); await this.maybeFinal(room, ws); return; }
  }
  /* start a match between two waiting sockets */
  async pair(ws, a, ow, ox, mode) {
    const room = crypto.randomUUID().slice(0, 12), whiteIsMe = Math.random() < 0.5, ranked = mode.endsWith("+r"), base = mode.replace("+r", "");
    this.put(ws, {u: a.u, name: a.name, room, color: whiteIsMe ? "w" : "b", mode: base, ranked});
    this.put(ow, {u: ox.u, name: ox.name, room, color: whiteIsMe ? "b" : "w", mode: base, ranked});
    if (ranked) await this.state.storage.put("r:" + room, {w: whiteIsMe ? a.u : ox.u, b: whiteIsMe ? ox.u : a.u, start: Date.now(), kind: base.endsWith("+c") ? "c" : "s", mode: base.replace("+c", ""), rep: {}});
    const plain = base.replace("+c", "");
    this.send(ws, {t:"match", room, mode: plain, color: whiteIsMe ? "w" : "b", opp: ox.name, ranked, elo: a.elo, oppElo: ox.elo});
    this.send(ow, {t:"match", room, mode: plain, color: whiteIsMe ? "b" : "w", opp: a.name, ranked, elo: ox.elo, oppElo: a.elo});
  }
  /* after 5 s of waiting in a ranked queue, anyone will do */
  async alarm() {
    const now = Date.now();
    const q = () => this.state.getWebSockets().map(w => [w, this.att(w)]).filter(([w, x]) => x.q && x.q.endsWith("+r") && x.u && !x.room);
    for (const [w, x] of q().sort((p, r) => p[1].qt - r[1].qt)) {
      const xa = this.att(w); if (xa.room || now - xa.qt < 5000) continue;
      const o = q().filter(([w2, y]) => w2 !== w && y.q === xa.q && y.u !== xa.u).sort((p, r) => Math.abs((p[1].elo || 1000) - (xa.elo || 1000)) - Math.abs((r[1].elo || 1000) - (xa.elo || 1000)))[0];
      if (o) await this.pair(w, xa, o[0], o[1], xa.q);
    }
    if (q().length) await this.state.storage.setAlarm(Date.now() + 1000);
  }
  /* ranked result: needs both players to agree (or the other one gone) */
  async maybeFinal(room, except) {
    if (!room) return; const rec = await this.state.storage.get("r:" + room); if (!rec || rec.done) return;
    const reps = Object.entries(rec.rep || {}); if (!reps.length) { if (!this.peers(room, except).length) await this.state.storage.delete("r:" + room); return; }
    let r = null;
    if (reps.length >= 2) { if (reps[0][1] === reps[1][1]) r = reps[0][1]; else { rec.done = true; await this.state.storage.put("r:" + room, rec); return; } }
    else if (!this.peers(room, except).length) r = reps[0][1];
    if (!r) return;
    rec.done = true; await this.state.storage.put("r:" + room, rec);
    if (r !== "w" && r !== "b") return;
    const min = (Date.now() - rec.start) / 60000, d = 5 + Math.round(20 * Math.min(1, min / 15)), key = rec.kind + "-" + rec.mode;
    const win = r === "w" ? rec.w : rec.b, lose = r === "w" ? rec.b : rec.w;
    for (const [u, delta] of [[win, d], [lose, -d]]) {
      const acc = JSON.parse((await this.env.KV.get("u:" + u)) || "null"); if (!acc) continue;
      acc.elo = acc.elo || {}; const old = acc.elo[key] || 1000; acc.elo[key] = Math.max(0, old + delta);
      await this.env.KV.put("u:" + u, JSON.stringify(acc));
      for (const w of this.state.getWebSockets()) if (this.att(w).u === u) this.send(w, {t:"elo", key, delta, elo: acc.elo[key], opp: u === win ? lose : win});
    }
  }
  async leave(ws) {
    const a = this.att(ws);
    if (a.room) { for (const p of this.peers(a.room, ws)) this.send(p, {t:"left"}); if (a.ranked) await this.maybeFinal(a.room, ws); }
  }
  async webSocketClose(ws) { await this.leave(ws); }
  async webSocketError(ws) { await this.leave(ws); }
}
