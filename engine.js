/* global self */
const PQEngine = (() => {
  "use strict";

  const FLOW_TO_CFM = { cfm: 1, scfm: 1, m3h: 0.588578, m3min: 35.3147, lmin: 0.0353147, ls: 2.11888 };
  const PRESS_TO_INH2O = { inh2o: 1, mmh2o: 0.0393701, mh2o: 39.3701, pa: 0.00401463, kpa: 4.01463, mpa: 4014.63, bar: 401.463, mbar: 0.401463, psi: 27.6799 };
  const FLOW_LABELS = { cfm: "CFM", scfm: "SCFM", m3h: "m³/h", m3min: "m³/min", lmin: "L/min", ls: "L/s" };
  const PRESS_LABELS = { inh2o: "inH₂O", mmh2o: "mmH₂O", mh2o: "mH₂O", pa: "Pa", kpa: "kPa", mpa: "MPa", bar: "bar", mbar: "mbar", psi: "psi" };

  function clamp(value, lo, hi) { return Math.max(lo, Math.min(hi, value)); }
  function median(values) {
    if (!values.length) return 0;
    const a = values.slice().sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  function distance(a, b) { return Math.hypot(a.cx - b.cx, a.cy - b.cy); }
  function canonical(text) {
    return String(text || "").toLowerCase()
      .replace(/[³]/g, "3").replace(/[²]/g, "2").replace(/h₂o/g, "h2o")
      .replace(/hz20/g, "h2o").replace(/m\s*[°º]\s*(?:\/|\s)\s*min/g, "m3min")
      .replace(/h20|h0/g, "h2o").replace(/cubic\s*meter/g, "m3")
      .replace(/cubic\s*meter/g, "m3").replace(/cubic\s*feet|cubic\s*foot/g, "cfm")
      .replace(/inch(?:es)?/g, "in").replace(/millimeter/g, "mm")
      .replace(/minute/g, "min").replace(/hour/g, "h").replace(/second/g, "s")
      .replace(/water/g, "h2o").replace(/inaq/g, "inh2o").replace(/mmaq/g, "mmh2o")
      .replace(/m2min/g, "m3min").replace(/m2h/g, "m3h")
      .replace(/[^a-z0-9]/g, "").replace(/mmho/g, "mmh2o").replace(/inho/g, "inh2o");
  }
  function detectFlowUnit(text) {
    const raw = String(text || "").toLowerCase();
    const t = canonical(raw);
    if (!t || t.includes("db")) return null;
    if (t.includes("m3min") || t.includes("cmm")) return "m3min";
    if (t.includes("m3h") || t.includes("cmh")) return "m3h";
    if (t.includes("scfm")) return "scfm";
    if (t.includes("cfm")) return "cfm";
    if (t.includes("lmin") || t.includes("lpm")) return "lmin";
    if (/(?:^|[^a-z])l\s*(?:\/|\s)\s*s(?:$|[^a-z])/i.test(raw)) return "ls";
    return null;
  }
  function detectPressureUnit(text) {
    const raw = String(text || "").toLowerCase();
    const t = canonical(raw);
    if (!t) return null;
    if (t.includes("mmh2o")) return "mmh2o";
    if (t.includes("inh2o") || t.includes("inwg")) return "inh2o";
    if (t.includes("mh2o")) return "mh2o";
    if (t.includes("kpa")) return "kpa";
    if (t.includes("mpa")) return "mpa";
    if (t.includes("mbar")) return "mbar";
    if (/(?:^|[^a-z])pa(?:$|[^a-z])/i.test(raw)) return "pa";
    if (t.includes("bar")) return "bar";
    if (/(?:^|[^a-z])psi(?:$|[^a-z])/i.test(raw)) return "psi";
    return null;
  }
  function detectUnit(text, kind) { return kind === "x" ? detectFlowUnit(text) : detectPressureUnit(text); }
  function unitLabel(kind, key) { return (kind === "x" ? FLOW_LABELS : PRESS_LABELS)[key] || "未识别"; }
  function unitCoefficient(kind, key) { return (kind === "x" ? FLOW_TO_CFM : PRESS_TO_INH2O)[key]; }

  function parseNumber(text) {
    const t = String(text || "").trim().replace(/[−–—]/g, "-").replace(/，/g, ".");
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) return null;
    const value = Number(t);
    return Number.isFinite(value) && Math.abs(value) < 1e8 ? value : null;
  }
  function numericBoxes(boxes) {
    const out = [];
    for (const b of boxes) {
      const text = String(b.text || "").trim();
      const direct = parseNumber(text);
      if (direct !== null) {
        out.push({ ...b, value: direct });
        continue;
      }
      if (!/^[+\-\d\s.,]+$/.test(text)) continue;
      const re = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g;
      const matches = Array.from(text.matchAll(re));
      if (matches.length < 2) continue;
      for (const match of matches) {
        const value = parseNumber(match[0]);
        if (value === null) continue;
        const center = (match.index + match[0].length / 2) / Math.max(1, text.length);
        const cx = b.x0 + center * (b.x1 - b.x0);
        out.push({ ...b, text: match[0], value, x0: cx - 2, x1: cx + 2, cx });
      }
    }
    return out;
  }
  function cluster(items, key, tolerance) {
    const sorted = items.slice().sort((a, b) => a[key] - b[key]);
    const groups = [];
    let current = [];
    let previous = null;
    for (const item of sorted) {
      if (previous !== null && item[key] - previous > tolerance) {
        if (current.length) groups.push(current);
        current = [];
      }
      current.push(item);
      previous = item[key];
    }
    if (current.length) groups.push(current);
    return groups;
  }
  function linearFit(samples) {
    const n = samples.length;
    const mp = samples.reduce((s, p) => s + p.pixel, 0) / n;
    const mv = samples.reduce((s, p) => s + p.value, 0) / n;
    let denom = 0;
    let numerator = 0;
    for (const p of samples) {
      denom += (p.pixel - mp) ** 2;
      numerator += (p.pixel - mp) * (p.value - mv);
    }
    if (denom < 1e-9) return null;
    const slope = numerator / denom;
    const intercept = mv - slope * mp;
    const rms = Math.sqrt(samples.reduce((s, p) => s + (p.value - (slope * p.pixel + intercept)) ** 2, 0) / n);
    const values = samples.map(p => p.value);
    const range = Math.max(...values) - Math.min(...values);
    return { slope, intercept, rms, relative: rms / Math.max(range, 1e-9) };
  }
  // 图框四边通常就是坐标轴最外侧的刻度位置。逐点最小二乘会把端刻度略微向内收，
  // 导致 0 刻度算不出 0（例如纵轴读成 0.021–23.996，而刻度文字是 0–24.0）。
  // 端刻度与图框边界足够接近时，直接用两端刻度重建映射，让原点与端点落在图框上。
  function anchorAxis(fit, samples, edgeStart, edgeEnd) {
    if (!fit || samples.length < 4 || !(edgeEnd > edgeStart)) return null;
    const startValue = samples[0].value;
    const endValue = samples[samples.length - 1].value;
    const span = Math.abs(endValue - startValue);
    if (!(span > 0)) return null;
    const tolerance = 0.015 * span;
    if (Math.abs(fit.slope * edgeStart + fit.intercept - startValue) > tolerance) return null;
    if (Math.abs(fit.slope * edgeEnd + fit.intercept - endValue) > tolerance) return null;
    const slope = (endValue - startValue) / (edgeEnd - edgeStart);
    return { slope, intercept: startValue - slope * edgeStart, rms: fit.rms, relative: fit.relative, anchored: true };
  }
  function unitDetections(boxes, kind, width, height) {
    const found = [];
    const addSequence = members => {
      const text = members.map(item => item.text).join(" ");
      const key = detectUnit(text, kind);
      if (!key) return null;
      const x0 = Math.min(...members.map(item => item.x0));
      const x1 = Math.max(...members.map(item => item.x1));
      const y0 = Math.min(...members.map(item => item.y0));
      const y1 = Math.max(...members.map(item => item.y1));
      if (x1 - x0 <= 0.24 * width && y1 - y0 <= 0.16 * height) {
        found.push({ text, key, x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 });
      }
      return key;
    };
    // PDF 常把上标/下标拆成独立文本项：(M + 3 + /MIN.)、(mm H + 2 + O)。
    // 只连接内容流中相邻且空间范围有限的短片段，避免跨表格拼接。
    for (let i = 0; i < boxes.length; i++) {
      if (parseNumber(boxes[i].text) !== null) continue;
      const members = [];
      let length = 0;
      for (let j = i; j < Math.min(boxes.length, i + 4); j++) {
        length += boxes[j].text.length + 1;
        if (length > 48) break;
        members.push(boxes[j]);
        if (addSequence(members)) break;
      }
    }
    return found;
  }
  function nearestUnit(candidate, detections, axis, manualUnit, pageWidth, pageHeight) {
    let best = null;
    let bestDistance = Infinity;
    for (const unit of detections) {
      if (manualUnit && unit.key !== manualUnit) continue;
      let d;
      if (axis === "x") {
        const spanGap = Math.max(candidate.first - unit.cx, unit.cx - candidate.last, 0);
        d = Math.abs(unit.cy - candidate.cross) * 1.4 + spanGap * 0.45;
      } else {
        const spanGap = Math.max(candidate.first - unit.cy, unit.cy - candidate.last, 0);
        d = Math.abs(unit.cx - candidate.cross) * 1.4 + spanGap * 0.4;
      }
      if (d < bestDistance) { best = unit; bestDistance = d; }
    }
    const limit = 0.24 * Math.max(pageWidth, pageHeight);
    if (best && bestDistance <= limit) return { key: best.key, distance: bestDistance, text: best.text };
    return { key: manualUnit || null, distance: limit, text: "" };
  }
  function axisCandidates(boxes, width, height, axis, manualUnit) {
    const flowUnits = unitDetections(boxes, "x", width, height);
    const pressureUnits = unitDetections(boxes, "y", width, height);
    const unitRegions = flowUnits.concat(pressureUnits);
    const nums = numericBoxes(boxes).filter(number => !unitRegions.some(unit =>
      number.cx >= unit.x0 - 2 && number.cx <= unit.x1 + 2 && number.cy >= unit.y0 - 2 && number.cy <= unit.y1 + 2
    ));
    const key = axis === "x" ? "cy" : "cx";
    const sizes = nums.map(b => axis === "x" ? b.y1 - b.y0 : b.x1 - b.x0);
    const tolerance = Math.max(7, median(sizes) * (axis === "x" ? 0.48 : 0.42));
    const detections = axis === "x" ? flowUnits : pressureUnits;
    const candidates = [];
    for (const group of cluster(nums, key, tolerance)) {
      if (group.length < 4) continue;
      const samples = group.map(b => ({
        pixel: axis === "x" ? b.cx : b.cy,
        value: b.value,
        text: b.text,
        cross: axis === "x" ? b.cy : b.cx,
      })).sort((a, b) => a.pixel - b.pixel);
      const deduped = [];
      for (const sample of samples) {
        const previous = deduped[deduped.length - 1];
        if (previous && Math.abs(sample.pixel - previous.pixel) < 2 && Math.abs(sample.value - previous.value) < 1e-9) continue;
        deduped.push(sample);
      }
      if (deduped.length < 4) continue;
      const strictlyOrdered = deduped.every((sample, index) => index === 0 || (axis === "x"
        ? sample.value > deduped[index - 1].value
        : sample.value < deduped[index - 1].value));
      if (!strictlyOrdered) continue;
      const fit = linearFit(deduped);
      if (!fit || fit.relative > 0.075) continue;
      if (axis === "x" && fit.slope <= 0) continue;
      if (axis === "y" && fit.slope >= 0) continue;
      const first = deduped[0].pixel;
      const last = deduped[deduped.length - 1].pixel;
      const span = last - first;
      if (span < (axis === "x" ? 0.12 * width : 0.12 * height)) continue;
      const cross = median(group.map(b => axis === "x" ? b.cy : b.cx));
      const base = { axis, samples: deduped, first, last, cross, fit, span };
      const unit = nearestUnit(base, detections, axis, manualUnit, width, height);
      if (manualUnit && unit.key !== manualUnit) continue;
      const score = deduped.length + 4 * span / (axis === "x" ? width : height) - fit.relative * 20 + (unit.key ? 4 : 0) - unit.distance / (0.3 * Math.max(width, height));
      candidates.push({ ...base, unit: unit.key, unitText: unit.text, score });
    }
    return candidates.sort((a, b) => b.score - a.score).slice(0, 12);
  }
  function grayAt(gray, x, y) { return gray.data[clamp(y, 0, gray.height - 1) * gray.width + clamp(x, 0, gray.width - 1)]; }
  function snapLine(gray, estimate, vertical, start, end, radius) {
    const lo = Math.max(0, Math.round(estimate - radius));
    const hi = Math.min((vertical ? gray.width : gray.height) - 1, Math.round(estimate + radius));
    const a = Math.max(0, Math.round(start + 4));
    const b = Math.min(vertical ? gray.height : gray.width, Math.round(end - 3));
    if (b - a < 20) return Math.round(estimate);
    let best = Math.round(estimate);
    let bestScore = -Infinity;
    for (let pos = lo; pos <= hi; pos++) {
      let count = 0;
      let total = 0;
      for (let k = a; k < b; k += 2) {
        const value = vertical ? grayAt(gray, pos, k) : grayAt(gray, k, pos);
        if (value < 210) count++;
        total++;
      }
      const coverage = count / Math.max(1, total);
      if (coverage < 0.14) continue;
      const score = coverage - 0.06 * Math.abs(pos - estimate) / Math.max(1, radius);
      if (score > bestScore) { bestScore = score; best = pos; }
    }
    return best;
  }
  function snapBox(gray, raw) {
    const width = gray.width;
    const height = gray.height;
    const rx = clamp(Math.round(0.025 * width), 12, 45);
    const ry = clamp(Math.round(0.025 * height), 12, 45);
    const left = snapLine(gray, raw.left, true, raw.top, raw.bottom, rx);
    const right = snapLine(gray, raw.right, true, raw.top, raw.bottom, rx);
    const top = snapLine(gray, raw.top, false, left, right, ry);
    const bottom = snapLine(gray, raw.bottom, false, left, right, ry);
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }
  function clustersOfIndices(indices, gap = 2) {
    const groups = [];
    let start = null;
    let previous = null;
    for (const value of indices) {
      if (start === null) { start = value; previous = value; continue; }
      if (value - previous > gap) { groups.push([start, previous]); start = value; }
      previous = value;
    }
    if (start !== null) groups.push([start, previous]);
    return groups;
  }
  function gridPositions(gray, box) {
    const l = box.left + 3;
    const r = box.right - 3;
    const t = box.top + 3;
    const b = box.bottom - 3;
    const w = r - l + 1;
    const h = b - t + 1;
    if (w < 20 || h < 20) return { x: [box.left, box.right], y: [box.top, box.bottom] };
    const col = new Float64Array(w);
    const row = new Float64Array(h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (gray.data[(t + y) * gray.width + l + x] < 226) { col[x]++; row[y]++; }
      }
    }
    const colMax = col.map((_, i) => Math.max(...Array.from({ length: 5 }, (__, d) => col[clamp(i + d - 2, 0, w - 1)])));
    const rowMax = row.map((_, i) => Math.max(...Array.from({ length: 5 }, (__, d) => row[clamp(i + d - 2, 0, h - 1)])));
    const xi = [];
    const yi = [];
    for (let i = 0; i < w; i++) if (colMax[i] / h > 0.255) xi.push(i);
    for (let i = 0; i < h; i++) if (rowMax[i] / w > 0.255) yi.push(i);
    const xs = clustersOfIndices(xi).map(([a, c]) => l + (a + c) / 2);
    const ys = clustersOfIndices(yi).map(([a, c]) => t + (a + c) / 2);
    const merge = values => {
      const all = values.concat([]).sort((a, c) => a - c);
      const out = [];
      for (const value of all) {
        if (out.length && Math.abs(value - out[out.length - 1]) < 3) out[out.length - 1] = (out[out.length - 1] + value) / 2;
        else out.push(value);
      }
      return out;
    };
    return { x: merge([box.left, ...xs, box.right]), y: merge([box.top, ...ys, box.bottom]) };
  }
  function snapSamples(samples, grid) {
    if (samples.length < 3 || grid.length < 3) return samples;
    const steps = grid.slice(1).map((v, i) => v - grid[i]).filter(v => v > 2);
    if (!steps.length) return samples;
    const tolerance = Math.max(3, 0.35 * median(steps));
    let current = samples;
    let best = samples;
    for (let iteration = 0; iteration < 3; iteration++) {
      const fit = linearFit(current);
      if (!fit || Math.abs(fit.slope) < 1e-12) break;
      const used = new Set();
      const snapped = [];
      for (const sample of current) {
        const predicted = (sample.value - fit.intercept) / fit.slope;
        let index = -1;
        let gap = Infinity;
        for (let i = 0; i < grid.length; i++) {
          const d = Math.abs(grid[i] - predicted);
          if (d < gap) { gap = d; index = i; }
        }
        if (index < 0 || used.has(index) || gap > tolerance) continue;
        used.add(index);
        snapped.push({ ...sample, pixel: grid[index] });
      }
      if (snapped.length < Math.max(3, Math.floor(samples.length * 0.6))) break;
      best = snapped.sort((a, b) => a.pixel - b.pixel);
      current = best;
    }
    const originalFit = linearFit(samples);
    const snappedFit = linearFit(best);
    if (originalFit && snappedFit && best !== samples) {
      const slopeChange = Math.abs(snappedFit.slope - originalFit.slope) / Math.max(1e-12, Math.abs(originalFit.slope));
      if (slopeChange > 0.1 || snappedFit.relative > Math.max(0.008, originalFit.relative * 5)) return samples;
    }
    return best;
  }
  function calibrate(gray, boxes, options = {}) {
    const width = gray.width;
    const height = gray.height;
    const xs = axisCandidates(boxes, width, height, "x", options.xUnit || "");
    const ys = axisCandidates(boxes, width, height, "y", options.yUnit || "");
    const compact = boxes.map(b => b.text).join("").replace(/\s+/g, "").toLowerCase();
    const pqBonus = /p&qcurve|pqcurve|p&qcourbe/.test(compact) ? 5 : 0;
    let best = null;
    for (const x of xs) {
      for (const y of ys) {
        const raw = { left: x.first, right: x.last, top: y.first, bottom: y.last };
        if (raw.right - raw.left < 0.18 * width || raw.bottom - raw.top < 0.14 * height) continue;
        if (y.cross > raw.left + 15 || raw.left - y.cross > 0.3 * width) continue;
        if (x.cross < raw.bottom - 0.06 * height || x.cross - raw.bottom > 0.18 * height) continue;
        const box = snapBox(gray, raw);
        if (box.width < 0.17 * width || box.height < 0.13 * height) continue;
        const grid = gridPositions(gray, box);
        const xSamples = snapSamples(x.samples, grid.x);
        const ySamples = snapSamples(y.samples, grid.y);
        const xRaw = linearFit(xSamples);
        const yRaw = linearFit(ySamples);
        const xf = anchorAxis(xRaw, xSamples, box.left, box.right) || xRaw;
        const yf = anchorAxis(yRaw, ySamples, box.top, box.bottom) || yRaw;
        if (!xf || !yf || xf.slope <= 0 || yf.slope >= 0 || xf.relative > 0.08 || yf.relative > 0.08) continue;
        const score = 0.25 * (x.score + y.score) + pqBonus
          - Math.abs(x.cross - raw.bottom) / (0.005 * height)
          - Math.abs(y.cross - raw.left) / (0.02 * width)
          - 100 * (xf.relative + yf.relative)
          - 2 * (1 - xSamples.length / x.samples.length)
          - 2 * (1 - ySamples.length / y.samples.length);
        if (!best || score > best.score) {
          best = {
            score, box, grid,
            x: { axis: "x", ...xf, samples: xSamples, unit: x.unit, unitText: x.unitText, label: unitLabel("x", x.unit) },
            y: { axis: "y", ...yf, samples: ySamples, unit: y.unit, unitText: y.unitText, label: unitLabel("y", y.unit) },
          };
        }
      }
    }
    if (!best) return null;
    best.warnings = [
      `X 轴使用 ${best.x.samples.length} 个线性刻度，原始单位 ${best.x.label}`,
      `Y 轴使用 ${best.y.samples.length} 个线性刻度，原始单位 ${best.y.label}`,
      `绘图区：(${best.box.left}, ${best.box.top}) – (${best.box.right}, ${best.box.bottom})`,
    ];
    if (best.x.anchored) best.warnings.push("X 轴两端刻度已对齐图框，坐标原点与端点按刻度文字取值");
    if (best.y.anchored) best.warnings.push("Y 轴两端刻度已对齐图框，坐标原点与端点按刻度文字取值");
    return best;
  }

  function quickFrameScore(gray) {
    const w = gray.width;
    const h = gray.height;
    const col = new Uint32Array(w);
    const row = new Uint32Array(h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (gray.data[y * w + x] < 195) { col[x]++; row[y]++; }
      }
    }
    const xi = [];
    const yi = [];
    for (let x = 0; x < w; x++) if (col[x] > 0.15 * h) xi.push(x);
    for (let y = 0; y < h; y++) if (row[y] > 0.20 * w) yi.push(y);
    const xs = clustersOfIndices(xi).map(([a, b]) => (a + b) / 2).slice(0, 45);
    const ys = clustersOfIndices(yi).map(([a, b]) => (a + b) / 2).slice(0, 45);
    let best = 0;
    for (let li = 0; li < xs.length - 1; li++) {
      for (let ri = li + 1; ri < xs.length; ri++) {
        if (xs[ri] - xs[li] < 0.22 * w) continue;
        for (let ti = 0; ti < ys.length - 1; ti++) {
          for (let bi = ti + 1; bi < ys.length; bi++) {
            if (ys[bi] - ys[ti] < 0.13 * h) continue;
            const innerX = xs.filter(x => x > xs[li] + 4 && x < xs[ri] - 4).length;
            const innerY = ys.filter(y => y > ys[ti] + 4 && y < ys[bi] - 4).length;
            best = Math.max(best, innerX + innerY + 2);
          }
        }
      }
    }
    return best;
  }

  function pruneComponents(mask, width, height) {
    const visited = new Uint8Array(mask.length);
    for (let start = 0; start < mask.length; start++) {
      if (!mask[start] || visited[start]) continue;
      const stack = [start];
      const members = [];
      visited[start] = 1;
      let minX = width;
      let maxX = 0;
      let minY = height;
      let maxY = 0;
      while (stack.length) {
        const index = stack.pop();
        members.push(index);
        const x = index % width;
        const y = Math.floor(index / width);
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
            const next = ny * width + nx;
            if (mask[next] && !visited[next]) { visited[next] = 1; stack.push(next); }
          }
        }
      }
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const area = members.length;
      const fill = area / Math.max(1, bw * bh);
      let keep = area >= 10;
      if (bw > 8 && bh > 8 && fill > 0.38) keep = false;
      if (fill > 0.72 && area < 150 && bw < 12) keep = false;
      if (!keep) for (const index of members) mask[index] = 0;
    }
  }

  function extractCurve(gray, box, grid, rgba = null) {
    const left = box.left + 5;
    const top = box.top + 5;
    const right = box.right - 5;
    const bottom = box.bottom - 5;
    const w = right - left + 1;
    const h = bottom - top + 1;
    if (w < 50 || h < 50) throw new Error("检测到的绘图区过小，无法描线");
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const source = (top + y) * gray.width + left + x;
        if (gray.data[source] >= 150) continue;
        if (rgba) {
          const offset = source * 4;
          const r = rgba[offset];
          const g = rgba[offset + 1];
          const b = rgba[offset + 2];
          if (Math.max(r, g, b) - Math.min(r, g, b) > 70) continue;
        }
        mask[y * w + x] = 1;
      }
    }
    for (const gx of grid.x) {
      const x = Math.round(gx) - left;
      for (let dx = -2; dx <= 2; dx++) if (x + dx >= 0 && x + dx < w) for (let y = 0; y < h; y++) mask[y * w + x + dx] = 0;
    }
    for (const gy of grid.y) {
      const y = Math.round(gy) - top;
      for (let dy = -2; dy <= 2; dy++) if (y + dy >= 0 && y + dy < h) for (let x = 0; x < w; x++) mask[(y + dy) * w + x] = 0;
    }
    for (let y = 0; y < h; y++) {
      let count = 0;
      for (let x = 0; x < w; x++) count += mask[y * w + x];
      if (count > 0.46 * w) for (let x = 0; x < w; x++) mask[y * w + x] = 0;
    }
    for (let x = 0; x < w; x++) {
      let count = 0;
      for (let y = 0; y < h; y++) count += mask[y * w + x];
      if (count > 0.46 * h) for (let y = 0; y < h; y++) mask[y * w + x] = 0;
    }

    pruneComponents(mask, w, h);

    const groups = Array.from({ length: w }, () => []);
    for (let x = 0; x < w; x++) {
      const ys = [];
      for (let y = 0; y < h; y++) if (mask[y * w + x]) ys.push(y);
      let start = 0;
      for (let i = 1; i <= ys.length; i++) {
        if (i < ys.length && ys[i] - ys[i - 1] <= 2) continue;
        const run = ys.slice(start, i);
        start = i;
        if (!run.length || run.length > 0.25 * h) continue;
        groups[x].push(median(run));
      }
    }

    const riseTolerance = Math.max(3, 0.004 * h);
    const startColumns = Math.max(8, Math.floor(0.13 * w));
    const recent = [];
    let global = null;
    const quality = state => state.span + 0.35 * (state.k - state.startK);
    const better = (candidate, current) => {
      if (!current) return true;
      const dq = quality(candidate) - quality(current);
      if (Math.abs(dq) > 1e-7) return dq > 0;
      if (candidate.count !== current.count) return candidate.count > current.count;
      return candidate.jump < current.jump;
    };
    for (let k = 0; k < w; k++) {
      if (!groups[k].length) continue;
      const states = [];
      for (const y of groups[k]) {
        let best = null;
        if (k <= startColumns) best = { k, y, startY: y, startK: k, span: 0, count: 1, jump: 0, prev: null };
        for (const previousColumn of recent) {
          const dx = k - previousColumn.k;
          if (dx > 50) continue;
          const allowed = Math.min(0.16 * h, 10 + 0.006 * h * Math.max(1, dx));
          for (const previous of previousColumn.states) {
            if (y < previous.y - riseTolerance || y - previous.y > allowed) continue;
            const dy = y - previous.y;
            const candidate = { k, y, startY: previous.startY, startK: previous.startK, span: y - previous.startY, count: previous.count + 1, jump: previous.jump + dy * dy, prev: previous };
            if (better(candidate, best)) best = candidate;
          }
        }
        if (best) {
          states.push(best);
          if (k - best.startK >= 0.3 * w && best.span >= 0.18 * h && best.count >= 20 && better(best, global)) global = best;
        }
      }
      if (states.length) {
        recent.push({ k, states });
        while (recent.length && k - recent[0].k > 50) recent.shift();
      }
    }
    if (!global) throw new Error("未找到贯穿绘图区的单条 PQ 曲线；请检查页码，或改用文字清晰的原始 PDF");
    const points = [];
    for (let state = global; state; state = state.prev) points.push({ x: state.k + left, y: state.y + top });
    points.reverse();
    const xSpan = points[points.length - 1].x - points[0].x;
    const ySpan = points[points.length - 1].y - points[0].y;
    if (xSpan < 0.28 * box.width || ySpan < 0.16 * box.height) throw new Error("曲线轨迹跨度过短，已停止导出以避免错误数据");

    const dense = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      const gap = Math.max(1, Math.round(b.x - a.x));
      for (let k = 0; k < gap; k++) dense.push({ x: a.x + (b.x - a.x) * k / gap, y: a.y + (b.y - a.y) * k / gap });
    }
    dense.push(points[points.length - 1]);
    const kernel = [-2, 3, 6, 7, 6, 3, -2];
    const smoothed = dense.map((p, i) => {
      let sum = 0;
      let weight = 0;
      for (let k = -3; k <= 3; k++) {
        const sample = dense[clamp(i + k, 0, dense.length - 1)];
        sum += sample.y * kernel[k + 3];
        weight += kernel[k + 3];
      }
      return { x: p.x, y: sum / weight };
    });
    const pixels = smoothed.slice();
    const headFit = linearFit(smoothed.slice(0, Math.min(12, smoothed.length)).map(p => ({ pixel: p.x, value: p.y })));
    if (headFit && headFit.slope > 0.02 && pixels[0].x - box.left < 0.13 * box.width) {
      const y = headFit.slope * box.left + headFit.intercept;
      if (y >= box.top && y <= pixels[0].y + 2) pixels.unshift({ x: box.left, y });
    }
    const tail = pixels[pixels.length - 1];
    const tailFit = linearFit(pixels.slice(Math.max(0, pixels.length - 12)).map(p => ({ pixel: p.x, value: p.y })));
    if (tailFit && tailFit.slope > 0 && tail.y > box.bottom - 0.14 * box.height) {
      const x = (box.bottom - tailFit.intercept) / tailFit.slope;
      if (x >= tail.x - 2 && x <= Math.min(box.right, tail.x + 0.2 * box.width)) pixels.push({ x, y: box.bottom });
      else if (box.bottom - tail.y < 0.02 * box.height) pixels.push({ x: tail.x, y: box.bottom });
    }
    pixels.sort((a, b) => a.x - b.x);
    return { pixels, warnings: [`深色曲线轨迹覆盖 ${Math.round(xSpan)} × ${Math.round(ySpan)} 像素，已连接网格缺口并做保形平滑`] };
  }

  function interpolatePixels(pixels, x) {
    if (x <= pixels[0].x) return pixels[0].y;
    if (x >= pixels[pixels.length - 1].x) return pixels[pixels.length - 1].y;
    let lo = 0;
    let hi = pixels.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pixels[mid].x <= x) lo = mid;
      else hi = mid;
    }
    const a = pixels[lo];
    const b = pixels[hi];
    const f = (x - a.x) / Math.max(1e-9, b.x - a.x);
    return a.y + (b.y - a.y) * f;
  }
  function resampleCurve(calibration, pixels, count, options = {}) {
    const xKey = options.xUnit || calibration.x.unit;
    const yKey = options.yUnit || calibration.y.unit;
    const xCoefficient = unitCoefficient("x", xKey);
    const yCoefficient = unitCoefficient("y", yKey);
    if (!xCoefficient || !yCoefficient) throw new Error("无法识别坐标轴单位；请在“处理选项”中手动选择流量轴和静压轴单位后重试");
    const start = pixels[0].x;
    const end = pixels[pixels.length - 1].x;
    if (!(end > start)) throw new Error("曲线有效风量范围为零");
    const rows = [];
    const sampledPixels = [];
    const anchorZeroFlow = Math.abs(pixels[0].x - calibration.box.left) <= 1 && Math.abs(calibration.x.samples[0].value) < 1e-12;
    const anchorZeroPressure = Math.abs(pixels[pixels.length - 1].y - calibration.box.bottom) <= 1 && Math.abs(calibration.y.samples[calibration.y.samples.length - 1].value) < 1e-12;
    for (let i = 0; i < count; i++) {
      const x = start + (end - start) * i / (count - 1);
      const y = interpolatePixels(pixels, x);
      let q = (calibration.x.slope * x + calibration.x.intercept) * xCoefficient;
      let p = (calibration.y.slope * y + calibration.y.intercept) * yCoefficient;
      if (i === 0 && anchorZeroFlow) q = 0;
      if (i === count - 1 && anchorZeroPressure) p = 0;
      if (![q, p].every(Number.isFinite)) throw new Error("坐标换算产生无效数值");
      rows.push({ q, p });
      sampledPixels.push({ x, y });
    }
    if (rows[rows.length - 1].q <= 0 || rows[0].p <= 0) throw new Error("提取端点超出有效坐标范围，请检查选页和叠图");
    return { rows, sampledPixels, xKey, yKey, xCoefficient, yCoefficient };
  }

  return {
    FLOW_TO_CFM, PRESS_TO_INH2O, FLOW_LABELS, PRESS_LABELS,
    detectFlowUnit, detectPressureUnit, unitLabel, unitCoefficient,
    parseNumber, calibrate, gridPositions, quickFrameScore, extractCurve, resampleCurve,
  };
})();

if (typeof self !== "undefined") self.PQEngine = PQEngine;
