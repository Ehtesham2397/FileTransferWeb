'use strict';
const CHUNK = 16 * 1024;             // direct connections; relay.js sets its own sizes
const ACK_DIRECT = 64 * 1024, ACK_RELAY = 1024 * 1024;
const MIN_WINDOW = 512 * 1024, MAX_WINDOW = 4 * 1024 * 1024;
const GIVE_UP = 5 * 60 * 1000;       // how long a broken download keeps trying to reconnect
const TO_DISK = 200 * 1024 * 1024;   // above this, write straight to disk where supported

const $ = id => document.getElementById(id);
const show = (el, on) => { el.hidden = !on; };
const size = n => {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < 4) { n /= 1000; i++; }
  return (i && n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
};
const status = (id, text, bad) => { $(id).textContent = text; $(id).classList.toggle('bad', !!bad); };
function row(list, name, meta) {
  const li = document.createElement('li'), n = document.createElement('span'), m = document.createElement('span');
  n.className = 'name'; n.textContent = name;
  m.className = 'meta'; m.textContent = meta;
  li.append(n, m); list.append(li);
  let bar;
  return {
    li,
    meta: t => { m.textContent = t; },
    progress: f => {
      if (f == null) { bar?.remove(); bar = null; return; }
      if (!bar) { bar = document.createElement('progress'); bar.max = 1; bar.setAttribute('aria-label', name); li.append(bar); }
      bar.value = f;
    },
  };
}

/* ---------- Sending ---------- */
// While sharing, Local and Global each have their own lobby and link, both active.
let shares = null, files = [], conns = new Set(), busy = 0, wake = null;
const mode = () => document.querySelector('[name=mode]:checked').value;
const fileList = () => JSON.stringify({ t: 'list', files: files.map(f => ({ name: f.name, size: f.size })) });

function addFiles(list) {
  const added = [...list];
  if (!added.length) return;
  files.push(...added);
  for (const f of added) row($('sendFiles'), f.name, size(f.size));
  if (shares) conns.forEach(c => c.open && c.send(fileList()));
  else startSharing();
}

function startSharing() {
  document.body.classList.add('sharing');
  $('dropTitle').textContent = 'Add more files';
  $('modesTitle').textContent = 'Both links work at the same time. Pick one to show:';
  show($('share'), true);
  show($('native'), !!navigator.share);
  const mine = shares = {};
  for (const m of ['local', 'global']) {
    const day = today();
    const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 22);
    const share = mine[m] = { url: '', trouble: false };
    share.lobby = new Lobby(secret, day, m, {
      conn: (c, relayed) => serve(c, m, relayed),
      ready() {
        share.url ||= location.origin + location.pathname + '#' + m + '-' + day + secret;
        share.trouble = false;
        if (shares === mine) showLink();
      },
      trouble() { share.trouble = true; if (shares === mine) showLink(); },
    });
  }
  showLink();
  keepAwake();
}

// Shows the link for the chosen mode. Changing the choice doesn't stop the other link.
function showLink() {
  const m = mode(), { url, trouble } = shares[m];
  if ($('link').value !== url) {
    $('link').value = url;
    $('qr').replaceChildren();
    if (url) {
      const q = qrcode(0, 'M'); q.addData(url); q.make();
      $('qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    }
  }
  $('shareTitle').textContent = !url ? 'Creating your link…' : m === 'local' ? 'Your link for this network' : 'Your link for anywhere';
  $('copy').disabled = $('native').disabled = !url;
  if (trouble && !conns.size) status('sendStatus', 'The connection service can’t be reached. Check your internet. Retrying…', true);
  else status('sendStatus', url && !conns.size ? 'Waiting for someone to open a link.' : '');
}

async function keepAwake() {
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
}
document.addEventListener('visibilitychange', () => { if (shares && !document.hidden) keepAwake(); });

/* How much unconfirmed data to allow. Browsers send in bursts that overflow
   buffers, lose packets and then slow to a crawl, so keep only about twice what
   the connection can carry in one round trip. */
function pacer(fixed) {
  let size = fixed || MIN_WINDOW, best = Infinity, marks = [], history = [];
  return {
    get size() { return size; },
    sent(n) { if (!fixed && (!marks.length || n - marks.at(-1).n >= ACK_DIRECT)) marks.push({ n, t: performance.now() }); },
    confirmed(n) {
      if (fixed) return;
      const now = performance.now();
      while (marks.length && marks[0].n <= n) best = Math.min(best, now - marks.shift().t);
      history.push({ n, t: now });
      while (history.length > 2 && now - history[0].t > 500) history.shift();
      const span = now - history[0].t;
      if (span < 50 || best === Infinity) return;
      const perMs = (n - history[0].n) / span;
      size = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, 2 * perMs * best));
    },
  };
}

// Receivers by the id they introduce themselves with, so a reconnect reuses its row.
const people = new Map();

function serve(conn, m, relayed) {
  let me = null, acked = 0, pace = null, shown = 0, wakeUp = null, queue = Promise.resolve(), sending = false;
  const poke = () => { wakeUp?.(); wakeUp = null; };
  const pause = () => new Promise(r => { wakeUp = r; });

  async function sendFile(i, from) {
    const f = files[i];
    if (!f || !conn.open) return;
    const dc = conn.dataChannel, chunk = conn.chunk || CHUNK;
    dc.bufferedAmountLowThreshold = 512 * 1024;
    dc.onbufferedamountlow = poke;
    acked = from;
    pace = pacer(conn.window);
    sending = true;
    busy++;
    try {
      for (let pos = from; pos < f.size;) {
        const block = new Uint8Array(await f.slice(pos, pos + 1024 * 1024).arrayBuffer());
        for (let o = 0; o < block.length; o += chunk) {
          const piece = block.subarray(o, o + chunk), end = pos + o + piece.length;
          while (conn.open && (dc.bufferedAmount > (conn.buffer || 2 * 1024 * 1024) || end - acked > pace.size)) await pause();
          if (!conn.open) return;
          dc.send(piece);
          pace.sent(end);
        }
        pos += block.length;
      }
      while (conn.open && acked < f.size) await pause();
      if (conn.open) { me.finished++; me.ui.progress(null); me.ui.meta(`Received ${f.name} (${me.finished} sent)`); }
    } catch {
      if (conn.open) conn.send(JSON.stringify({ t: 'fail', i }));
      me.ui.progress(null);
      me.ui.meta(`Could not read ${f.name}. It may have been moved or changed.`);
    } finally { busy--; if (conn.open) sending = false; }
  }

  conn.on('open', () => {
    conns.add(conn);
    showLink();
    conn.send(fileList());
  });
  conn.on('data', d => {
    if (typeof d !== 'string' || !conns.has(conn)) return;
    let msg; try { msg = JSON.parse(d); } catch { return; }
    if (msg.t === 'hi' && !me) {
      me = people.get(msg.who);
      if (!me) people.set(msg.who, me = { finished: 0, ui: row($('peers'), `Someone opened your ${m === 'local' ? 'Local' : 'Global'} link`, '') });
      const old = me.conn;
      me.conn = conn;
      if (old && old !== conn) old.close();
      me.ui.meta(relayed ? 'Connected through the relay' : 'Connected');
    }
    if (!me) return;
    if (msg.t === 'get') queue = queue.then(() => sendFile(msg.i, msg.from || 0));
    if (msg.t === 'ack') {
      acked = msg.n;
      pace?.confirmed(acked);
      const f = files[msg.i];
      if (f && acked < f.size && performance.now() - shown > 200) {
        shown = performance.now();
        me.ui.progress(acked / f.size);
        me.ui.meta(`Sending ${f.name}: ${size(acked)} of ${size(f.size)}`);
      }
      poke();
    }
  });
  conn.on('close', () => {
    poke();
    if (!conns.delete(conn)) return;
    if (shares) showLink();
    if (!me || me.conn !== conn) return;
    me.ui.meta(sending ? 'Connection lost. It continues by itself when they reconnect.'
      : me.finished ? `Left after ${me.finished} ${me.finished === 1 ? 'download' : 'downloads'}` : 'Left');
  });
}

$('picker').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
document.querySelectorAll('[name=mode]').forEach(r => { r.onchange = () => { document.body.dataset.mode = mode(); if (shares) showLink(); }; });
document.body.dataset.mode = mode();
let depth = 0;
const receiving = () => !$('receive').hidden;
addEventListener('dragenter', e => { e.preventDefault(); if (!receiving()) { depth++; document.body.classList.add('over'); } });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('over'); } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => {
  e.preventDefault(); depth = 0; document.body.classList.remove('over');
  if (receiving()) return;
  // Folders appear as unreadable "files", so leave them out.
  const items = [...e.dataTransfer.items].filter(i => i.kind === 'file');
  const good = items.filter(i => !i.webkitGetAsEntry?.()?.isDirectory).map(i => i.getAsFile()).filter(Boolean);
  if (good.length < items.length) alert('Folders can’t be sent. Zip the folder first, then drop the zip.');
  addFiles(good);
});
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('link').value); }
  catch { $('link').select(); document.execCommand('copy'); }
  $('copy').textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy link'; }, 1800);
};
$('link').onfocus = e => e.target.select();
$('native').onclick = () => navigator.share({ title: 'Files for you', url: $('link').value }).catch(() => {});
$('reset').onclick = () => {
  if (busy && !confirm('A download is still running. Stop sharing anyway?')) return;
  const old = shares; shares = null;
  // Say goodbye first, so receivers know not to wait for a reconnect.
  conns.forEach(c => c.send(JSON.stringify({ t: 'bye' })));
  setTimeout(() => { for (const m in old) old[m].lobby.close(); }, 500);
  people.clear();
  wake?.release().catch(() => {}); wake = null;
  files = []; conns.clear();
  for (const id of ['sendFiles', 'peers', 'qr']) $(id).replaceChildren();
  $('link').value = ''; $('copy').disabled = true;
  $('shareTitle').textContent = 'Creating your link…';
  status('sendStatus', '');
  show($('share'), false);
  document.body.classList.remove('sharing');
  $('modesTitle').textContent = 'Where is the other person?';
  $('dropTitle').textContent = 'Drop files here';
};
addEventListener('beforeunload', e => { if (shares || job) e.preventDefault(); });

/* ---------- Receiving ---------- */
let job = null;   // the file being downloaded now

async function receive(m, day, secret) {
  document.body.dataset.mode = m;
  show($('send'), false); show($('receive'), true);
  let conn = null, relayed = false, rows = [], waiting = [], over = false;

  function stop(why) {
    if (over) return;
    over = true;
    if (job) { job.sink.abort(); rows[job.i].ui.progress(null); rows[job.i].ui.meta('Download interrupted'); job = null; }
    rows.forEach(r => { r.btn.disabled = true; });
    conn?.close();
    show($('all'), false); show($('retry'), true);
    const text = {
      offline: ['The sender isn’t online', 'Ask them to keep the DropLink page open, or to send a new link.'],
      service: ['Can’t connect', 'The connection service can’t be reached. Check your internet and try again.'],
      blocked: ['Can’t reach the sender', 'This link only works on the same Wi-Fi or network. Join it and turn off any VPN, or ask for a Global link.'],
    }[why] || ['The sender disconnected', 'They may have closed the page or lost their connection.'];
    $('recvTitle').textContent = text[0];
    status('recvStatus', text[1], true);
  }

  const who = hex(crypto.getRandomValues(new Uint8Array(8)));
  async function connect() {
    const r = await dial(secret, day, m, () => {
      if (!rows.length) $('recvTitle').textContent = 'Connecting through the relay…';
    });
    if (over) return r.conn.close();
    conn = r.conn; relayed = r.relayed;
    const c = conn;
    c.on('data', d => { if (c === conn) onData(d); });
    c.on('close', () => { if (c === conn) reconnect(); });
    c.send(JSON.stringify({ t: 'hi', who }));
    if (c.closed) reconnect();
  }
  // Phones pause pages in the background, so losing the connection is normal.
  // Keep what has arrived and carry on from there.
  async function reconnect() {
    if (over) return;
    conn = null;
    const until = Date.now() + GIVE_UP;
    if (job) { job.live = false; rows[job.i].ui.meta(`Paused at ${size(job.got)} of ${size(rows[job.i].size)}`); }
    status('recvStatus', 'Connection lost. Reconnecting… If the sender’s page is in the background, ask them to open it. If they closed it, ask for a new link.', true);
    while (!over && Date.now() < until) {
      try { return await connect(); } catch { await wait(1500); }
    }
    stop('closed');
  }
  async function resume() {
    const j = job;
    if (!j) return next();
    if (j.live) return;
    await j.chain;   // let everything that arrived be saved first
    if (job !== j || j.live || !conn?.open) return;
    begin(j);
  }
  function begin(j) {
    j.live = true;
    j.acked = j.from = j.got;
    j.start = performance.now();
    conn.send(JSON.stringify({ t: 'get', i: j.i, from: j.got }));
  }

  try { await connect(); } catch (e) { return stop(e.message); }

  function onData(d) {
    if (typeof d !== 'string') return onChunk(d);
    const msg = JSON.parse(d);
    if (msg.t === 'list') {
      msg.files.slice(rows.length).forEach(addRow);
      $('recvTitle').textContent = rows.length === 1 ? 'A file for you' : `${rows.length} files for you`;
      status('recvStatus', 'Only open files from people you trust.' + (relayed ? ' A direct connection didn’t work, so these come through a slower relay.' : ''));
      show($('all'), rows.length > 1);
      resume();
    }
    if (msg.t === 'bye') stop('closed');
    if (msg.t === 'fail' && job?.i === msg.i) fail('The sender could not read this file');
  }
  function addRow(f) {
    const i = rows.length, ui = row($('recvFiles'), f.name, size(f.size)), btn = document.createElement('button');
    btn.textContent = 'Download';
    btn.className = 'primary';
    btn.onclick = () => want(i);
    ui.li.append(btn);
    rows.push({ ...f, ui, btn });
  }
  async function want(i) {
    const r = rows[i];
    if (r.btn.disabled) return;
    r.btn.disabled = true;
    let sink;
    try { sink = await openSink(r); }
    catch { r.btn.disabled = false; return; }   // save dialog cancelled
    if (over) { sink.abort(); return; }
    r.ui.meta('Waiting…');
    waiting.push({ i, sink, got: 0, acked: 0, from: 0, start: 0, shown: 0, live: false, chain: Promise.resolve() });
    next();
  }
  function next() {
    if (job || over || !waiting.length || !conn?.open) return;
    job = waiting.shift();
    begin(job);
    keepAwake();
    if (!rows[job.i].size) finish(job);
  }
  function onChunk(buf) {
    const j = job;
    if (!j?.live) return;
    const r = rows[j.i];
    j.got += buf.byteLength;
    const got = j.got;
    // Confirm only after the data is written, so a slow disk slows the sender down.
    j.chain = j.chain.then(async () => {
      if (job !== j) return;
      await j.sink.write(buf);
      if (got - j.acked < (relayed ? ACK_RELAY : ACK_DIRECT) && got < r.size) return;
      if (got === r.size) await finish(j);
      else if (performance.now() - j.shown > 200) {
        j.shown = performance.now();
        const speed = (got - j.from) / ((j.shown - j.start) / 1000);
        r.ui.progress(got / r.size);
        r.ui.meta(`${size(got)} of ${size(r.size)}, ${size(speed)}/s`);
      }
      j.acked = got;
      if (conn?.open) conn.send(JSON.stringify({ t: 'ack', i: j.i, n: got }));
      if (job !== j) next();
    }).catch(() => { if (job === j) { stop('closed'); status('recvStatus', 'The file could not be saved. Check your free space and try again.', true); } });
  }
  async function finish(j) {
    const r = rows[j.i];
    await j.sink.close();
    job = null;
    r.ui.progress(null);
    r.ui.meta(`${size(r.size)}, downloaded`);
    r.btn.textContent = 'Download again'; r.btn.className = ''; r.btn.disabled = false;
    if (!r.size) next();
  }
  function fail(text) {
    const r = rows[job.i];
    job.sink.abort(); job = null;
    r.ui.progress(null); r.ui.meta(text); r.btn.disabled = false;
    next();
  }
  $('all').onclick = () => rows.forEach((r, i) => want(i));
}

async function openSink(f) {
  if (f.size > TO_DISK && window.showSaveFilePicker) {
    let h;
    try { h = await showSaveFilePicker({ suggestedName: f.name }); }
    catch (e) { if (e.name === 'AbortError') throw e; }
    if (h) {
      const w = await h.createWritable();
      return { write: b => w.write(b), close: () => w.close(), abort: () => { w.abort().catch(() => {}); } };
    }
  }
  let parts = [], blobs = [], held = 0;
  return {
    write(b) {
      parts.push(b); held += b.byteLength;
      // Turning chunks into blobs lets the browser move them out of memory.
      if (held > 32 * 1024 * 1024) { blobs.push(new Blob(parts)); parts = []; held = 0; }
    },
    close() {
      const url = URL.createObjectURL(new Blob([...blobs, ...parts], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = f.name; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      parts = blobs = [];
    },
    abort() { parts = []; blobs = []; },
  };
}

$('retry').onclick = () => location.reload();
addEventListener('hashchange', () => location.reload());
$('home').onclick = e => { if (location.hash) { e.preventDefault(); location.href = location.pathname; } };
const match = location.hash.match(/^#(local|global)-([0-3])([\w-]{22})$/);
if (match) receive(match[1], match[2], match[3]);
else if (location.hash.length > 1) {
  show($('send'), false); show($('receive'), true);
  $('recvTitle').textContent = 'This link isn’t complete';
  status('recvStatus', 'Ask the sender to copy the whole link and send it again.', true);
}
