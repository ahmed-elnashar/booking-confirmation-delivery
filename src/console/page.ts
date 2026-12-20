/**
 * The live ops console, one static page. It holds no data and no secret: everything comes from
 * `/metrics` and `/ops/*` after the person on call types the token. Rules kept here on purpose:
 * the token lives in a JS variable only, and server data reaches the page only through textContent,
 * never as HTML, because a reservationId is free text from the caller.
 */
export const consolePage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Delivery ops console</title>
    <link rel="icon" href="data:," />
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; font-family: system-ui, sans-serif; background: #f3f4f6; color: #111827; line-height: 1.4; }
      header, main { max-width: 1400px; margin: 0 auto; padding: 12px 16px; }
      h1 { margin: 0 0 4px; font-size: 1.4rem; }
      h2 { margin: 0 0 8px; font-size: 1.05rem; }
      section { background: #fff; border: 1px solid #d1d5db; border-radius: 8px; padding: 12px; margin-bottom: 12px; min-width: 0; }
      .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; margin-bottom: 8px; }
      label { display: flex; flex-direction: column; font-size: 0.85rem; color: #374151; gap: 2px; }
      input { font: inherit; padding: 6px 8px; border: 1px solid #9ca3af; border-radius: 6px; }
      button { font: inherit; padding: 6px 12px; border: 1px solid #1d4ed8; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer; }
      button.secondary { background: #fff; color: #1d4ed8; }
      .grid { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 5fr) minmax(0, 4fr); gap: 12px; }
      table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
      th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid #e5e7eb; overflow-wrap: anywhere; }
      tbody tr { cursor: pointer; }
      tbody tr:hover, tr.selected { background: #eff6ff; }
      .scroll { max-height: 290px; overflow-y: auto; }
      #detail { max-height: 250px; }
      .muted { color: #6b7280; font-size: 0.85rem; }
      .error { color: #b91c1c; }
      .stuck { color: #b91c1c; font-weight: 600; }
      #log { font-family: ui-monospace, monospace; font-size: 0.72rem; height: 290px; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
      svg text { font-family: system-ui, sans-serif; font-size: 13px; }
      svg rect { fill: #fff; stroke: #6b7280; stroke-width: 1.5; }
      svg line { stroke: #9ca3af; stroke-width: 3; }
      svg line.active { stroke: #16a34a; stroke-width: 6; }
      dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0 0 8px; font-size: 0.85rem; }
      dt { color: #6b7280; }
      dd { margin: 0; overflow-wrap: anywhere; }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body>
    <header>
      <h1>Delivery ops console</h1>
      <div class="row">
        <label>Ops token <input id="token" type="password" autocomplete="off" /></label>
        <button id="connect">Connect</button>
        <span id="status" class="muted">Not connected.</span>
      </div>
    </header>
    <main id="app" hidden>
      <section>
        <h2>Flow <span id="stream" class="muted"></span></h2>
        <svg id="flow" viewBox="0 0 1200 135" width="100%" role="img" aria-label="Delivery flow">
          <line id="e0" x1="140" y1="50" x2="210" y2="50" />
          <line id="e1" x1="350" y1="50" x2="420" y2="50" />
          <line id="e2" x1="560" y1="50" x2="630" y2="50" />
          <line id="e3" x1="770" y1="50" x2="840" y2="50" />
          <line id="e4" x1="980" y1="50" x2="1050" y2="50" />
          <rect x="10" y="20" width="130" height="60" rx="8" /><text x="75" y="55" text-anchor="middle">API</text>
          <rect x="210" y="20" width="140" height="60" rx="8" /><text x="280" y="55" text-anchor="middle">Store (outbox)</text>
          <rect x="420" y="20" width="140" height="60" rx="8" /><text x="490" y="55" text-anchor="middle">Dispatcher</text>
          <rect x="630" y="20" width="140" height="60" rx="8" /><text x="700" y="55" text-anchor="middle">Guest device</text>
          <rect x="840" y="20" width="140" height="60" rx="8" /><text x="910" y="55" text-anchor="middle">Ack</text>
          <rect x="1050" y="20" width="140" height="60" rx="8" /><text x="1120" y="55" text-anchor="middle">DELIVERED</text>
          <text id="m-pending" x="280" y="105" text-anchor="middle">PENDING -</text>
          <text id="m-inflight" x="490" y="105" text-anchor="middle">IN_FLIGHT -</text>
          <text id="m-stuck" x="490" y="125" text-anchor="middle">stuck -</text>
          <text id="m-delivered" x="1190" y="105" text-anchor="end">-</text>
          <text id="m-time" x="1190" y="125" text-anchor="end">p50 - / p95 -</text>
        </svg>
      </section>
      <section>
        <div class="row">
          <label>Reservation id <input id="res" value="R-1001" /></label>
          <label>Guest <input id="guest" value="ana@example.com" /></label>
          <button id="create">Create booking</button>
          <button id="offline" class="secondary">Device offline</button>
          <button id="online" class="secondary">Device online</button>
          <span id="action" class="muted"></span>
        </div>
      </section>
      <div class="grid">
        <section>
          <h2>Deliveries</h2>
          <div class="scroll">
            <table>
              <thead><tr><th>Reservation</th><th>Guest</th><th>State</th><th>Attempts</th><th>Stuck</th></tr></thead>
              <tbody id="rows"></tbody>
            </table>
          </div>
        </section>
        <section>
          <h2>Detail</h2>
          <div class="row">
            <button id="resend" hidden>Resend</button>
            <span id="resend-result" class="muted"></span>
          </div>
          <div id="detail" class="muted scroll">Click a delivery.</div>
        </section>
        <section>
          <h2>Live log</h2>
          <pre id="log"></pre>
        </section>
      </div>
    </main>
    <script>
      'use strict';
      // Kept in memory only, so it is gone when the tab closes.
      let token = '';
      let selected = null;
      let last = null;
      const $ = (id) => document.getElementById(id);

      function opsFetch(path, options = {}) {
        return fetch(path, { ...options, headers: { ...(options.headers || {}), 'x-ops-token': token } });
      }

      function el(tag, text, className) {
        const node = document.createElement(tag);
        if (text !== undefined && text !== null) node.textContent = String(text);
        if (className) node.setAttribute('class', className);
        return node;
      }

      // Seconds once the number gets long, so the label stays inside the diagram.
      const ms = (value) => (value >= 10000 ? (value / 1000).toFixed(1) + ' s' : value + ' ms');

      function highlight(edge) {
        for (let i = 0; i < 5; i++) $('e' + i).classList.toggle('active', i === edge);
      }

      // One poller and one stream, however often Connect is pressed.
      let pollTimer = null;
      let streamAbort = null;
      $('connect').addEventListener('click', async () => {
        const candidate = $('token').value;
        $('token').value = '';
        try {
          const response = await fetch('/ops/deliveries?all=true&limit=1', { headers: { 'x-ops-token': candidate } });
          if (!response.ok) throw new Error(response.status === 503 ? 'ops routes are off' : 'wrong token');
        } catch (err) {
          // The token in use is only replaced by one that works, so a mistyped token on a second
          // try does not break a session that is running.
          $('status').textContent = 'Could not connect: ' + err.message + (token ? '. The earlier connection is kept.' : '');
          $('status').classList.add('error');
          return;
        }
        token = candidate;
        $('status').textContent = 'Connected.';
        $('status').classList.remove('error');
        $('app').hidden = false;
        if (pollTimer !== null) clearInterval(pollTimer);
        if (streamAbort) streamAbort.abort();
        pollTimer = setInterval(poll, 1000);
        poll();
        stream();
      });

      async function poll() {
        try {
          const m = await (await fetch('/metrics')).json();
          $('m-pending').textContent = 'PENDING ' + m.pending;
          $('m-inflight').textContent = 'IN_FLIGHT ' + m.inFlight;
          $('m-stuck').textContent = 'stuck ' + m.stuck;
          $('m-delivered').textContent = 'DELIVERED ' + m.delivered;
          const t = m.timeToDeliveredMs;
          $('m-time').textContent = t ? 'p50 ' + ms(t.p50) + ' / p95 ' + ms(t.p95) : 'p50 - / p95 -';
          // Without the live log, guess the active edge from which count went up.
          if (last && !streaming) {
            if (m.delivered > last.delivered) highlight(4);
            else if (m.inFlight > last.inFlight) highlight(2);
            else if (m.pending > last.pending) highlight(0);
          }
          last = m;
          const list = await (await opsFetch('/ops/deliveries?all=true')).json();
          renderRows(list.deliveries || []);
          if (selected) await showDetail(selected);
        } catch {
          // The next tick tries again.
        }
      }

      // The table is refreshed every second. A row is made once and then updated in place: if the
      // rows were rebuilt on each refresh, a click that started on the old row would be lost.
      const rowById = new Map();
      let rowOrder = '';
      function renderRows(deliveries) {
        const ids = deliveries.map((d) => d.messageId);
        for (const d of deliveries) {
          let tr = rowById.get(d.messageId);
          if (!tr) {
            tr = el('tr');
            for (let i = 0; i < 5; i++) tr.append(el('td'));
            tr.addEventListener('click', () => select(d.messageId));
            rowById.set(d.messageId, tr);
          }
          const values = [d.reservationId, d.guest, d.state, d.attempts, d.stuck ? 'yes' : ''];
          values.forEach((value, i) => {
            if (tr.children[i].textContent !== String(value)) tr.children[i].textContent = String(value);
          });
          tr.children[4].setAttribute('class', d.stuck ? 'stuck' : '');
          tr.setAttribute('class', d.messageId === selected ? 'selected' : '');
        }
        for (const id of [...rowById.keys()]) if (!ids.includes(id)) rowById.delete(id);
        const order = ids.join(' ');
        if (order !== rowOrder) {
          rowOrder = order;
          $('rows').replaceChildren(...ids.map((id) => rowById.get(id)));
        }
      }

      function select(messageId) {
        selected = messageId;
        lastDetail = '';
        for (const [id, tr] of rowById) tr.setAttribute('class', id === messageId ? 'selected' : '');
        $('resend-result').textContent = '';
        showDetail(messageId);
      }

      // The Resend button is one fixed element for the same reason as the rows above.
      $('resend').addEventListener('click', async () => {
        if (!selected) return;
        const r = await opsFetch('/ops/deliveries/' + encodeURIComponent(selected) + '/resend', { method: 'POST' });
        const body = await r.json();
        $('resend-result').textContent =
          r.status + ' ' + (body.resent === undefined ? body.error : body.resent ? 'sent again now' : 'a send is already open');
      });

      const SHOWN_ATTEMPTS = 8;
      let lastDetail = '';
      async function showDetail(messageId) {
        const response = await opsFetch('/ops/deliveries/' + encodeURIComponent(messageId));
        if (!response.ok) return;
        const text = await response.text();
        // Same answer as last time: leave the panel alone.
        if (selected !== messageId || text === lastDetail) return;
        lastDetail = text;
        const d = JSON.parse(text);
        const dl = el('dl');
        const add = (k, v) => dl.append(el('dt', k), el('dd', v === null || v === undefined ? '-' : v));
        add('Reservation', d.reservationId);
        add('Guest', d.guest);
        add('State', d.state + (d.stuck ? ' (stuck)' : ''));
        add('Attempts', d.attempts);
        add('Created', d.createdAt);
        add('Next attempt', d.nextAttemptAt);
        add('Lease until', d.leaseUntil);
        add('Acked', d.deliveredAt);
        add('Device', d.device ? d.device.mode + ', received ' + d.device.received + ', displayed ' + d.device.displayed : 'unreachable');
        const table = el('table');
        const head = el('tr');
        for (const h of ['#', 'Sent', 'Outcome', 'Status', 'Latency']) head.append(el('th', h));
        table.append(head);
        const shown = d.history.slice(-SHOWN_ATTEMPTS);
        for (const h of shown) {
          const tr = el('tr');
          tr.append(el('td', h.attempt), el('td', h.sentAt), el('td', h.outcome + (h.error ? ': ' + h.error : '')));
          tr.append(el('td', h.httpStatus === null ? '-' : h.httpStatus), el('td', h.latencyMs + ' ms'));
          table.append(tr);
        }
        const earlier = d.history.length - shown.length;
        const note = el('p', earlier > 0 ? 'Last ' + shown.length + ' attempts. ' + earlier + ' earlier ones are not shown.' : '', 'muted');
        $('detail').replaceChildren(dl, el('h2', 'Attempts'), table, note);
        $('resend').hidden = false;
        $('detail').classList.remove('muted');
      }

      async function post(path, body, withToken) {
        const options = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
        const r = await (withToken ? opsFetch(path, options) : fetch(path, options));
        return { status: r.status, body: await r.json() };
      }

      $('create').addEventListener('click', async () => {
        const r = await post('/bookings', { reservationId: $('res').value, guest: $('guest').value }, false);
        $('action').textContent = 'Create booking: ' + r.status + ' ' + (r.body.status || r.body.error);
      });
      for (const mode of ['offline', 'online']) {
        $(mode).addEventListener('click', async () => {
          const r = await post('/ops/devices/mode', { guest: $('guest').value, mode }, true);
          $('action').textContent = 'Device: ' + r.status + ' ' + (r.body.mode || r.body.error);
        });
      }

      // fetch and a reader, not EventSource: EventSource cannot send the token header, and a token
      // in the URL would end up in logs. If the stream fails the page keeps working on polling.
      let streaming = false;
      const lines = [];
      async function stream() {
        const abort = new AbortController();
        streamAbort = abort;
        // A new stream starts with the server's whole buffer again, so start the panel empty.
        lines.length = 0;
        try {
          const response = await opsFetch('/ops/events', { signal: abort.signal });
          if (!response.ok || !response.body) throw new Error('no stream');
          streaming = true;
          $('stream').textContent = '(live)';
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += value;
            let cut;
            while ((cut = buffer.indexOf('\\n\\n')) !== -1) {
              const chunk = buffer.slice(0, cut);
              buffer = buffer.slice(cut + 2);
              if (chunk.startsWith('data: ')) onEvent(JSON.parse(chunk.slice(6)));
            }
          }
        } catch {
          // Fall through to polling.
        }
        // Replaced by a newer stream: that one owns the label now.
        if (streamAbort !== abort) return;
        streaming = false;
        $('stream').textContent = '(polling)';
      }

      function edgeFor(e) {
        if (e.method === 'POST' && e.url === '/bookings') return 0;
        if (e.msg.startsWith('ack timeout')) return 1;
        if (e.msg.startsWith('send failed')) return 2;
        if (e.method === 'POST' && e.url === '/acks') return 3;
        if (e.msg === 'confirmation delivered') return 4;
        return -1;
      }

      function onEvent(e) {
        const edge = edgeFor(e);
        if (edge !== -1) highlight(edge);
        const parts = [e.time.slice(11, 23), e.level.toUpperCase(), e.msg];
        for (const k of ['method', 'url', 'statusCode', 'reservationId', 'attempts', 'outcome', 'httpStatus', 'delayMs']) {
          if (e[k] !== undefined) parts.push(k + '=' + e[k]);
        }
        lines.push(parts.join(' '));
        if (lines.length > 200) lines.shift();
        const log = $('log');
        log.textContent = lines.join('\\n');
        log.scrollTop = log.scrollHeight;
      }
    </script>
  </body>
</html>
`;
