/* On-device engine for the static (serverless) build.
 * Card detection: OpenCV.js, embeddings: onnxruntime-web (WASM),
 * search: int8 index in JS, reprint re-ranking: bottom-strip index.
 */
(function () {
  "use strict";

  const DIM = 960;
  const INPUT = 224;
  const CARD_W = 245;
  const CARD_H = 342;
  const BOTTOM_FRACTION = 0.12;
  const RERANK_TOP = 8;
  const RERANK_WEIGHT = 0.5;
  const MEAN = [0.485, 0.456, 0.406];
  const STD = [0.229, 0.224, 0.225];
  const MAX_DETECT = 12;

  const state = {
    ready: false,
    starting: null,
    cards: [],
    idToIndex: new Map(),
    qFull: null,
    sFull: null,
    qBottom: null,
    sBottom: null,
    session: null,
    ort: null,
    cv: null,
  };

  const baseUrl = new URL(".", document.baseURI);

  const debugMarks = window.PK_DEBUG_MARKS
    ? (s) => {
        try {
          fetch("/mark/" + encodeURIComponent(String(s)), { keepalive: true })
            .catch(function () {});
        } catch (e) { /* ignore */ }
      }
    : () => {};

  function asset(path) {
    return new URL(path, baseUrl).href;
  }

  /* ------------------------------------------------------------ geometry */

  function orderQuad(points) {
    const pts = points.map((p) => [Number(p[0]), Number(p[1])]);
    const sums = pts.map((p) => p[0] + p[1]);
    const diffs = pts.map((p) => p[0] - p[1]);
    const idx = (values, best, fn) => {
      let bi = 0;
      for (let i = 1; i < 4; i++) {
        if (fn(values[i], values[bi]) === best) bi = i;
      }
      return bi;
    };
    const tl = pts[idx(sums, "min", (a, b) => (a < b ? "min" : a > b ? "max" : "eq"))];
    const br = pts[idx(sums, "max", (a, b) => (a < b ? "min" : a > b ? "max" : "eq"))];
    const tr = pts[idx(diffs, "max", (a, b) => (a < b ? "min" : a > b ? "max" : "eq"))];
    const bl = pts[idx(diffs, "min", (a, b) => (a < b ? "min" : a > b ? "max" : "eq"))];
    return [tl, tr, br, bl];
  }

  function sideLengths(quad) {
    const [tl, tr, br, bl] = quad;
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const w = (dist(tr, tl) + dist(br, bl)) / 2;
    const h = (dist(bl, tl) + dist(br, tr)) / 2;
    return [w, h];
  }

  function quadArea(quad) {
    let area = 0;
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = quad[i];
      const [x2, y2] = quad[(i + 1) % 4];
      area += x1 * y2 - x2 * y1;
    }
    return Math.abs(area) / 2;
  }

  function isConvex(points) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = points[i];
      const [x2, y2] = points[(i + 1) % 4];
      const [x3, y3] = points[(i + 2) % 4];
      const z = (x2 - x1) * (y3 - y2) - (y2 - y1) * (x3 - x2);
      if (Math.abs(z) < 1e-6) continue;
      const s = z > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (s !== sign) return false;
    }
    return true;
  }

  function pointInQuad(quad, point) {
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const xi = quad[i][0];
      const yi = quad[i][1];
      const xj = quad[j][0];
      const yj = quad[j][1];
      const intersect =
        yi > point[1] !== yj > point[1] &&
        point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function quadCenter(quad) {
    return [
      (quad[0][0] + quad[2][0]) / 2,
      (quad[0][1] + quad[2][1]) / 2,
    ];
  }

  /* ----------------------------------------------------------- detection */

  function detectQuads(cv, src) {
    const gray = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const blur = new cv.Mat();
    cv.GaussianBlur(gray, blur, new cv.Size(7, 7), 0, 0, cv.BORDER_DEFAULT);

    const data = blur.data;
    const stride = Math.max(1, Math.floor(data.length / 100000));
    const hist = new Uint32Array(256);
    let count = 0;
    for (let i = 0; i < data.length; i += stride) {
      hist[data[i]]++;
      count++;
    }
    let cum = 0;
    let median = 0;
    for (let i = 0; i < 256; i++) {
      cum += hist[i];
      if (cum >= count / 2) { median = i; break; }
    }
    let lo = Math.round(0.65 * median);
    let hi = Math.round(1.35 * median);
    lo = Math.max(50, Math.min(255, lo));
    hi = Math.max(150, Math.min(255, hi));
    if (hi <= lo) hi = Math.min(255, lo + 60);

    const edges = new cv.Mat();
    cv.Canny(blur, edges, lo, hi, 3, false);
    debugMarks("dq_canny");
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
    const closed = new cv.Mat();
    cv.morphologyEx(edges, closed, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), 2);

    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    cv.findContours(closed, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

    const total = contours.size();
    console.info(`[engine] contours: ${total}`);
    debugMarks("dq_contours_" + total);

    if (total > 20000) {
      // Pathological frame (heavy noise): skip detection instead of freezing.
      console.warn("[engine] too many contours, falling back to whole frame");
      gray.delete();
      blur.delete();
      edges.delete();
      kernel.delete();
      closed.delete();
      contours.delete();
      hierarchy.delete();
      return [];
    }

    const frameArea = src.rows * src.cols;
    const minArea = 0.02 * frameArea;
    const candidates = [];

    for (let i = 0; i < total; i++) {
      const cnt = contours.get(i);
      try {
        const rect = cv.boundingRect(cnt);
        if (rect.width * rect.height < minArea) continue;
        const peri = cv.arcLength(cnt, true);
        if (peri < 100) continue;
        let approx = null;
        for (const eps of [0.02, 0.03, 0.04]) {
          const a = new cv.Mat();
          cv.approxPolyDP(cnt, a, eps * peri, true);
          if (a.rows === 4) { approx = a; break; }
          a.delete();
        }
        if (!approx) continue;
        const pts = [];
        for (let j = 0; j < 4; j++) {
          pts.push([approx.data32S[j * 2], approx.data32S[j * 2 + 1]]);
        }
        approx.delete();
        if (!isConvex(pts)) continue;
        const quad = orderQuad(pts);
        const area = quadArea(quad);
        if (area < minArea || area > frameArea * 0.98) continue;
        const [w, h] = sideLengths(quad);
        if (w <= 1 || h <= 1) continue;
        const ratio = Math.min(w, h) / Math.max(w, h);
        if (ratio < 0.5 || ratio > 0.9) continue;
        candidates.push({ quad, area });
      } finally {
        cnt.delete();
      }
    }

    gray.delete();
    blur.delete();
    edges.delete();
    kernel.delete();
    closed.delete();
    contours.delete();
    hierarchy.delete();

    candidates.sort((a, b) => b.area - a.area);
    debugMarks("dq_loop_done_" + candidates.length);

    const picked = [];
    for (const c of candidates) {
      let same = false;
      for (const p of picked) {
        const ratio = Math.min(c.area, p.area) / Math.max(c.area, p.area);
        if (ratio < 0.4) continue;
        const [wa, ha] = sideLengths(c.quad);
        const [wb, hb] = sideLengths(p.quad);
        const size = Math.min(Math.max(wa, ha), Math.max(wb, hb));
        const ca = quadCenter(c.quad);
        const cb = quadCenter(p.quad);
        if (Math.hypot(ca[0] - cb[0], ca[1] - cb[1]) < 0.35 * size) {
          same = true;
          break;
        }
      }
      if (!same) picked.push(c);
    }

    const kept = [];
    for (const c of picked) {
      let contained = 0;
      for (const other of picked) {
        if (other === c) continue;
        if (other.area >= 0.6 * c.area) continue;
        if (pointInQuad(c.quad, quadCenter(other.quad))) contained++;
      }
      if (!(contained >= 4 && c.area > 0.25 * frameArea)) kept.push(c);
    }

    const frameH = src.rows;
    const ordered = kept.slice(0, MAX_DETECT).sort((a, b) => {
      const ca = quadCenter(a.quad);
      const cb = quadCenter(b.quad);
      const ra = Math.floor(ca[1] / (frameH / 3));
      const rb = Math.floor(cb[1] / (frameH / 3));
      return ra - rb || ca[0] - cb[0];
    });
    return ordered.map((c) => c.quad);
  }

  function warpToCanvas(cv, src, quad) {
    const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [
      quad[0][0], quad[0][1],
      quad[1][0], quad[1][1],
      quad[2][0], quad[2][1],
      quad[3][0], quad[3][1],
    ]);
    const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [
      0, 0, CARD_W - 1, 0, CARD_W - 1, CARD_H - 1, 0, CARD_H - 1,
    ]);
    const matrix = cv.getPerspectiveTransform(srcPts, dstPts);
    const out = new cv.Mat();
    cv.warpPerspective(
      src, out, matrix, new cv.Size(CARD_W, CARD_H),
      cv.INTER_AREA, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0, 255)
    );
    const canvas = document.createElement("canvas");
    cv.imshow(canvas, out);
    srcPts.delete();
    dstPts.delete();
    matrix.delete();
    out.delete();
    return canvas;
  }

  function centerCropToCanvas(canvas) {
    const target = CARD_W / CARD_H;
    const w = canvas.width;
    const h = canvas.height;
    let sw;
    let sh;
    let sx;
    let sy;
    if (w / h > target) {
      sh = h;
      sw = Math.round(h * target);
      sx = Math.round((w - sw) / 2);
      sy = 0;
    } else {
      sw = w;
      sh = Math.round(w / target);
      sx = 0;
      sy = Math.round((h - sh) / 2);
    }
    const out = document.createElement("canvas");
    out.width = CARD_W;
    out.height = CARD_H;
    out.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, CARD_W, CARD_H);
    return out;
  }

  /* ----------------------------------------------------------- embedding */

  let scratch = null;

  function fillTensor(crops, bottom) {
    if (!scratch) {
      scratch = document.createElement("canvas");
      scratch.width = INPUT;
      scratch.height = INPUT;
    }
    const ctx = scratch.getContext("2d", { willReadFrequently: true });
    const n = crops.length;
    const plane = INPUT * INPUT;
    const data = new Float32Array(n * 3 * plane);
    for (let i = 0; i < n; i++) {
      const crop = crops[i];
      let sx = 0;
      let sy = 0;
      let sw = crop.width;
      let sh = crop.height;
      if (bottom) {
        sh = Math.max(1, Math.round(crop.height * BOTTOM_FRACTION));
        sy = crop.height - sh;
      }
      ctx.clearRect(0, 0, INPUT, INPUT);
      ctx.drawImage(crop, sx, sy, sw, sh, 0, 0, INPUT, INPUT);
      const pixels = ctx.getImageData(0, 0, INPUT, INPUT).data;
      const off = i * 3 * plane;
      for (let p = 0; p < plane; p++) {
        data[off + p] = (pixels[p * 4] / 255 - MEAN[0]) / STD[0];
        data[off + plane + p] = (pixels[p * 4 + 1] / 255 - MEAN[1]) / STD[1];
        data[off + 2 * plane + p] = (pixels[p * 4 + 2] / 255 - MEAN[2]) / STD[2];
      }
    }
    return data;
  }

  async function embed(data, n) {
    const tensor = new state.ort.Tensor("float32", data, [n, 3, INPUT, INPUT]);
    const outputs = await state.session.run({ input: tensor });
    const raw = outputs.embedding.data;
    const vectors = new Float32Array(n * DIM);
    for (let i = 0; i < n; i++) {
      const off = i * DIM;
      let norm = 0;
      for (let d = 0; d < DIM; d++) norm += raw[off + d] * raw[off + d];
      norm = Math.sqrt(norm) || 1;
      for (let d = 0; d < DIM; d++) vectors[off + d] = raw[off + d] / norm;
    }
    return vectors;
  }

  /* -------------------------------------------------------------- search */

  function topKFromIndex(query, k) {
    const mat = state.qFull;
    const scales = state.sFull;
    const n = state.cards.length;
    const bestIdx = new Int32Array(k).fill(-1);
    const bestScore = new Float32Array(k).fill(-Infinity);
    for (let i = 0; i < n; i++) {
      const off = i * DIM;
      let s = 0;
      for (let d = 0; d < DIM; d++) s += query[d] * mat[off + d];
      s *= scales[i];
      if (s <= bestScore[k - 1]) continue;
      let j = k - 1;
      while (j > 0 && s > bestScore[j - 1]) {
        bestScore[j] = bestScore[j - 1];
        bestIdx[j] = bestIdx[j - 1];
        j--;
      }
      bestScore[j] = s;
      bestIdx[j] = i;
    }
    return { idx: bestIdx, scores: bestScore };
  }

  function bottomScore(query, index) {
    const off = index * DIM;
    let s = 0;
    for (let d = 0; d < DIM; d++) s += query[d] * state.qBottom[off + d];
    return s * state.sBottom[index];
  }

  /* -------------------------------------------------------------- payload */

  function supertypeOf(card) {
    if (card.st === "P") return "Pokémon";
    if (card.st === "T") return "Trainer";
    if (card.st === "E") return "Energy";
    return null;
  }

  function byReleaseDesc(a, b) {
    const da = (a.set && a.set.releaseDate) || "";
    const db = (b.set && b.set.releaseDate) || "";
    return db.localeCompare(da);
  }

  function toPayload(index, score) {
    const c = state.cards[index];
    const payload = {
      id: c.id,
      name: c.name,
      number: c.number,
      rarity: c.rarity,
      supertype: supertypeOf(c),
      subtypes: c.sub || [],
      types: c.ty || [],
      images: { small: c.img, large: c.large },
      set: { id: c.setId, name: c.setName, releaseDate: c.rd || null },
    };
    const prices = state.prices && state.prices[c.id];
    if (prices) {
      if (prices.tp) {
        payload.tcgplayer = {
          url: prices.tpu,
          updatedAt: prices.tpuAt,
          prices: prices.tp,
        };
      }
      if (prices.cm) {
        payload.cardmarket = {
          url: prices.cmu,
          updatedAt: prices.cmuAt,
          prices: prices.cm,
        };
      }
    }
    if (score != null) payload.score = Math.round(score * 10000) / 10000;
    return payload;
  }

  async function ensurePrices() {
    if (state.prices) return state.prices;
    if (!state.pricesLoading) {
      state.pricesLoading = (async () => {
        try {
          const resp = await fetch(asset("data/prices.json"));
          if (!resp.ok) throw new Error(`prices.json: HTTP ${resp.status}`);
          state.prices = JSON.parse(await resp.text());
        } catch (err) {
          console.warn("fiyat verisi yüklenemedi:", err);
          state.prices = {};
        }
        return state.prices;
      })();
    }
    return state.pricesLoading;
  }

  /* ------------------------------------------------------------- identify */

  async function identifyCanvas(canvas, maxCards) {
    if (!state.ready) throw new Error("Motor henüz hazır değil");
    const limit = Math.max(1, Math.min(MAX_DETECT, maxCards | 0 || MAX_DETECT));

    let workCanvas = canvas;
    let quadScale = 1;
    const maxSide = Math.max(canvas.width, canvas.height);
    if (maxSide > 800) {
      quadScale = 800 / maxSide;
      const scaled = document.createElement("canvas");
      scaled.width = Math.round(canvas.width * quadScale);
      scaled.height = Math.round(canvas.height * quadScale);
      scaled.getContext("2d").drawImage(canvas, 0, 0, scaled.width, scaled.height);
      workCanvas = scaled;
    }

    let cv = state.cv;
    if (!cv && !window.PK_ENGINE_NO_CV) {
      debugMarks("lazy_cv_start");
      await ensureCv();
      cv = state.cv;
      debugMarks("cv_resolved_" + (!!cv));
    }
    let quads = [];
    let srcMat = null;
    const detectStart = performance.now();
    debugMarks("detect_start");
    if (cv) {
      try {
        srcMat = cv.imread(workCanvas);
        debugMarks("imread_done");
        quads = detectQuads(cv, srcMat);
        debugMarks("detect_done_" + quads.length);
      } catch (err) {
        console.warn("kart tespiti başarısız:", err);
        quads = [];
      }
    }
    console.info(
      `[engine] detection: ${quads.length} cards in ` +
      `${Math.round(performance.now() - detectStart)}ms`
    );

    const crops = [];
    const usedQuads = [];
    let fullSrc = null;
    if (cv && workCanvas !== canvas) {
      try {
        fullSrc = cv.imread(canvas);
      } catch (err) {
        console.warn("tam çözünürlük okunamadı:", err);
        fullSrc = null;
      }
    }
    const warpSource = fullSrc || srcMat;
    if (warpSource && quads.length) {
      for (const quad of quads.slice(0, limit)) {
        try {
          const originalQuad = quadScale === 1
            ? quad
            : quad.map((p) => [p[0] / quadScale, p[1] / quadScale]);
          crops.push(warpToCanvas(cv, warpSource, originalQuad));
          usedQuads.push(quad);
        } catch (err) {
          console.warn("perspektif düzeltme başarısız:", err);
        }
      }
    }
    if (srcMat) srcMat.delete();
    if (fullSrc) fullSrc.delete();
    debugMarks("warps_done_" + crops.length);

    let fallback = false;
    if (!crops.length) {
      crops.push(centerCropToCanvas(canvas));
      usedQuads.push(null);
      fallback = true;
    }
    debugMarks("crops_ready_" + crops.length);

    const n = crops.length;
    const embedStart = performance.now();
    debugMarks("embed_start");
    const fullData = fillTensor(crops, false);
    debugMarks("fill_full_done");
    const fullVectors = await embed(fullData, n);
    debugMarks("embed_full_done");
    const bottomData = fillTensor(crops, true);
    debugMarks("fill_bottom_done");
    const bottomVectors = await embed(bottomData, n);
    debugMarks("embed_bottom_done");
    await ensurePrices();
    debugMarks("prices_ready");
    console.info(
      `[engine] embedding: ${n} crops in ` +
      `${Math.round(performance.now() - embedStart)}ms`
    );

    const searchStart = performance.now();
    const results = [];
    for (let ci = 0; ci < n; ci++) {
      const qv = fullVectors.subarray(ci * DIM, (ci + 1) * DIM);
      const qb = bottomVectors.subarray(ci * DIM, (ci + 1) * DIM);
      const top = topKFromIndex(qv, 12);
      const ranked = [];
      for (let j = 0; j < 12; j++) {
        const idx = top.idx[j];
        if (idx < 0) continue;
        let score = top.scores[j];
        if (j < RERANK_TOP) {
          const b = bottomScore(qb, idx);
          score = (score + RERANK_WEIGHT * b) / (1 + RERANK_WEIGHT);
        }
        ranked.push({ idx, score });
      }
      ranked.sort((a, b) => b.score - a.score);
      const matches = ranked.slice(0, 5).map((r) => toPayload(r.idx, r.score));
      const quad = usedQuads[ci];
      results.push({
        quad: quad
          ? quad.map((p) => [
              Math.round(p[0] / quadScale),
              Math.round(p[1] / quadScale),
            ])
          : null,
        matches,
      });
    }
    console.info(
      `[engine] search+rerank: ${Math.round(performance.now() - searchStart)}ms`
    );
    return { detected: n, fallback_whole_frame: fallback, results };
  }

  /* ---------------------------------------------------------------- data */

  async function fetchBuffer(url, progress, label) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`${label}: HTTP ${resp.status}`);
    const total = Number(resp.headers.get("content-length") || 0);
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      progress({ phase: "download", label, loaded, total });
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const chunk of chunks) {
      out.set(chunk, off);
      off += chunk.byteLength;
    }
    return out.buffer;
  }

  async function waitForCv(timeoutMs) {
    debugMarks("wfc_enter");
    const deadline = performance.now() + (timeoutMs || 180000);
    while (performance.now() < deadline) {
      debugMarks("wfc_cond");
      if (window.cv && typeof window.cv.Mat === "function" &&
          typeof window.cv.imread === "function") {
        debugMarks("wfc_true");
        // Return a plain boolean: window.cv is thenable and must not be
        // resolved through an async function's return value.
        return true;
      }
      debugMarks("wfc_false");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("OpenCV.js zaman aşımına uğradı");
  }

  let cvLoading = null;

  async function ensureCv() {
    if (state.cv) return true;
    if (window.PK_ENGINE_NO_CV) return false;
    if (!cvLoading) {
      cvLoading = (async () => {
        if (!window.cv) {
          const script = document.createElement("script");
          script.src = asset("vendor/opencv.js");
          script.onload = function () { debugMarks("cv_script_load"); };
          script.onerror = function () { debugMarks("cv_script_error"); };
          debugMarks("cv_script_inject");
          document.head.appendChild(script);
        }
        debugMarks("ec_before_wait");
        try {
          // Never await the cv module object itself: OpenCV.js exposes a
          // thenable module and awaiting it deadlocks the main thread.
          await waitForCv(120000);
          state.cv = window.cv;
          debugMarks("cv_ready");
          return true;
        } catch (err) {
          console.warn("OpenCV.js yüklenemedi, merkez kırpma kullanılacak:", err);
          state.cv = null;
          return false;
        }
      })();
    }
    return cvLoading;
  }

  async function init(progress) {
    if (state.ready) return;
    if (state.starting) return state.starting;
    const report = progress || function () {};

    state.starting = (async () => {
      report({ phase: "start" });
      debugMarks("init_start");

      let cvPromise;
      if (window.PK_ENGINE_NO_CV || window.PK_LAZY_CV) {
        cvPromise = Promise.resolve();
      } else {
        cvPromise = ensureCv().then(() => {
          report({ phase: "coldet" });
        });
      }

      const ortPromise = import(asset("vendor/ort.wasm.min.mjs")).then((mod) => {
        state.ort = mod;
        mod.env.wasm.wasmPaths = new URL("vendor/", baseUrl).href;
        mod.env.wasm.numThreads = 1;
        return mod;
      });

      report({ phase: "cards" });
      const cardsResp = await fetch(asset("data/cards.json"));
      if (!cardsResp.ok) throw new Error(`cards.json: HTTP ${cardsResp.status}`);
      state.cards = JSON.parse(await cardsResp.text());
      state.idToIndex = new Map(state.cards.map((c, i) => [c.id, i]));
      debugMarks("cards_loaded");

      const fullBin = await fetchBuffer(asset("data/embeddings.bin"), report, "kart indeksi");
      const fullScale = await fetchBuffer(asset("data/embeddings.scale"), report, "kart indeksi");
      const bottomBin = await fetchBuffer(asset("data/embeddings_bottom.bin"), report, "reprint indeksi");
      const bottomScale = await fetchBuffer(asset("data/embeddings_bottom.scale"), report, "reprint indeksi");
      state.qFull = new Int8Array(fullBin);
      state.sFull = new Float32Array(fullScale);
      state.qBottom = new Int8Array(bottomBin);
      state.sBottom = new Float32Array(bottomScale);
      debugMarks("bins_loaded");

      const ort = await ortPromise;
      report({ phase: "model" });
      state.session = await ort.InferenceSession.create(
        asset("model/mobilenetv3_card.onnx"),
        { executionProviders: ["wasm"], graphOptimizationLevel: "all" }
      );
      debugMarks("model_ready");

      await cvPromise;
      state.ready = true;
      debugMarks("ready");
      report({ phase: "ready" });
    })().catch((err) => {
      state.starting = null;
      throw err;
    });

    return state.starting;
  }

  function getCard(id) {
    const index = state.idToIndex.get(id);
    if (index == null) return null;
    return toPayload(index);
  }

  function searchCards(query, limit) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (let i = 0; i < state.cards.length; i++) {
      const card = state.cards[i];
      if (card.name && card.name.toLowerCase().includes(q)) {
        out.push(toPayload(i));
        if (out.length >= (limit || 40)) break;
      }
    }
    return out;
  }

  /** Every printing of an exact card name, newest first. */
  function printingsByName(name) {
    const q = (name || "").trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (let i = 0; i < state.cards.length; i++) {
      const card = state.cards[i];
      if (card.name && card.name.toLowerCase() === q) out.push(toPayload(i));
    }
    out.sort(byReleaseDesc);
    return out;
  }

  /** Filtered catalog query used by the deck builder (newest first). */
  function queryCards(opts) {
    const o = opts || {};
    const limit = Math.max(1, Math.min(1000, Number(o.limit) || 100));
    const out = [];
    for (let i = 0; i < state.cards.length; i++) {
      const c = state.cards[i];
      if (o.supertype && c.st !== o.supertype) continue;
      if (o.type && !(c.ty || []).includes(o.type)) continue;
      if (o.subtype && !(c.sub || []).includes(o.subtype)) continue;
      if (o.minRelease && (c.rd || "") < o.minRelease) continue;
      out.push(toPayload(i));
    }
    out.sort(byReleaseDesc);
    return out.slice(0, limit);
  }

  window.PKEngine = {
    init,
    identifyCanvas,
    getCard,
    searchCards,
    printingsByName,
    queryCards,
    ensurePrices,
    isReady: () => state.ready,
  };
})();
