'use strict';
/* An encrypted message channel between two browsers, through a Firebase Realtime
   Database. connect.js uses it to introduce the browsers to each other, and in
   Global mode to carry the file when they can't connect directly.
   Each piece is deleted as soon as the other side has read it. The key is only in
   the share link, so the database never holds anything readable.

   Browsers allow only six connections to one server, so a sender must not open one
   per receiver. All receivers therefore write into one inbox per link:
     /r/<day 0-3>/<inbox>/a/<receiver id>_<receiver's day>_<key>
   and each receiver listens to its own room:
     /r/<receiver's day>/<room>/b/<key>
   Keys: s<number> = message, h = sign of life, z = that side has left. */
const RELAY_URL = 'https://waizmallapitesting-default-rtdb.asia-southeast1.firebasedatabase.app';

const today = () => Math.floor(Date.now() / 86400000) % 4;
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const roomName = async s => hex((await sha256(s)).slice(0, 16));

// A text/plain POST avoids an extra CORS round trip for every piece.
async function relayRequest(method, url, body, keepalive) {
  const res = await fetch(`${url}.json?x-http-method-override=${method}&print=silent`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, keepalive,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error('relay ' + res.status);
}

class RelayConn {
  // The sender's side gets its messages from Lobby, through take().
  constructor(secret, id, day, inbox, isSender) {
    this.open = false;
    this.closed = false;
    this.chunk = 256 * 1024;
    this.window = 8 * 1024 * 1024;
    this.buffer = 2.5 * 1024 * 1024;
    this.handlers = {};
    this.isSender = isSender;
    this.out = isSender ? 'b' : 'a';
    this.in = isSender ? 'a' : 'b';
    this.queue = [];
    this.active = 0;
    this.sent = 0;
    this.next = 0;
    this.pending = new Map();
    this.heard = Date.now();
    this.dataChannel = {
      bufferedAmount: 0, bufferedAmountLowThreshold: 0, onbufferedamountlow: null,
      send: data => this.send(data),
    };
    this.start(secret, id, day, inbox).catch(() => this.close());
  }

  on(name, fn) { (this.handlers[name] ??= []).push(fn); }
  emit(name, value) { (this.handlers[name] || []).forEach(fn => fn(value)); }

  async start(secret, id, day, inbox) {
    this.key = await crypto.subtle.importKey('raw', await sha256('key:' + secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const room = await roomName(`room:${secret}:${id}`);
    if (this.closed) return;
    this.room = `${RELAY_URL}/r/${day}/${room}`;
    const toSender = k => `${inbox}/${id}_${day}_${k}`, toReceiver = k => `${this.room}/b/${k}`;
    this.outUrl = this.isSender ? toReceiver : toSender;
    this.inUrl = this.isSender ? toSender : toReceiver;
    // Clear whatever crashed browsers left behind two days ago.
    relayRequest('DELETE', `${RELAY_URL}/r/${(today() + 2) % 4}`).catch(() => {});

    if (!this.isSender) {
      this.events = new EventSource(`${this.room}/b.json`);
      this.events.addEventListener('put', e => {
        const { path, data } = JSON.parse(e.data);
        if (data == null) return;
        if (path === '/') for (const k in data) this.take(k, data[k]);
        else this.take(path.slice(1), data);
      });
      this.events.addEventListener('cancel', () => this.close());
    }
    this.beat = setInterval(() => {
      // Background tabs run timers about once a minute, so allow for that.
      if (Date.now() - this.heard > 150000) return this.close();
      relayRequest('PUT', this.outUrl('h'), Date.now()).catch(() => {});
    }, 25000);
    this.leave = () => this.close();
    addEventListener('pagehide', this.leave);
    this.pump();
    if (this.pending.size) this.read();
  }

  /* ----- outgoing ----- */
  send(data) {
    if (this.closed) return;
    const text = typeof data === 'string';
    const bytes = text ? new TextEncoder().encode(data) : new Uint8Array(data);
    this.queue.push({ n: this.sent++, text, bytes });
    this.dataChannel.bufferedAmount += bytes.length;
    this.pump();
  }
  pump() {
    while (this.room && !this.closed && this.active < 10 && this.queue.length) {
      const m = this.queue.shift();
      this.active++;
      this.post(m).then(() => {
        this.active--;
        const dc = this.dataChannel, before = dc.bufferedAmount;
        dc.bufferedAmount -= m.bytes.length;
        if (before > dc.bufferedAmountLowThreshold && dc.bufferedAmount <= dc.bufferedAmountLowThreshold) dc.onbufferedamountlow?.();
        this.pump();
      }, () => this.close());
    }
  }
  async post(m) {
    const plain = new Uint8Array(m.bytes.length + 1);
    plain[0] = m.text ? 1 : 0;
    plain.set(m.bytes, 1);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(this.out + m.n) }, this.key, plain));
    const all = new Uint8Array(12 + sealed.length);
    all.set(iv); all.set(sealed, 12);
    let s = '';
    for (let i = 0; i < all.length; i += 32768) s += String.fromCharCode.apply(null, all.subarray(i, i + 32768));
    const body = btoa(s);
    for (let attempt = 0; ; attempt++) {
      if (this.closed) return;
      try { return await relayRequest('PUT', this.outUrl('s' + m.n), body); }
      catch (e) {
        if (attempt === 4) throw e;
        await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  }

  /* ----- incoming ----- */
  take(k, value) {
    this.heard = Date.now();
    this.heardAny = true;
    if (k === 'z') {
      // Everything sent before "z" may still be on its way through decryption.
      (this.work || Promise.resolve()).then(() => this.close(true));
      return;
    }
    const n = /^s\d+$/.test(k) ? +k.slice(1) : -1;
    if (n < this.next || typeof value !== 'string') return;
    this.pending.set(n, value);
    if (this.room) this.read();
  }
  read() {
    this.work = (this.work || Promise.resolve()).then(() => this.drain()).catch(() => this.close());
  }
  async drain() {
    while (!this.closed && this.pending.has(this.next)) {
      const n = this.next, raw = atob(this.pending.get(n)), all = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) all[i] = raw.charCodeAt(i);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: all.subarray(0, 12), additionalData: new TextEncoder().encode(this.in + n) },
        this.key, all.subarray(12));
      this.pending.delete(n);
      this.next++;
      relayRequest('DELETE', this.inUrl('s' + n)).catch(() => {});
      if (!this.open) { this.open = true; this.emit('open'); }
      const isText = new Uint8Array(plain, 0, 1)[0] === 1, body = plain.slice(1);
      this.emit('data', isText ? new TextDecoder().decode(body) : body);
    }
  }

  close(otherLeft) {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.events?.close();
    clearInterval(this.beat);
    removeEventListener('pagehide', this.leave);
    this.queue = [];
    if (this.room) {
      const drop = url => relayRequest('DELETE', url, undefined, true).catch(() => {});
      if (this.isSender) {
        // The receiver's leftovers are ours to clear; its room is cleared by whoever leaves last.
        for (const k of ['h', 'z', ...[...this.pending.keys()].map(n => 's' + n)]) drop(this.inUrl(k));
        if (otherLeft === true) drop(this.room);
        else relayRequest('PUT', `${this.room}/b`, { z: 1 }, true).catch(() => {});
      } else if (otherLeft === true) {
        drop(this.room);
        drop(this.outUrl('h'));
      } else if (this.heardAny) {
        relayRequest('PUT', this.outUrl('z'), 1, true).catch(() => {});
      } else {
        // Nobody ever answered, so nobody else will clean up.
        for (let n = 0; n < this.sent; n++) drop(this.outUrl('s' + n));
        drop(this.outUrl('h'));
      }
    }
    this.emit('close');
  }
}
