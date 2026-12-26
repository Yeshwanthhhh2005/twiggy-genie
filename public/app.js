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

  const OFFLINE = "Can't reach Twiggy. Check your internet connection and try again.";
  const SERVER_DOWN = 'Twiggy had a problem on its side. Please try again in a moment.';
  const MIN_BUDGET = 50;

  /** JSON API call. Network failures and server errors become friendly messages (err.code NETWORK / SERVER). */
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch('/api' + path, {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw Object.assign(new Error(OFFLINE), { code: 'NETWORK' });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const server = res.status >= 500;
      throw Object.assign(new Error(server ? SERVER_DOWN : data?.error?.message || res.statusText), { status: res.status, code: server ? 'SERVER' : data?.error?.code, fields: data?.error?.fields, details: data?.error?.details });
    }
    return data;
  }
  const isConnectionError = (e) => e?.code === 'NETWORK' || e?.code === 'SERVER';
  const newRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);

  /** A short error with a Retry button inside a panel (cart, group, live order). */
  function panelError(box, message, retry) {
    box.innerHTML = `<div class="panel-error" role="alert"><span>${esc(message)}</span><button type="button" class="ghost">Retry</button></div>`;
    $('button', box).addEventListener('click', () => {
      box.innerHTML = '<p class="muted small loading"><span class="spinner" aria-hidden="true"></span> Loading…</p>';
      retry();
    });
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
    // Sent as typed (even if invalid): the server checks it too, so a bad budget is never silently dropped.
    const raw = String(f.get('budget') ?? '').trim();
    if (raw !== '') out.budget = Number(raw);
    for (const k of ['name', 'email', 'password', 'address']) if (f.get(k)) out[k] = String(f.get(k)).trim();
    return out;
  }

  /** Checks a profile form before it is sent. Returns { field: message }. */
  function validateProfile(form, { needAddress = false, current = null } = {}) {
    const errors = {};
    const rawBudget = form.budget ? String(form.budget.value).trim() : '';
    // type=number gives '' for text like "abc"; badInput catches it.
    if (form.budget?.validity?.badInput) errors.budget = 'Enter the budget as a number of rupees.';
    else if (rawBudget !== '') {
      const n = Number(rawBudget);
      if (!Number.isInteger(n)) errors.budget = 'Enter a whole number of rupees.';
      else if (n < MIN_BUDGET) errors.budget = `Budget must be at least ₹${MIN_BUDGET}.`;
      else if (n > 100000) errors.budget = 'Budget can be at most ₹1,00,000.';
    }
    const address = form.address ? form.address.value.trim() : null;
    if (address !== null) {
      if ((needAddress || current) && address.length < 5) errors.address = 'Enter your delivery address (flat, street, area). Orders are delivered here.';
      else if (current && form.city.value !== current.city && address === current.address) {
        errors.address = `You changed your city to ${form.city.value}. Update your delivery address for ${form.city.value} before saving.`;
      }
    }
    return errors;
  }

  /** Shows each message next to its field (and clears the others). */
  function showFieldErrors(form, errors) {
    $$('.field-error', form).forEach((el) => (el.textContent = errors[el.dataset.for] || ''));
    $$('input, select', form).forEach((el) => {
      const bad = !!errors[el.name];
      el.classList.toggle('invalid', bad);
      if (bad) el.setAttribute('aria-invalid', 'true');
      else el.removeAttribute('aria-invalid');
    });
    const first = $$('input, select', form).find((el) => errors[el.name]);
    first?.focus();
    return Object.keys(errors).length > 0;
  }
  /** Field errors from a server response: zod `fields`, or details.field. */
  const serverFieldErrors = (err) => err.fields || (err.details?.field ? { [err.details.field]: err.message } : null);

  // ------------------------------------------------------------ auth
  function showAuth() {
    $('#boot').classList.add('hidden');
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
  async function authSubmit(e, path, body, check) {
    e.preventDefault();
    $('#auth-error').textContent = '';
    if (check && showFieldErrors(e.target, check)) return;
    const btn = e.submitter || $('button[type=submit]', e.target);
    btn.disabled = true;
    try {
      const { user } = await api(path, { method: 'POST', body });
      state.threadId = null;
      localStorage.removeItem('genie_thread');
      await enterApp(user);
    } catch (err) {
      const fields = serverFieldErrors(err);
      if (fields && e.target.id !== 'login-form') showFieldErrors(e.target, fields);
      $('#auth-error').textContent = fields ? 'Please fix the highlighted fields.' : err.message;
    } finally {
      btn.disabled = false;
    }
  }
  $('#login-form').addEventListener('submit', (e) => authSubmit(e, '/auth/login', Object.fromEntries(new FormData(e.target))));
  $('#signup-form').addEventListener('submit', (e) => authSubmit(e, '/auth/signup', profileFrom(e.target), validateProfile(e.target, { needAddress: true })));
  $('#demo-form').addEventListener('submit', (e) => authSubmit(e, '/auth/demo', profileFrom(e.target), validateProfile(e.target)));
  // A field's error goes away as soon as it is edited.
  $$('form').forEach((f) =>
    f.addEventListener('input', (e) => {
      const name = e.target.name;
      if (!name) return;
      $$(`.field-error[data-for="${name}"]`, f).forEach((el) => (el.textContent = ''));
      e.target.classList.remove('invalid');
      e.target.removeAttribute('aria-invalid');
    }),
  );
  $('#btn-logout').addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    state.sse?.close();
    localStorage.removeItem('genie_thread');
    location.reload();
  });

  // ------------------------------------------------------------ app shell
  async function enterApp(user) {
    state.user = user;
    $('#boot').classList.add('hidden');
    $('#auth').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderBadges();
    $('#messages').innerHTML = '';
    // Loading states until each panel's data arrives (never an empty or "No active order" flash).
    for (const id of ['#cart', '#group', '#tracker']) $(id).innerHTML = '<p class="muted small loading"><span class="spinner" aria-hidden="true"></span> Loading…</p>';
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
    // The greeting bubble shows "…" while it loads.
    const m = state.threadId ? null : newGenieMessage();
    try {
      const w = await api('/genie/welcome');
      $('#agent-badge').textContent = w.agent === 'llm' ? `LLM · ${w.model}` : 'Rules planner (no LLM key)';
      if (m) {
        m.text = w.greeting;
        m.bubble.innerHTML = md(w.greeting);
      }
      renderSuggestions(w.suggestions);
    } catch (e) {
      if (e.status === 401) return showAuth();
      if (m) retryNotice(m, `I couldn't load your welcome message. ${e.message}`, () => {
        m.wrap.remove();
        loadWelcome();
      });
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
    $('#cart').innerHTML = '<p class="muted small loading"><span class="spinner" aria-hidden="true"></span> Loading…</p>';
    try {
      // Rules said in the old chat end with it; redraw the cart panel right away. If the cart still has
      // items, that order's rules stay (they protect it): say so instead of showing them unexplained.
      const { cart, reset } = await api('/genie/new-chat', { method: 'POST' });
      renderCart(cart);
      const kept = cart.constraints?.added_in_chat;
      if (!reset && cart.items?.length && kept && (kept.allergens.length || kept.diet)) {
        addSystem(`Your cart still has items, so the rules for that order stay: ${esc([kept.diet ? `${kept.diet} only` : '', ...kept.allergens.map((a) => `no ${a.replace(/_/g, ' ')}`)].filter(Boolean).join(', '))}. Clear the cart to start fresh.`);
      }
    } catch (e) {
      if (e.status === 401) return showAuth();
      panelError($('#cart'), `Couldn't start a fresh cart view. ${e.message}`, refreshCart);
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
    $('#input').value = '';
    renderSuggestions([]);
    addUser(text);
    // One id per message, reused by Retry: the server answers a repeated id from its stored reply, so a
    // retry never adds a dish or places an order a second time.
    await deliver(text, newRequestId(), newGenieMessage());
  }

  /** Posts one message and streams the reply into m. On a lost connection, shows a Retry button. */
  async function deliver(text, requestId, m) {
    if (state.busy) return;
    state.busy = true;
    $('#btn-send').disabled = true;
    let finished = false;
    // No reply text after 10 s (a slow start or a slow model): say so, so the chat doesn't look stuck.
    const slow = setTimeout(() => {
      if (finished) return;
      if (!m.text) m.bubble.innerHTML = '<span class="muted still-working">Still working…</span>';
      else m.meta.textContent = 'Still working…';
    }, 10_000);
    try {
      let res;
      try {
        res = await fetch('/api/genie/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          credentials: 'same-origin',
          body: JSON.stringify({ message: text, thread_id: state.threadId || undefined, request_id: requestId }),
        });
      } catch {
        throw Object.assign(new Error(OFFLINE), { code: 'NETWORK' });
      }
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({}));
        if (res.status === 401) return showAuth();
        if (res.status === 429) throw Object.assign(new Error('Too many messages in a short time. Wait a few seconds, then retry.'), { code: 'SERVER' });
        throw Object.assign(new Error(res.status >= 500 ? SERVER_DOWN : err?.error?.message || res.statusText), { code: res.status >= 500 ? 'SERVER' : err?.error?.code });
      }
      try {
        await readSse(res.body, (type, data) => {
          if (type === 'done') finished = true;
          onEvent(m, type, data);
        });
      } catch {
        throw Object.assign(new Error(OFFLINE), { code: 'NETWORK' });
      }
      // The stream closed before Genie finished: the connection dropped part-way.
      if (!finished) throw Object.assign(new Error('The connection dropped before Genie finished replying.'), { code: 'NETWORK' });
    } catch (err) {
      if (isConnectionError(err)) {
        retryNotice(m, `${err.message} Your message may not have reached Genie.`, () => {
          m.text = '';
          m.bubble.innerHTML = '';
          m.trace.innerHTML = '';
          m.extras.innerHTML = '';
          m.meta.textContent = '';
          deliver(text, requestId, m);
        });
      } else {
        m.bubble.innerHTML = md(`Sorry, I couldn't send that: ${err.message}`);
      }
    } finally {
      clearTimeout(slow);
      if (m.meta.textContent === 'Still working…') m.meta.textContent = '';
      state.busy = false;
      $('#btn-send').disabled = false;
      $('#input').focus();
      if (state.speak && finished && m.text) speak(m.text);
    }
  }

  /** A friendly error in a Genie bubble with a Retry button. */
  function retryNotice(m, message, retry) {
    m.bubble.innerHTML = `${m.text ? md(m.text) + '<br><br>' : ''}<span class="status-bad">⚠️ ${esc(message)}</span>`;
    const row = document.createElement('div');
    row.className = 'retry-row';
    row.innerHTML = `<button type="button" class="primary">Retry</button><span class="muted">Safe to retry: nothing will be added or ordered twice.</span>`;
    $('button', row).addEventListener('click', () => {
      row.remove();
      retry();
    });
    m.extras.appendChild(row);
    scroll();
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
      if (e.status === 401) return showAuth();
      panelError($('#cart'), `Couldn't load your cart. ${e.message}`, refreshCart);
    }
  }
  function cartError(message) {
    $('#cart-error').textContent = message ? `⚠️ ${message}` : '';
  }
  function renderCart(cart) {
    const box = $('#cart');
    cartError('');
    const chat = cart?.constraints?.added_in_chat;
    const chatRules = chat && (chat.allergens.length || chat.diet)
      ? `<div class="muted small">Added in chat for this order: ${esc([chat.diet ? `${chat.diet} only` : '', ...chat.allergens.map((a) => `no ${a.replace(/_/g, ' ')}`)].filter(Boolean).join(', '))}</div>`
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
        $$('button[data-dish]', box).forEach((x) => (x.disabled = true));
        try {
          renderCart(await api('/cart/items/' + encodeURIComponent(b.dataset.dish), { method: 'PATCH', body: { quantity: Number(b.dataset.q) } }));
        } catch (err) {
          if (err.status === 401) return showAuth();
          $$('button[data-dish]', box).forEach((x) => (x.disabled = false));
          cartError(`Couldn't change the cart: ${err.message}`);
        }
      }),
    );
  }
  $('#btn-clear-cart').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      renderCart(await api('/cart', { method: 'DELETE' }));
    } catch (err) {
      if (err.status === 401) return showAuth();
      cartError(`Couldn't clear the cart: ${err.message}`);
    } finally {
      b.disabled = false;
    }
  });

  // ------------------------------------------------------------ group order panel
  // Actions go through Genie as chat messages, so they show up in the conversation and trace.
  async function refreshGroup() {
    try {
      const { group } = await api('/groups/current');
      renderGroup(group);
    } catch (e) {
      if (e.status === 401) return showAuth();
      panelError($('#group'), `Couldn't load group orders. ${e.message}`, refreshGroup);
    }
  }
  /** Copies text; falls back to a hidden textarea where the Clipboard API isn't available (e.g. plain http). */
  async function copyText(text) {
    if (navigator.clipboard?.writeText && window.isSecureContext) return navigator.clipboard.writeText(text);
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('copy failed');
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
      `<div id="group-copy-status" class="small" role="status"></div>` +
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
    $('#btn-group-copy').addEventListener('click', async () => {
      const status = $('#group-copy-status');
      try {
        await copyText(g.invite_code);
        status.className = 'small status-ok';
        status.textContent = `Copied ${g.invite_code}. Share it with your friends.`;
      } catch {
        status.className = 'small status-bad';
        status.textContent = `Couldn't copy automatically. Select the code ${g.invite_code} and copy it yourself.`;
      }
      clearTimeout(state.copyTimer);
      state.copyTimer = setTimeout(() => status && (status.textContent = ''), 4000);
    });
    $$('button[data-gsay]', box).forEach((b) => b.addEventListener('click', () => send(b.dataset.gsay)));
    $$('button[data-gdish]', box).forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          renderGroup(await api(`/groups/${encodeURIComponent(g.group_id)}/items/${encodeURIComponent(b.dataset.gdish)}`, { method: 'PATCH', body: { quantity: Number(b.dataset.q) } }));
        } catch (err) {
          if (err.status === 401) return showAuth();
          addSystem(`⚠️ Couldn't change your group items: ${esc(err.message)}`);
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
      else $('#tracker').innerHTML = '<p class="muted">No active order.</p>';
    } catch (e) {
      if (e.status === 401) return showAuth();
      panelError($('#tracker'), `Couldn't load your orders. ${e.message}`, loadLatestOrder);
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
    profileMsg('');
    showFieldErrors(f, {});
    dlg.showModal();
    f.name.focus();
  });
  function profileMsg(text, kind = '') {
    const el = $('#profile-msg');
    el.textContent = text;
    el.className = `small ${kind === 'ok' ? 'status-ok' : kind === 'bad' ? 'status-bad' : 'muted'}`;
  }
  // Editing anything after "Saved" clears it, so it never describes values that weren't saved.
  ['input', 'change'].forEach((ev) => $('#profile-form').addEventListener(ev, () => $('#profile-msg').classList.contains('status-ok') && profileMsg('')));
  $('.allergen-chips', $('#profile-form')).addEventListener('click', () => $('#profile-msg').classList.contains('status-ok') && profileMsg(''));
  // Changing city: the address has to change with it.
  $('#profile-form').city.addEventListener('change', (e) => {
    const f = e.target.form;
    const err = validateProfile(f, { current: state.user }).address;
    $('.field-error[data-for="address"]', f).textContent = err || '';
    f.address.classList.toggle('invalid', !!err);
    if (err) f.address.focus();
  });
  let pickedLocation = null;
  $('#btn-locate').addEventListener('click', () => {
    if (!navigator.geolocation) return profileMsg('Location is not available in this browser.', 'bad');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        pickedLocation = { lat: p.coords.latitude, lng: p.coords.longitude };
        profileMsg(`Location set (${pickedLocation.lat.toFixed(4)}, ${pickedLocation.lng.toFixed(4)}). Save to apply.`);
      },
      () => profileMsg('Could not get your location.', 'bad'),
    );
  });
  $('#btn-save-profile').addEventListener('click', async (e) => {
    const f = $('#profile-form');
    profileMsg('');
    if (showFieldErrors(f, validateProfile(f, { current: state.user }))) return profileMsg('Not saved: fix the highlighted fields.', 'bad');
    const body = profileFrom(f);
    if (String(f.budget.value).trim() === '') body.budget = null;
    if (pickedLocation) Object.assign(body, pickedLocation);
    const btn = e.currentTarget;
    btn.disabled = true;
    profileMsg('Saving…');
    try {
      const { user } = await api('/me', { method: 'PATCH', body });
      state.user = user;
      pickedLocation = null;
      renderBadges();
      refreshCart();
      profileMsg('Saved. Genie will use your new profile right away.', 'ok');
    } catch (err) {
      if (err.status === 401) return showAuth();
      const fields = serverFieldErrors(err);
      if (fields) showFieldErrors(f, fields);
      profileMsg(`Not saved: ${fields ? 'fix the highlighted fields.' : err.message}`, 'bad');
    } finally {
      btn.disabled = false;
    }
  });
  $('#btn-mcp-token').addEventListener('click', async () => {
    let token;
    try {
      ({ token } = await api('/me/mcp-tokens', { method: 'POST', body: { label: 'From profile page' } }));
    } catch (err) {
      return profileMsg(`Couldn't create a token: ${err.message}`, 'bad');
    }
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

  // ------------------------------------------------------------ connection banner
  const netBanner = () => $('#net-banner').classList.toggle('hidden', navigator.onLine !== false);
  window.addEventListener('online', netBanner);
  window.addEventListener('offline', netBanner);
  netBanner();

  // ------------------------------------------------------------ boot
  fillSelects();
  function boot() {
    $('#boot').classList.remove('hidden');
    $('#btn-boot-retry').classList.add('hidden');
    $('#boot-msg').innerHTML = '<span class="spinner" aria-hidden="true"></span> Loading Twiggy…';
    api('/me')
      .then(({ user }) => enterApp(user))
      .catch((e) => {
        // Signed out goes to the login page; a lost connection gets a message and Retry, not a login form.
        if (!isConnectionError(e)) return showAuth();
        $('#boot-msg').textContent = e.message;
        $('#btn-boot-retry').classList.remove('hidden');
      });
  }
  $('#btn-boot-retry').addEventListener('click', boot);
  boot();
})();
