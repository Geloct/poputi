// «По пути» — мини-приложение Telegram. Без сборки и фреймворков, чтобы грузилось быстро даже при слабой сети.
'use strict';
(function () {
  const CFG = window.POPUTI_CONFIG || {};
  const I18N = window.POPUTI_I18N;
  const TG = window.Telegram && window.Telegram.WebApp;
  const tg = TG && TG.initData ? TG : null;
  const initData = tg ? tg.initData : (CFG.devInitData || '');
  const app = document.getElementById('app');
  const MAPLIBRE = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl';
  const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
  const CITY = { lat: 48.4647, lng: 35.0462 };

  // ───────── хранилище на телефоне ─────────
  const LS = {
    get(k, d) { try { const v = JSON.parse(localStorage.getItem('pp:' + k)); return v == null ? d : v; } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('pp:' + k, JSON.stringify(v)); return true; } catch (_) { return false; } },
  };

  let lang = LS.get('lang', null) ||
    (TG && TG.initDataUnsafe && TG.initDataUnsafe.user && TG.initDataUnsafe.user.language_code === 'ru' ? 'ru' : 'uk');

  const S = {
    me: LS.get('me', null),
    timers: [],
    draft: { request: {}, drive: {}, place: {}, reg: {}, rate: {}, chat: {} },
    search: null,
    photos: {},
    onOutbox: null,
  };
  let ACT = {};

  // ───────── мелочи ─────────
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function t(key, vars) {
    const d = I18N[lang] || I18N.uk;
    let s = d[key] != null ? d[key] : (I18N.uk[key] != null ? I18N.uk[key] : key);
    if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : vars[k]));
    return s;
  }
  function plural(n, key) {
    const m10 = n % 10, m100 = n % 100;
    const form = m10 === 1 && m100 !== 11 ? 'one' : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? 'few' : 'many';
    return t(key + '_' + form, { n });
  }
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
  }));
  const fmtTime = (d) => new Date(d).toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
  const fmt1 = (x) => (x == null ? '' : Number(x).toFixed(1).replace('.', ','));
  function get(path) { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), S.draft); }
  function set(path, v) {
    const ks = path.split('.'); let o = S.draft;
    for (let i = 0; i < ks.length - 1; i++) { if (o[ks[i]] == null) o[ks[i]] = {}; o = o[ks[i]]; }
    o[ks[ks.length - 1]] = v;
  }

  // ───────── география и цена (как на сервере) ─────────
  function distM(a, b) {
    const R = 6371000, r = (d) => d * Math.PI / 180;
    const s = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function priceCap(a, b) {
    const c = (S.me && S.me.config) || { fuelPrice: 60, litersPerKm: 0.08, roadFactor: 1.3, minPrice: 20 };
    const km = distM(a, b) * c.roadFactor / 1000;
    return Math.max(c.minPrice, Math.ceil(km * c.litersPerKm * c.fuelPrice / 5) * 5);
  }
  const hasPt = (p) => p && typeof p.lat === 'number' && typeof p.lng === 'number';

  // ───────── сеть ─────────
  class ApiError extends Error { constructor(code) { super(code); this.code = code; } }
  function setOnline(on) {
    const el = document.getElementById('net');
    el.hidden = on;
    if (!on) el.textContent = t('offline_banner');
  }
  async function api(action, params) {
    if (!initData) throw new ApiError('no_telegram');
    if (!CFG.apiUrl || CFG.apiUrl.includes('YOUR-PROJECT')) throw new ApiError('not_configured');
    let res;
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20000);
      res = await fetch(CFG.apiUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ initData, action, params: params || {} }), signal: ctl.signal,
      });
      clearTimeout(timer);
    } catch (_) { setOnline(false); throw new ApiError('offline'); }
    setOnline(true);
    const j = await res.json().catch(() => ({ ok: false, error: 'server' }));
    if (!j.ok) throw new ApiError(j.error || 'server');
    return j.data;
  }
  function errText(e) {
    const code = (e && e.code) || 'server';
    const s = t('err_' + code);
    return s === 'err_' + code ? t('err_server') : s;
  }
  let toastTimer;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
  }
  const fail = (e) => toast(errText(e));
  function ask(msg) {
    return new Promise((res) => {
      if (tg && tg.showConfirm) { try { tg.showConfirm(msg, (ok) => res(!!ok)); return; } catch (_) {} }
      res(window.confirm(msg));
    });
  }
  function haptic(kind) { try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred(kind || 'success'); } catch (_) {} }

  async function loadMe() {
    const me = await api('me.get');
    S.me = me; LS.set('me', me);
    if (!LS.get('lang', null)) lang = me.user.lang;
    return me;
  }

  // ───────── офлайн-очередь сообщений ─────────
  let flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    let sent = 0;
    try {
      for (;;) {
        const box = LS.get('outbox', []);
        if (!box.length) break;
        const it = box[0];
        try { await api('msg.send', it); sent++; } catch (e) {
          if (e.code === 'offline' || e.code === 'server') break;
          toast(errText(e));
        }
        LS.set('outbox', LS.get('outbox', []).filter((x) => x.clientId !== it.clientId));
      }
    } finally { flushing = false; }
    if (S.onOutbox && sent) S.onOutbox(true);
  }
  function queueMsg(item) {
    item.clientId = uid();
    const box = LS.get('outbox', []);
    box.push(item);
    if (!LS.set('outbox', box)) { toast(t('err_storage')); return; }
    if (S.onOutbox) S.onOutbox(false);
    flush();
  }
  setInterval(flush, 5000);
  window.addEventListener('online', () => { setOnline(true); flush(); });
  window.addEventListener('offline', () => setOnline(false));

  // ───────── фото ─────────
  function pickPhoto() {
    return new Promise((resolve) => {
      const inp = document.getElementById('filepick');
      inp.value = '';
      inp.onchange = async () => {
        const f = inp.files && inp.files[0];
        if (!f) return resolve(null);
        try { resolve(await compress(f)); } catch (_) { toast(t('err_bad_photo')); resolve(null); }
      };
      inp.click();
    });
  }
  // Сжимаем до ~100–200 КБ: фото места должно уходить даже по слабой сети.
  function compress(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let out = '';
        for (const [side, q] of [[1024, 0.6], [800, 0.5], [640, 0.45]]) {
          const k = Math.min(1, side / Math.max(img.width, img.height));
          const c = document.createElement('canvas');
          c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          out = c.toDataURL('image/jpeg', q);
          if (out.length * 0.75 < 250000) break;
        }
        resolve(out);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('img')); };
      img.src = url;
    });
  }
  async function photoUrl(id) {
    if (!id) return null;
    if (S.photos[id]) return S.photos[id];
    const cached = LS.get('ph:' + id, null);
    if (cached) return (S.photos[id] = cached);
    const r = await api('photo.get', { id });
    S.photos[id] = r.dataUrl;
    return r.dataUrl;
  }
  // Подгружает фото во все <img data-photo="id"> на экране.
  function hydratePhotos(root) {
    (root || app).querySelectorAll('img[data-photo]').forEach(async (img) => {
      const id = img.getAttribute('data-photo');
      try { img.src = await photoUrl(id); img.hidden = false; } catch (_) { /* нет сети — покажем позже */ }
    });
  }

  // ───────── геолокация с проверкой на подмену GPS ─────────
  function rawGeo() {
    return new Promise((resolve) => {
      const done = (p) => { clearTimeout(tm); resolve(p); };
      // 30 секунд: человеку нужно время, чтобы ответить на запрос разрешения.
      const tm = setTimeout(() => resolve(null), 30000);
      const viaBrowser = () => {
        if (!navigator.geolocation) return done(null);
        navigator.geolocation.getCurrentPosition(
          (p) => done({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
          () => done(null), { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 });
      };
      const LM = tg && tg.LocationManager;
      if (LM && typeof LM.init === 'function') {
        const ask = () => {
          if (!LM.isLocationAvailable) return viaBrowser();
          // Человек раньше запретил доступ — сам Telegram больше не спросит, ведём в настройки бота.
          if (LM.isAccessRequested && !LM.isAccessGranted) return done('denied');
          LM.getLocation((d) => d ? done({ lat: d.latitude, lng: d.longitude, accuracy: d.horizontal_accuracy || null }) : done('denied'));
        };
        // init вызываем один раз: повторный вызов не отвечает, и запрос зависал.
        if (LM.isInited) ask(); else LM.init(ask);
      } else viaBrowser();
    });
  }
  async function getGeo() {
    const p = await rawGeo();
    if (p === 'denied') {
      toast(t('geo_denied'));
      try { tg.LocationManager.openSettings(); } catch (_) {}
      return null;
    }
    if (!p) { toast(t('geo_failed')); return null; }
    p.takenAt = Date.now();
    const last = LS.get('lastGeo', null);
    const outside = distM(p, CITY) > 40000;
    const jumped = last && distM(p, last) > 3000 && Date.now() - last.takenAt < 5 * 60000;
    const vague = p.accuracy != null && p.accuracy > 150;
    p.suspicious = !!(outside || jumped || vague);
    if (!p.suspicious) { LS.set('lastGeo', p); return p; }
    // Похоже на подмену: предлагаем последнее точное место, если оно свежее (до 2 часов).
    if (last && Date.now() - last.takenAt < 2 * 3600000 && await ask(t('geo_suspicious_use_last', { time: fmtTime(last.takenAt) }))) {
      return Object.assign({}, last, { suspicious: false, fromLast: true });
    }
    toast(t('geo_suspicious'));
    return p;
  }

  // ───────── карта (грузится только когда нужна) ─────────
  let mapLibPromise = null;
  function loadMapLib() {
    if (window.maplibregl) return Promise.resolve();
    if (!document.createElement('canvas').getContext('webgl2')) return Promise.reject(new Error('webgl'));
    if (mapLibPromise) return mapLibPromise;
    mapLibPromise = new Promise((resolve, reject) => {
      // При неудаче забываем попытку, чтобы следующее нажатие «На карте» пробовало снова.
      const fail = (why) => { clearTimeout(tm); s.remove(); mapLibPromise = null; reject(new Error(why)); };
      if (!document.querySelector('link[data-ml]')) {
        const css = document.createElement('link');
        css.rel = 'stylesheet'; css.href = MAPLIBRE + '.css'; css.setAttribute('data-ml', '1');
        document.head.appendChild(css);
      }
      const s = document.createElement('script');
      s.src = MAPLIBRE + '.js';
      s.onload = () => { clearTimeout(tm); if (window.maplibregl) resolve(); else fail('lib'); };
      s.onerror = () => fail('net');
      const tm = setTimeout(() => fail('timeout'), 30000);
      document.head.appendChild(s);
    });
    return mapLibPromise;
  }
  function sheet(html, cls) {
    const el = document.createElement('div');
    el.className = 'sheet ' + (cls || '');
    el.innerHTML = '<div class="panel">' + html + '</div>';
    el.addEventListener('click', (e) => { if (e.target === el) close(); });
    document.body.appendChild(el);
    function close() { el.remove(); }
    return { el, close };
  }
  // Выбор точки: двигаете карту, точка под перекрестьем. readOnly — просто показать место.
  function openMap(opts) {
    return new Promise((resolve) => {
      const center = hasPt(opts.center) ? opts.center : CITY;
      const sh = sheet(
        '<div class="mapbox"><div id="map"></div>' +
        (opts.readOnly ? '' : '<svg class="cross" viewBox="0 0 36 36" aria-hidden="true"><path d="M18 34s-11-11-11-19a11 11 0 0 1 22 0c0 8-11 19-11 19z" fill="var(--accent)"/><circle cx="18" cy="15" r="4" fill="#fff"/></svg>') +
        '</div><div class="mapbar">' +
        (opts.readOnly ? '' : '<p class="small">' + esc(t('map_hint')) + '</p>') +
        '<div class="btns"><button class="btn line" data-m="cancel">' + esc(t(opts.readOnly ? 'close' : 'cancel')) + '</button>' +
        (opts.readOnly ? '' : '<button class="btn" data-m="ok">' + esc(t('map_pick')) + '</button>') + '</div></div>', 'map');
      let map = null;
      sh.el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-m]'); if (!b) return;
        if (b.dataset.m === 'ok' && map) { const c = map.getCenter(); sh.close(); resolve({ lat: c.lat, lng: c.lng }); }
        if (b.dataset.m === 'cancel') { sh.close(); resolve(null); }
      });
      const box = sh.el.querySelector('.mapbox');
      const showFail = (why) => {
        if (!sh.el.isConnected) return;
        box.innerHTML = '<div class="warn" style="margin:16px">' + esc(t('map_failed')) + '<br><span class="small">' + esc(t('map_code', { code: why })) + '</span></div>' +
          '<button class="btn line" style="margin:0 16px" data-m="retry">' + esc(t('retry')) + '</button>';
      };
      const start = () => {
        box.insertAdjacentHTML('beforeend', '<p class="small center" id="maploading" style="position:absolute;left:0;right:0;top:45%;z-index:1">' + esc(t('map_loading')) + '</p>');
        loadMapLib().then(() => {
          try {
            map = new window.maplibregl.Map({ container: 'map', style: MAP_STYLE, center: [center.lng, center.lat], zoom: hasPt(opts.center) ? 16 : 12, attributionControl: { compact: true } });
          } catch (e) { return showFail('init'); }
          let loaded = false;
          map.on('load', () => { loaded = true; const l = sh.el.querySelector('#maploading'); if (l) l.remove(); });
          // Улицы (стиль и плитки) грузятся отдельно; если за 20 секунд не пришли — говорим об этом, а не показываем серый экран.
          map.on('error', () => { if (!loaded) setTimeout(() => { if (!loaded) showFail('tiles'); }, 3000); });
          setTimeout(() => { if (!loaded) showFail('slow'); }, 20000);
          if (opts.readOnly) new window.maplibregl.Marker({ color: '#1E5FA8' }).setLngLat([center.lng, center.lat]).addTo(map);
        }).catch((e) => showFail(e.message));
      };
      sh.el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-m="retry"]'); if (!b) return;
        box.innerHTML = '<div id="map"></div>' + (opts.readOnly ? '' : '<svg class="cross" viewBox="0 0 36 36" aria-hidden="true"><path d="M18 34s-11-11-11-19a11 11 0 0 1 22 0c0 8-11 19-11 19z" fill="var(--accent)"/><circle cx="18" cy="15" r="4" fill="#fff"/></svg>');
        start();
      });
      start();
    });
  }

  // ───────── карта сверху экрана, как в такси: точки, маршрут, пробки, варианты ─────────
  const ROUTE_COLORS = ['accent', '#7B5EA7', '#00897B'];
  const routeColor = (i) => (ROUTE_COLORS[i] === 'accent' ? getComputedStyle(document.body).getPropertyValue('--accent').trim() : ROUTE_COLORS[i] || '#8A97A3');
  const TM = { map: null, ready: false, data: null };
  function showTopMap(data) {
    const box = document.getElementById('topmap');
    box.hidden = false;
    // Те же точки и маршруты — карту не трогаем, чтобы не сбивать масштаб, который человек выставил сам.
    const key = JSON.stringify([(data.points || []).map((p) => [p.lat, p.lng, p.kind]), (data.routes || []).map((r) => r.points.length + ':' + (r.lengthM || 0)), data.selected || 0]);
    if (TM.map && TM.key === key) { TM.map.resize(); return; }
    TM.key = key;
    TM.data = data;
    loadMapLib().then(() => {
      if (!TM.map) {
        TM.map = new window.maplibregl.Map({ container: 'tmap', style: MAP_STYLE, center: [CITY.lng, CITY.lat], zoom: 11, attributionControl: { compact: true } });
        TM.map.on('load', () => { TM.ready = true; drawTopMap(); });
      } else { TM.map.resize(); if (TM.ready) drawTopMap(); }
    }).catch(() => { box.hidden = true; });
  }
  function hideTopMap() { const b = document.getElementById('topmap'); if (b) b.hidden = true; }
  function drawTopMap() {
    const m = TM.map, d = TM.data || {};
    if (!m || !TM.ready) return;
    const line = (pts, props) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: pts.map(([la, lo]) => [lo, la]) } });
    const fc = (features) => ({ type: 'FeatureCollection', features });
    const sel = d.selected || 0;
    const routes = (d.routes || []).map((r, i) => line(r.points, { sel: i === sel ? 1 : 0, color: routeColor(i) }))
      .sort((a, b) => a.properties.sel - b.properties.sel);
    const jams = (((d.routes || [])[sel] || {}).jams || []).map((j) => line(j.points, { level: j.level }));
    const pts = (d.points || []).filter(hasPt).map((p) => ({ type: 'Feature', properties: { kind: p.kind }, geometry: { type: 'Point', coordinates: [p.lng, p.lat] } }));
    const put = (id, data) => { if (m.getSource(id)) m.getSource(id).setData(data); else m.addSource(id, { type: 'geojson', data }); };
    put('routes', fc(routes)); put('jams', fc(jams)); put('pts', fc(pts));
    if (!m.getLayer('routes')) {
      m.addLayer({ id: 'routes', type: 'line', source: 'routes', layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': ['case', ['==', ['get', 'sel'], 1], 7, 4], 'line-opacity': ['case', ['==', ['get', 'sel'], 1], 1, 0.55] } });
      m.addLayer({ id: 'jams', type: 'line', source: 'jams', layout: { 'line-cap': 'round' },
        paint: { 'line-color': ['match', ['get', 'level'], 1, '#F2C200', 2, '#EF7C00', '#C62828'], 'line-width': 7 } });
      m.addLayer({ id: 'pts', type: 'circle', source: 'pts',
        paint: { 'circle-radius': 8, 'circle-stroke-width': 3, 'circle-stroke-color': '#FFFFFF',
          'circle-color': ['match', ['get', 'kind'], 'a', '#2E7D32', 'b', '#C62828', 'meet', '#1E5FA8', '#6B7785'] } });
    }
    const all = [].concat(...(d.routes || []).map((r) => r.points.map(([la, lo]) => [lo, la])), pts.map((f) => f.geometry.coordinates));
    if (all.length > 1) {
      const lngs = all.map((c) => c[0]), lats = all.map((c) => c[1]);
      m.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: 36, maxZoom: 16, duration: 0 });
    } else if (all.length === 1) m.jumpTo({ center: all[0], zoom: 15 });
  }
  // Маршрут A→B для экрана (с кешем по координатам, чтобы не тратить лимит при каждом нажатии).
  async function ensureRoute(d, a, b, alternatives) {
    if (!mapsOn() || !hasPt(a) || !hasPt(b)) { d.routes = null; d.routeKey = null; return; }
    const key = [a.lat, a.lng, b.lat, b.lng, alternatives].map((x) => (typeof x === 'number' ? x.toFixed(5) : x)).join(':');
    if (d.routeKey === key) return;
    d.routeKey = key; d.routes = null; d.routeErr = null; d.routeIndex = 0;
    try { d.routes = (await api('route.plan', { from: a, to: b, alternatives })).routes; } catch (e) { d.routeErr = e.code || 'server'; }
    rerender();
  }
  const fmtKm = (m) => (m / 1000).toFixed(1).replace('.', ',');
  function routeLine(r) {
    return t('route_summary', { km: fmtKm(r.lengthM), min: Math.max(1, Math.round(r.timeS / 60)) }) +
      (r.delayS >= 60 ? ' · ' + t('traffic_delay', { min: Math.round(r.delayS / 60) }) : ' · ' + t('no_jams'));
  }
  function routeBlock(d, choose) {
    if (!mapsOn()) return '';
    if (d.routeErr) return '<p class="small">' + esc(errText({ code: d.routeErr })) + '</p>';
    if (!d.routes) return d.routeKey ? '<p class="small">' + esc(t('route_loading')) + '</p>' : '';
    if (!choose) return '<div class="card soft" style="gap:4px"><b>' + esc(t('your_trip')) + '</b><span class="small">' + esc(routeLine(d.routes[0])) + '</span></div>';
    return '<div style="display:flex;flex-direction:column;gap:8px"><b style="font-size:14px">' + esc(t('choose_route')) + '</b>' +
      d.routes.map((r, i) => '<button class="card routeopt" data-act="pickRoute" data-i="' + i + '" aria-pressed="' + ((d.routeIndex || 0) === i) + '">' +
        '<span class="row"><span class="swatch" style="background:' + routeColor(i) + ';width:18px;height:6px;border-radius:3px"></span><b>' + esc(t('route_n', { n: i + 1 })) + '</b></span>' +
        '<span class="small">' + esc(routeLine(r)) + '</span></button>').join('') +
      '<p class="small">' + esc(t('jam_legend')) + '</p></div>';
  }

  // ───────── поле «точка»: мои точки / карта / гео / фото ─────────
  const mapsOn = () => !!(S.me && S.me.config && S.me.config.maps);
  function pointField(path, label, opts) {
    opts = opts || {};
    const p = get(path) || {};
    const chosen = hasPt(p);
    const sugId = 'sug-' + path.replace(/\W/g, '-');
    return '<div class="card">' +
      '<div style="font-size:14px;font-weight:600">' + esc(label) + '</div>' +
      '<div class="geo"><input class="in" data-geo="' + path + '" autocomplete="off" aria-label="' + esc(label) + '" placeholder="' + esc(mapsOn() ? t('addr_ph') : t('point_name')) + '" value="' + esc(p.label || '') + '">' +
      '<div class="sug" id="' + sugId + '" role="listbox"></div></div>' +
      (chosen
        ? '<div class="row"><div class="thumb">' + (p.photo || p.photoId
          ? '<img alt="" ' + (p.photo ? 'src="' + p.photo + '"' : 'hidden data-photo="' + esc(p.photoId) + '"') + '>'
          : pinIcon()) + '</div><div style="display:flex;flex-direction:column;gap:2px;min-width:0"><b>' + esc(p.label || t('point_on_map')) + '</b>' +
          (p.address ? '<span class="small">' + esc(p.address) + '</span>' : '') +
          (p.note && !opts.note ? '<span class="small">' + esc(p.note) + '</span>' : '') +
          (p.suspicious ? '<span class="small" style="color:var(--bad-ink)">' + esc(t('geo_suspicious')) + '</span>' : '') + '</div></div>'
        : '<p class="small">' + esc(t(mapsOn() ? 'point_choose_maps' : 'point_choose')) + '</p>') +
      '<div class="btns">' +
      '<button class="btn small" data-act="pt-places" data-path="' + path + '">' + esc(t('my_places')) + '</button>' +
      '<button class="btn small" data-act="pt-map" data-path="' + path + '">' + esc(t('on_map')) + '</button>' +
      '<button class="btn small" data-act="pt-geo" data-path="' + path + '">' + esc(t('geo_now')) + '</button></div>' +
      (opts.note ? '<textarea class="in" rows="2" aria-label="' + esc(t('pickup_note')) + '" placeholder="' + esc(t('pickup_note_ph')) + '" data-bind="' + path + '.note">' + esc(p.note || '') + '</textarea>' +
        '<button class="btn small" data-act="pt-photo" data-path="' + path + '">' + esc(p.photo || p.photoId ? t('photo_change') : t('photo_add')) + '</button>' : '') +
      '</div>';
  }
  // Подсказки адресов: ждём паузу в наборе, чтобы не тратить лимит TomTom на каждую букву.
  const sugState = {};
  let sugTimer = null;
  function onGeoInput(el) {
    const path = el.dataset.geo;
    const cur = get(path) || {};
    // Своё название не затираем адресом. Меняем тот же объект, чтобы экран видел актуальные данные.
    if (get(path)) { cur.label = el.value; cur.autoLabel = false; } else set(path, { label: el.value, autoLabel: false });
    if (!mapsOn()) return;
    clearTimeout(sugTimer);
    const box = document.getElementById('sug-' + path.replace(/\W/g, '-'));
    const q = el.value.trim();
    if (q.length < 3) { if (box) box.innerHTML = ''; return; }
    sugTimer = setTimeout(async () => {
      try {
        const r = await api('geo.search', { q });
        sugState[path] = r.results;
        if (!box || !box.isConnected) return;
        box.innerHTML = r.results.length
          ? r.results.map((x, i) => '<button class="sugi" role="option" data-act="sug" data-path="' + path + '" data-i="' + i + '"><b>' + esc(x.label) + '</b><span class="small">' + esc(x.address) + '</span></button>').join('')
          : '<p class="small" style="padding:8px 12px">' + esc(t('addr_none')) + '</p>';
      } catch (e) { if (box && box.isConnected) box.innerHTML = '<p class="small" style="padding:8px 12px">' + esc(errText(e)) + '</p>'; }
    }, 450);
  }
  // Адрес под точкой, выбранной на карте или по геолокации.
  async function reverseFill(path) {
    if (!mapsOn()) return;
    const p = get(path);
    if (!hasPt(p)) return;
    try {
      const r = await api('geo.reverse', { lat: p.lat, lng: p.lng });
      const now = get(path);
      if (!now || now.lat !== p.lat || now.lng !== p.lng) return; // точку уже сменили
      set(path, Object.assign({}, now, { label: now.label && !now.autoLabel ? now.label : r.label, address: r.address, autoLabel: !(now.label && !now.autoLabel) }));
      rerender();
    } catch (_) { /* без адреса тоже можно ехать */ }
  }
  const pinIcon = () => '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M12 21s-7-7-7-12a7 7 0 0 1 14 0c0 5-7 12-7 12z" fill="none" stroke="var(--accent)" stroke-width="1.8"/><circle cx="12" cy="9" r="2.5" fill="var(--accent)"/></svg>';

  const pointActs = {
    'pt-places'(el) {
      const path = el.dataset.path;
      const places = (S.me && S.me.places) || [];
      const sh = sheet('<h2>' + esc(t('my_places')) + '</h2>' +
        (places.length ? places.map((p, i) => '<button class="card" style="border:0;text-align:left" data-i="' + i + '"><b>' + esc(p.title) + '</b><span class="small">' + esc(p.note) + '</span></button>').join('')
          : '<p class="empty">' + esc(t('no_places')) + '</p>') +
        '<a class="btn line" href="#/place/new">' + esc(t('place_add')) + '</a>');
      sh.el.addEventListener('click', (e) => {
        if (e.target.closest('a')) { sh.close(); return; }
        const b = e.target.closest('[data-i]'); if (!b) return;
        const p = places[Number(b.dataset.i)];
        set(path, { lat: p.lat, lng: p.lng, label: p.title, note: p.note, placeId: p.id, photoId: p.photo_id });
        sh.close(); rerender(); reverseFill(path);
      });
    },
    async 'pt-map'(el) {
      const path = el.dataset.path;
      const cur = get(path) || {};
      const r = await openMap({ center: hasPt(cur) ? cur : null });
      if (!r) return;
      const keep = !!(cur.label && !cur.autoLabel && !cur.placeId); // название, введённое человеком, оставляем
      set(path, Object.assign({}, cur, r, { placeId: null, suspicious: false, address: '', label: keep ? cur.label : '', autoLabel: !keep }));
      rerender(); reverseFill(path);
    },
    async 'pt-geo'(el) {
      const path = el.dataset.path;
      const g = await getGeo();
      if (!g) return;
      const cur = get(path) || {};
      const keep = !!(cur.label && !cur.autoLabel && !cur.placeId);
      set(path, Object.assign({}, cur, { lat: g.lat, lng: g.lng, placeId: null, suspicious: g.suspicious, address: '', label: keep ? cur.label : '', autoLabel: !keep }));
      rerender(); reverseFill(path);
    },
    sug(el) {
      const path = el.dataset.path;
      const x = (sugState[path] || [])[Number(el.dataset.i)];
      if (!x) return;
      const cur = get(path) || {};
      set(path, Object.assign({}, cur, { lat: x.lat, lng: x.lng, label: x.label, address: x.address, placeId: null, suspicious: false, autoLabel: false }));
      rerender();
    },
    async 'pt-photo'(el) {
      const path = el.dataset.path;
      const ph = await pickPhoto();
      if (!ph) return;
      set(path, Object.assign({}, get(path) || {}, { photo: ph }));
      rerender();
    },
  };

  // ───────── отрисовка общих кусков ─────────
  function ratingLine(r) {
    if (!r) return '';
    const tag = '<span class="tag">' + esc(t('newbie')) + '</span>';
    if (!r.reviews) return tag;
    return '<span class="star">★ ' + fmt1(r.rating) + '</span> · ' + esc(plural(r.reviews, 'reviews')) + (r.isNew ? ' ' + tag : '');
  }
  function tagsLine(r) {
    if (!r || !r.tags || !r.tags.length) return '';
    return '<div class="wrap">' + r.tags.map((x) => '<span class="tag' + (TAGS_BAD.has(x.tag) ? ' bad' : '') + '">' + esc(t('tag_' + x.tag)) + ' · ' + x.n + '</span>').join('') + '</div>';
  }
  const TAGS_BAD = new Set(['late', 'rude', 'dangerous', 'price_up', 'no_show', 'hard_to_find']);
  const back = (href, label) => '<a class="back" href="' + href + '">← ' + esc(label || t('back')) + '</a>';
  function stepper(path, cap) {
    const v = get(path);
    return '<div class="card"><div class="stepper"><div style="display:flex;flex-direction:column;gap:2px">' +
      '<span style="font-size:14px;font-weight:600">' + esc(t(path.startsWith('drive') ? 'price_per_seat' : 'your_price')) + '</span>' +
      '<span class="val">' + v + ' ' + esc(t('uah')) + '</span>' +
      (cap ? '<span class="small">' + esc(t('price_cap', { cap })) + '</span>' : '<span class="small">' + esc(t('price_cap_unknown')) + '</span>') +
      '</div><div class="row"><button class="round" data-act="step" data-path="' + path + '" data-d="-5" aria-label="' + esc(t('price_less')) + '">−</button>' +
      '<button class="round" data-act="step" data-path="' + path + '" data-d="5" aria-label="' + esc(t('price_more')) + '">+</button></div></div></div>';
  }
  const commonActs = {
    step(el) {
      const path = el.dataset.path;
      const cap = Number(el.closest('[data-cap]') ? el.closest('[data-cap]').dataset.cap : 0) || 1000;
      const v = Math.min(cap, Math.max(20, (Number(get(path)) || 50) + Number(el.dataset.d)));
      set(path, v); rerender();
    },
  };
  function timeToDate(hhmm) {
    const [h, m] = String(hhmm || '').split(':').map(Number);
    if (!Number.isFinite(h)) return null;
    const d = new Date(); d.setHours(h, m || 0, 0, 0);
    if (d.getTime() < Date.now() - 10 * 60000) d.setDate(d.getDate() + 1);
    return d;
  }
  const hhmm = (d) => { const x = new Date(d); return String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0'); };
  const snow = () => '<svg class="deco" viewBox="0 0 220 220" width="220" height="220" aria-hidden="true"><g fill="none" stroke="var(--deco)" stroke-width="3" stroke-linecap="round">' +
    [[150, 64, 3.0], [204, 150, 1.5], [96, 22, 1.0]].map(([x, y, s]) => '<path vector-effect="non-scaling-stroke" transform="translate(' + x + ' ' + y + ') scale(' + s + ')" d="M0 -10V10M-8.66 -5L8.66 5M-8.66 5L8.66 -5"/>').join('') + '</g></svg>';
  // Время кнопками: «Сейчас», «+15», «+30», «+1 час» или своё время.
  const WHEN = [['now', 0], ['15', 15], ['30', 30], ['60', 60], ['custom', null]];
  function whenField(scope) {
    const d = S.draft[scope];
    if (!d.when) d.when = 'now';
    const at = whenDate(d);
    return '<div class="f" style="display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600">' + esc(t(scope === 'drive' ? 'depart' : 'when')) +
      '<div class="wrap">' + WHEN.map(([k]) => '<button class="chip" data-act="when" data-scope="' + scope + '" data-v="' + k + '" aria-pressed="' + (d.when === k) + '">' + esc(t('when_' + k)) + '</button>').join('') + '</div>' +
      (d.when === 'custom' ? '<input class="in" type="time" aria-label="' + esc(t('when_custom')) + '" data-bind="' + scope + '.time" value="' + esc(d.time || hhmm(Date.now() + 60 * 60000)) + '">' : '') +
      (at ? '<span class="small" style="font-weight:400">' + esc(t(scope === 'drive' ? 'depart_at_time' : 'need_at_time', { time: fmtTime(at) })) + '</span>' : '') + '</div>';
  }
  function whenDate(d) {
    if (d.when === 'custom') return timeToDate(d.time || hhmm(Date.now() + 60 * 60000));
    const m = (WHEN.find((w) => w[0] === d.when) || WHEN[0])[1];
    return new Date(Date.now() + m * 60000);
  }
  // Багаж: 0 — нет, 1 — сумка, 2 — чемодан, 3 — крупный груз.
  function luggageField(scope, key, labelKey, prefix) {
    const d = S.draft[scope];
    if (d[key] == null) d[key] = scope === 'drive' ? 2 : 0;
    return '<div style="display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600">' + esc(t(labelKey)) +
      '<div class="wrap">' + [0, 1, 2, 3].map((n) => '<button class="chip" data-act="lug" data-scope="' + scope + '" data-key="' + key + '" data-v="' + n + '" aria-pressed="' + (d[key] === n) + '">' + esc(t(prefix + n)) + '</button>').join('') + '</div></div>';
  }
  const colorName = (c) => { const k = 'color_' + c; const s = t(k); return s === k ? (c || '') : s; };
  const carText = (c) => (c && (c.makeModel || c.make_model) ? (c.makeModel || c.make_model) + ', ' + colorName(c.color).toLowerCase() : '');
  const formActs = {
    when(el) { S.draft[el.dataset.scope].when = el.dataset.v; rerender(); },
    lug(el) { S.draft[el.dataset.scope][el.dataset.key] = Number(el.dataset.v); rerender(); },
  };

  function curSeason() { const a = LS.get('accent', 'auto'); return a === 'auto' ? season() : a; }
  function season() { const m = new Date().getMonth() + 1; return m === 12 || m <= 2 ? 'winter' : m <= 5 ? 'spring' : m <= 8 ? 'summer' : 'autumn'; }

  // ───────── экраны ─────────

  // Главная: приветствие для новых, выбор роли и активные поездки для зарегистрированных.
  async function viewHome() {
    mount('<div class="spin">' + esc(t('loading')) + '</div>');
    try { await loadMe(); } catch (e) { if (!S.me) return mountError(e); }
    const me = S.me;
    if (!me.user.registered) {
      mount('<div class="hero">' + (curSeason() === 'winter' ? snow() : '') +
        '<div class="city">' + esc(t('city')) + ' · ' + esc(t('season_' + curSeason())) + '</div>' +
        '<h1>' + esc(t('app_name')) + '</h1><p>' + esc(t('tagline')) + '</p>' +
        '<ol class="steps"><li><b>1</b>' + esc(t('step1')) + '</li><li><b>2</b>' + esc(t('step2')) + '</li><li><b>3</b>' + esc(t('step3')) + '</li></ol></div>' +
        '<a class="btn big push" href="#/register">' + esc(t('start')) + '</a>');
      return;
    }
    const trips = me.trips || [];
    mount('<div class="hero" style="gap:10px;padding-top:8px">' + (curSeason() === 'winter' ? snow() : '') +
      '<div class="city">' + esc(t('city')) + ' · ' + esc(t('season_' + curSeason())) + '</div>' +
      '<h1 style="font-size:40px">' + esc(t('app_name')) + '</h1></div>' +
      (me.user.paused ? '<div class="warn">' + esc(t('err_paused')) + '</div>' : '') +
      '<a class="choice main" href="#/request"><b>' + esc(t('need_ride')) + '</b><span>' + esc(t('need_ride_sub')) + '</span></a>' +
      '<a class="choice alt" href="#/drive"><b>' + esc(t('i_drive')) + '</b><span>' + esc(t('i_drive_sub')) + '</span></a>' +
      ((me.rides || []).length ? '<h2>' + esc(t('my_rides')) + '</h2>' + me.rides.map((r) =>
        '<a class="card" href="#/ride/' + r.id + '"><div class="spread"><b>' + esc(r.from_label) + ' → ' + esc(r.to_label) + '</b><span>' + fmtTime(r.depart_at) + '</span></div>' +
        '<span class="small">' + esc(t('seats_left', { n: r.seats_left })) + (r.waiting ? ' · <b style="color:var(--accent)">' + esc(t('waiting_n', { n: r.waiting })) + '</b>' : '') + '</span></a>').join('') : '') +
      (trips.length ? '<h2>' + esc(t('my_trips')) + '</h2>' + trips.map((x) =>
        '<a class="card" href="#/' + (x.needsReview ? 'rate' : 'trip') + '/' + x.id + '"><div class="spread"><b>' + esc(x.as_driver ? x.from_label + ' → ' + x.to_label : x.drop_label) + '</b><span>' + fmtTime(x.depart_at) + '</span></div>' +
        '<span class="small">' + esc(x.needsReview ? t('please_rate') : t('st_' + x.status)) + ' · ' + x.price + ' ' + esc(t('uah')) + '</span></a>').join('') : '') +
      communityBlock(me) +
      (me.admin ? '<a class="btn ghost" href="#/admin">' + esc(t('admin_panel')) + (me.testMode ? ' · ' + esc(t('test_on_short')) : '') + '</a>' : '') +
      '<div class="btns push"><a class="btn line" href="#/places">' + esc(t('my_places')) + '</a><a class="btn line" href="#/register">' + esc(t('profile')) + '</a></div>' +
      '<p class="small center">' + ratingLine(me.rating) + '</p>');
    ACT = Object.assign({}, linkActs);
  }

  // Сообщество: группы по роли и поддержка через бота.
  function communityBlock(me) {
    const g = me.groups || {}, role = me.user.role;
    const links = [['all', g.all], ['drivers', role !== 'passenger' ? g.drivers : ''], ['passengers', role !== 'driver' ? g.passengers : '']].filter((x) => x[1]);
    return '<div class="card" style="gap:10px"><b>' + esc(t('community')) + '</b>' +
      (links.length ? '<div class="wrap">' + links.map(([k, url]) => '<button class="chip" data-act="openLink" data-url="' + esc(url) + '">' + esc(t('group_' + k)) + '</button>').join('') + '</div>' : '') +
      '<button class="btn small" data-act="support">' + esc(t('support_btn')) + '</button>' +
      '<span class="small">' + esc(t('support_note')) + '</span></div>';
  }
  const linkActs = {
    openLink(el) {
      const url = el.dataset.url;
      if (tg && tg.openTelegramLink && /^https:\/\/t\.me\//.test(url)) tg.openTelegramLink(url); else window.open(url, '_blank');
    },
    support() {
      const bot = S.me && S.me.bot;
      if (bot && tg && tg.openTelegramLink) { tg.openTelegramLink('https://t.me/' + bot); return; }
      if (tg && tg.close) { toast(t('support_note')); setTimeout(() => tg.close(), 1500); return; }
      toast(t('support_note'));
    },
  };

  // Регистрация и профиль: телефон из Telegram, имя, роль, машина, тема.
  const CARS = window.POPUTI_CARS || { makes: {}, colors: [] };
  function splitCar(mm) {
    mm = String(mm || '');
    const make = Object.keys(CARS.makes).sort((a, b) => b.length - a.length).find((m) => mm === m || mm.startsWith(m + ' '));
    if (make) return { make, model: mm.slice(make.length).trim() };
    const i = mm.indexOf(' ');
    return i > 0 ? { make: mm.slice(0, i), model: mm.slice(i + 1) } : { make: mm, model: '' };
  }
  const modelOptions = (make) => (CARS.makes[make] || []).map((m) => '<option value="' + esc(m) + '">').join('');
  async function viewRegister() {
    if (!S.me) { try { await loadMe(); } catch (e) { return mountError(e); } }
    const me = S.me, r = S.draft.reg;
    if (!r.init) {
      const sc = splitCar(me.car && me.car.make_model);
      Object.assign(r, {
        init: true, firstName: me.user.firstName, role: me.user.role, lang,
        minDriverRating: String(me.user.minDriverRating),
        make: sc.make, model: sc.model, color: me.car ? me.car.color : '', plate: me.car ? me.car.plate : '', seats: me.car ? String(me.car.seats) : '3',
        theme: LS.get('theme', 'auto'), accent: LS.get('accent', 'auto'),
      });
    }
    const drv = r.role === 'driver';
    const inp = (k, label, extra) => '<label class="f">' + esc(label) + '<input class="in" data-bind="reg.' + k + '" value="' + esc(r[k] || '') + '" ' + (extra || '') + '></label>';
    const sel = (k, opts) => '<select class="in" data-bind="reg.' + k + '">' + opts.map(([v, l]) => '<option value="' + v + '"' + (String(r[k]) === String(v) ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select>';
    mount(back('#/') +
      '<h1>' + esc(me.user.registered ? t('profile') : t('registration')) + '</h1>' +
      (me.user.phoneVerified
        ? '<div class="card" style="flex-direction:row;align-items:center;gap:12px"><svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="var(--soft)"/><path d="M7.5 12.5l3 3 6-6.5" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
          '<div style="display:flex;flex-direction:column"><b>+380 •• ••• ' + esc(me.user.phoneTail || '') + '</b><span class="small">' + esc(t('phone_ok')) + '</span></div></div>'
        : '<div class="card"><b>' + esc(t('phone_need')) + '</b><span class="small">' + esc(t('phone_why')) + '</span><button class="btn" data-act="phone">' + esc(t('phone_share')) + '</button></div>') +
      inp('firstName', t('name'), 'maxlength="40" autocomplete="given-name"') +
      '<div class="seg"><button data-act="role" data-v="passenger" aria-pressed="' + !drv + '">' + esc(t('passenger')) + '</button><button data-act="role" data-v="driver" aria-pressed="' + drv + '">' + esc(t('driver')) + '</button></div>' +
      (drv
        ? '<div class="grid2">' +
          inp('make', t('car_make'), 'list="dl-makes" maxlength="30" autocomplete="off" placeholder="Skoda"') +
          inp('model', t('car_model'), 'list="dl-models" maxlength="30" autocomplete="off" placeholder="Octavia"') + '</div>' +
          '<datalist id="dl-makes">' + Object.keys(CARS.makes).map((m) => '<option value="' + esc(m) + '">').join('') + '</datalist>' +
          '<datalist id="dl-models">' + modelOptions(r.make) + '</datalist>' +
          '<div style="display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600">' + esc(t('car_color')) + '<div class="wrap">' +
          CARS.colors.map(([c, hex]) => '<button class="chip" data-act="color" data-v="' + c + '" aria-pressed="' + (r.color === c) + '"><span class="swatch" style="background:' + hex + '"></span>' + esc(t('color_' + c)) + '</button>').join('') + '</div></div>' +
          '<div class="grid2">' + inp('plate', t('car_plate'), 'maxlength="15" placeholder="AE 1234 XX" autocapitalize="characters"') +
          '<label class="f">' + esc(t('car_seats')) + sel('seats', [1, 2, 3, 4, 5, 6].map((n) => [n, n])) + '</label></div>' +
          '<p class="small">' + esc(t('plate_why')) + '</p>'
        : '<label class="f">' + esc(t('min_driver_rating')) + sel('minDriverRating', [['0', t('any')], ['4', '4,0'], ['4.5', '4,5']]) + '</label>') +
      '<div class="grid2"><label class="f">' + esc(t('theme')) + sel('theme', [['auto', t('theme_auto')], ['light', t('theme_light')], ['dark', t('theme_dark')]]) + '</label>' +
      '<label class="f">' + esc(t('accent')) + sel('accent', [['auto', t('accent_auto')], ['winter', t('season_winter')], ['spring', t('season_spring')], ['summer', t('season_summer')], ['autumn', t('season_autumn')]]) + '</label></div>' +
      '<label class="f">' + esc(t('language')) + sel('lang', [['uk', 'Українська'], ['ru', 'Русский']]) + '</label>' +
      (me.user.registered ? '' : '<label class="check"><input type="checkbox" data-bind-check="reg.rules"' + (r.rules ? ' checked' : '') + '>' + esc(t('rules')) + '</label>') +
      '<button class="btn big push" data-act="save">' + esc(t('done')) + '</button>' +
      '<a class="btn link" href="#/privacy">' + esc(t('privacy')) + '</a>' +
      (me.user.registered ? '<button class="btn link" style="color:var(--bad)" data-act="deleteMe">' + esc(t('delete_me')) + '</button>' : ''));
    ACT = {
      async deleteMe() {
        if (!(await ask(t('delete_me_q')))) return;
        try {
          await api('me.delete');
          try { localStorage.clear(); } catch (_) {}
          S.me = null;
          mount('<div class="hero"><h1>' + esc(t('app_name')) + '</h1><p>' + esc(t('deleted_ok')) + '</p></div>');
        } catch (e) { fail(e); }
      },
      role(el) { r.role = el.dataset.v; rerender(); },
      color(el) { r.color = el.dataset.v; rerender(); },
      phone() {
        if (!tg || !tg.requestContact) return toast(t('phone_via_bot'));
        tg.requestContact(async (sent) => {
          if (!sent) return;
          toast(t('phone_wait'));
          for (let i = 0; i < 15; i++) {
            await new Promise((res) => setTimeout(res, 2000));
            try { await loadMe(); } catch (_) { continue; }
            if (S.me.user.phoneVerified) { haptic(); return rerender(); }
          }
          toast(t('phone_via_bot'));
        });
      },
      async save(el) {
        if (!me.user.registered && !r.rules) return toast(t('err_rules_required'));
        if (drv && (!String(r.make || '').trim() || !String(r.model || '').trim() || !r.color || !String(r.plate || '').trim())) return toast(t('need_car_fields'));
        el.disabled = true;
        try {
          const makeModel = (String(r.make || '').trim() + ' ' + String(r.model || '').trim()).trim();
          await api('me.save', {
            firstName: r.firstName, role: r.role, lang: r.lang, rulesAccepted: !!r.rules || me.user.registered,
            minDriverRating: Number(r.minDriverRating),
            car: drv || makeModel ? { makeModel, color: r.color, plate: r.plate, seats: Number(r.seats) } : undefined,
          });
          lang = r.lang; LS.set('lang', lang);
          LS.set('theme', r.theme); LS.set('accent', r.accent); applyTheme();
          await loadMe();
          haptic();
          go(drv ? 'drive' : 'request');
        } catch (e) { el.disabled = false; fail(e); }
      },
    };
  }

  // Заявка пассажира.
  async function viewRequest() {
    if (!S.me) { try { await loadMe(); } catch (e) { return mountError(e); } }
    const d = S.draft.request;
    ensureRoute(d, d.pickup, d.drop, false);
    const cap = d.routes && d.routes[0] ? d.routes[0].cap : hasPt(d.pickup) && hasPt(d.drop) ? priceCap(d.pickup, d.drop) : 0;
    if (d.price == null) d.price = 50;
    if (cap && d.price > cap) d.price = cap;
    mount(back('#/') + '<h1>' + esc(t('where_to')) + '</h1>' +
      pointField('request.pickup', t('pickup'), { note: true }) +
      pointField('request.drop', t('dropoff'), { label: true }) +
      routeBlock(d, false) +
      whenField('request') +
      luggageField('request', 'luggage', 'luggage', 'lug_') +
      '<div data-cap="' + (cap || 1000) + '">' + stepper('request.price', cap) + '</div>' +
      '<div class="warn">' + esc(t('alarm_hint')) + '</div>' +
      '<button class="btn big push" data-act="find">' + esc(t('find_car')) + '</button>');
    hydratePhotos();
    showTopMap({ points: [Object.assign({ kind: 'a' }, d.pickup), Object.assign({ kind: 'b' }, d.drop)], routes: d.routes ? [d.routes[0]] : [] });
    ACT = Object.assign({}, pointActs, commonActs, formActs, {
      find() {
        if (!hasPt(d.pickup)) return toast(t('need_pickup'));
        if (!hasPt(d.drop)) return toast(t('need_drop'));
        const at = whenDate(d);
        if (!at) return toast(t('need_time'));
        S.search = { pickup: d.pickup, drop: Object.assign({}, d.drop, { label: d.drop.label || t('point_on_map') }), at: at.getTime(), price: d.price, luggage: d.luggage || 0 };
        go('matches');
      },
    });
  }

  // Кому по пути: список водителей с рейтингом и фильтром.
  async function viewMatches() {
    if (!S.search) return go('request');
    const q = S.search;
    const st = { strict: true, data: null };
    async function load() {
      app.querySelector('#res').innerHTML = '<div class="spin">' + esc(t('searching')) + '</div>';
      try {
        st.data = await api('search', { pickup: q.pickup, drop: q.drop, at: q.at, luggage: q.luggage || 0 });
        draw();
      } catch (e) { app.querySelector('#res').innerHTML = '<div class="warn">' + esc(errText(e)) + '</div>'; }
    }
    const minR = Number(S.me.user.minDriverRating) || 0;
    function draw() {
      const all = st.data.results;
      const shown = all.filter((r) => !st.strict || r.driver.isNew || r.driver.rating >= minR);
      const hidden = all.length - shown.length;
      app.querySelector('#flt').innerHTML = minR ? '<button class="chip" data-act="flt" aria-pressed="' + st.strict + '">' + esc(t('rating_from', { r: fmt1(minR) })) + '</button>' +
        '<span class="small">' + esc(hidden ? t('hidden_n', { n: hidden }) : '') + '</span>' : '';
      app.querySelector('#res').innerHTML = shown.length ? shown.map((r, i) => {
        const mine = q.price;
        return '<div class="card"><div class="spread"><span class="title">' + esc(r.driver.name) + '</span><span class="price">' + r.price + ' ' + esc(t('uah')) + '</span></div>' +
          '<div style="font-size:14px">' + ratingLine(r.driver) + (r.car ? ' · ' + esc(carText(r.car)) : '') + '</div>' +
          '<div class="small">' + esc(t('pickup_at', { time: fmtTime(r.pickupAt) })) + ' · ' + esc(r.mode === 'walk' ? t('walk_to_route', { m: r.walkM }) : t('detour_min', { n: r.detourMin })) + ' · ' + esc(t('seats_left', { n: r.seatsLeft })) +
          ' · ' + esc(t('trunk_short', { x: t('trunk_' + (r.maxLuggage == null ? 2 : r.maxLuggage)).toLowerCase() })) + '</div>' +
          tagsLine(r.driver) +
          (mine >= r.price
            ? '<button class="btn" data-act="book" data-i="' + i + '" data-p="' + r.price + '">' + esc(t('send_request')) + '</button>'
            : '<div class="btns"><button class="btn" data-act="book" data-i="' + i + '" data-p="' + r.price + '">' + esc(t('accept_price', { p: r.price })) + '</button>' +
              '<button class="btn ghost" data-act="book" data-i="' + i + '" data-p="' + Math.min(mine, r.cap) + '">' + esc(t('offer_price', { p: Math.min(mine, r.cap) })) + '</button></div>') +
          '</div>';
      }).join('') : '<div class="empty">' + esc(t('nobody')) + '</div><button class="btn line" data-act="reload">' + esc(t('refresh')) + '</button>';
      st.shown = shown;
    }
    mount(back('#/request', t('edit_request')) + '<h1>' + esc(t('on_your_way')) + '</h1>' +
      '<p class="sub">' + esc((q.pickup.label || t('pickup')) + ' → ' + q.drop.label + ' · ' + fmtTime(q.at) + ' · ' + t('your_price_short', { p: q.price })) + '</p>' +
      '<div class="row" id="flt"></div><div class="list" id="res"></div>');
    ACT = {
      flt() { st.strict = !st.strict; draw(); },
      reload: load,
      async book(el) {
        const r = st.shown[Number(el.dataset.i)];
        el.disabled = true;
        try {
          const b = await api('booking.create', {
            rideId: r.rideId,
            pickup: { lat: q.pickup.lat, lng: q.pickup.lng, note: q.pickup.note || '', placeId: q.pickup.placeId || undefined, photo: q.pickup.photo || undefined },
            drop: { lat: q.drop.lat, lng: q.drop.lng, label: q.drop.label },
            price: Number(el.dataset.p), luggage: q.luggage || 0,
          });
          haptic(); go('trip/' + b.id);
        } catch (e) { el.disabled = false; fail(e); }
      },
    };
    load();
  }

  // Маршрут водителя.
  async function viewDrive() {
    if (!S.me) { try { await loadMe(); } catch (e) { return mountError(e); } }
    if (!S.me.car) { S.draft.reg.role = 'driver'; toast(t('need_car')); return go('register'); }
    const d = S.draft.drive, car = S.me.car;
    if (!d.seats) d.seats = String(Math.min(2, car.seats));
    if (d.detour == null) d.detour = '5';
    if (d.minRating == null) d.minRating = '4';
    ensureRoute(d, d.from, d.to, true);
    if (d.walk == null) d.walk = '500';
    const chosen = d.routes && d.routes[d.routeIndex || 0];
    const cap = chosen ? chosen.cap : hasPt(d.from) && hasPt(d.to) ? priceCap(d.from, d.to) : 0;
    if (d.price == null) d.price = 50;
    if (cap && d.price > cap) d.price = cap;
    const sel = (k, opts) => '<select class="in" data-bind="drive.' + k + '">' + opts.map(([v, l]) => '<option value="' + v + '"' + (String(d[k]) === String(v) ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select>';
    mount(back('#/') + '<h1>' + esc(t('where_you_go')) + '</h1><p class="sub">' + esc(carText(car) + ' · ' + car.plate) + '</p>' +
      pointField('drive.from', t('from'), { label: true }) +
      pointField('drive.to', t('to'), { label: true }) +
      routeBlock(d, true) +
      whenField('drive') +
      '<div class="grid2"><label class="f">' + esc(t('free_seats')) + sel('seats', Array.from({ length: car.seats }, (_, i) => [i + 1, i + 1])) + '</label>' +
      '<label class="f">' + esc(t('max_detour')) + sel('detour', [[0, '0'], [3, '3'], [5, '5'], [10, '10'], [15, '15']]) + '</label>' +
      (mapsOn() ? '<label class="f">' + esc(t('walk_radius')) + sel('walk', [[0, '0'], [300, '300'], [500, '500'], [800, '800'], [1000, '1000']]) + '</label>' : '') +
      '<label class="f">' + esc(t('min_pass_rating')) + sel('minRating', [['4', '4,0'], ['4.5', '4,5'], ['', t('any')]]) + '</label></div>' +
      luggageField('drive', 'trunk', 'trunk', 'trunk_') +
      '<p class="small">' + esc(t('newbies_note')) + '</p>' +
      '<div data-cap="' + (cap || 1000) + '">' + stepper('drive.price', cap) + '</div>' +
      '<button class="btn big push" data-act="publish">' + esc(t('publish')) + '</button>');
    showTopMap({ points: [Object.assign({ kind: 'a' }, d.from), Object.assign({ kind: 'b' }, d.to)], routes: d.routes || [], selected: d.routeIndex || 0 });
    ACT = Object.assign({}, pointActs, commonActs, formActs, {
      pickRoute(el) { d.routeIndex = Number(el.dataset.i); rerender(); },
      async publish(el) {
        if (!hasPt(d.from) || !hasPt(d.to)) return toast(t('need_route'));
        const at = whenDate(d);
        el.disabled = true;
        try {
          const r = await api('ride.create', {
            from: { lat: d.from.lat, lng: d.from.lng, label: d.from.label || t('point_on_map') },
            to: { lat: d.to.lat, lng: d.to.lng, label: d.to.label || t('point_on_map') },
            departAt: at.getTime(), seats: Number(d.seats), maxDetourMin: Number(d.detour),
            minPassengerRating: d.minRating === '' ? null : Number(d.minRating), price: d.price, maxLuggage: d.trunk,
            routeIndex: d.routes ? d.routeIndex || 0 : undefined, walkRadiusM: Number(d.walk),
          });
          haptic(); go('ride/' + r.id);
        } catch (e) { el.disabled = false; fail(e); }
      },
    });
  }

  // Водитель: запросы попутчиков на мой маршрут.
  async function viewRide(id) {
    const st = { data: null, counter: {} };
    mount(back('#/', t('home')) + '<h1>' + esc(t('requests_on_way')) + '</h1><p class="sub" id="sub"></p><div class="list" id="list"><div class="spin">' + esc(t('loading')) + '</div></div>' +
      '<button class="btn danger push" data-act="cancelRide">' + esc(t('cancel_ride')) + '</button>');
    async function load(force) {
      try {
        st.data = await api('ride.get', { id }); draw(force === true);
        const rd = st.data.ride;
        showTopMap({ routes: rd.route ? [{ points: rd.route, jams: [] }] : [],
          points: [Object.assign({ kind: 'a' }, rd.from), Object.assign({ kind: 'b' }, rd.to)].concat(st.data.bookings.filter((b) => b.meet).map((b) => Object.assign({ kind: 'meet' }, b.meet))) });
      } catch (e) { if (!st.data) app.querySelector('#list').innerHTML = '<div class="warn">' + esc(errText(e)) + '</div>'; }
    }
    function draw(force) {
      const { ride, bookings } = st.data;
      app.querySelector('#sub').textContent = ride.fromLabel + ' → ' + ride.toLabel + ' · ' + fmtTime(ride.departAt) + ' · ' + t('seats_left', { n: ride.seatsLeft });
      const list = app.querySelector('#list');
      if (!force && document.activeElement && document.activeElement.tagName === 'INPUT' && list.contains(document.activeElement)) return;
      list.innerHTML = bookings.length ? bookings.map((b) => {
        const p = b.passenger;
        const cp = st.counter[b.id] || b.price;
        return '<div class="card"><div class="spread"><span class="title">' + esc(p.name) + '</span><span class="price">' + b.price + ' ' + esc(t('uah')) + '</span></div>' +
          '<div style="font-size:14px">' + ratingLine(p) + ' · ' + esc(b.walkM ? t('walk_to_route', { m: b.walkM }) : t('detour_min', { n: b.detourMin })) + (b.luggage ? ' · <b>' + esc(t('luggage_short', { x: t('lug_' + b.luggage).toLowerCase() })) + '</b>' : '') + '</div>' +
          '<div class="small">' + esc(t('pickup')) + ': ' + esc(b.pickupNote || '—') + (b.pickupEta ? ' · ~' + fmtTime(b.pickupEta) : '') + '<br>' + esc(t('dropoff')) + ': ' + esc(b.dropLabel) + '</div>' +
          tagsLine(p) +
          (b.status === 'pending'
            ? '<div class="btns"><button class="btn" data-act="acc" data-id="' + b.id + '">' + esc(t('take')) + '</button><button class="btn line" data-act="dec" data-id="' + b.id + '">' + esc(t('decline')) + '</button></div>' +
              '<div class="row"><button class="round" data-act="cp" data-id="' + b.id + '" data-d="-5" aria-label="' + esc(t('price_less')) + '">−</button><b style="flex:1;text-align:center">' + cp + ' ' + esc(t('uah')) + '</b>' +
              '<button class="round" data-act="cp" data-id="' + b.id + '" data-d="5" aria-label="' + esc(t('price_more')) + '">+</button><button class="btn ghost" data-act="counter" data-id="' + b.id + '">' + esc(t('offer')) + '</button></div>'
            : b.status === 'countered'
              ? '<p class="small">' + esc(t('you_offered', { p: b.counterPrice })) + '</p>'
              : '<a class="btn" href="#/trip/' + b.id + '/driver">' + esc(t('open_chat')) + '</a>') +
          '<a class="btn link" href="#/trip/' + b.id + '/driver">' + esc(t('details')) + '</a></div>';
      }).join('') : '<div class="empty">' + esc(t('no_requests')) + '</div>';
    }
    async function respond(el, action, extra) {
      el.disabled = true;
      try { await api('booking.respond', Object.assign({ id: el.dataset.id, action }, extra || {})); haptic(); await load(true); } catch (e) { el.disabled = false; fail(e); }
    }
    ACT = {
      acc(el) { respond(el, 'accept'); },
      dec(el) { respond(el, 'decline'); },
      cp(el) { const b = st.data.bookings.find((x) => x.id === el.dataset.id); st.counter[b.id] = Math.max(20, (st.counter[b.id] || b.price) + Number(el.dataset.d)); draw(true); },
      counter(el) { respond(el, 'counter', { price: st.counter[el.dataset.id] || st.data.bookings.find((x) => x.id === el.dataset.id).price }); },
      async cancelRide(el) {
        if (!(await ask(t('cancel_ride_q')))) return;
        el.disabled = true;
        try { await api('ride.cancel', { id }); go(''); } catch (e) { el.disabled = false; fail(e); }
      },
    };
    await load();
    S.timers.push(setInterval(load, 6000));
  }

  // Поездка: статус, торг, точка посадки и чат с офлайн-очередью.
  async function viewTrip(id, as) {
    const st = { data: null, msgs: [], lastId: 0 };
    app.classList.add('full');
    mount(back('#/', t('home')) + '<div id="head"><div class="spin">' + esc(t('loading')) + '</div></div><div id="status"></div>' +
      '<div class="chat" id="chat" aria-live="polite"></div><div id="tools"></div>');
    function drawHead() {
      const { booking: b, other: o, car } = st.data;
      app.querySelector('#head').innerHTML = '<div class="card" style="gap:4px"><div class="spread"><span class="title">' + esc(o.name) + ' ' + ratingLine(o) + '</span>' +
        (b.pickupEta ? '<span style="font-weight:700;color:var(--accent)">~' + fmtTime(b.pickupEta) + '</span>' : '') + '</div>' +
        '<div class="small">' + (car ? esc(carText(car)) + (car.plate ? ' · <b>' + esc(car.plate) + '</b>' : '') + ' · ' : '') + b.price + ' ' + esc(t('uah')) +
        (b.luggage ? ' · ' + esc(t('luggage_short', { x: t('lug_' + b.luggage).toLowerCase() })) : '') + '</div>' +
        (b.walkM ? '<div class="small" style="color:var(--accent);font-weight:600">' + esc(t(b.iAmDriver ? 'meet_driver' : 'meet_walk', { m: b.walkM })) + '</div>' : '') +
        '<div class="small">' + esc(t('pickup')) + ': ' + esc(b.pickup.note || '—') + ' <button class="btn link" style="min-height:32px;font-size:14px" data-act="showPickup">' + esc(t('show_on_map')) + '</button></div>' +
        (b.pickup.photoId ? '<button class="zoom" data-act="zoom" aria-label="' + esc(t('pickup_photo')) + '"><img class="photo mini" alt="' + esc(t('pickup_photo')) + '" hidden data-photo="' + esc(b.pickup.photoId) + '"></button>' : '') + '</div>';
      hydratePhotos(app.querySelector('#head'));
    }
    function drawStatus() {
      const b = st.data.booking;
      let h = '';
      if (b.status === 'pending') h = b.iAmDriver
        ? '<div class="btns"><button class="btn" data-act="acc">' + esc(t('take')) + '</button><button class="btn line" data-act="dec">' + esc(t('decline')) + '</button></div>'
        : '<div class="info">' + esc(t('wait_driver')) + '</div>';
      else if (b.status === 'countered') h = b.iAmDriver
        ? '<div class="info">' + esc(t('you_offered', { p: b.counterPrice })) + '</div>'
        : '<div class="card"><b>' + esc(t('driver_offers', { p: b.counterPrice })) + '</b><div class="btns"><button class="btn" data-act="ansYes">' + esc(t('agree')) + '</button><button class="btn line" data-act="ansNo">' + esc(t('refuse')) + '</button></div></div>';
      else if (b.status === 'accepted') h = '<div class="warn" style="font-size:13px;padding:10px 12px">' + esc(t('alarm_chat')) + '</div>';
      else if (b.status === 'done') h = b.reviewed ? '<div class="info">' + esc(t('trip_done')) + '</div>' : '<a class="btn" href="#/rate/' + b.id + '">' + esc(t('please_rate')) + '</a>';
      else h = '<div class="warn">' + esc(t('st_' + b.status)) + '</div>';
      app.querySelector('#status').innerHTML = h;
    }
    function msgHtml(m, pending) {
      let body = '';
      if (m.kind === 'text') body = esc(m.text);
      else if (m.kind === 'arrived') body = '<b>' + esc(t('i_am_here')) + '</b>';
      else if (m.kind === 'geo') body = '<b>' + esc(t('geo')) + '</b><span class="meta">' + esc(t('geo_meta', { acc: m.accuracy ? Math.round(m.accuracy) : '?', time: fmtTime(m.takenAt || m.createdAt || Date.now()) })) + '</span>' +
        (m.suspicious ? '<span class="alert">' + esc(t('geo_suspicious')) + '</span>' : '') +
        '<button class="btn link" style="min-height:32px;align-self:flex-start" data-act="showGeo" data-lat="' + m.lat + '" data-lng="' + m.lng + '">' + esc(t('show_on_map')) + '</button>';
      else if (m.kind === 'photo') body = pending ? '<img class="photo" alt="' + esc(t('photo')) + '" src="' + m.photo + '">' : '<img class="photo" alt="' + esc(t('photo')) + '" hidden data-photo="' + esc(m.photoId) + '"><span class="meta">' + esc(t('photo')) + '</span>';
      const time = pending ? t('pending_net') : fmtTime(m.createdAt);
      return '<div class="msg ' + (m.mine || pending ? 'me' : 'them') + (pending ? ' pending' : '') + '">' + body + '<span class="meta">' + esc(time) + '</span></div>';
    }
    function drawChat() {
      const el = app.querySelector('#chat');
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      const box = LS.get('outbox', []).filter((x) => x.bookingId === id);
      const sentIds = new Set(st.msgs.map((m) => m.clientId));
      el.innerHTML = (st.msgs.length || box.length ? '' : '<p class="small center">' + esc(t('chat_empty')) + '</p>') +
        st.msgs.map((m) => msgHtml(m, false)).join('') + box.filter((x) => !sentIds.has(x.clientId)).map((m) => msgHtml(m, true)).join('');
      hydratePhotos(el);
      if (nearBottom) el.scrollTop = el.scrollHeight;
    }
    function drawTools() {
      const b = st.data.booking, o = st.data.other;
      const active = ['pending', 'countered', 'accepted'].includes(b.status);
      const tools = app.querySelector('#tools');
      if (tools.dataset.state === b.status + (o.phone || '')) return; // не трогаем поле ввода без нужды
      tools.dataset.state = b.status + (o.phone || '');
      tools.innerHTML = active
        ? '<div style="display:flex;flex-direction:column;gap:8px">' +
          '<div class="btns"><button class="btn small" data-act="here">' + esc(t('i_am_here')) + '</button><button class="btn small" data-act="sendPhoto">' + esc(t('photo_place')) + '</button><button class="btn small" data-act="sendGeo">' + esc(t('geo')) + '</button></div>' +
          '<div class="row"><input class="in" id="msg" aria-label="' + esc(t('message')) + '" placeholder="' + esc(t('message')) + '" maxlength="500" data-bind="chat.' + id + '" value="' + esc(S.draft.chat[id] || '') + '">' +
          '<button class="btn" style="width:48px;padding:0" data-act="send" aria-label="' + esc(t('send')) + '"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div>' +
          '<div class="spread">' + (o.phone ? '<a class="btn link" href="tel:' + esc(o.phone) + '">' + esc(t('call')) + '</a>' : '<span></span>') +
          (b.status === 'accepted' ? '<button class="btn link" data-act="finish">' + esc(t('trip_over')) + '</button>' : '') +
          '<button class="btn link" style="color:var(--bad)" data-act="cancel">' + esc(t('cancel')) + '</button></div></div>'
        : '';
    }
    async function load() {
      try {
        const d = await api('booking.get', { id, after: st.lastId, as: as || undefined });
        if (!st.data) { st.data = d; st.msgs = d.messages; drawHead(); } else {
          const changed = d.booking.status !== st.data.booking.status || (d.other.phone !== st.data.other.phone);
          st.data.booking = d.booking; st.data.other = d.other; st.data.car = d.car;
          st.msgs = st.msgs.concat(d.messages);
          if (changed) drawHead();
        }
        if (st.msgs.length) st.lastId = st.msgs[st.msgs.length - 1].id;
        LS.set('trip:' + id, { data: st.data, msgs: st.msgs.slice(-50) });
        drawStatus(); drawChat(); drawTools();
      } catch (e) {
        if (!st.data) {
          const cached = LS.get('trip:' + id, null); // нет сети — показываем то, что было
          if (cached) { st.data = cached.data; st.msgs = cached.msgs; drawHead(); drawStatus(); drawChat(); drawTools(); }
          else app.querySelector('#head').innerHTML = '<div class="warn">' + esc(errText(e)) + '</div>';
        }
      }
    }
    // Новое в очереди — сразу показываем; отправилось — подтягиваем с сервера, чтобы сообщение не мигало.
    S.onOutbox = (sent) => { if (!st.data) return; if (sent) load(); else drawChat(); };
    const respond = async (el, action) => {
      el.disabled = true;
      try { await api('booking.respond', { id, action }); haptic(); await load(); } catch (e) { el.disabled = false; fail(e); }
    };
    ACT = {
      acc(el) { respond(el, 'accept'); },
      dec(el) { respond(el, 'decline'); },
      async ansYes(el) { el.disabled = true; try { await api('booking.answer', { id, accept: true }); haptic(); await load(); } catch (e) { el.disabled = false; fail(e); } },
      async ansNo(el) { el.disabled = true; try { await api('booking.answer', { id, accept: false }); await load(); } catch (e) { el.disabled = false; fail(e); } },
      send() {
        const text = (S.draft.chat[id] || '').trim();
        if (!text) return;
        S.draft.chat[id] = ''; app.querySelector('#msg').value = '';
        queueMsg({ bookingId: id, kind: 'text', text });
      },
      here() { queueMsg({ bookingId: id, kind: 'arrived' }); haptic(); },
      async sendPhoto() { const ph = await pickPhoto(); if (ph) queueMsg({ bookingId: id, kind: 'photo', photo: ph }); },
      async sendGeo() {
        const g = await getGeo();
        if (g) queueMsg({ bookingId: id, kind: 'geo', lat: g.lat, lng: g.lng, accuracy: g.accuracy, takenAt: g.takenAt, suspicious: g.suspicious });
      },
      showGeo(el) { openMap({ center: { lat: Number(el.dataset.lat), lng: Number(el.dataset.lng) }, readOnly: true }); },
      showPickup() { const b = st.data.booking; openMap({ center: b.meet || b.pickup, readOnly: true }); },
      zoom(el) {
        const img = el.querySelector('img');
        if (!img || !img.src) return;
        const sh = sheet('<img class="photo" style="max-height:70vh;object-fit:contain" alt="' + esc(t('pickup_photo')) + '" src="' + img.src + '"><button class="btn line" data-z="1">' + esc(t('close')) + '</button>');
        sh.el.querySelector('[data-z]').onclick = sh.close;
      },
      async finish(el) {
        el.disabled = true;
        try { await api('booking.finish', { id }); go('rate/' + id); } catch (e) { el.disabled = false; fail(e); }
      },
      async cancel(el) {
        if (!(await ask(t('cancel_trip_q')))) return;
        el.disabled = true;
        try { await api('booking.cancel', { id }); await load(); } catch (e) { el.disabled = false; fail(e); }
      },
    };
    await load();
    flush();
    S.timers.push(setInterval(load, 4000));
  }

  // Отзыв после поездки (обе стороны).
  async function viewRate(id, as) {
    mount('<div class="spin">' + esc(t('loading')) + '</div>');
    let d;
    try { d = await api('booking.get', { id, as: as || undefined }); } catch (e) { return mountError(e); }
    const b = d.booking, o = d.other;
    if (b.reviewed) { toast(t('already_rated')); return go(''); }
    const r = S.draft.rate[id] || (S.draft.rate[id] = { stars: 5, tags: {}, text: '', block: false, complaint: false, ctext: '' });
    const good = b.iAmDriver ? ['on_time', 'polite', 'easy_to_find'] : ['on_time', 'polite', 'safe_driving', 'clean_car'];
    const bad = b.iAmDriver ? ['late', 'rude', 'no_show', 'hard_to_find'] : ['late', 'rude', 'dangerous', 'price_up'];
    const chips = (list, isBad) => '<div class="wrap">' + list.map((x) => '<button class="chip' + (isBad ? ' bad' : '') + '" data-act="tag" data-v="' + x + '" aria-pressed="' + !!r.tags[x] + '">' + esc(t('tag_' + x)) + '</button>').join('') + '</div>';
    mount('<h1 style="margin-top:12px">' + esc(t('how_was')) + '</h1><p class="sub">' + esc(o.name + ' · ' + (b.iAmDriver ? b.dropLabel : b.fromLabel + ' → ' + b.toLabel) + ' · ' + b.price + ' ' + t('uah')) + '</p>' +
      '<div class="row" style="gap:4px">' + [1, 2, 3, 4, 5].map((n) => '<button data-act="star" data-v="' + n + '" aria-label="' + esc(t('stars_n', { n })) + '" aria-pressed="' + (n === r.stars) + '" style="width:52px;height:52px;border:0;background:none;padding:0"><svg viewBox="0 0 24 24" width="40" height="40" aria-hidden="true"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z" fill="' + (n <= r.stars ? '#C98F00' : 'var(--line)') + '"/></svg></button>').join('') + '</div>' +
      '<b style="font-size:14px">' + esc(t('liked')) + '</b>' + chips(good, false) +
      '<b style="font-size:14px">' + esc(t('not_ok')) + '</b>' + chips(bad, true) +
      '<textarea class="in" rows="2" aria-label="' + esc(t('review')) + '" placeholder="' + esc(t('review_ph')) + '" data-bind="rate.' + id + '.text">' + esc(r.text) + '</textarea>' +
      '<label class="check"><input type="checkbox" data-bind-check="rate.' + id + '.block"' + (r.block ? ' checked' : '') + '>' + esc(t(b.iAmDriver ? 'block_passenger' : 'block_driver')) + '</label>' +
      '<div class="info">' + esc(t('review_fair')) + '</div>' +
      (r.complaint ? '<textarea class="in" rows="3" aria-label="' + esc(t('complaint')) + '" placeholder="' + esc(t('complaint_ph')) + '" data-bind="rate.' + id + '.ctext">' + esc(r.ctext) + '</textarea><button class="btn danger" data-act="sendComplaint">' + esc(t('complaint_send')) + '</button>' : '') +
      '<div class="btns push"><button class="btn big" style="flex:2" data-act="submit">' + esc(t('send')) + '</button>' +
      (r.complaint ? '' : '<button class="btn big danger" data-act="complain">' + esc(t('complaint')) + '</button>') + '</div>');
    ACT = {
      star(el) { r.stars = Number(el.dataset.v); rerender(); },
      tag(el) { r.tags[el.dataset.v] = !r.tags[el.dataset.v]; rerender(); },
      complain() { r.complaint = true; rerender(); },
      async sendComplaint(el) {
        el.disabled = true;
        try { await api('complaint.create', { bookingId: id, text: r.ctext }); toast(t('complaint_ok')); r.complaint = false; rerender(); } catch (e) { el.disabled = false; fail(e); }
      },
      async submit(el) {
        el.disabled = true;
        try {
          await api('review.create', { bookingId: id, stars: r.stars, tags: Object.keys(r.tags).filter((k) => r.tags[k]), text: r.text, block: r.block });
          haptic(); toast(t('thanks')); go('');
        } catch (e) { el.disabled = false; fail(e); }
      },
    };
  }

  // Администратор: статистика, жалобы, группы, режим тестирования.
  async function viewAdmin() {
    if (!S.me) { try { await loadMe(); } catch (e) { return mountError(e); } }
    if (!S.me.admin) return go('');
    mount(back('#/') + '<h1>' + esc(t('admin_panel')) + '</h1><div id="adm"><div class="spin">' + esc(t('loading')) + '</div></div>');
    let st, cm;
    try { [st, cm] = await Promise.all([api('admin.stats'), api('admin.complaints')]); } catch (e) { return mountError(e); }
    const g = S.me.groups || {};
    const tile = (label, value, sub) => '<div class="card tile"><span class="small">' + esc(label) + '</span><b class="big">' + esc(String(value)) + '</b>' + (sub ? '<span class="small">' + esc(sub) + '</span>' : '') + '</div>';
    const b = st.bookings, u = st.users;
    const conv = b.d7 ? Math.round((b.done_7d / b.d7) * 100) : 0;
    const maxH = Math.max(1, ...st.byHour);
    const mapsPct = Math.min(100, Math.round((st.maps.today / st.maps.limit) * 100));
    const funnel = [['f_requests', b.d7], ['f_accepted', b.accepted_7d], ['f_done', b.done_7d]];
    const maxF = Math.max(1, b.d7);
    app.querySelector('#adm').outerHTML =
      '<div class="grid2">' +
      tile(t('s_users'), u.total, t('s_users_sub', { reg: u.registered, drv: u.drivers })) +
      tile(t('s_new'), u.new_today, t('s_7d', { n: u.new_7d })) +
      tile(t('s_active'), u.active_24h, t('s_7d', { n: u.active_7d })) +
      tile(t('s_rides'), st.rides.today, t('s_7d', { n: st.rides.d7 })) +
      tile(t('s_rating'), st.rating.avg == null ? '—' : fmt1(st.rating.avg), plural(st.rating.reviews, 'reviews')) +
      tile(t('s_complaints'), st.complaints7d, t('s_paused', { n: u.paused })) + '</div>' +
      '<div class="card"><b>' + esc(t('s_funnel')) + '</b>' + funnel.map(([k, n]) =>
        '<div class="bar"><span class="small">' + esc(t(k)) + '</span><span class="track"><span style="width:' + Math.round((n / maxF) * 100) + '%"></span></span><b>' + n + '</b></div>').join('') +
      '<span class="small">' + esc(t('s_conv', { p: conv, c: b.cancelled_7d, e: b.expired_7d, d: b.declined_7d })) + '</span></div>' +
      '<div class="card"><b>' + esc(t('s_peak')) + '</b><div class="hours" role="img" aria-label="' + esc(t('s_peak')) + '">' +
      st.byHour.map((n, h) => '<span title="' + h + ':00 — ' + n + '"><i style="height:' + Math.round((n / maxH) * 100) + '%"></i></span>').join('') + '</div>' +
      '<div class="spread small"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div></div>' +
      '<div class="card"><b>' + esc(t('s_maps')) + '</b><div class="bar"><span class="track"><span style="width:' + mapsPct + '%"></span></span><b>' + st.maps.today + ' / ' + st.maps.limit + '</b></div></div>' +
      '<div class="card"><b>' + esc(t('a_complaints')) + '</b>' + (cm.complaints.length ? cm.complaints.map((c) =>
        '<div class="cmp"><div class="spread"><span><b>' + esc(c.target) + '</b> <span class="small">id ' + c.target_id + ' · ' + esc(t('a_n30', { n: c.n30 })) + '</span></span>' +
        '<button class="btn small" data-act="' + (c.paused ? 'unpause' : 'pause') + '" data-id="' + c.target_id + '">' + esc(t(c.paused ? 'a_unpause' : 'a_pause')) + '</button></div>' +
        '<span class="small">' + esc(t('a_from', { name: c.author })) + ' · ' + fmtTime(c.created_at) + '</span><span>' + esc(c.text || '—') + '</span></div>').join('')
        : '<p class="small">' + esc(t('a_no_complaints')) + '</p>') + '</div>' +
      '<div class="card"><b>' + esc(t('a_groups')) + '</b>' +
      ['all', 'drivers', 'passengers'].map((k) => '<label class="f">' + esc(t('group_' + k)) + '<input class="in" id="g-' + k + '" placeholder="https://t.me/…" value="' + esc(g[k] || '') + '"></label>').join('') +
      '<button class="btn" data-act="saveGroups">' + esc(t('save')) + '</button></div>' +
      '<div class="card"><b>' + esc(t('a_test')) + '</b><span class="small">' + esc(t('a_test_note')) + '</span>' +
      '<button class="btn ' + (S.me.testMode ? '' : 'ghost') + '" data-act="testMode">' + esc(t(S.me.testMode ? 'a_test_off' : 'a_test_on')) + '</button></div>' +
      '<p class="small">' + esc(t('a_bot_note')) + '</p>';
    ACT = {
      async pause(el) { try { await api('admin.user', { userId: Number(el.dataset.id), action: 'pause' }); rerender(); } catch (e) { fail(e); } },
      async unpause(el) { try { await api('admin.user', { userId: Number(el.dataset.id), action: 'unpause' }); rerender(); } catch (e) { fail(e); } },
      async saveGroups(el) {
        el.disabled = true;
        const v = (k) => document.getElementById('g-' + k).value.trim();
        try { await api('admin.groups', { all: v('all'), drivers: v('drivers'), passengers: v('passengers') }); await loadMe(); toast(t('saved')); } catch (e) { fail(e); }
        el.disabled = false;
      },
      async testMode() { try { await api('admin.testMode', { on: !S.me.testMode }); await loadMe(); rerender(); } catch (e) { fail(e); } },
    };
  }

  // Политика конфиденциальности: коротко и по делу.
  function viewPrivacy() {
    mount(back('#/register') + '<h1>' + esc(t('privacy')) + '</h1>' +
      ['pp_what', 'pp_who', 'pp_keep', 'pp_never', 'pp_delete'].map((k) => '<div class="card"><b>' + esc(t(k + '_h')) + '</b><p class="small" style="font-size:15px">' + esc(t(k)) + '</p></div>').join(''));
  }

  // Мои точки.
  async function viewPlaces() {
    if (!S.me) { try { await loadMe(); } catch (e) { return mountError(e); } }
    const places = S.me.places || [];
    mount(back('#/') + '<h1>' + esc(t('my_places')) + '</h1><p class="sub">' + esc(t('places_why')) + '</p>' +
      '<div class="list">' + (places.length ? places.map((p) => '<div class="card"><div class="row"><div class="thumb">' +
        (p.photo_id ? '<img alt="" hidden data-photo="' + esc(p.photo_id) + '">' : pinIcon()) + '</div><div style="display:flex;flex-direction:column;gap:2px;min-width:0"><b>' + esc(p.title) + '</b><span class="small">' + esc(p.note) + '</span></div></div>' +
        '<div class="btns"><a class="btn small" href="#/place/' + p.id + '">' + esc(t('edit')) + '</a><button class="btn small" style="color:var(--bad)" data-act="del" data-id="' + p.id + '">' + esc(t('delete')) + '</button></div></div>').join('')
        : '<div class="empty">' + esc(t('no_places')) + '</div>') + '</div>' +
      '<a class="btn big push" href="#/place/new">' + esc(t('place_add')) + '</a>');
    hydratePhotos();
    // Фото своих точек кешируем на телефоне — они нужны, когда нет сети.
    places.forEach(async (p) => { if (p.photo_id && !LS.get('ph:' + p.photo_id, null)) { try { LS.set('ph:' + p.photo_id, await photoUrl(p.photo_id)); } catch (_) {} } });
    ACT = {
      async del(el) {
        if (!(await ask(t('delete_q')))) return;
        try { await api('place.delete', { id: el.dataset.id }); await loadMe(); rerender(); } catch (e) { fail(e); }
      },
    };
  }

  async function viewPlace(pid) {
    if (!S.me) { try { await loadMe(); } catch (e) { return mountError(e); } }
    const d = S.draft.place;
    if (d.forId !== pid) {
      const p = (S.me.places || []).find((x) => x.id === pid);
      S.draft.place = p ? { forId: pid, pt: { lat: p.lat, lng: p.lng, label: p.title, note: p.note, photoId: p.photo_id } } : { forId: pid, pt: {} };
    }
    const pd = S.draft.place.pt;
    mount(back('#/places') + '<h1>' + esc(pid === 'new' ? t('place_add') : t('edit')) + '</h1>' +
      pointField('place.pt', t('place_where'), { label: true, note: true }) +
      '<div class="info">' + esc(t('place_tip')) + '</div>' +
      '<button class="btn big push" data-act="save">' + esc(t('save')) + '</button>');
    hydratePhotos();
    ACT = Object.assign({}, pointActs, {
      async save(el) {
        const pd = S.draft.place.pt; // берём свежие данные: точка могла смениться после отрисовки
        if (!hasPt(pd)) return toast(t('need_point'));
        el.disabled = true;
        try {
          const r = await api('place.save', {
            id: pid === 'new' ? undefined : pid, title: pd.label || t('home_place'), note: pd.note || '',
            lat: pd.lat, lng: pd.lng, photo: pd.photo || undefined, keepPhotoId: pd.photo ? undefined : pd.photoId || undefined,
          });
          if (pd.photo && r.photoId) LS.set('ph:' + r.photoId, pd.photo);
          S.draft.place = {};
          await loadMe(); haptic(); history.back();
        } catch (e) { el.disabled = false; fail(e); }
      },
    });
  }

  // ───────── роутер ─────────
  const routes = { admin: viewAdmin, privacy: viewPrivacy, '': viewHome, register: viewRegister, request: viewRequest, matches: viewMatches, drive: viewDrive, ride: viewRide, trip: viewTrip, rate: viewRate, places: viewPlaces, place: viewPlace };
  let current = null;
  function go(path) { location.hash = '#/' + path; }
  function mount(html) { app.innerHTML = html; }
  function mountError(e) {
    mount('<div class="warn" style="margin-top:24px">' + esc(errText(e)) + '</div><button class="btn line" data-act="retry">' + esc(t('retry')) + '</button>');
    ACT = { retry: rerender };
  }
  function parse() { const parts = location.hash.replace(/^#\/?/, '').split('/'); return { name: parts[0] || '', args: parts.slice(1) }; }
  async function render() {
    S.timers.forEach(clearInterval); S.timers = []; S.onOutbox = null; ACT = {};
    document.querySelectorAll('.sheet').forEach((x) => x.remove());
    hideTopMap();
    app.classList.remove('full');
    document.documentElement.lang = lang;
    const r = parse();
    current = r;
    if (tg && tg.BackButton) { try { if (r.name) tg.BackButton.show(); else tg.BackButton.hide(); } catch (_) {} }
    const view = routes[r.name] || viewHome;
    if (r.name && !['register', 'place', 'places', 'privacy'].includes(r.name) && S.me && !S.me.user.registered) return go('register');
    window.scrollTo(0, 0);
    try { await view(...r.args); } catch (e) { mountError(e); }
  }
  // Перерисовать текущий экран, сохранив введённые данные (они живут в S.draft).
  function rerender() {
    const r = current || parse();
    const y = window.scrollY;
    if (r.name === 'trip') return;
    Promise.resolve((routes[r.name] || viewHome)(...r.args)).then(() => window.scrollTo(0, y));
  }

  // Делегирование событий: кнопки с data-act и поля с data-bind.
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.closest('.sheet')) return;
    const fn = ACT[el.dataset.act];
    if (fn) { e.preventDefault(); fn(el, e); }
  });
  const onField = (e) => {
    const el = e.target;
    if (el.dataset.geo && e.type === 'input') onGeoInput(el);
    if (el.dataset.bind) set(el.dataset.bind, el.value);
    if (el.dataset.bind === 'reg.make') { const dl = document.getElementById('dl-models'); if (dl) dl.innerHTML = modelOptions(el.value.trim()); }
    if (el.dataset.bindCheck) set(el.dataset.bindCheck, el.checked);
  };
  document.addEventListener('input', onField);
  // Ушли из поля адреса — прячем подсказки (с паузой, чтобы успел сработать выбор подсказки).
  document.addEventListener('focusout', (e) => {
    const el = e.target;
    if (!el.dataset || !el.dataset.geo) return;
    setTimeout(() => { const box = document.getElementById('sug-' + el.dataset.geo.replace(/\W/g, '-')); if (box && !box.contains(document.activeElement)) box.innerHTML = ''; }, 250);
  });
  document.addEventListener('change', onField);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'msg' && ACT.send) { e.preventDefault(); ACT.send(); }
  });
  window.addEventListener('hashchange', render);

  // ───────── темы: светлая/тёмная как в Telegram и сезонный цвет ─────────
  function applyTheme() {
    const theme = LS.get('theme', 'auto'), accent = LS.get('accent', 'auto');
    const dark = theme === 'dark' || (theme === 'auto' && (tg ? tg.colorScheme === 'dark'
      : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)));
    const b = document.body;
    b.className = b.className.replace(/\bs-\w+/g, '').trim();
    b.classList.add('s-' + (accent === 'auto' ? season() : accent));
    b.classList.toggle('dark', dark);
    if (tg) {
      try {
        const bg = getComputedStyle(b).getPropertyValue('--bg').trim();
        if (tg.setHeaderColor) tg.setHeaderColor(bg);
        if (tg.setBackgroundColor) tg.setBackgroundColor(bg);
      } catch (_) {}
    }
  }

  // ───────── запуск ─────────
  applyTheme();
  if (tg && tg.onEvent) tg.onEvent('themeChanged', applyTheme);
  if (tg) {
    try {
      tg.ready(); tg.expand();
      if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
      tg.BackButton.onClick(() => history.back());
      const sp = tg.initDataUnsafe && tg.initDataUnsafe.start_param; // переход по ссылке из уведомления
      if (sp && !location.hash) location.hash = '#/' + sp.replace(/_/g, '/');
    } catch (_) {}
  }
  if (!initData) {
    mount('<div class="hero"><h1>' + esc(t('app_name')) + '</h1><p>' + esc(t('open_in_tg')) + '</p></div>');
  } else {
    render();
    flush();
  }
})();
