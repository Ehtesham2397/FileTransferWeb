'use strict';
const CHUNK = 64 * 1024;
const WINDOW = 16 * 1024 * 1024;     // most data in flight before the receiver confirms
const ACK_EVERY = 1024 * 1024;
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
let lobby = null, files = [], conns = new Set(), busy = 0, wake = null;
const mode = () => document.querySelector('[name=mode]:checked').value;
const fileList = () => JSON.stringify({ t: 'list', files: files.map(f => ({ name: f.name, size: f.size })) });

function addFiles(list) {
  const added = [...list];
  if (!added.length) return;
  files.push(...added);
  for (const f of added) row($('sendFiles'), f.name, size(f.size));
  if (lobby) conns.forEach(c => c.open && c.send(fileList()));
  else startSharing();
}

function startSharing() {
  const m = mode();
  const day = today();
  const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 22);
  document.body.classList.add('sharing');
  $('modes').disabled = true;
  $('dropTitle').textContent = 'Add more files';
  show($('share'), true);
  const mine = lobby = new Lobby(secret, day, m, {
    conn: serve,
    ready() {
      if (lobby !== mine) return;
      if (!conns.size) status('sendStatus', 'Waiting for someone to open the link.');
      if ($('link').value) return;
      const url = location.origin + location.pathname + '#' + m + '-' + day + secret;
      $('link').value = url;
      $('shareTitle').textContent = m === 'local' ? 'Your link for this network' : 'Your link for anywhere';
      $('copy').disabled = false;
      show($('native'), !!navigator.share);
      const q = qrcode(0, 'M'); q.addData(url); q.make();
      $('qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    },
    trouble() {
      if (lobby !== mine || conns.size) return;
      status('sendStatus', 'The connection service can’t be reached. Check your internet. Retrying…', true);
    },
  });
  keepAwake();
}

async function keepAwake() {
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
}
document.addEventListener('visibilitychange', () => { if (lobby && !document.hidden) keepAwake(); });

function serve(conn, relayed) {
  let ui, acked = 0, wakeUp = null, queue = Promise.resolve(), finished = 0;
  const poke = () => { wakeUp?.(); wakeUp = null; };
  const pause = () => new Promise(r => { wakeUp = r; });

  async function sendFile(i) {
    const f = files[i];
    if (!f || !conn.open) return;
    const dc = conn.dataChannel, chunk = conn.chunk || CHUNK;
    dc.bufferedAmountLowThreshold = 512 * 1024;
    dc.onbufferedamountlow = poke;
    acked = 0;
    busy++;
    try {
      for (let pos = 0; pos < f.size;) {
        const block = await f.slice(pos, pos + 1024 * 1024).arrayBuffer();
        for (let o = 0; o < block.byteLength; o += chunk) {
          while (conn.open && (dc.bufferedAmount > (conn.buffer || 2 * 1024 * 1024) || pos + o - acked > (conn.window || WINDOW))) await pause();
          if (!conn.open) return;
          dc.send(block.slice(o, o + chunk));
        }
        pos += block.byteLength;
      }
      while (conn.open && acked < f.size) await pause();
      if (conn.open) { finished++; ui.progress(null); ui.meta(`Received ${f.name} (${finished} sent)`); }
    } catch {
      if (conn.open) conn.send(JSON.stringify({ t: 'fail', i }));
      ui.progress(null);
      ui.meta(`Could not read ${f.name}. It may have been moved or changed.`);
    } finally { busy--; }
  }

  conn.on('open', () => {
    conns.add(conn);
    status('sendStatus', '');
    ui = row($('peers'), 'Someone opened your link', relayed ? 'Connected through the relay' : 'Connected');
    conn.send(fileList());
  });
  conn.on('data', d => {
    if (typeof d !== 'string') return;
    let m; try { m = JSON.parse(d); } catch { return; }
    if (m.t === 'get') queue = queue.then(() => sendFile(m.i));
    if (m.t === 'ack') {
      acked = m.n;
      const f = files[m.i];
      if (f && acked < f.size) { ui.progress(acked / f.size); ui.meta(`Sending ${f.name}: ${size(acked)} of ${size(f.size)}`); }
      poke();
    }
  });
  const gone = () => {
    poke();
    if (!conns.delete(conn)) return;
    ui.progress(null);
    ui.meta(finished ? `Left after ${finished} ${finished === 1 ? 'download' : 'downloads'}` : 'Left');
    if (!conns.size) status('sendStatus', 'Waiting for someone to open the link.');
  };
  conn.on('close', gone);
}

$('picker').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
document.querySelectorAll('[name=mode]').forEach(r => { r.onchange = () => { document.body.dataset.mode = mode(); }; });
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
  const old = lobby; lobby = null; old?.close();
  wake?.release().catch(() => {}); wake = null;
  files = []; conns.clear();
  for (const id of ['sendFiles', 'peers', 'qr']) $(id).replaceChildren();
  $('link').value = ''; $('copy').disabled = true;
  $('shareTitle').textContent = 'Creating your link…';
  status('sendStatus', '');
  show($('share'), false);
  document.body.classList.remove('sharing');
  $('modes').disabled = false;
  $('dropTitle').textContent = 'Drop files here';
};
addEventListener('beforeunload', e => { if (lobby || job) e.preventDefault(); });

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

  try {
    ({ conn, relayed } = await dial(secret, day, m, () => {
      $('recvTitle').textContent = 'Connecting through the relay…';
    }));
  } catch (e) { return stop(e.message); }
  conn.on('data', onData);
  conn.on('close', () => stop('closed'));
  if (conn.closed) stop('closed');

  function onData(d) {
    if (typeof d !== 'string') return onChunk(d);
    const msg = JSON.parse(d);
    if (msg.t === 'list') {
      msg.files.slice(rows.length).forEach(addRow);
      $('recvTitle').textContent = rows.length === 1 ? 'A file for you' : `${rows.length} files for you`;
      status('recvStatus', 'Only open files from people you trust.' + (relayed ? ' A direct connection didn’t work, so these come through a slower relay.' : ''));
      show($('all'), rows.length > 1);
    }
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
    waiting.push({ i, sink, got: 0, acked: 0, start: 0, chain: Promise.resolve() });
    next();
  }
  function next() {
    if (job || over || !waiting.length) return;
    job = waiting.shift();
    job.start = performance.now();
    conn.send(JSON.stringify({ t: 'get', i: job.i }));
    if (!rows[job.i].size) finish(job);
  }
  function onChunk(buf) {
    const j = job;
    if (!j) return;
    const r = rows[j.i];
    j.got += buf.byteLength;
    const got = j.got;
    // Confirm only after the data is written, so a slow disk slows the sender down.
    j.chain = j.chain.then(async () => {
      if (job !== j) return;
      await j.sink.write(buf);
      if (got - j.acked < ACK_EVERY && got < r.size) return;
      if (got === r.size) await finish(j);
      else {
        const speed = got / ((performance.now() - j.start) / 1000);
        r.ui.progress(got / r.size);
        r.ui.meta(`${size(got)} of ${size(r.size)}, ${size(speed)}/s`);
      }
      j.acked = got;
      if (conn.open) conn.send(JSON.stringify({ t: 'ack', i: j.i, n: got }));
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
