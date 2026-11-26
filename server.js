'use strict';
// duoscroll — tiny zero-dependency server: rooms, realtime sync (SSE), TikTok link resolving.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');
const MAX = { queue: 300, rooms: 500, body: 32768, chat: 200, name: 20 };
const ROOM_TTL = 3 * 60 * 60 * 1000; // empty rooms live 3h so a duo can come back
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const rooms = new Map();

/* ---------- helpers ---------- */
const fail = (status, message) => Object.assign(new Error(message), { status });
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const clampT = (t) => (isNum(t) ? Math.min(Math.max(t, 0), 36000) : 0);
const cleanText = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');

function json(res, status, obj) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX.body) { reject(fail(413, 'Too much data')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!b || typeof b !== 'object') throw 0;
        resolve(b);
      } catch { reject(fail(400, 'Bad request')); }
    });
    req.on('error', reject);
  });
}

function lanUrl() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${PORT}`;
  }
  return null;
}

/* ---------- rooms ---------- */
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += A[crypto.randomInt(A.length)];
    if (!rooms.has(c)) return c;
  }
}

function createRoom() {
  if (rooms.size >= MAX.rooms) throw fail(503, 'Server is full, try again later');
  const room = {
    code: newCode(), members: new Map(), queue: [], seq: 1,
    index: 0, playing: true, anchor: null, pos: 0, watched: 0, auto: false, touched: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

const publicMembers = (room) => [...room.members.values()].map((m) => ({ id: m.id, name: m.name, slot: m.slot, online: !!m.res, live: !!m.res && m.live }));
const playback = (room) => ({ index: room.index, playing: room.playing, anchor: room.anchor, pos: room.pos });
const fullState = (room) => ({
  room: room.code, members: publicMembers(room), queue: room.queue,
  ...playback(room), watched: room.watched, auto: room.auto,
});

function send(room, msg, exceptId) {
  msg.now = Date.now();
  const s = `data: ${JSON.stringify(msg)}\n\n`;
  for (const m of room.members.values()) if (m.res && m.id !== exceptId) m.res.write(s);
}

function joinRoom(room, id, name) {
  let m = room.members.get(id);
  if (!m) {
    if (room.members.size >= 2) {
      // a duo is two people: free the seat of whoever is gone, otherwise it's full
      const gone = [...room.members.values()].find((x) => !x.res);
      if (!gone) throw fail(403, 'This room already has its duo');
      room.members.delete(gone.id);
    }
    const used = new Set([...room.members.values()].map((x) => x.slot));
    m = { id, name, slot: used.has(0) ? 1 : 0, res: null, live: false, hits: 0, win: 0, lastNudge: 0 };
    room.members.set(id, m);
  }
  m.name = name;
  room.touched = Date.now();
  return m;
}

function setIndex(room, i, by) {
  room.index = i; room.playing = true; room.anchor = null; room.pos = 0; room.watched++;
  send(room, { t: 'nav', index: i, by, watched: room.watched });
}

/* ---------- TikTok link handling ---------- */
const ID_RE = /\/(?:video|photo|v|embed(?:\/v2)?|player\/v1)\/(\d{15,22})/;
const isTikTok = (h) => h === 'tiktok.com' || h.endsWith('.tiktok.com');

async function resolveLink(input) {
  input = cleanText(input, 600);
  if (/^\d{15,22}$/.test(input)) return { vid: input, url: `https://www.tiktok.com/@_/video/${input}`, author: '' };
  let u;
  try { u = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input); } catch { throw fail(400, "That doesn't look like a TikTok link"); }
  for (let hop = 0; hop < 5; hop++) {
    u.protocol = 'https:';
    if (!isTikTok(u.hostname) || u.port) throw fail(400, 'Only TikTok links work here');
    let href = u.href;
    try { href = decodeURIComponent(href); } catch {}
    const m = href.match(ID_RE);
    if (m) {
      const a = u.pathname.match(/^\/@([\w.-]{1,40})\/(video|photo)\//);
      return {
        vid: m[1],
        url: a ? `https://www.tiktok.com/@${a[1]}/${a[2]}/${m[1]}` : `https://www.tiktok.com/@_/video/${m[1]}`,
        author: a ? a[1] : '',
      };
    }
    let r;
    try {
      r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(7000) });
    } catch { throw fail(502, "Couldn't reach TikTok to open that link"); }
    const loc = r.headers.get('location');
    try { await r.body?.cancel(); } catch {}
    if (!loc) break;
    try { u = new URL(loc, u); } catch { break; }
  }
  throw fail(400, "Couldn't find a video in that link");
}

async function fetchMeta(url) {
  try {
    const r = await fetch('https://www.tiktok.com/oembed?url=' + encodeURIComponent(url), {
      headers: { 'user-agent': UA }, signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return {};
    const j = await r.json();
    const thumb = typeof j.thumbnail_url === 'string' && /^https:\/\/[^\s"'()\\]+$/.test(j.thumbnail_url) ? j.thumbnail_url : '';
    return { title: cleanText(j.title, 220), author: cleanText(j.author_unique_id || j.author_name, 40), thumb };
  } catch { return {}; }
}

/* ---------- actions ---------- */
async function act(room, m, b) {
  const t = Date.now();
  if (t - m.win > 2000) { m.win = t; m.hits = 0; }
  if (++m.hits > 60) throw fail(429, 'Slow down a little');
  room.touched = t;

  switch (b.type) {
    case 'add': {
      if (room.queue.length >= MAX.queue) throw fail(400, 'Queue is full — watch some first');
      const link = await resolveLink(b.url);
      if (room.queue.some((q) => q.vid === link.vid)) throw fail(409, 'Already in the queue');
      const meta = await fetchMeta(link.url);
      if (room.queue.some((q) => q.vid === link.vid)) throw fail(409, 'Already in the queue');
      if (room.queue.length >= MAX.queue) throw fail(400, 'Queue is full — watch some first');
      const item = {
        id: room.seq++, vid: link.vid, url: link.url,
        author: meta.author || link.author || '', title: meta.title || '', thumb: meta.thumb || '',
        by: m.id, byName: m.name, bySlot: m.slot, hearts: [],
      };
      room.queue.push(item);
      send(room, { t: 'add', item });
      if (room.queue.length === 1) setIndex(room, 0, m.id);
      return { item: item.id };
    }
    case 'nav': {
      // `from` makes simultaneous scrolls collapse into one move
      if (b.from !== room.index || !Number.isInteger(b.to) || b.to === b.from || b.to < 0 || b.to >= room.queue.length) break;
      setIndex(room, b.to, m.id);
      break;
    }
    case 'started': {
      if (b.index === room.index && room.playing && room.anchor == null && isNum(b.t)) {
        room.anchor = Date.now() - clampT(b.t) * 1000;
        send(room, { t: 'sync', ...playback(room) });
      }
      break;
    }
    case 'pause': {
      if (b.index !== room.index || !room.playing) break;
      room.playing = false; room.pos = clampT(b.t); room.anchor = null;
      send(room, { t: 'sync', ...playback(room), by: m.id });
      break;
    }
    case 'play': {
      if (b.index !== room.index || room.playing) break;
      room.playing = true; room.anchor = Date.now() - room.pos * 1000;
      send(room, { t: 'sync', ...playback(room), by: m.id });
      break;
    }
    case 'seek': {
      if (b.index !== room.index || !isNum(b.t)) break;
      const s = clampT(b.t);
      if (room.playing) room.anchor = Date.now() - s * 1000; else room.pos = s;
      send(room, { t: 'sync', ...playback(room), by: m.id, seek: true });
      break;
    }
    case 'react': {
      const emoji = cleanText(b.emoji, 8);
      if (!emoji) break;
      const msg = { t: 'react', emoji, from: m.id };
      if (isNum(b.x) && isNum(b.y)) { msg.x = Math.min(Math.max(b.x, 0), 1); msg.y = Math.min(Math.max(b.y, 0), 1); }
      send(room, msg, m.id);
      break;
    }
    case 'heart': {
      const item = room.queue.find((q) => q.id === b.item);
      if (!item) break;
      const has = item.hearts.includes(m.id);
      if (!!b.on === has) break;
      if (b.on) item.hearts.push(m.id); else item.hearts = item.hearts.filter((x) => x !== m.id);
      send(room, { t: 'heart', item: item.id, hearts: item.hearts, by: m.id });
      break;
    }
    case 'chat': {
      const text = cleanText(b.text, MAX.chat);
      if (text) send(room, { t: 'chat', text, from: m.id, name: m.name, slot: m.slot });
      break;
    }
    case 'nudge': {
      if (t - m.lastNudge < 2500) break;
      m.lastNudge = t;
      send(room, { t: 'nudge', from: m.id, name: m.name }, m.id);
      break;
    }
    case 'live': { // this person started/stopped sharing their TikTok tab
      if (m.live === !!b.on) break;
      m.live = !!b.on;
      send(room, { t: 'members', members: publicMembers(room) });
      break;
    }
    case 'signal': { // WebRTC handshake, relayed to the other half of the duo only
      if (!b.data || typeof b.data !== 'object') break;
      send(room, { t: 'signal', from: m.id, data: b.data }, m.id);
      break;
    }
    case 'auto': {
      room.auto = !!b.on;
      send(room, { t: 'auto', on: room.auto, by: m.id });
      break;
    }
    case 'remove': {
      const i = room.queue.findIndex((q) => q.id === b.item);
      if (i < 0) break;
      room.queue.splice(i, 1);
      if (i < room.index) room.index--;
      else if (i === room.index) {
        room.index = Math.max(0, Math.min(room.index, room.queue.length - 1));
        room.playing = true; room.anchor = null; room.pos = 0;
      }
      send(room, { t: 'full', state: fullState(room) });
      break;
    }
    case 'name': {
      const name = cleanText(b.name, MAX.name);
      if (name) { m.name = name; send(room, { t: 'members', members: publicMembers(room) }); }
      break;
    }
    default: throw fail(400, 'Unknown action');
  }
  return {};
}

/* ---------- http ---------- */
function events(req, res, u) {
  const room = rooms.get(String(u.searchParams.get('r') || '').toUpperCase());
  const m = room && room.members.get(u.searchParams.get('id'));
  if (!m) return json(res, 404, { error: 'Room not found' });
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive', 'x-accel-buffering': 'no',
  });
  res.write('retry: 1500\n\n');
  if (m.res) m.res.end(); // same person reconnecting
  m.res = res;
  room.touched = Date.now();
  res.write(`data: ${JSON.stringify({ t: 'full', state: fullState(room), now: Date.now() })}\n\n`);
  send(room, { t: 'members', members: publicMembers(room) }, m.id);
  req.on('close', () => {
    if (m.res !== res) return;
    m.res = null; m.live = false;
    room.touched = Date.now();
    send(room, { t: 'members', members: publicMembers(room) });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://local');
    if (req.method === 'GET' && u.pathname === '/') {
      const html = await fs.promises.readFile(INDEX);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(html);
    }
    if (req.method === 'GET' && u.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
    if (req.method === 'GET' && u.pathname === '/events') return events(req, res, u);
    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      const b = await readBody(req);
      const id = typeof b.id === 'string' && /^[\w-]{8,64}$/.test(b.id) ? b.id : null;
      if (!id) throw fail(400, 'Bad request');
      if (u.pathname === '/api/join') {
        const name = cleanText(b.name, MAX.name) || 'Someone';
        let room;
        if (b.create) room = createRoom();
        else {
          room = rooms.get(cleanText(b.room, 8).toUpperCase());
          if (!room) throw fail(404, "That room doesn't exist (anymore)");
        }
        joinRoom(room, id, name);
        return json(res, 200, { room: room.code, lan: lanUrl() });
      }
      if (u.pathname === '/api/act') {
        const room = rooms.get(cleanText(b.room, 8).toUpperCase());
        const m = room && room.members.get(id);
        if (!m) throw fail(404, 'Room not found');
        return json(res, 200, await act(room, m, b));
      }
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!e.status) console.error(e);
    json(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  }
});

setInterval(() => { // keep connections alive through proxies/tunnels
  for (const room of rooms.values()) for (const m of room.members.values()) if (m.res) m.res.write(': hb\n\n');
}, 20000).unref();

setInterval(() => {
  const t = Date.now();
  for (const [code, room] of rooms) {
    const anyone = [...room.members.values()].some((m) => m.res);
    if (!anyone && t - room.touched > ROOM_TTL) rooms.delete(code);
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`\n  duoscroll is running\n\n  On this computer:  http://localhost:${PORT}`);
  const lan = lanUrl();
  if (lan) console.log(`  Same Wi-Fi:        ${lan}`);
  console.log('\n  Keep this window open while you scroll. Ctrl+C to stop.\n');
});
