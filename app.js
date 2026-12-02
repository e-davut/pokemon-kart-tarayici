"use strict";

/* ------------------------------------------------------------------ utils */

const $ = (selector) => document.querySelector(selector);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

let toastTimer = null;
function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add("hidden"), 2600);
}

const VARIANT_LABELS = {
  normal: "Normal",
  holofoil: "Holo",
  reverseHolofoil: "Reverse Holo",
  "1stEditionHolofoil": "1st Ed. Holo",
  "1stEditionNormal": "1st Ed.",
  unlimitedHolofoil: "Unlimited Holo",
  unlimited: "Unlimited",
  unknown: "Bilinmiyor",
};

const VARIANT_ORDER = [
  "normal",
  "holofoil",
  "reverseHolofoil",
  "1stEditionHolofoil",
  "1stEditionNormal",
  "unlimitedHolofoil",
  "unlimited",
];

function variantLabel(key) {
  if (!key) return VARIANT_LABELS.unknown;
  if (VARIANT_LABELS[key]) return VARIANT_LABELS[key];
  return key
    .replace(/([A-Z])/g, " $1")
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/holo foil/i, "Holo Foil")
    .trim();
}

/* ---------------------------------------------------------------- store v2 */

const STORE_KEY = "pk.collection.v2";
const LEGACY_KEY = "pk.collection.v1";
const GROUPBY_KEY = "pk.groupby";

function uid() {
  return "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function normalizeEntry(item) {
  return {
    id: item.id,
    variant: typeof item.variant === "string" ? item.variant : "unknown",
    qty: Math.max(1, Math.floor(Number(item.qty) || 1)),
    addedAt: Number(item.addedAt) || Date.now(),
  };
}

function normalizeDeck(deck) {
  return {
    id: typeof deck.id === "string" && deck.id ? deck.id : uid(),
    name: typeof deck.name === "string" && deck.name.trim() ? deck.name.trim() : "Deste",
    createdAt: Number(deck.createdAt) || Date.now(),
    cards: Array.isArray(deck.cards)
      ? deck.cards
          .filter((c) => c && typeof c.id === "string")
          .map((c) => ({ id: c.id, qty: Math.max(1, Math.floor(Number(c.qty) || 1)) }))
      : [],
  };
}

function persistStore(store) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    /* storage may be unavailable; ignore */
  }
}

function loadStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.entries)) {
        return {
          entries: parsed.entries
            .filter((e) => e && typeof e.id === "string")
            .map(normalizeEntry),
          decks: Array.isArray(parsed.decks) ? parsed.decks.map(normalizeDeck) : [],
        };
      }
    }
    const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || "[]");
    if (Array.isArray(legacy) && legacy.length) {
      const store = {
        entries: legacy
          .filter((id) => typeof id === "string")
          .map((id) => ({ id, variant: "unknown", qty: 1, addedAt: Date.now() })),
        decks: [],
      };
      persistStore(store);
      return store;
    }
  } catch {
    /* fall through to empty store */
  }
  return { entries: [], decks: [] };
}

const state = {
  store: loadStore(),
  cardCache: new Map(),
  currentDeckId: null,
  groupBy: (() => {
    try {
      return localStorage.getItem(GROUPBY_KEY) || "name";
    } catch {
      return "name";
    }
  })(),
  lastScan: null,
};

function saveStore() {
  persistStore(state.store);
}

function findEntry(id, variant) {
  return state.store.entries.find((e) => e.id === id && e.variant === variant);
}

function addToCollection(card, variant, qty) {
  const v = variant || "unknown";
  const amount = Math.max(1, Math.floor(Number(qty) || 1));
  if (card) state.cardCache.set(card.id, card);
  const existing = findEntry(card.id, v);
  if (existing) existing.qty += amount;
  else state.store.entries.push({ id: card.id, variant: v, qty: amount, addedAt: Date.now() });
  saveStore();
  return findEntry(card.id, v);
}

function changeEntryQty(entry, delta) {
  entry.qty += delta;
  if (entry.qty <= 0) {
    state.store.entries = state.store.entries.filter((e) => e !== entry);
  }
  saveStore();
}

function removeEntry(entry) {
  state.store.entries = state.store.entries.filter((e) => e !== entry);
  saveStore();
}

/* --------------------------------------------------------------- variants */

function availableVariants(card) {
  const keys = Object.keys((card.tcgplayer && card.tcgplayer.prices) || {});
  const ordered = VARIANT_ORDER.filter((k) => keys.includes(k)).concat(
    keys.filter((k) => !VARIANT_ORDER.includes(k)).sort()
  );
  if (!ordered.includes("unknown")) ordered.push("unknown");
  return ordered;
}

function variantMarket(card, variant) {
  if (!card) return null;
  const prices = (card.tcgplayer && card.tcgplayer.prices) || {};
  const entry = variant && prices[variant];
  if (entry && entry.market != null) return entry.market;
  return bestMarketPrice(card);
}

/* ---------------------------------------------------------------- prices */

function formatMoney(value, symbol) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return `${symbol}${Number(value).toFixed(2)}`;
}

function priceRows(card) {
  const rows = [];
  const tcg = (card.tcgplayer && card.tcgplayer.prices) || {};
  for (const [variant, prices] of Object.entries(tcg)) {
    if (!prices || prices.market == null) continue;
    const low = formatMoney(prices.low, "$");
    const high = formatMoney(prices.high, "$");
    rows.push({
      label: `TCGplayer · ${variantLabel(variant)}`,
      value: formatMoney(prices.market, "$"),
      sub: low && high ? `${low} – ${high}` : null,
    });
  }
  const cm = (card.cardmarket && card.cardmarket.prices) || {};
  if (cm.trendPrice != null) {
    rows.push({ label: "Cardmarket · Trend", value: formatMoney(cm.trendPrice, "€"), sub: null });
  } else if (cm.averageSellPrice != null) {
    rows.push({ label: "Cardmarket · Ortalama", value: formatMoney(cm.averageSellPrice, "€"), sub: null });
  }
  if (cm.lowPrice != null) {
    rows.push({ label: "Cardmarket · En düşük", value: formatMoney(cm.lowPrice, "€"), sub: null });
  }
  return rows;
}

function bestMarketPrice(card) {
  const tcg = (card.tcgplayer && card.tcgplayer.prices) || {};
  let best = null;
  for (const prices of Object.values(tcg)) {
    if (prices && prices.market != null && (best == null || prices.market > best)) {
      best = prices.market;
    }
  }
  return best;
}

function renderPriceList(card) {
  const rows = priceRows(card);
  const wrap = el("div", "prices");
  if (!rows.length) {
    const line = el("div", "price-row");
    line.append(el("span", "price-label", "Fiyat verisi yok"));
    wrap.append(line);
    return wrap;
  }
  for (const row of rows.slice(0, 4)) {
    const line = el("div", "price-row");
    line.append(el("span", "price-label", row.label));
    const value = el("span", "price-value", row.value);
    if (row.sub) value.append(el("small", null, ` ${row.sub}`));
    line.append(value);
    wrap.append(line);
  }
  return wrap;
}

function ebayUrl(card) {
  const query = [card.name, card.set && card.set.name, card.number]
    .filter(Boolean)
    .join(" ");
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(query)}`;
}

/* ------------------------------------------------------- data accessors */

function isLocalEngine() {
  return !!(window.PK_LOCAL_ENGINE && window.PKEngine && window.PKEngine.isReady());
}

async function fetchCardsByIds(ids) {
  if (isLocalEngine()) {
    if (window.PKEngine.ensurePrices) await window.PKEngine.ensurePrices();
    return ids.map((id) => window.PKEngine.getCard(id)).filter(Boolean);
  }
  const resp = await fetch(`/api/cards?ids=${encodeURIComponent(ids.join(","))}`);
  if (!resp.ok) throw new Error(`Sunucu hatası (${resp.status})`);
  return (await resp.json()).cards || [];
}

async function searchCardsByQuery(query, limit) {
  if (isLocalEngine()) {
    if (window.PKEngine.ensurePrices) await window.PKEngine.ensurePrices();
    return window.PKEngine.searchCards(query, limit);
  }
  const resp = await fetch(`/api/cards?q=${encodeURIComponent(query)}&limit=${limit}`);
  if (!resp.ok) throw new Error(`Sunucu hatası (${resp.status})`);
  return (await resp.json()).cards || [];
}

async function ensureCards(ids) {
  const missing = [...new Set(ids)].filter((id) => !state.cardCache.has(id));
  if (missing.length) {
    const cards = await fetchCardsByIds(missing);
    for (const card of cards) state.cardCache.set(card.id, card);
  }
  return state.cardCache;
}

function thumbImg(card, className) {
  const img = el("img", className);
  img.loading = "lazy";
  img.alt = card.name || "kart";
  if (card.images && card.images.small) img.src = card.images.small;
  return img;
}

/* ------------------------------------------------------------------ scan */

function setScanning(active, label) {
  const node = $("#scan-status");
  node.classList.toggle("hidden", !active);
  if (label) node.lastElementChild.textContent = label;
}

function describeProgress(info) {
  if (!info) return "Motor hazırlanıyor…";
  switch (info.phase) {
    case "cards":
      return "Kart veritabanı yükleniyor…";
    case "download": {
      const mb = (info.loaded / 1048576).toFixed(1);
      const totalMb = info.total ? (info.total / 1048576).toFixed(1) : "?";
      return `Veri indiriliyor: ${info.label || ""} ${mb}/${totalMb} MB`;
    }
    case "model":
      return "Tanıma modeli yükleniyor…";
    case "coldet":
      return "Görüntü işleme hazırlanıyor…";
    case "ready":
      return "Hazır";
    default:
      return "Motor hazırlanıyor…";
  }
}

async function identifyFile(file, maxCards) {
  if (window.PK_LOCAL_ENGINE) {
    if (!window.PKEngine || !window.PKEngine.isReady()) {
      throw new Error("Motor henüz hazır değil, birkaç saniye sonra tekrar dene");
    }
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    return window.PKEngine.identifyCanvas(canvas, maxCards);
  }
  const form = new FormData();
  form.append("file", file);
  const resp = await fetch(`/api/identify?k=5&max_cards=${maxCards}`, {
    method: "POST",
    body: form,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.detail || `Sunucu hatası (${resp.status})`);
  }
  return resp.json();
}

function renderCardResult(candidates) {
  const card = candidates[0];
  state.cardCache.set(card.id, card);
  const wrap = el("div", "result-wrap");

  const article = el("article", "result");
  const thumbWrap = el("div", "result-thumb");
  thumbWrap.append(thumbImg(card, null));

  const info = el("div", "result-info");
  info.append(el("h3", "result-name", card.name || "Bilinmeyen kart"));
  const subParts = [
    card.set && card.set.name,
    card.number ? `#${card.number}` : null,
    card.rarity,
  ].filter(Boolean);
  info.append(el("p", "result-sub", subParts.join(" • ")));
  if (card.score != null) {
    info.append(el("span", "confidence", `Görsel benzerlik: %${Math.round(card.score * 100)}`));
  }
  info.append(renderPriceList(card));

  const variants = availableVariants(card);
  let selected = variants[0];
  const chips = el("div", "variant-chips");
  const countHint = el("span", "variant-badge");

  function refreshVariantState() {
    chips.querySelectorAll(".chip").forEach((chip) => {
      chip.classList.toggle("active", chip.dataset.variant === selected);
    });
    const existing = findEntry(card.id, selected);
    countHint.textContent = existing ? `Koleksiyonda ×${existing.qty}` : "";
  }

  for (const variant of variants) {
    const chip = el("button", "chip", variantLabel(variant));
    chip.dataset.variant = variant;
    chip.addEventListener("click", () => {
      selected = variant;
      refreshVariantState();
    });
    chips.append(chip);
  }
  info.append(chips);

  const actions = el("div", "result-actions");
  const addBtn = el("button", "btn primary small", "+ Koleksiyona Ekle");
  addBtn.addEventListener("click", () => {
    const entry = addToCollection(card, selected, 1);
    refreshVariantState();
    toast(`${card.name} · ${variantLabel(selected)} eklendi (×${entry.qty})`);
  });
  actions.append(addBtn);
  actions.append(countHint);

  const link = el("a", "ebay-link", "eBay'de ara ↗");
  link.href = ebayUrl(card);
  link.target = "_blank";
  link.rel = "noopener";
  actions.append(link);
  info.append(actions);
  refreshVariantState();

  article.append(thumbWrap, info);
  wrap.append(article);

  if (candidates.length > 1) {
    const details = el("details", "alts");
    details.append(el("summary", null, "Diğer olasılıklar"));
    const list = el("div", "alts-list");
    for (const alt of candidates.slice(1, 5)) {
      const row = el("div", "alt-row");
      row.append(thumbImg(alt, "alt-thumb"));
      const label = el("div", "alt-label");
      label.append(el("span", "alt-name", alt.name || "?"));
      const sub = [
        alt.set && alt.set.name,
        alt.number ? `#${alt.number}` : null,
        alt.score != null ? `%${Math.round(alt.score * 100)}` : null,
      ]
        .filter(Boolean)
        .join(" • ");
      label.append(el("span", "alt-sub", sub));
      row.append(label);
      list.append(row);
    }
    details.append(list);
    wrap.append(details);
  }
  return wrap;
}

function renderScanResults(results, note) {
  const root = $("#scan-results");
  root.replaceChildren();
  state.lastScan = results;

  const entries = Array.isArray(results) ? results : [];
  if (!entries.length) {
    root.append(el("p", "empty", "Hiç kart bulunamadı. Daha iyi ışık ve düz bir açıyla tekrar dene."));
    return;
  }
  if (note) root.append(el("p", "muted summary", note));
  for (const entry of entries) {
    const matches = entry.matches || entry;
    if (matches && matches.length) root.append(renderCardResult(matches));
  }
}

async function scanFile(file, binder) {
  setScanning(true);
  stopLive();
  $("#scan-results").replaceChildren();
  try {
    const maxCards = binder ? 9 : 12;
    const data = await identifyFile(file, maxCards);
    const count = data.detected || 0;
    const note = data.fallback_whole_frame
      ? `${count} kart eşleşti (kart sınırı bulunamadı, çerçevenin tamamı kullanıldı)`
      : `${count} kart algılandı`;
    renderScanResults(data.results, note);
  } catch (err) {
    toast(err.message || "Tarama başarısız oldu");
  } finally {
    setScanning(false);
  }
}

/* -------------------------------------------------------------- live scan */

const live = {
  stream: null,
  timer: null,
  busy: false,
  lastId: null,
  lastHits: 0,
};

function liveElements() {
  return {
    container: $("#live-container"),
    video: $("#live-video"),
    overlay: $("#live-overlay"),
    hint: $("#live-hint"),
  };
}

function clearOverlay() {
  const { overlay } = liveElements();
  overlay.getContext("2d").clearRect(0, 0, overlay.width, overlay.height);
}

async function startLive() {
  if (live.stream) return;
  if (window.PK_LOCAL_ENGINE && (!window.PKEngine || !window.PKEngine.isReady())) {
    toast("Motor henüz hazırlanıyor — birkaç saniye sonra tekrar dene");
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast("Kamera bu bağlantıda kullanılamıyor; sayfa https veya localhost üzerinden açılmalı.");
    return;
  }
  const { container, video, hint } = liveElements();
  try {
    live.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
      audio: false,
    });
  } catch (err) {
    toast(`Kameraya erişilemedi: ${err.message || err}`);
    return;
  }
  video.srcObject = live.stream;
  try { await video.play(); } catch { /* user gesture already happened */ }
  container.classList.remove("hidden");
  $("#scan-results").replaceChildren();
  hint.textContent = "Kartı çerçeveye al…";
  live.lastId = null;
  live.lastHits = 0;
  live.timer = setInterval(liveTick, 700);
}

function stopLive() {
  clearInterval(live.timer);
  live.timer = null;
  live.busy = false;
  if (live.stream) {
    for (const track of live.stream.getTracks()) track.stop();
    live.stream = null;
  }
  const { container, video } = liveElements();
  video.srcObject = null;
  container.classList.add("hidden");
  clearOverlay();
}

function resumeLiveLoop() {
  if (!live.stream) {
    startLive();
    return;
  }
  live.lastId = null;
  live.lastHits = 0;
  $("#live-hint").textContent = "Kartı çerçeveye al…";
  clearOverlay();
  if (!live.timer) live.timer = setInterval(liveTick, 700);
}

async function liveTick() {
  const { video, hint } = liveElements();
  if (live.busy || !live.stream || !video.videoWidth) return;
  live.busy = true;
  try {
    const scale = Math.min(1, 720 / video.videoWidth);
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    const frame = document.createElement("canvas");
    frame.width = width;
    frame.height = height;
    frame.getContext("2d").drawImage(video, 0, 0, width, height);

    let data;
    if (window.PK_LOCAL_ENGINE) {
      if (!window.PKEngine || !window.PKEngine.isReady()) return;
      data = await window.PKEngine.identifyCanvas(frame, 9);
    } else {
      const blob = await new Promise((resolve) => frame.toBlob(resolve, "image/jpeg", 0.65));
      if (!blob) return;
      const form = new FormData();
      form.append("file", blob, "frame.jpg");
      const resp = await fetch("/api/identify?k=3&max_cards=9", { method: "POST", body: form });
      if (!resp.ok) return;
      data = await resp.json();
    }
    drawOverlay(data.results || [], width, height);

    let best = null;
    for (const entry of data.results || []) {
      if (!entry.quad) continue; // live mode only trusts located cards
      const match = entry.matches && entry.matches[0];
      if (match && (!best || (match.score || 0) > (best.score || 0))) best = match;
    }

    if (!best) {
      hint.textContent = "Kart aranıyor…";
      live.lastId = null;
      live.lastHits = 0;
      return;
    }

    if (best.id === live.lastId) live.lastHits += 1;
    else { live.lastId = best.id; live.lastHits = 1; }

    const confidence = Math.round((best.score || 0) * 100);
    hint.textContent = `${best.name} · ${best.set ? best.set.name : ""} · benzerlik %${confidence}`;

    if (live.lastHits >= 2 && (best.score || 0) >= 0.8) {
      clearInterval(live.timer);
      live.timer = null;
      if (navigator.vibrate) navigator.vibrate(80);
      renderScanResults(data.results, `${data.detected} kart algılandı · ${best.name} tanındı`);
      toast(`${best.name} tanındı — aşağıdan koleksiyona ekleyebilirsin`);
    }
  } catch {
    /* transient frame errors are ignored */
  } finally {
    live.busy = false;
  }
}

function drawOverlay(results, frameWidth, frameHeight) {
  const { video, overlay } = liveElements();
  const ctx = overlay.getContext("2d");
  const displayWidth = overlay.clientWidth || video.clientWidth || frameWidth;
  const displayHeight = overlay.clientHeight || video.clientHeight || frameHeight;
  if (overlay.width !== displayWidth) overlay.width = displayWidth;
  if (overlay.height !== displayHeight) overlay.height = displayHeight;
  ctx.clearRect(0, 0, overlay.width, overlay.height);

  // object-fit: cover mapping from frame pixels to displayed video pixels
  const videoRatio = video.videoWidth / video.videoHeight;
  const displayRatio = displayWidth / displayHeight;
  let drawWidth = displayWidth;
  let drawHeight = displayHeight;
  let offsetX = 0;
  let offsetY = 0;
  if (videoRatio > displayRatio) {
    drawHeight = displayHeight;
    drawWidth = displayHeight * videoRatio;
    offsetX = (displayWidth - drawWidth) / 2;
  } else {
    drawWidth = displayWidth;
    drawHeight = displayWidth / videoRatio;
    offsetY = (displayHeight - drawHeight) / 2;
  }
  const sx = drawWidth / frameWidth;
  const sy = drawHeight / frameHeight;

  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(255, 203, 5, 0.95)";
  ctx.shadowColor = "rgba(0, 0, 0, 0.6)";
  ctx.shadowBlur = 6;
  for (const entry of results) {
    if (!entry.quad) continue;
    ctx.beginPath();
    entry.quad.forEach(([x, y], index) => {
      const px = offsetX + x * sx;
      const py = offsetY + y * sy;
      if (index === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.stroke();
  }
}

/* ------------------------------------------------- collection rendering */

function collectionEntryRow(entry) {
  const card = state.cardCache.get(entry.id);
  const row = el("div", "coll-row");
  if (!card) {
    const info = el("div", "coll-info");
    info.append(el("div", "coll-name", entry.id));
    info.append(el("div", "coll-sub", "Kart bilgisi yüklenemedi"));
    row.append(info);
    return row;
  }
  row.append(thumbImg(card, "coll-thumb"));

  const info = el("div", "coll-info");
  info.append(el("div", "coll-name", card.name || "?"));
  const sub = [card.set && card.set.name, card.number ? `#${card.number}` : null, card.rarity]
    .filter(Boolean)
    .join(" • ");
  info.append(el("div", "coll-sub", sub));

  const variantOptions = availableVariants(card);
  if (!variantOptions.includes(entry.variant)) variantOptions.push(entry.variant);
  const variantSelect = el("select", "variant-select");
  variantSelect.title = "Varyantı değiştir";
  for (const variant of variantOptions) {
    const option = el("option", null, variantLabel(variant));
    option.value = variant;
    if (variant === entry.variant) option.selected = true;
    variantSelect.append(option);
  }
  variantSelect.addEventListener("change", () => {
    const next = variantSelect.value;
    if (next === entry.variant) return;
    const existing = findEntry(entry.id, next);
    if (existing) {
      existing.qty += entry.qty;
      removeEntry(entry);
    } else {
      entry.variant = next;
    }
    saveStore();
    renderCollection();
    toast(`Varyant güncellendi: ${variantLabel(next)}`);
  });
  info.append(variantSelect);
  row.append(info);

  const qtyBox = el("div", "qty-box");
  const minus = el("button", "qty-btn", "−");
  minus.title = "Bir azalt";
  minus.addEventListener("click", () => {
    changeEntryQty(entry, -1);
    renderCollection();
  });
  const qty = el("span", "qty-value", String(entry.qty));
  const plus = el("button", "qty-btn", "+");
  plus.title = "Bir artır";
  plus.addEventListener("click", () => {
    changeEntryQty(entry, +1);
    renderCollection();
  });
  qtyBox.append(minus, qty, plus);
  row.append(qtyBox);

  const priceBox = el("div", "coll-price");
  const usd = variantMarket(card, entry.variant);
  const cm = (card.cardmarket && card.cardmarket.prices) || {};
  if (usd != null) priceBox.append(el("div", "usd", formatMoney(usd, "$")));
  if (cm.trendPrice != null) priceBox.append(el("div", "eur", formatMoney(cm.trendPrice, "€")));
  if (!priceBox.childElementCount) priceBox.append(el("div", "eur", "—"));
  row.append(priceBox);

  const removeBtn = el("button", "remove-btn", "✕");
  removeBtn.title = "Koleksiyondan çıkar";
  removeBtn.addEventListener("click", () => {
    removeEntry(entry);
    renderCollection();
    toast(`${card.name} çıkarıldı`);
  });
  row.append(removeBtn);
  return row;
}

function buildSetChips(entries, cardMap) {
  const perSet = new Map();
  for (const entry of entries) {
    const card = cardMap.get(entry.id);
    if (!card || !card.set) continue;
    const key = card.set.id;
    const group = perSet.get(key) || { name: card.set.name, unique: 0, qty: 0, usd: 0 };
    group.unique += 1;
    group.qty += entry.qty;
    const value = variantMarket(card, entry.variant);
    if (value != null) group.usd += value * entry.qty;
    perSet.set(key, group);
  }
  const wrap = el("div", "set-chips");
  const sorted = [...perSet.entries()].sort((a, b) =>
    String(a[1].name).localeCompare(String(b[1].name))
  );
  for (const [setId, group] of sorted) {
    const chip = el("button", "set-chip");
    chip.append(el("strong", null, group.name));
    chip.append(
      el("span", null, ` · ${group.unique} kart · ${group.qty} adet · $${group.usd.toFixed(2)}`)
    );
    chip.addEventListener("click", () => {
      $("#filter-set").value = setId;
      renderCollection();
    });
    wrap.append(chip);
  }
  return wrap;
}

async function renderCollection() {
  const list = $("#collection-list");
  const summary = $("#collection-summary");
  const setSummary = $("#collection-set-summary");
  list.replaceChildren();
  setSummary.replaceChildren();
  summary.textContent = "";

  const entries = state.store.entries.slice();
  if (!entries.length) {
    list.append(
      el("p", "empty", "Henüz kart eklemedin.\nTara sekmesinden bir kart tarayarak başla!")
    );
    return;
  }

  try {
    await ensureCards(entries.map((e) => e.id));
  } catch (err) {
    list.append(el("p", "empty", `Koleksiyon yüklenemedi: ${err.message}`));
    return;
  }
  const cardMap = state.cardCache;

  // set filter options
  const sets = new Map();
  for (const entry of entries) {
    const card = cardMap.get(entry.id);
    if (card && card.set && card.set.id) sets.set(card.set.id, card.set.name);
  }
  const setSelect = $("#filter-set");
  const previous = setSelect.value;
  setSelect.replaceChildren();
  const allOption = el("option", null, "Tüm setler");
  allOption.value = "";
  setSelect.append(allOption);
  for (const [setId, setName] of [...sets.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
    const option = el("option", null, setName);
    option.value = setId;
    setSelect.append(option);
  }
  if (sets.has(previous)) setSelect.value = previous;

  const nameQuery = $("#filter-name").value.trim().toLowerCase();
  const setFilter = setSelect.value;
  const filtered = entries.filter((entry) => {
    const card = cardMap.get(entry.id);
    if (!card) return false;
    if (nameQuery && !(card.name || "").toLowerCase().includes(nameQuery)) return false;
    if (setFilter && (!card.set || card.set.id !== setFilter)) return false;
    return true;
  });

  let totalQty = 0;
  let totalUsd = 0;
  for (const entry of filtered) {
    const card = cardMap.get(entry.id);
    totalQty += entry.qty;
    const value = variantMarket(card, entry.variant);
    if (value != null) totalUsd += value * entry.qty;
  }
  const filterNote =
    filtered.length !== entries.length ? ` (filtre: ${filtered.length}/${entries.length} kayıt)` : "";
  summary.textContent = `${
    new Set(filtered.map((e) => e.id)).size
  } farklı kart · ${totalQty} adet · tahmini toplam $${totalUsd.toFixed(2)}${filterNote}`;

  const setHeading = el("p", "muted summary", "Set özeti (dokun → filtrele)");
  setSummary.append(setHeading, buildSetChips(entries, cardMap));

  if (!filtered.length) {
    list.append(el("p", "empty", "Filtreye uyan kart yok."));
    return;
  }

  const groupBy = $("#group-by").value || "name";
  const groups = new Map();
  for (const entry of filtered) {
    const card = cardMap.get(entry.id);
    let key = "_all";
    let label = "Tüm kartlar";
    if (groupBy === "name") {
      key = card.name || "?";
      label = key;
    } else if (groupBy === "set") {
      key = (card.set && card.set.id) || "?";
      label = (card.set && card.set.name) || "?";
    }
    const group = groups.get(key) || { label, entries: [], qty: 0, usd: 0 };
    group.entries.push(entry);
    group.qty += entry.qty;
    const value = variantMarket(card, entry.variant);
    if (value != null) group.usd += value * entry.qty;
    groups.set(key, group);
  }

  const ordered = [...groups.entries()].sort((a, b) =>
    String(a[1].label).localeCompare(String(b[1].label))
  );
  for (const [, group] of ordered) {
    if (groupBy !== "flat") {
      const head = el("div", "group-head");
      head.append(el("strong", null, group.label));
      head.append(
        el("span", "muted", `${group.entries.length} kayıt · ${group.qty} adet · $${group.usd.toFixed(2)}`)
      );
      list.append(head);
    }
    group.entries.sort((a, b) => {
      const ca = cardMap.get(a.id);
      const cb = cardMap.get(b.id);
      const sa = String((ca && ca.set && ca.set.name) || "");
      const sb = String((cb && cb.set && cb.set.name) || "");
      if (sa !== sb) return sa.localeCompare(sb);
      return String((ca && ca.number) || "").localeCompare(String((cb && cb.number) || ""));
    });
    for (const entry of group.entries) list.append(collectionEntryRow(entry));
  }
}

/* ------------------------------------------------------ export / import */

function dateStamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const anchor = el("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function buildExportPayload() {
  await ensureCards(state.store.entries.map((e) => e.id));
  return {
    format: "pokemon-kart-tarayici",
    version: 2,
    exportedAt: new Date().toISOString(),
    collection: state.store.entries.map((entry) => {
      const card = state.cardCache.get(entry.id) || {};
      const set_ = card.set || {};
      return {
        cardId: entry.id,
        name: card.name || null,
        setId: set_.id || null,
        setName: set_.name || null,
        number: card.number || null,
        rarity: card.rarity || null,
        variant: entry.variant,
        variantLabel: variantLabel(entry.variant),
        qty: entry.qty,
        addedAt: new Date(entry.addedAt).toISOString(),
      };
    }),
    decks: state.store.decks.map((deck) => ({
      name: deck.name,
      cards: deck.cards.map((item) => {
        const card = state.cardCache.get(item.id) || {};
        return {
          cardId: item.id,
          name: card.name || null,
          qty: item.qty,
        };
      }),
    })),
  };
}

async function exportJson() {
  const payload = await buildExportPayload();
  downloadBlob(
    `pokemon-koleksiyon-${dateStamp()}.json`,
    new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" })
  );
  toast("Koleksiyon JSON olarak indirildi");
}

function csvField(value) {
  const text = value == null ? "" : String(value);
  return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function exportCsv() {
  await ensureCards(state.store.entries.map((e) => e.id));
  const header = [
    "cardId", "name", "setId", "setName", "number", "rarity",
    "variant", "qty", "addedAt", "marketUsd",
  ];
  const rows = [header.join(",")];
  for (const entry of state.store.entries) {
    const card = state.cardCache.get(entry.id) || {};
    const set_ = card.set || {};
    rows.push(
      [
        entry.id,
        card.name || "",
        set_.id || "",
        set_.name || "",
        card.number || "",
        card.rarity || "",
        variantLabel(entry.variant),
        entry.qty,
        new Date(entry.addedAt).toISOString(),
        variantMarket(card, entry.variant) ?? "",
      ]
        .map(csvField)
        .join(",")
    );
  }
  downloadBlob(
    `pokemon-koleksiyon-${dateStamp()}.csv`,
    new Blob(["﻿" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" })
  );
  toast("Koleksiyon CSV olarak indirildi (Excel uyumlu)");
}

async function importJsonFile(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error("Dosya geçerli bir JSON değil");
  }
  if (!data || data.format !== "pokemon-kart-tarayici" || !Array.isArray(data.collection)) {
    throw new Error("Bu dosya Pokémon Kart Tarayıcı yedeği değil");
  }
  const newQty = data.collection.reduce((sum, item) => sum + (Number(item.qty) || 1), 0);
  const deckCount = Array.isArray(data.decks) ? data.decks.length : 0;
  const message =
    `${data.collection.length} kayıt (${newQty} adet) ve ${deckCount} deste bulundu.\n` +
    "Mevcut koleksiyona EKLENSİN mi?";
  if (!window.confirm(message)) return;

  for (const item of data.collection) {
    if (!item || typeof item.cardId !== "string") continue;
    const variant = typeof item.variant === "string" ? item.variant : "unknown";
    const qty = Math.max(1, Math.floor(Number(item.qty) || 1));
    const existing = findEntry(item.cardId, variant);
    if (existing) existing.qty += qty;
    else
      state.store.entries.push({
        id: item.cardId,
        variant,
        qty,
        addedAt: Date.now(),
      });
  }
  if (Array.isArray(data.decks)) {
    for (const deckData of data.decks) {
      if (!deckData || typeof deckData.name !== "string") continue;
      let deck = state.store.decks.find((d) => d.name === deckData.name);
      if (!deck) {
        deck = { id: uid(), name: deckData.name, createdAt: Date.now(), cards: [] };
        state.store.decks.push(deck);
      }
      for (const item of Array.isArray(deckData.cards) ? deckData.cards : []) {
        if (!item || typeof item.cardId !== "string") continue;
        const qty = Math.max(1, Math.floor(Number(item.qty) || 1));
        const existing = deck.cards.find((c) => c.id === item.cardId);
        if (existing) existing.qty += qty;
        else deck.cards.push({ id: item.cardId, qty });
      }
    }
  }
  saveStore();
  await renderCollection();
  toast("İçe aktarım tamamlandı");
}

/* ----------------------------------------------------------------- decks */

function addCardToDeck(deck, cardId, qty) {
  const amount = Math.max(1, Math.floor(Number(qty) || 1));
  const existing = deck.cards.find((c) => c.id === cardId);
  if (existing) existing.qty += amount;
  else deck.cards.push({ id: cardId, qty: amount });
  saveStore();
}

function deckTotals(deck) {
  let qty = 0;
  let usd = 0;
  for (const item of deck.cards) {
    const card = state.cardCache.get(item.id);
    qty += item.qty;
    const value = variantMarket(card, "unknown");
    if (value != null) usd += value * item.qty;
  }
  return { unique: deck.cards.length, qty, usd };
}

async function renderDecks() {
  const listWrap = $("#deck-list-wrap");
  const detail = $("#deck-detail");
  const list = $("#deck-list");
  if (state.currentDeckId) {
    listWrap.classList.add("hidden");
    detail.classList.remove("hidden");
    await renderDeckDetail();
    return;
  }
  detail.classList.add("hidden");
  listWrap.classList.remove("hidden");
  list.replaceChildren();

  if (!state.store.decks.length) {
    list.append(
      el("p", "empty", "Henüz deste yok.\nYukarıdan bir isim yazıp “+ Deste” ile oluştur.")
    );
    return;
  }
  try {
    await ensureCards(state.store.decks.flatMap((d) => d.cards.map((c) => c.id)));
  } catch {
    /* values show as unknown */
  }
  for (const deck of state.store.decks) {
    const row = el("div", "coll-row deck-row");
    const info = el("div", "coll-info");
    info.append(el("div", "coll-name", deck.name));
    const totals = deckTotals(deck);
    info.append(
      el("div", "coll-sub", `${totals.unique} farklı kart · ${totals.qty} adet · $${totals.usd.toFixed(2)}`)
    );
    row.append(info);
    const del = el("button", "remove-btn", "✕");
    del.title = "Desteyi sil";
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      if (window.confirm(`"${deck.name}" destesi silinsin mi?`)) {
        state.store.decks = state.store.decks.filter((d) => d !== deck);
        saveStore();
        renderDecks();
        toast("Deste silindi");
      }
    });
    row.append(del);
    row.addEventListener("click", () => {
      state.currentDeckId = deck.id;
      $("#deck-search").value = "";
      $("#deck-search-results").replaceChildren();
      renderDecks();
    });
    list.append(row);
  }
}

function deckCardRow(deck, item) {
  const card = state.cardCache.get(item.id);
  const row = el("div", "coll-row");
  if (!card) {
    const info = el("div", "coll-info");
    info.append(el("div", "coll-name", item.id));
    row.append(info);
    return row;
  }
  row.append(thumbImg(card, "coll-thumb"));
  const info = el("div", "coll-info");
  info.append(el("div", "coll-name", card.name || "?"));
  const sub = [card.set && card.set.name, card.number ? `#${card.number}` : null]
    .filter(Boolean)
    .join(" • ");
  info.append(el("div", "coll-sub", sub));
  row.append(info);

  const qtyBox = el("div", "qty-box");
  const minus = el("button", "qty-btn", "−");
  minus.addEventListener("click", () => {
    item.qty -= 1;
    if (item.qty <= 0) deck.cards = deck.cards.filter((c) => c !== item);
    saveStore();
    renderDeckDetail();
  });
  const qty = el("span", "qty-value", String(item.qty));
  const plus = el("button", "qty-btn", "+");
  plus.addEventListener("click", () => {
    item.qty += 1;
    saveStore();
    renderDeckDetail();
  });
  qtyBox.append(minus, qty, plus);
  row.append(qtyBox);

  const priceBox = el("div", "coll-price");
  const value = variantMarket(card, "unknown");
  if (value != null) priceBox.append(el("div", "usd", formatMoney(value, "$")));
  if (!priceBox.childElementCount) priceBox.append(el("div", "eur", "—"));
  row.append(priceBox);

  const removeBtn = el("button", "remove-btn", "✕");
  removeBtn.title = "Desteden çıkar";
  removeBtn.addEventListener("click", () => {
    deck.cards = deck.cards.filter((c) => c !== item);
    saveStore();
    renderDeckDetail();
  });
  row.append(removeBtn);
  return row;
}

async function renderDeckDetail() {
  const deck = state.store.decks.find((d) => d.id === state.currentDeckId);
  if (!deck) {
    state.currentDeckId = null;
    renderDecks();
    return;
  }
  $("#deck-title").textContent = deck.name;
  const container = $("#deck-cards");
  const summary = $("#deck-summary");
  container.replaceChildren();
  try {
    await ensureCards(deck.cards.map((c) => c.id));
  } catch {
    /* values show as unknown */
  }
  const totals = deckTotals(deck);
  summary.textContent = `${totals.unique} farklı kart · ${totals.qty} adet · tahmini toplam $${totals.usd.toFixed(2)}`;
  if (!deck.cards.length) {
    container.append(el("p", "empty", "Deste boş. Yukarıdan kart arayıp ekle."));
    return;
  }
  for (const item of deck.cards) container.append(deckCardRow(deck, item));
}

let deckSearchTimer = null;

async function searchDeckCards(query) {
  const results = $("#deck-search-results");
  results.replaceChildren();
  const deck = state.store.decks.find((d) => d.id === state.currentDeckId);
  if (!deck || !query.trim()) return;
  try {
    const cards = await searchCardsByQuery(query, 20);
    if (!cards.length) {
      results.append(el("p", "muted summary", "Sonuç bulunamadı."));
      return;
    }
    for (const card of cards) {
      state.cardCache.set(card.id, card);
      const row = el("div", "coll-row");
      row.append(thumbImg(card, "coll-thumb"));
      const info = el("div", "coll-info");
      info.append(el("div", "coll-name", card.name || "?"));
      const sub = [card.set && card.set.name, card.number ? `#${card.number}` : null]
        .filter(Boolean)
        .join(" • ");
      info.append(el("div", "coll-sub", sub));
      row.append(info);
      const priceBox = el("div", "coll-price");
      const value = variantMarket(card, "unknown");
      if (value != null) priceBox.append(el("div", "usd", formatMoney(value, "$")));
      row.append(priceBox);
      const add = el("button", "deck-add", "+ Ekle");
      add.addEventListener("click", () => {
        addCardToDeck(deck, card.id, 1);
        renderDeckDetail();
        toast(`${card.name} desteye eklendi`);
      });
      row.append(add);
      results.append(row);
    }
  } catch (err) {
    results.append(el("p", "empty", `Arama başarısız: ${err.message}`));
  }
}

/* ----------------------------------------------------------- price search */

let priceSearchTimer = null;

function renderPriceRow(card) {
  const row = el("div", "coll-row");
  row.append(thumbImg(card, "coll-thumb"));
  const info = el("div", "coll-info");
  info.append(el("div", "coll-name", card.name || "?"));
  const sub = [card.set && card.set.name, card.number ? `#${card.number}` : null, card.rarity]
    .filter(Boolean)
    .join(" • ");
  info.append(el("div", "coll-sub", sub));
  const link = el("a", "ebay-link", "eBay'de ara ↗");
  link.href = ebayUrl(card);
  link.target = "_blank";
  link.rel = "noopener";
  info.append(link);
  row.append(info);

  const priceBox = el("div", "coll-price");
  const usd = bestMarketPrice(card);
  const cm = (card.cardmarket && card.cardmarket.prices) || {};
  if (usd != null) priceBox.append(el("div", "usd", formatMoney(usd, "$")));
  if (cm.trendPrice != null) priceBox.append(el("div", "eur", formatMoney(cm.trendPrice, "€")));
  if (!priceBox.childElementCount) priceBox.append(el("div", "eur", "—"));
  row.append(priceBox);
  return row;
}

async function searchPrices(query) {
  const results = $("#price-results");
  results.replaceChildren();
  if (!query.trim()) return;
  try {
    const cards = await searchCardsByQuery(query, 40);
    if (!cards.length) {
      results.append(el("p", "empty", "Sonuç bulunamadı."));
      return;
    }
    for (const card of cards) results.append(renderPriceRow(card));
  } catch (err) {
    results.append(el("p", "empty", `Arama başarısız: ${err.message}`));
  }
}

/* ------------------------------------------------------------- navigation */

function showView(name) {
  document.querySelectorAll(".view").forEach((view) => {
    view.classList.toggle("active", view.id === `view-${name}`);
  });
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.view === name);
  });
  if (name !== "scan") stopLive();
  if (name === "collection") renderCollection();
  if (name === "decks") renderDecks();
  if (name === "prices") $("#price-search").focus({ preventScroll: true });
}

/* ---------------------------------------------------------------- health */

async function refreshHealth() {
  const dot = $("#server-status .dot");
  if (window.PK_LOCAL_ENGINE) {
    const ready = !!(window.PKEngine && window.PKEngine.isReady());
    dot.className = `dot ${ready ? "ok" : "err"}`;
    $("#server-status").title = ready ? "Taşınabilir motor hazır" : "Taşınabilir motor yükleniyor";
    return;
  }
  try {
    const resp = await fetch("/api/health", { cache: "no-store" });
    const data = await resp.json();
    const ready = data.catalog > 0 && data.index > 0;
    dot.className = `dot ${ready ? "ok" : "err"}`;
    $("#server-status").title = ready
      ? `Sunucu hazır · ${data.catalog} kart · ${data.index} vektör`
      : "Sunucu çalışıyor ama kart veritabanı eksik";
  } catch {
    dot.className = "dot err";
    $("#server-status").title = "Sunucuya ulaşılamıyor";
  }
}

/* ------------------------------------------------------------------ init */

function init() {
  $("#btn-live").addEventListener("click", startLive);
  $("#btn-photo").addEventListener("click", () => $("#file-input").click());
  $("#btn-binder").addEventListener("click", () => $("#binder-input").click());
  $("#btn-live-stop").addEventListener("click", stopLive);
  $("#btn-live-retry").addEventListener("click", resumeLiveLoop);

  $("#file-input").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (file) scanFile(file, false);
  });

  $("#binder-input").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (file) scanFile(file, true);
  });

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => showView(tab.dataset.view));
  });

  $("#filter-name").addEventListener("input", renderCollection);
  $("#filter-set").addEventListener("change", renderCollection);
  $("#group-by").value = state.groupBy;
  $("#group-by").addEventListener("change", (event) => {
    state.groupBy = event.target.value;
    try { localStorage.setItem(GROUPBY_KEY, state.groupBy); } catch { /* ignore */ }
    renderCollection();
  });

  $("#btn-export-json").addEventListener("click", () => {
    exportJson().catch((err) => toast(`Dışa aktarım hatası: ${err.message}`));
  });
  $("#btn-export-csv").addEventListener("click", () => {
    exportCsv().catch((err) => toast(`CSV hatası: ${err.message}`));
  });
  $("#btn-import-json").addEventListener("click", () => $("#import-input").click());
  $("#import-input").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (file) {
      importJsonFile(file).catch((err) => toast(`İçe aktarım hatası: ${err.message}`));
    }
  });

  $("#btn-create-deck").addEventListener("click", () => {
    const input = $("#deck-name-input");
    const name = input.value.trim();
    if (!name) {
      toast("Önce bir deste adı yaz");
      return;
    }
    if (state.store.decks.some((d) => d.name.toLowerCase() === name.toLowerCase())) {
      toast("Bu isimde bir deste zaten var");
      return;
    }
    state.store.decks.push({ id: uid(), name, createdAt: Date.now(), cards: [] });
    saveStore();
    input.value = "";
    renderDecks();
    toast(`"${name}" destesi oluşturuldu`);
  });

  $("#btn-deck-back").addEventListener("click", () => {
    state.currentDeckId = null;
    $("#deck-search-results").replaceChildren();
    renderDecks();
  });

  $("#deck-search").addEventListener("input", (event) => {
    clearTimeout(deckSearchTimer);
    const query = event.target.value;
    deckSearchTimer = setTimeout(() => searchDeckCards(query), 300);
  });

  $("#price-search").addEventListener("input", (event) => {
    clearTimeout(priceSearchTimer);
    const query = event.target.value;
    priceSearchTimer = setTimeout(() => searchPrices(query), 300);
  });

  if (window.PK_LOCAL_ENGINE) {
    if (window.PKEngine) {
      setScanning(true, "Taşınabilir motor hazırlanıyor… (ilk açılışta veri indirilir)");
      window.PKEngine.init((info) => {
        setScanning(true, describeProgress(info));
        if (info && info.phase === "ready") refreshHealth();
      })
        .then(() => {
          setScanning(false);
          refreshHealth();
          toast("Motor hazır — kart tarayabilirsin");
        })
        .catch((err) => {
          setScanning(false);
          refreshHealth();
          toast("Motor yüklenemedi: " + (err.message || err));
        });
    } else {
      toast("Motor betiği yüklenemedi");
    }
  } else {
    refreshHealth();
    setInterval(refreshHealth, 15000);
  }
}

document.addEventListener("DOMContentLoaded", init);

/* Debug / test API (used by headless smoke tests) */
window.PKApp = {
  getStore: () => state.store,
  addEntryById: async (id, variant, qty) => {
    const card = (await ensureCards([id])).get(id);
    if (!card) throw new Error(`card not found: ${id}`);
    return addToCollection(card, variant || "unknown", qty || 1);
  },
  renderCollection,
  renderDecks,
  buildExportPayload,
  saveStore,
};
