/* Twiggy Genie web client: plain JS, no build step. All server text is escaped before rendering. */
(() => {
  'use strict';

  const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
  const DIETS = [
    ['veg', 'Vegetarian'],
    ['jain', 'Jain'],
    ['eggetarian', 'Eggetarian'],
    ['nonveg', 'Non-vegetarian'],
  ];
  const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
  const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  const STEP_LABEL = { PLACED: 'Order placed', ACCEPTED: 'Restaurant accepted', PREPARING: 'Being prepared', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const state = { user: null, threadId: localStorage.getItem('genie_thread') || null, busy: false, speak: false, lastOrder: null, sse: null };

  // ------------------------------------------------------------ utils
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  /** Minimal, safe markdown: escape first, then **bold**, _italic_, line breaks. */
  function md(s) {
    return esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/(^|\s)_(.+?)_(?=\s|$|[.,!?])/g, '$1<i>$2</i>')
      .replace(/\n/g, '<br>');
  }
  const rupees = (n) => '₹' + Math.round(n).toLocaleString('en-IN');
  const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  async function api(path, opts = {}) {
    const res = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data?.error?.message || res.statusText), { status: res.status, code: data?.error?.code });
    return data;
  }

  // ------------------------------------------------------------ form widgets
  function fillSelects(root = document) {
    $$('.city-select', root).forEach((s) => {
      if (!s.options.length) CITIES.forEach((c) => s.add(new Option(c, c)));
    });
    $$('.diet-select', root).forEach((s) => {
      if (!s.options.length) DIETS.forEach(([v, l]) => s.add(new Option(l, v)));
    });
    $$('.allergen-chips', root).forEach((box) => {
      if (box.children.length) return;
      ALLERGENS.forEach((a) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.dataset.value = a;
        b.textContent = a.replace('_', ' ');
        b.setAttribute('aria-pressed', 'false');
        b.addEventListener('click', () => {
          b.classList.toggle('on');
          b.setAttribute('aria-pressed', String(b.classList.contains('on')));
        });
        box.appendChild(b);
      });
    });
  }
  const chipValues = (form) => $$('.allergen-chips .chip.on', form).map((c) => c.dataset.value);
  function setChips(form, values) {
    $$('.allergen-chips .chip', form).forEach((c) => {
      const on = values.includes(c.dataset.value);
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', String(on));
    });
  }
  function profileFrom(form) {
    const f = new FormData(form);
    const out = { city: f.get('city'), diet: f.get('diet'), allergens: chipValues(form) };
    const budget = Number(f.get('budget'));
    if (budget > 0) out.budget = budget;
    for (const k of ['name', 'email', 'password', 'address']) if (f.get(k)) out[k] = String(f.get(k));
    return out;
  }

  // ------------------------------------------------------------ auth
  function showAuth() {
    $('#app').classList.add('hidden');
    $('#auth').classList.remove('hidden');
  }
  $$('.tab').forEach((t) =>
    t.addEventListener('click', () => {
      $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
      $$('.pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== t.dataset.tab));
      $('#auth-error').textContent = '';
    }),
  );
  async function authSubmit(e, path, body) {
    e.preventDefault();
    $('#auth-error').textContent = '';
    const btn = e.submitter || $('button[type=submit]', e.target);
    btn.disabled = true;
    try {
      const { user } = await api(path, { method: 'POST', body });
      state.threadId = null;
      localStorage.removeItem('genie_thread');
      await enterApp(user);
    } catch (err) {
      $('#auth-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }
  $('#login-form').addEventListener('submit', (e) => authSubmit(e, '/auth/login', Object.fromEntries(new FormData(e.target))));
  $('#signup-form').addEventListener('submit', (e) => authSubmit(e, '/auth/signup', profileFrom(e.target)));
  $('#demo-form').addEventListener('submit', (e) => authSubmit(e, '/auth/demo', profileFrom(e.target)));
  $('#btn-logout').addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    state.sse?.close();
    localStorage.removeItem('genie_thread');
    location.reload();
  });

  // ------------------------------------------------------------ app shell
  async function enterApp(user) {
    state.user = user;
    $('#auth').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderBadges();
    $('#messages').innerHTML = '';
    connectOrderStream();
    await Promise.all([refreshCart(), refreshGroup(), loadWelcome(), loadLatestOrder()]);
    if (state.threadId) await restoreThread();
    $('#input').focus();
  }

  function renderBadges() {
    const u = state.user;
    const diet = DIETS.find(([v]) => v === u.diet)?.[1] || u.diet;
    $('#profile-badges').innerHTML = [
      `<span class="pill">📍 ${esc(u.city)}</span>`,
      `<span class="pill ${u.diet === 'nonveg' ? '' : 'veg'}">${esc(diet)}</span>`,
      ...u.allergens.map((a) => `<span class="pill allergen">no ${esc(a.replace('_', ' '))}</span>`),
      u.default_budget ? `<span class="pill">budget ${rupees(u.default_budget)}</span>` : '',
    ].join('');
  }

  async function loadWelcome() {
    try {
      const w = await api('/genie/welcome');
      $('#agent-badge').textContent = w.agent === 'llm' ? `LLM · ${w.model}` : 'Rules planner (no LLM key)';
      if (!state.threadId) addGenieText(w.greeting);
      renderSuggestions(w.suggestions);
    } catch (e) {
      console.warn(e);
    }
  }

  async function restoreThread() {
    try {
      const t = await api('/genie/threads/' + encodeURIComponent(state.threadId));
      for (const h of t.history.slice(-12)) h.role === 'user' ? addUser(h.content) : addGenieText(h.content);
    } catch {
      state.threadId = null;
    }
  }

  function renderSuggestions(list) {
    const box = $('#suggestions');
    box.innerHTML = '';
    (list || []).forEach((s) => {
      const b = document.createElement('button');
      b.className = 'chip';
      b.type = 'button';
      b.textContent = s;
      b.addEventListener('click', () => send(s));
      box.appendChild(b);
    });
  }

  $('#btn-new-chat').addEventListener('click', async () => {
    state.threadId = null;
    localStorage.removeItem('genie_thread');
    $('#messages').innerHTML = '';
    try {
      // Rules said in the old chat end with it; redraw the cart panel right away.
      renderCart((await api('/genie/new-chat', { method: 'POST' })).cart);
    } catch {
      refreshCart();
    }
    loadWelcome();
  });

  // ------------------------------------------------------------ chat rendering
  const scroll = () => {
    const m = $('#messages');
    m.scrollTop = m.scrollHeight;
  };
  function addUser(text) {
    const d = document.createElement('div');
    d.className = 'msg user';
    d.textContent = text;
    $('#messages').appendChild(d);
    scroll();
  }
  function addSystem(html) {
    const d = document.createElement('div');
    d.className = 'msg system';
    d.innerHTML = html;
    $('#messages').appendChild(d);
    scroll();
  }
  function addGenieText(text) {
    const m = newGenieMessage();
    m.text = text;
    m.bubble.innerHTML = md(text);
    scroll();
    return m;
  }
  function newGenieMessage() {
    const wrap = document.createElement('div');
    wrap.className = 'msg genie';
    const trace = document.createElement('div');
    trace.className = 'trace';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const extras = document.createElement('div');
    const meta = document.createElement('div');
    meta.className = 'meta-line';
    wrap.append(trace, bubble, extras, meta);
    $('#messages').appendChild(wrap);
    return { wrap, trace, bubble, extras, meta, text: '', tools: {} };
  }

  function traceCall(m, e) {
    const d = document.createElement('details');
    d.innerHTML = `<summary><span>🔧</span><span class="name">${esc(e.name)}</span><span class="sum muted">running…</span></summary><pre>${esc(JSON.stringify(e.args, null, 1))}</pre>`;
    m.trace.appendChild(d);
    m.tools[e.id] = d;
    scroll();
  }
  function traceResult(m, e) {
    const d = m.tools[e.id];
    if (!d) return;
    const sum = $('.sum', d);
    sum.className = 'sum ' + (e.ok ? 'ok' : 'bad');
    sum.textContent = `${e.ok ? '✓ ' : ''}${e.summary} · ${e.ms} ms`;
  }
  function traceGuard(m, e) {
    const g = document.createElement('div');
    g.className = 'guard';
    g.textContent = `🛡 ${e.message}`;
    m.trace.appendChild(g);
  }

  function previewCard(p) {
    const c = document.createElement('div');
    c.className = 'card preview';
    const lines = p.members
      ? p.members
          .map((m) => `<div class="line"><span><b>${esc(m.name)}</b>${m.is_you ? ' (you)' : ''}: ${m.items.map((i) => `${esc(i.quantity)}× ${esc(i.name)}`).join(', ')}</span><span>${rupees(m.subtotal)}</span></div>`)
          .join('')
      : p.items.map((i) => `<div class="line"><span>${esc(i.quantity)}× ${esc(i.name)}</span><span>${rupees(i.line_total)}</span></div>`).join('');
    c.innerHTML =
      `<h3>🧾 ${p.members ? '👥 Group order · ' : ''}${esc(p.restaurant?.name || 'Your order')}</h3>` +
      lines +
      `<div class="line total"><span>Total · ~${esc(p.eta_minutes)} min</span><span>${rupees(p.total)}</span></div>` +
      `<div class="line small muted"><span>Deliver to</span><span>${esc(p.delivery_address || state.user.address)}</span></div>` +
      (p.high_value ? `<div class="warn">⚠️ Above ${rupees(p.high_value_threshold)}: you'll be asked to confirm twice.</div>` : '') +
      (p.warnings || []).filter((w) => !/must confirm again/.test(w)).map((w) => `<div class="warn">⚠️ ${esc(w)}</div>`).join('') +
      `<div class="actions"><button class="primary" type="button" data-say="yes">Yes, place ${p.members ? 'it for everyone' : 'order'}</button><button class="ghost" type="button" data-say="no">Not yet</button></div>`;
    $$('button[data-say]', c).forEach((b) =>
      b.addEventListener('click', () => {
        $$('button', c).forEach((x) => (x.disabled = true));
        send(b.dataset.say);
      }),
    );
    return c;
  }
  function orderCard(o) {
    const c = document.createElement('div');
    c.className = 'card order';
    c.innerHTML = `<h3>✅ ${esc(o.order_id)} · ${esc(o.restaurant.name)}</h3><div class="line"><span>${o.items.map((i) => `${esc(i.quantity)}× ${esc(i.name)}`).join(', ')}</span><span>${rupees(o.total)}</span></div><div class="line small muted"><span>Status</span><span>${esc(STEP_LABEL[o.status] || o.status)}</span></div>`;
    return c;
  }

  // ------------------------------------------------------------ sending
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#input').value.trim();
    if (v) send(v);
  });

  async function send(text) {
    if (state.busy) return;
    state.busy = true;
    $('#btn-send').disabled = true;
    $('#input').value = '';
    renderSuggestions([]);
    addUser(text);
    const m = newGenieMessage();
    try {
      const res = await fetch('/api/genie/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        credentials: 'same-origin',
        body: JSON.stringify({ message: text, thread_id: state.threadId || undefined }),
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({}));
        if (res.status === 401) return showAuth();
        throw new Error(err?.error?.message || res.statusText);
      }
      await readSse(res.body, (type, data) => onEvent(m, type, data));
    } catch (err) {
      m.bubble.innerHTML = md(`Sorry, something went wrong: ${err.message}`);
    } finally {
      state.busy = false;
      $('#btn-send').disabled = false;
      $('#input').focus();
      if (state.speak && m.text) speak(m.text);
    }
  }

  async function readSse(body, onMsg) {
    const reader = body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let type = 'message';
        let data = '';
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) {
          try {
            onMsg(type, JSON.parse(data));
          } catch (e) {
            console.warn('bad event', e);
          }
        }
      }
    }
  }

  function onEvent(m, type, e) {
    switch (type) {
      case 'meta':
        state.threadId = e.thread_id;
        localStorage.setItem('genie_thread', e.thread_id);
        break;
      case 'text':
        m.text += e.delta;
        m.bubble.innerHTML = md(m.text);
        scroll();
        break;
      case 'replace':
        // A code check replaced the reply (e.g. it got dish safety wrong).
        m.text = e.text;
        m.bubble.innerHTML = md(m.text);
        scroll();
        break;
      case 'tool_call':
        traceCall(m, e);
        break;
      case 'tool_result':
        traceResult(m, e);
        break;
      case 'guardrail':
        traceGuard(m, e);
        break;
      case 'cart':
        renderCart(e.cart);
        break;
      case 'group':
        renderGroup(e.group);
        break;
      case 'preview':
        m.extras.appendChild(previewCard(e.preview));
        scroll();
        break;
      case 'order':
        m.extras.appendChild(orderCard(e.order));
        renderTracker(e.order);
        refreshCart();
        refreshGroup();
        break;
      case 'done':
        m.meta.textContent = `${e.agent} · ${e.tool_calls} tool call${e.tool_calls === 1 ? '' : 's'} · ${(e.latency_ms / 1000).toFixed(1)} s${e.usage?.llm_calls ? ` · ${e.usage.input_tokens + e.usage.output_tokens} tokens` : ''}`;
        break;
      case 'error':
        console.error(e.message);
        break;
    }
  }

  // ------------------------------------------------------------ cart panel
  async function refreshCart() {
    try {
      renderCart(await api('/cart'));
    } catch (e) {
      if (e.status === 401) showAuth();
    }
  }
  function renderCart(cart) {
    const box = $('#cart');
    const chat = cart?.constraints?.added_in_chat;
    const chatRules = chat && (chat.allergens.length || chat.diet)
      ? `<div class="muted small">Added in this chat for this order: ${esc([chat.diet ? `${chat.diet} only` : '', ...chat.allergens.map((a) => `no ${a.replace(/_/g, ' ')}`)].filter(Boolean).join(', '))}</div>`
      : '';
    if (!cart || !cart.items?.length) {
      box.innerHTML = '<p class="muted">Your cart is empty. Ask Genie for something tasty.</p>' + chatRules;
      return;
    }
    box.innerHTML =
      `<div class="muted small">${esc(cart.restaurant?.name)}${cart.eta_minutes ? ` · ~${esc(cart.eta_minutes)} min` : ''}</div>` +
      cart.items
        .map(
          (i) => `<div class="cart-item">
            <div><span class="veg-dot ${esc(i.veg_type)}" title="${esc(i.veg_type)}"></span>${esc(i.name)}<div class="sub">spice ${esc(i.spice_level)}/5${i.allergens.length ? ` · contains ${esc(i.allergens.join(', ').replace(/_/g, ' '))}` : ''}</div></div>
            <div><div class="qty"><button type="button" data-dish="${esc(i.dish_id)}" data-q="${i.quantity - 1}" aria-label="Decrease">−</button><b>${esc(i.quantity)}</b><button type="button" data-dish="${esc(i.dish_id)}" data-q="${i.quantity + 1}" aria-label="Increase">+</button></div><div class="sub" style="text-align:right">${rupees(i.line_total)}</div></div>
          </div>`,
        )
        .join('') +
      `<div class="cart-total"><span>Total</span><span>${rupees(cart.total)}</span></div>` +
      (cart.constraints?.max_total ? `<div class="muted small">Order budget: ${rupees(cart.constraints.max_total)}</div>` : '') +
      chatRules +
      (cart.warnings?.length ? `<ul class="warnings">${cart.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '') +
      `<p class="muted small">Ask Genie to “place order” to get a preview.</p>`;
    $$('button[data-dish]', box).forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          renderCart(await api('/cart/items/' + encodeURIComponent(b.dataset.dish), { method: 'PATCH', body: { quantity: Number(b.dataset.q) } }));
        } catch (err) {
          addSystem(esc(err.message));
        }
      }),
    );
  }
  $('#btn-clear-cart').addEventListener('click', async () => renderCart(await api('/cart', { method: 'DELETE' })));

  // ------------------------------------------------------------ group order panel
  // Actions go through Genie as chat messages, so they show up in the conversation and trace.
  async function refreshGroup() {
    try {
      const { group } = await api('/groups/current');
      renderGroup(group);
    } catch (e) {
      if (e.status === 401) showAuth();
    }
  }
  function renderGroup(g) {
    const box = $('#group');
    clearInterval(state.groupTimer);
    state.group = g && g.status === 'open' ? g : null;
    $('#group-status').textContent = state.group ? (g.you_are_host ? 'you are the host' : `host: ${g.host.name}`) : '';
    if (!state.group) {
      box.innerHTML =
        `<p class="muted small">Order together: everyone adds their own food, each checked against their own diet and allergens. One delivery, a split bill.</p>` +
        `<div class="actions"><button type="button" class="ghost" id="btn-group-start">Start a group order</button></div>` +
        `<form id="group-join" class="join-row"><input id="group-code" placeholder="GRP-XXXXXX" maxlength="12" aria-label="Invite code" autocomplete="off" /><button class="ghost" type="submit">Join</button></form>`;
      $('#btn-group-start').addEventListener('click', () => send('start a group order'));
      $('#group-join').addEventListener('submit', (e) => {
        e.preventDefault();
        const code = $('#group-code').value.trim();
        if (code) send(`join ${code}`);
      });
      return;
    }
    box.innerHTML =
      `<div class="group-code"><b>${esc(g.invite_code)}</b><button type="button" class="link" id="btn-group-copy">Copy code</button></div>` +
      `<div class="muted small">${g.restaurant ? esc(g.restaurant.name) : 'Restaurant: set by the first dish'}${g.eta_minutes ? ` · ~${esc(g.eta_minutes)} min` : ''} · to ${esc(g.delivery_address)}</div>` +
      g.members
        .map(
          (m) =>
            `<div class="member"><div class="member-head"><span>${esc(m.name)}${m.is_host ? ' <span class="tag">host</span>' : ''}${m.is_you ? ' <span class="tag you">you</span>' : ''}</span><span>${rupees(m.subtotal)}</span></div>` +
            (m.items.length
              ? m.items
                  .map(
                    (i) =>
                      `<div class="cart-item"><div><span class="veg-dot ${esc(i.veg_type)}"></span>${esc(i.name)}</div>` +
                      (m.is_you
                        ? `<div class="qty"><button type="button" data-gdish="${esc(i.dish_id)}" data-q="${i.quantity - 1}" aria-label="Decrease">−</button><b>${esc(i.quantity)}</b><button type="button" data-gdish="${esc(i.dish_id)}" data-q="${i.quantity + 1}" aria-label="Increase">+</button></div>`
                        : `<div class="sub">${esc(i.quantity)}×</div>`) +
                      `</div>`,
                  )
                  .join('')
              : `<div class="muted small">nothing yet</div>`) +
            `</div>`,
        )
        .join('') +
      `<div class="cart-total"><span>Group total</span><span>${rupees(g.total)}</span></div>` +
      (g.max_total ? `<div class="muted small">Group budget: ${rupees(g.max_total)}</div>` : '') +
      (g.warnings.length ? `<ul class="warnings">${g.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '') +
      `<div class="actions">` +
      (g.you_are_host
        ? `<button type="button" class="primary" data-gsay="place the group order">Review &amp; place</button><button type="button" class="ghost" data-gsay="cancel the group order">Cancel group</button>`
        : `<button type="button" class="ghost" data-gsay="leave the group">Leave group</button>`) +
      `</div>`;
    $('#btn-group-copy').addEventListener('click', () => navigator.clipboard?.writeText(g.invite_code));
    $$('button[data-gsay]', box).forEach((b) => b.addEventListener('click', () => send(b.dataset.gsay)));
    $$('button[data-gdish]', box).forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          renderGroup(await api(`/groups/${encodeURIComponent(g.group_id)}/items/${encodeURIComponent(b.dataset.gdish)}`, { method: 'PATCH', body: { quantity: Number(b.dataset.q) } }));
        } catch (err) {
          addSystem(esc(err.message));
        }
      }),
    );
    // Other people add food from their own devices: refresh while the group is open.
    state.groupTimer = setInterval(async () => {
      if (document.hidden || state.busy) return;
      try {
        const { group } = await api('/groups/current');
        if (!group || group.version !== state.group?.version) renderGroup(group);
      } catch {
        /* ignore */
      }
    }, 4000);
  }

  // ------------------------------------------------------------ order tracking (SSE push)
  async function loadLatestOrder() {
    try {
      const { orders } = await api('/orders?limit=1');
      if (orders[0]) renderTracker(orders[0]);
    } catch {
      /* ignore */
    }
  }
  function renderTracker(o) {
    state.lastOrder = o;
    const box = $('#tracker');
    if (o.status === 'CANCELLED') {
      box.innerHTML = `<div class="card"><h3>${esc(o.order_id)} · ${esc(o.restaurant.name)}</h3><div class="warn">Cancelled${o.cancel_reason ? `: ${esc(o.cancel_reason)}` : ''}</div></div>`;
      return;
    }
    const reached = new Map(o.timeline.map((t) => [t.status, t.at]));
    const curIdx = STEPS.indexOf(o.status);
    box.innerHTML =
      `<div class="small"><b>${esc(o.order_id)}</b> · ${esc(o.restaurant.name)} · ${rupees(o.total)}</div>` +
      `<ol class="steps">${STEPS.map((s, i) => `<li class="${i < curIdx ? 'done' : i === curIdx ? (s === 'DELIVERED' ? 'done' : 'current') : ''}">${STEP_LABEL[s]}${reached.has(s) ? `<time>${time(reached.get(s))}</time>` : ''}</li>`).join('')}</ol>` +
      (o.status !== 'DELIVERED' ? `<div class="muted small">~${esc(o.eta_minutes_remaining)} min to go (simulated clock)</div>` : '') +
      (o.can_cancel ? `<button type="button" class="link" id="btn-cancel-order">Cancel order</button>` : '');
    $('#btn-cancel-order')?.addEventListener('click', () => send(`cancel my order ${o.order_id}`));
  }
  function connectOrderStream() {
    state.sse?.close();
    const es = new EventSource('/api/orders/stream');
    state.sse = es;
    es.onopen = () => $('#sse-dot').classList.add('live');
    es.onerror = () => $('#sse-dot').classList.remove('live');
    es.addEventListener('order', (ev) => {
      const e = JSON.parse(ev.data);
      renderTracker(e.order);
      if (e.status !== 'PLACED') {
        const icon = { ACCEPTED: '👍', PREPARING: '👩‍🍳', OUT_FOR_DELIVERY: '🛵', DELIVERED: '🎉', CANCELLED: '✖️' }[e.status] || '•';
        addSystem(`${icon} <b>${esc(e.order_id)}</b>: ${esc(STEP_LABEL[e.status] || e.status)}${e.status === 'OUT_FOR_DELIVERY' ? ` · ~${esc(e.order.eta_minutes_remaining)} min away` : ''}`);
        if (state.speak && ['OUT_FOR_DELIVERY', 'DELIVERED'].includes(e.status)) speak(`Your order is ${STEP_LABEL[e.status].toLowerCase()}`);
      }
    });
  }

  // ------------------------------------------------------------ profile & MCP
  const dlg = $('#profile-dialog');
  $('#btn-profile').addEventListener('click', () => {
    const f = $('#profile-form');
    const u = state.user;
    f.name.value = u.name;
    f.city.value = u.city;
    f.address.value = u.address;
    f.diet.value = u.diet;
    f.budget.value = u.default_budget ?? '';
    setChips(f, u.allergens);
    $('#mcp-url').textContent = location.origin + '/mcp';
    $('#profile-msg').textContent = '';
    dlg.showModal();
  });
  let pickedLocation = null;
  $('#btn-locate').addEventListener('click', () => {
    if (!navigator.geolocation) return ($('#profile-msg').textContent = 'Location is not available in this browser.');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        pickedLocation = { lat: p.coords.latitude, lng: p.coords.longitude };
        $('#profile-msg').textContent = `Location set (${pickedLocation.lat.toFixed(4)}, ${pickedLocation.lng.toFixed(4)}). Save to apply.`;
      },
      () => ($('#profile-msg').textContent = 'Could not get your location.'),
    );
  });
  $('#btn-save-profile').addEventListener('click', async () => {
    const f = $('#profile-form');
    const body = profileFrom(f);
    if (!f.budget.value) body.budget = null;
    if (pickedLocation) Object.assign(body, pickedLocation);
    try {
      const { user } = await api('/me', { method: 'PATCH', body });
      state.user = user;
      renderBadges();
      refreshCart();
      $('#profile-msg').textContent = 'Saved. Genie will use your new profile right away.';
    } catch (err) {
      $('#profile-msg').textContent = err.message;
    }
  });
  $('#btn-mcp-token').addEventListener('click', async () => {
    const { token } = await api('/me/mcp-tokens', { method: 'POST', body: { label: 'From profile page' } });
    const url = location.origin + '/mcp';
    const pre = $('#mcp-config');
    pre.classList.remove('hidden');
    pre.textContent =
      `Token (shown once): ${token}\n\n` +
      `Claude Desktop (claude_desktop_config.json):\n${JSON.stringify({ mcpServers: { twiggy: { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'], env: { AUTH_HEADER: `Bearer ${token}` } } } }, null, 2)}\n\n` +
      `Cursor (.cursor/mcp.json):\n${JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}\n\n` +
      `MCP Inspector: npx @modelcontextprotocol/inspector → Transport "Streamable HTTP", URL ${url}, header Authorization: Bearer <token>`;
  });

  // ------------------------------------------------------------ voice (bonus)
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  $('#btn-mic').addEventListener('click', () => {
    if (!SR) return addSystem('Voice input needs Chrome or Edge.');
    if (rec) return rec.stop();
    rec = new SR();
    rec.lang = 'en-IN'; // understands Indian English and most Hinglish
    rec.interimResults = true;
    rec.onresult = (ev) => {
      const t = [...ev.results].map((r) => r[0].transcript).join(' ');
      $('#input').value = t;
      if (ev.results[ev.results.length - 1].isFinal) {
        rec.stop();
        send(t);
      }
    };
    rec.onend = () => {
      rec = null;
      $('#btn-mic').classList.remove('listening');
    };
    $('#btn-mic').classList.add('listening');
    rec.start();
  });
  $('#btn-speak').addEventListener('click', (e) => {
    state.speak = !state.speak;
    e.currentTarget.setAttribute('aria-pressed', String(state.speak));
    e.currentTarget.textContent = state.speak ? '🔊' : '🔈';
    if (!state.speak) speechSynthesis?.cancel();
  });
  function speak(text) {
    if (!window.speechSynthesis) return;
    const clean = text.replace(/\*\*|_|🧾|✅|⚠️|✓/g, '').replace(/\n+/g, '. ').slice(0, 400);
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = 'en-IN';
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  // ------------------------------------------------------------ boot
  fillSelects();
  api('/me')
    .then(({ user }) => enterApp(user))
    .catch(() => showAuth());
})();
