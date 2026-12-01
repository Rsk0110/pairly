// Pairly — sock finding and pairing on raw pixels. Pure functions over
// ImageData-like objects ({ data: Uint8ClampedArray RGBA, width, height }),
// so the same code runs in the browser and in Node tests.

// ---------- colour ----------

const srgbToLinear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const LIN = Array.from({ length: 256 }, (_, i) => srgbToLinear(i));
const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

/** sRGB (0–255) → CIE Lab (D65). */
export const rgbToLab = (r, g, b) => {
  const R = LIN[r];
  const G = LIN[g];
  const B = LIN[b];
  const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};

const median = (arr) => {
  const s = Float64Array.from(arr).sort();
  return s.length ? s[s.length >> 1] : 0;
};

// ---------- segmentation ----------

/** Lab image as three Float32Arrays. */
export const toLab = (img) => {
  const n = img.width * img.height;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [l, a, b] = rgbToLab(img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2]);
    L[i] = l;
    A[i] = a;
    B[i] = b;
  }
  return { L, A, B, width: img.width, height: img.height };
};

/** Background colour = median of a band around the image border. */
export const backgroundColour = (lab, band = 6) => {
  const { width: w, height: h } = lab;
  const ls = [];
  const as = [];
  const bs = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (x >= band && x < w - band && y >= band && y < h - band) continue;
      const i = y * w + x;
      ls.push(lab.L[i]);
      as.push(lab.A[i]);
      bs.push(lab.B[i]);
    }
  return [median(ls), median(as), median(bs)];
};

/**
 * Background model with lighting: fits value = c0 + c1·x + c2·y per Lab
 * channel to the border band (least squares), so a floor that is brighter on
 * one side doesn't look like a sock.
 */
export const backgroundPlane = (lab, band = 8) => {
  const { width: w, height: h } = lab;
  // normal equations for [1, x, y]
  const S = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const T = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const chans = [lab.L, lab.A, lab.B];
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      if (x >= band && x < w - band && y >= band && y < h - band) continue;
      const v = [1, x / w, y / h];
      const i = y * w + x;
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) S[r][c] += v[r] * v[c];
        for (let k = 0; k < 3; k++) T[k][r] += v[r] * chans[k][i];
      }
    }
  const solve3 = (A, b) => {
    const M = A.map((row, i) => [...row, b[i]]);
    for (let c = 0; c < 3; c++) {
      let p = c;
      for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < 3; r++) {
        if (r === c || !M[c][c]) continue;
        const fct = M[r][c] / M[c][c];
        for (let k = c; k < 4; k++) M[r][k] -= fct * M[c][k];
      }
    }
    return M.map((row, i) => row[3] / (row[i] || 1));
  };
  const coef = T.map((t) => solve3(S, t));
  return (x, y) => coef.map(([c0, c1, c2]) => c0 + (c1 * x) / w + (c2 * y) / h);
};

/** Otsu threshold on a non-negative Float32Array (histogram of 256 bins up to max). */
export const otsu = (values) => {
  let max = 0;
  for (const v of values) if (v > max) max = v;
  if (max === 0) return 0;
  const hist = new Float64Array(256);
  for (const v of values) hist[Math.min(255, Math.floor((v / max) * 255))]++;
  const total = values.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let thr = 0;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      thr = i;
    }
  }
  return ((thr + 1) / 255) * max;
};

const erode = (m, w, h) => {
  const o = new Uint8Array(m.length);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      o[i] = m[i] && m[i - 1] && m[i + 1] && m[i - w] && m[i + w] ? 1 : 0;
    }
  return o;
};
const dilate = (m, w, h) => {
  const o = new Uint8Array(m.length);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      o[i] = m[i] || m[i - 1] || m[i + 1] || m[i - w] || m[i + w] ? 1 : 0;
    }
  return o;
};

/** Foreground mask: pixels whose colour differs from the background, cleaned with open/close. */
export const foregroundMask = (lab, { minDelta = 12 } = {}) => {
  const { width: w, height: h } = lab;
  const bg = backgroundColour(lab);
  const plane = backgroundPlane(lab);
  const n = w * h;
  // per-pixel background estimate; starts as the lighting plane, then refined from a coarse grid
  const BL = new Float32Array(n);
  const BA = new Float32Array(n);
  const BB = new Float32Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [l, a, b] = plane(x, y);
      const i = y * w + x;
      BL[i] = l;
      BA[i] = a;
      BB[i] = b;
    }
  const delta = (i) => Math.hypot((lab.L[i] - BL[i]) * 0.8, (lab.A[i] - BA[i]) * 1.3, (lab.B[i] - BB[i]) * 1.3);
  const threshold = (d) => {
    // threshold from how much the floor itself varies along the border, not from the socks
    const border = [];
    const band = 8;
    for (let y = 0; y < h; y += 2)
      for (let x = 0; x < w; x += 2) if (x < band || x >= w - band || y < band || y >= h - band) border.push(d[y * w + x]);
    border.sort((p, q) => p - q);
    return Math.max(minDelta, (border[Math.floor(border.length * 0.95)] ?? 0) * 1.8);
  };
  const clean = (m) => erode(dilate(dilate(erode(m, w, h), w, h), w, h), w, h); // open, then close
  const d = new Float32Array(n);
  let thr = 0;
  let m = new Uint8Array(n);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) d[i] = delta(i);
    thr = threshold(d);
    m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = d[i] > thr ? 1 : 0;
    m = clean(m);
    if (pass === 1) break;
    // refine: median floor colour per grid cell from pixels that are clearly floor, interpolated
    // across the image. Follows shadows and uneven light that a single plane can't.
    const G = 12;
    const gw = Math.ceil(w / G);
    const gh = Math.ceil(h / G);
    let cell = Array.from({ length: gw * gh }, () => null);
    const grown = dilate(dilate(dilate(m, w, h), w, h), w, h);
    for (let gy = 0; gy < gh; gy++)
      for (let gx = 0; gx < gw; gx++) {
        const ls = [];
        const as = [];
        const bs = [];
        for (let y = gy * G; y < Math.min(h, (gy + 1) * G); y += 2)
          for (let x = gx * G; x < Math.min(w, (gx + 1) * G); x += 2) {
            const i = y * w + x;
            if (grown[i]) continue;
            ls.push(lab.L[i]);
            as.push(lab.A[i]);
            bs.push(lab.B[i]);
          }
        if (ls.length >= 6) cell[gy * gw + gx] = [median(ls), median(as), median(bs)];
      }
    // fill cells hidden under socks from their neighbours
    for (let iter = 0; iter < gw + gh && cell.some((c) => !c); iter++) {
      const next = cell.slice();
      for (let gy = 0; gy < gh; gy++)
        for (let gx = 0; gx < gw; gx++) {
          if (cell[gy * gw + gx]) continue;
          const nb = [];
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const xx = gx + dx;
            const yy = gy + dy;
            if (xx >= 0 && yy >= 0 && xx < gw && yy < gh && cell[yy * gw + xx]) nb.push(cell[yy * gw + xx]);
          }
          if (nb.length) next[gy * gw + gx] = [0, 1, 2].map((k) => nb.reduce((s2, c) => s2 + c[k], 0) / nb.length);
        }
      cell = next;
    }
    if (cell.some((c) => !c)) break; // nothing to refine with
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        // bilinear between cell centres
        const fx = Math.min(gw - 1, Math.max(0, (x - G / 2) / G));
        const fy = Math.min(gh - 1, Math.max(0, (y - G / 2) / G));
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const x1 = Math.min(gw - 1, x0 + 1);
        const y1 = Math.min(gh - 1, y0 + 1);
        const tx = fx - x0;
        const ty = fy - y0;
        const c00 = cell[y0 * gw + x0];
        const c10 = cell[y0 * gw + x1];
        const c01 = cell[y1 * gw + x0];
        const c11 = cell[y1 * gw + x1];
        const i = y * w + x;
        const lerp = (k) => (c00[k] * (1 - tx) + c10[k] * tx) * (1 - ty) + (c01[k] * (1 - tx) + c11[k] * tx) * ty;
        BL[i] = lerp(0);
        BA[i] = lerp(1);
        BB[i] = lerp(2);
      }
  }
  return { mask: m, background: bg, threshold: thr, bgL: BL };
};

/** 4-connected components; returns blobs with pixel indices, bbox and area. */
export const components = (mask, w, h, minArea) => {
  const label = new Int32Array(mask.length).fill(-1);
  const blobs = [];
  const stack = new Int32Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || label[i] !== -1) continue;
    const id = blobs.length;
    let sp = 0;
    stack[sp++] = i;
    label[i] = id;
    const px = [];
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    while (sp) {
      const p = stack[--sp];
      px.push(p);
      const x = p % w;
      const y = (p / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb)
        if (q >= 0 && mask[q] && label[q] === -1) {
          label[q] = id;
          stack[sp++] = q;
        }
    }
    blobs.push({ id, px, bbox: { x0, y0, x1, y1 }, area: px.length });
  }
  return blobs.filter((b) => b.area >= minArea);
};

// ---------- features ----------

const HUE_BINS = 12;
const LIGHT_BINS = 4;

/**
 * Describe a sock: a colour histogram that's robust to lighting
 * (hue × lightness bins, with greys in their own bins), a texture score
 * (how much colour changes between neighbouring pixels — stripes and dots
 * score high), and its size and elongation.
 */
export const describe = (blob, lab, bgL = null, refL = null) => {
  const { width: w } = lab;
  const hist = new Float64Array(HUE_BINS * LIGHT_BINS + LIGHT_BINS);
  let edge = 0;
  let edgeN = 0;
  let sx = 0;
  let sy = 0;
  const inBlob = new Set(blob.px);
  for (const p of blob.px) {
    // shadow correction in linear light: a shadow multiplies luminance, so divide it back out
    // using how much darker the floor is here than on average
    let L = lab.L[p];
    if (bgL && refL) {
      const toY = (l) => ((Math.max(0, l) + 16) / 116) ** 3;
      const k = toY(refL) / Math.max(1e-3, toY(bgL[p]));
      L = Math.min(100, 116 * Math.cbrt(toY(L) * k) - 16);
    }
    const a = lab.A[p];
    const b = lab.B[p];
    const chroma = Math.hypot(a, b);
    // soft lightness bins: split each pixel between the two nearest bins, so a sock sitting
    // on a bin boundary (e.g. near-white) doesn't flip bins with a small change in light
    const lf = Math.max(0, Math.min(LIGHT_BINS - 1, (L / 100) * LIGHT_BINS - 0.5));
    const l0 = Math.floor(lf);
    const l1 = Math.min(LIGHT_BINS - 1, l0 + 1);
    const wt1 = lf - l0;
    const add = (base) => {
      hist[base + l0] += 1 - wt1;
      hist[base + l1] += wt1;
    };
    if (chroma < 10) add(HUE_BINS * LIGHT_BINS); // grey/black/white
    else {
      const hue = (Math.atan2(b, a) + Math.PI) / (2 * Math.PI);
      const hi = Math.min(HUE_BINS - 1, Math.floor(hue * HUE_BINS));
      add(hi * LIGHT_BINS);
    }
    const q = p + 1;
    if (inBlob.has(q)) {
      edge += Math.hypot(L - lab.L[q], a - lab.A[q], b - lab.B[q]);
      edgeN++;
    }
    sx += p % w;
    sy += (p / w) | 0;
  }
  const n = blob.px.length;
  for (let i = 0; i < hist.length; i++) hist[i] /= n;
  // second moments → elongation (socks are long; touching pairs look fat)
  const cx = sx / n;
  const cy = sy / n;
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const p of blob.px) {
    const dx = (p % w) - cx;
    const dy = ((p / w) | 0) - cy;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  xx /= n;
  yy /= n;
  xy /= n;
  const tr = xx + yy;
  const det = xx * yy - xy * xy;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const major = Math.sqrt(tr / 2 + disc);
  const minor = Math.sqrt(Math.max(1e-6, tr / 2 - disc));
  return { hist: Array.from(hist), texture: edgeN ? edge / edgeN : 0, area: n, elongation: major / minor, centre: { x: cx, y: cy } };
};

/** Distance between two sock descriptions (0 = identical). */
export const sockDistance = (a, b) => {
  // chi-square histogram distance
  let chi = 0;
  for (let i = 0; i < a.hist.length; i++) {
    const s = a.hist[i] + b.hist[i];
    if (s > 0) chi += (a.hist[i] - b.hist[i]) ** 2 / s;
  }
  chi /= 2; // 0..1
  const tex = Math.abs(a.texture - b.texture) / (Math.max(a.texture, b.texture) + 2);
  const size = Math.abs(Math.log(a.area / b.area)); // 0 when equal
  return chi * 1.0 + tex * 0.35 + size * 0.45;
};

// ---------- pairing ----------

/**
 * Pair socks to minimise total distance. Exact for up to 16 socks (bitmask
 * DP over subsets), greedy + 2-swap improvement above that. Pairs worse than
 * `maxDistance` are left unpaired ("odd socks").
 */
export const pairSocks = (descs, { maxDistance = 0.55 } = {}) => {
  const n = descs.length;
  const D = descs.map((a) => descs.map((b) => sockDistance(a, b)));
  const cost = (i, j) => (D[i][j] > maxDistance ? Infinity : D[i][j]);
  const UNPAIRED = maxDistance * 1.05; // leaving a sock alone is cheaper than a bad pair

  let pairs = [];
  if (n <= 16) {
    const memo = new Map();
    const solve = (mask) => {
      if (mask === (1 << n) - 1) return { c: 0, p: [] };
      if (memo.has(mask)) return memo.get(mask);
      let i = 0;
      while (mask & (1 << i)) i++;
      // option 1: sock i stays odd
      const rest = solve(mask | (1 << i));
      let best = { c: rest.c + UNPAIRED, p: rest.p };
      for (let j = i + 1; j < n; j++) {
        if (mask & (1 << j)) continue;
        const c = cost(i, j);
        if (c === Infinity) continue;
        const r = solve(mask | (1 << i) | (1 << j));
        if (r.c + c < best.c) best = { c: r.c + c, p: [[i, j], ...r.p] };
      }
      memo.set(mask, best);
      return best;
    };
    pairs = solve(0).p;
  } else {
    const used = new Set();
    const edges = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (cost(i, j) < Infinity) edges.push([D[i][j], i, j]);
    edges.sort((a, b) => a[0] - b[0]);
    for (const [, i, j] of edges) {
      if (used.has(i) || used.has(j)) continue;
      used.add(i);
      used.add(j);
      pairs.push([i, j]);
    }
    // 2-swap improvement
    for (let changed = true; changed; ) {
      changed = false;
      for (let a = 0; a < pairs.length; a++)
        for (let b = a + 1; b < pairs.length; b++) {
          const [p, q] = pairs[a];
          const [r, s] = pairs[b];
          const now = D[p][q] + D[r][s];
          if (D[p][r] + D[q][s] < now - 1e-9 && cost(p, r) < Infinity && cost(q, s) < Infinity) {
            pairs[a] = [p, r];
            pairs[b] = [q, s];
            changed = true;
          } else if (D[p][s] + D[q][r] < now - 1e-9 && cost(p, s) < Infinity && cost(q, r) < Infinity) {
            pairs[a] = [p, s];
            pairs[b] = [q, r];
            changed = true;
          }
        }
    }
  }
  const paired = new Set(pairs.flat());
  const odd = descs.map((_, i) => i).filter((i) => !paired.has(i));
  return { pairs: pairs.map(([i, j]) => ({ a: i, b: j, distance: D[i][j], confidence: Math.max(0, 1 - D[i][j] / maxDistance) })), odd, distances: D };
};

/** Full pipeline on an image: find socks, describe them, pair them. */
/**
 * Split a blob that is really several touching socks: erode it until it falls
 * apart into big pieces, then grow those pieces back over the original blob.
 */
export const splitBlob = (blob, w, h, typicalArea) => {
  const { x0, y0, x1, y1 } = blob.bbox;
  const bw = x1 - x0 + 3;
  const bh = y1 - y0 + 3;
  const local = (p) => (((p / w) | 0) - y0 + 1) * bw + ((p % w) - x0 + 1);
  let m = new Uint8Array(bw * bh);
  for (const p of blob.px) m[local(p)] = 1;
  const orig = m;
  for (let step = 0; step < 14; step++) {
    m = erode(m, bw, bh);
    const parts = components(m, bw, bh, Math.max(20, typicalArea * 0.08));
    if (parts.length >= 2) {
      const lab = new Int32Array(bw * bh).fill(-1);
      let q = [];
      parts.forEach((pt, k) =>
        pt.px.forEach((p) => {
          lab[p] = k;
          q.push(p);
        })
      );
      while (q.length) {
        const nq = [];
        for (const p of q)
          for (const nb of [p - 1, p + 1, p - bw, p + bw])
            if (nb >= 0 && nb < lab.length && orig[nb] && lab[nb] === -1) {
              lab[nb] = lab[p];
              nq.push(nb);
            }
        q = nq;
      }
      const out = parts.map(() => []);
      for (const p of blob.px) {
        const k = lab[local(p)];
        if (k >= 0) out[k].push(p);
      }
      const pieces = out
        .filter((px) => px.length >= typicalArea * 0.65) // both pieces must be sock-sized (not a leg and a foot)
        .map((px) => {
          let bx0 = w;
          let by0 = h;
          let bx1 = 0;
          let by1 = 0;
          for (const p of px) {
            const x = p % w;
            const y = (p / w) | 0;
            if (x < bx0) bx0 = x;
            if (x > bx1) bx1 = x;
            if (y < by0) by0 = y;
            if (y > by1) by1 = y;
          }
          return { px, area: px.length, bbox: { x0: bx0, y0: by0, x1: bx1, y1: by1 } };
        });
      return pieces.length >= 2 ? pieces : [blob];
    }
    if (!m.some(Boolean)) break;
  }
  return [blob];
};

/**
 * Last resort for two socks lying side by side: cut the blob along its long
 * axis. Only used when the blob is about two socks' worth of area.
 */
export const splitAlongAxis = (blob, w, h, typicalArea) => {
  if (blob.area < typicalArea * 1.35 || blob.area > typicalArea * 2.5) return [blob];
  let sx = 0;
  let sy = 0;
  for (const p of blob.px) {
    sx += p % w;
    sy += (p / w) | 0;
  }
  const n = blob.px.length;
  const cx = sx / n;
  const cy = sy / n;
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const p of blob.px) {
    const dx = (p % w) - cx;
    const dy = ((p / w) | 0) - cy;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  // a single long sock is thin (elongated); two socks side by side are wide. Never cut a thin shape.
  xx /= n;
  yy /= n;
  xy /= n;
  const tr = xx + yy;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - (xx * yy - xy * xy)));
  const elongation = Math.sqrt((tr / 2 + disc) / Math.max(1e-6, tr / 2 - disc));
  if (elongation > 1.9) return [blob]; // measured: touching pairs ≤ 1.53, single long socks ≥ 2.25
  // minor-axis direction = eigenvector of the smaller eigenvalue
  const ang = 0.5 * Math.atan2(2 * xy, xx - yy) + Math.PI / 2;
  const nx = Math.cos(ang);
  const ny = Math.sin(ang);
  const sides = [[], []];
  for (const p of blob.px) sides[((p % w) - cx) * nx + (((p / w) | 0) - cy) * ny >= 0 ? 0 : 1].push(p);
  if (sides.some((s2) => s2.length < typicalArea * 0.55)) return [blob];
  return sides.map((out) => {
    let bx0 = w;
    let by0 = h;
    let bx1 = 0;
    let by1 = 0;
    for (const p of out) {
      const x = p % w;
      const y = (p / w) | 0;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
    }
    return { px: out, area: out.length, bbox: { x0: bx0, y0: by0, x1: bx1, y1: by1 }, axisSplit: true };
  });
};

/**
 * Split a blob of two *different* socks lying side by side (no neck to erode)
 * by colour: 2-means clustering in Lab, accepted only when each colour forms
 * one large connected piece — so a striped sock is never cut into stripes.
 */
export const splitByColour = (blob, lab, w, h, typicalArea) => {
  const px = blob.px;
  // average colour over an 11x11 neighbourhood (within the blob), via integral images over the bbox
  const { x0, y0, x1, y1 } = blob.bbox;
  const bw = x1 - x0 + 2;
  const bh = y1 - y0 + 2;
  const I = [new Float64Array(bw * bh), new Float64Array(bw * bh), new Float64Array(bw * bh), new Float64Array(bw * bh)];
  const inB = new Uint8Array(w * h);
  for (const p of px) inB[p] = 1;
  for (let y = 1; y < bh; y++)
    for (let x = 1; x < bw; x++) {
      const gx = x0 + x - 1;
      const gy = y0 + y - 1;
      const p = gy * w + gx;
      const on = gx < w && gy < h && inB[p] ? 1 : 0;
      const v = [on ? lab.L[p] * 0.6 : 0, on ? lab.A[p] : 0, on ? lab.B[p] : 0, on];
      for (let k = 0; k < 4; k++) I[k][y * bw + x] = v[k] + I[k][(y - 1) * bw + x] + I[k][y * bw + x - 1] - I[k][(y - 1) * bw + x - 1];
    }
  const R = 5;
  const box = (k, ax, ay, bx, by) => I[k][by * bw + bx] - I[k][(ay - 1) * bw + bx] - I[k][by * bw + ax - 1] + I[k][(ay - 1) * bw + ax - 1];
  const feat = (p) => {
    const x = (p % w) - x0 + 1;
    const y = ((p / w) | 0) - y0 + 1;
    const ax = Math.max(1, x - R);
    const ay = Math.max(1, y - R);
    const bx = Math.min(bw - 1, x + R);
    const by = Math.min(bh - 1, y + R);
    const n = box(3, ax, ay, bx, by) || 1;
    return [box(0, ax, ay, bx, by) / n, box(1, ax, ay, bx, by) / n, box(2, ax, ay, bx, by) / n];
  };
  // init centres: the two pixels furthest apart in colour (from a sample)
  const sample = px.filter((_, i) => i % 7 === 0);
  let c0 = feat(sample[0]);
  let far = 0;
  let c1 = c0;
  for (const p of sample) {
    const f = feat(p);
    const d = Math.hypot(f[0] - c0[0], f[1] - c0[1], f[2] - c0[2]);
    if (d > far) {
      far = d;
      c1 = f;
    }
  }
  far = 0;
  for (const p of sample) {
    const f = feat(p);
    const d = Math.hypot(f[0] - c1[0], f[1] - c1[1], f[2] - c1[2]);
    if (d > far) {
      far = d;
      c0 = f;
    }
  }
  const assign = new Uint8Array(px.length);
  for (let it = 0; it < 8; it++) {
    const sum = [[0, 0, 0, 0], [0, 0, 0, 0]];
    px.forEach((p, i) => {
      const f = feat(p);
      const d0 = (f[0] - c0[0]) ** 2 + (f[1] - c0[1]) ** 2 + (f[2] - c0[2]) ** 2;
      const d1 = (f[0] - c1[0]) ** 2 + (f[1] - c1[1]) ** 2 + (f[2] - c1[2]) ** 2;
      const k = d1 < d0 ? 1 : 0;
      assign[i] = k;
      sum[k][0] += f[0];
      sum[k][1] += f[1];
      sum[k][2] += f[2];
      sum[k][3]++;
    });
    if (!sum[0][3] || !sum[1][3]) return [blob];
    c0 = sum[0].slice(0, 3).map((v) => v / sum[0][3]);
    c1 = sum[1].slice(0, 3).map((v) => v / sum[1][3]);
  }
  if (Math.hypot(c0[0] - c1[0], c0[1] - c1[1], c0[2] - c1[2]) < 18) return splitAlongAxis(blob, w, h, typicalArea); // same colour: likely a matching pair lying together
  // largest connected piece of each colour must be sock-sized
  const pieces = [0, 1].map((k) => {
    const m = new Uint8Array(w * h);
    px.forEach((p, i) => {
      if (assign[i] === k) m[p] = 1;
    });
    const cs = components(erode(dilate(m, w, h), w, h), w, h, 1).sort((a, b) => b.area - a.area);
    return cs[0];
  });
  if (!pieces[0] || !pieces[1] || pieces.some((pc) => pc.area < typicalArea * 0.55)) return splitAlongAxis(blob, w, h, typicalArea);
  // give every pixel of the blob to the nearer of the two pieces' colour clusters, keeping pieces connected
  const owner = new Int8Array(w * h).fill(-1);
  pieces.forEach((pc, k) => pc.px.forEach((p) => (owner[p] = k)));
  const inBlob = new Uint8Array(w * h);
  for (const p of px) inBlob[p] = 1;
  let q = [...pieces[0].px, ...pieces[1].px];
  while (q.length) {
    const nq = [];
    for (const p of q)
      for (const nb of [p - 1, p + 1, p - w, p + w])
        if (nb >= 0 && nb < owner.length && inBlob[nb] && owner[nb] === -1) {
          owner[nb] = owner[p];
          nq.push(nb);
        }
    q = nq;
  }
  return [0, 1].map((k) => {
    const out = px.filter((p) => owner[p] === k);
    let bx0 = w;
    let by0 = h;
    let bx1 = 0;
    let by1 = 0;
    for (const p of out) {
      const x = p % w;
      const y = (p / w) | 0;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
    }
    return { px: out, area: out.length, bbox: { x0: bx0, y0: by0, x1: bx1, y1: by1 } };
  });
};

export const analysePile = (img, opts = {}) => {
  const lab = toLab(img);
  const { mask, bgL } = foregroundMask(lab, opts);
  const minArea = Math.max(80, Math.round(img.width * img.height * 0.004));
  let blobs = components(mask, img.width, img.height, minArea);
  // blobs much larger than a typical sock are probably several socks touching: try to split them
  const areas = blobs.map((b) => b.area).sort((a, b) => a - b);
  const typical = areas[areas.length >> 1] || 1;
  blobs = blobs.flatMap((b) => {
    if (b.area <= typical * 1.35) return [b];
    const byShape = splitBlob(b, img.width, img.height, typical);
    return byShape.length > 1 ? byShape : splitByColour(b, lab, img.width, img.height, typical);
  });
  // reference floor lightness for shadow correction
  let refL = 0;
  let cnt = 0;
  for (let i = 0; i < bgL.length; i += 7) {
    refL += bgL[i];
    cnt++;
  }
  refL /= cnt || 1;
  const descs = blobs.map((b) => describe(b, lab, bgL, refL));
  // how light the floor is where it is well lit (90th percentile), for the "light surface" tip
  const lights = [];
  for (let i = 0; i < bgL.length; i += 11) lights.push(bgL[i]);
  lights.sort((p, q) => p - q);
  const floorBright = lights[Math.floor(lights.length * 0.9)] ?? 0;
  const merged = blobs.map((b) => b.area > typical * 1.35); // still oversized after splitting
  const result = pairSocks(descs, opts);
  return { socks: blobs.map((b, i) => ({ bbox: b.bbox, px: b.px, desc: descs[i], touching: merged[i] })), floorL: floorBright, ...result };
};

/** Compare new socks against saved lonely socks; returns best matches under the threshold. */
export const matchLonely = (newDescs, lonely, { maxDistance = 0.45 } = {}) => {
  const out = [];
  newDescs.forEach((d, i) => {
    let best = null;
    lonely.forEach((l, j) => {
      const dist = sockDistance(d, l.desc);
      if (dist <= maxDistance && (!best || dist < best.distance)) best = { sock: i, lonely: j, distance: dist };
    });
    if (best) out.push(best);
  });
  return out;
};
