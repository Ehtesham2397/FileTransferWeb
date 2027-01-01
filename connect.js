'use strict';
/* How two browsers find each other:
   1. The sender listens to an inbox whose name comes from the secret in the link.
   2. The receiver's first message there opens an encrypted RelayConn between them.
   3. Over it they swap WebRTC details and try to connect directly.
   4. If that fails, Global keeps using the RelayConn for the file. Local never does,
      so in Local mode file data stays on the network. */
const ICE = {
  local: [],   // direct addresses on the same network only
  global: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }],
};
const wait = ms => new Promise(r => setTimeout(r, ms));

/* A WebRTC data channel with the same interface as RelayConn. */
class DirectConn {
  constructor(pc, dc) {
    this.pc = pc; this.dataChannel = dc; this.handlers = {}; this.closed = false;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => this.emit('open');
    // The other side may speak before anyone listens here, so keep early messages.
    this.early = [];
    dc.onmessage = e => { if (this.early) this.early.push(e.data); else this.emit('data', e.data); };
    dc.onclose = () => this.close();
    pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) this.close(); };
    this.leave = () => this.close();
    addEventListener('pagehide', this.leave);
  }
  get open() { return !this.closed && this.dataChannel.readyState === 'open'; }
  on(name, fn) {
    (this.handlers[name] ??= []).push(fn);
    if (name === 'data' && this.early) queueMicrotask(() => {
      const early = this.early || [];
      this.early = null;
      early.forEach(d => this.emit('data', d));
    });
  }
  emit(name, value) { (this.handlers[name] || []).forEach(fn => fn(value)); }
  send(data) { if (this.open) this.dataChannel.send(data); }
  close() {
    if (this.closed) return;
    this.closed = true;
    removeEventListener('pagehide', this.leave);
    this.pc.close();
    this.emit('close');
  }
}

// Sends one complete description instead of many small updates.
async function gathered(pc) {
  if (pc.iceGatheringState !== 'complete')
    await Promise.race([wait(2000), new Promise(r => { pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') r(); }); })]);
  return { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
}

/* ---------- Sender ---------- */
class Lobby {
  constructor(secret, day, mode, on) {
    Object.assign(this, { secret, mode, on, channels: new Set(), relays: new Map(), closed: false });
    roomName('lobby:' + secret).then(room => {
      this.url = `${RELAY_URL}/r/${day}/${room}/a`;
      this.listen();
      // Firebase sends a keep-alive every 30 seconds. Silence means a dead connection.
      this.watch = setInterval(() => { if (Date.now() - this.heard > 90000) this.listen(); }, 20000);
    });
    this.online = () => this.url && this.listen();
    addEventListener('online', this.online);
    // A paused page wakes up with a dead connection, so check as soon as it is back.
    this.visible = () => { if (!document.hidden && Date.now() - this.heard > 35000) this.online(); };
    document.addEventListener('visibilitychange', this.visible);
    document.addEventListener('resume', this.online);
  }
  listen() {
    if (this.closed) return;
    this.events?.close();
    this.heard = Date.now();
    const es = this.events = new EventSource(this.url + '.json');
    es.addEventListener('keep-alive', () => { this.heard = Date.now(); });
    es.addEventListener('put', e => {
      this.heard = Date.now();
      this.on.ready();
      const { path, data } = JSON.parse(e.data);
      if (data == null) return;
      if (path === '/') for (const k in data) this.route(k, data[k]);
      else this.route(path.slice(1), data);
    });
    es.onerror = () => {
      this.on.trouble();
      if (es.readyState === EventSource.CLOSED) setTimeout(() => { if (this.events === es) this.listen(); }, 3000);
    };
  }
  // Passes an inbox entry to the channel of the receiver that wrote it.
  route(name, value) {
    const [, id, day, k] = name.match(/^([0-9a-f]{32})_([0-3])_(s\d+|h|z)$/) || [];
    if (!id) return;
    if (!this.relays.has(id) && k === 's0') this.relays.set(id, this.join(id, +day));
    const ch = this.relays.get(id);
    if (ch && !ch.closed) ch.take(k, value);
    else if (ch) relayRequest('DELETE', `${this.url}/${name}`).catch(() => {});   // arrived after it closed
  }
  join(id, day) {
    const ch = new RelayConn(this.secret, id, day, this.url, true);
    this.channels.add(ch);
    let direct = null;
    const giveUp = setTimeout(() => { direct?.close(); ch.close(); }, 60000);
    const done = () => { this.channels.delete(ch); direct?.close(); };
    ch.on('close', done);
    ch.on('data', async raw => {
      if (typeof raw !== 'string') return;
      const m = JSON.parse(raw);
      if (m.use === 'direct' && direct) {
        clearTimeout(giveUp);
        ch.handlers = {};
        this.channels.delete(ch);
        this.channels.add(direct);
        direct.on('close', () => this.channels.delete(direct));
        this.on.conn(direct, false);
        if (direct.open) direct.emit('open');
        ch.close();
      } else if (m.use === 'relay' && this.mode === 'global') {
        clearTimeout(giveUp);
        ch.handlers = {};
        ch.on('close', () => this.channels.delete(ch));
        direct?.close();
        this.on.conn(ch, true);
        ch.emit('open');
      } else if ('offer' in m && !direct) {
        let answer = null;
        try {
          const pc = new RTCPeerConnection({ iceServers: ICE[this.mode] });
          // The receiver opens the channel; both sides agree on number 0 in advance.
          direct = new DirectConn(pc, pc.createDataChannel('file', { negotiated: true, id: 0 }));
          await pc.setRemoteDescription(m.offer);
          await pc.setLocalDescription();
          answer = await gathered(pc);
        } catch { /* no direct connection possible */ }
        ch.send(JSON.stringify({ answer }));
      }
    });
    return ch;
  }
  close() {
    this.closed = true;
    clearInterval(this.watch);
    removeEventListener('online', this.online);
    document.removeEventListener('visibilitychange', this.visible);
    document.removeEventListener('resume', this.online);
    this.events?.close();
    this.channels.forEach(c => c.close());
  }
}

/* ---------- Receiver ---------- */
// Resolves to { conn, relayed }. Rejects with 'offline', 'service' or 'blocked'.
async function dial(secret, lobbyDay, mode, onRelay) {
  const id = hex(crypto.getRandomValues(new Uint8Array(16)));
  const day = today();
  const inbox = `${RELAY_URL}/r/${lobbyDay}/${await roomName('lobby:' + secret)}/a`;
  const ch = new RelayConn(secret, id, day, inbox, false);
  let direct = null;
  const fail = why => {
    ch.handlers = {}; ch.close(); direct?.close();
    throw new Error(why);
  };
  const reply = new Promise(r => {
    ch.on('data', raw => { const m = JSON.parse(raw); if ('answer' in m) r(m); });
    ch.on('close', () => r(null));
  });
  let offer = null;
  try {
    const pc = new RTCPeerConnection({ iceServers: ICE[mode] });
    direct = new DirectConn(pc, pc.createDataChannel('file', { negotiated: true, id: 0 }));
    await pc.setLocalDescription();
    offer = await gathered(pc);
  } catch { /* relay only */ }
  const opened = new Promise(r => {
    if (!direct) return r(false);
    direct.on('open', () => r(true));
    direct.on('close', () => r(false));
  });
  ch.send(JSON.stringify({ offer }));
  const m = await Promise.race([reply, wait(20000).then(() => 'late')]);
  if (m === 'late') fail('offline');
  if (!m) fail('service');
  if (m.answer && direct && !direct.closed) {
    await direct.pc.setRemoteDescription(m.answer).catch(() => {});
    if (await Promise.race([opened, wait(8000).then(() => false)])) {
      ch.handlers = {};
      ch.send(JSON.stringify({ use: 'direct' }));
      setTimeout(() => ch.close(), 15000);   // normally the sender closes it first
      return { conn: direct, relayed: false };
    }
  }
  if (mode === 'local') fail('blocked');
  direct?.close();
  onRelay();
  ch.handlers = {};
  ch.send(JSON.stringify({ use: 'relay' }));
  return { conn: ch, relayed: true };
}
