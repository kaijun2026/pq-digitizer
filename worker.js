/* global importScripts, self, pdfjsLib, Tesseract, OffscreenCanvas, ImageData */
"use strict";

importScripts("./vendor/pdf.min.js", "./engine.js?v=20261230b");

const engine = self.PQEngine;
const baseURL = new URL("./", self.location.href);
const pdfWorkerURL = new URL("vendor/pdf.worker.min.js", baseURL).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerURL;
// PDF.js 在嵌套 Worker 中可能误入依赖 document 的 fake-worker 分支。
// 显式持有真实 WorkerPort，确保 GitHub Pages 上也不需要主线程 DOM。
pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(pdfWorkerURL);

let ocrWorker = null;

function postProgress(percent, stage, detail, step = "read") {
  self.postMessage({ type: "progress", percent: Math.round(percent), stage, detail, step });
}
function compactText(text) { return String(text || "").replace(/\s+/g, "").toLowerCase(); }
function pageTextScore(text) {
  const compact = compactText(text);
  const keywords = [
    ["p&qcurve", 24], ["pqcurve", 24], ["p&qcharacteristic", 20],
    ["airflow", 5], ["airflowrate", 5], ["staticpressure", 5], ["airpressure", 5],
    ["cfm", 3], ["m3/min", 3], ["m³/min", 3], ["mmh2o", 3], ["mmh₂o", 3], ["inh2o", 3], ["inh₂o", 3],
    ["p&q", 7], ["curve", 1],
  ];
  let score = 0;
  for (const [keyword, weight] of keywords) if (compact.includes(compactText(keyword))) score += weight;
  return score;
}
function textBoxesFromContent(content, viewport) {
  const boxes = [];
  for (const item of content.items) {
    if (!item.str || !item.str.trim()) continue;
    const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
    const angle = Math.atan2(transform[1], transform[0]);
    const fontHeight = Math.max(2, Math.hypot(transform[2], transform[3]));
    const width = Math.max(0, item.width * viewport.scale);
    const start = { x: transform[4], y: transform[5] };
    const end = { x: start.x + Math.cos(angle) * width, y: start.y + Math.sin(angle) * width };
    const up = { x: Math.sin(angle) * fontHeight, y: -Math.cos(angle) * fontHeight };
    const points = [start, end, { x: start.x + up.x, y: start.y + up.y }, { x: end.x + up.x, y: end.y + up.y }];
    const x0 = Math.max(0, Math.min(...points.map(p => p.x)) - 1);
    const x1 = Math.min(viewport.width, Math.max(...points.map(p => p.x)) + 1);
    const y0 = Math.max(0, Math.min(...points.map(p => p.y)) - 1);
    const y1 = Math.min(viewport.height, Math.max(...points.map(p => p.y)) + 2);
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    boxes.push({ text: item.str.trim(), x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, confidence: 100 });
  }
  return boxes;
}
function grayFromImage(imageData) {
  const { width, height, data } = imageData;
  const gray = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return { width, height, data: gray };
}
async function renderPage(page, dpi) {
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvasFactory = {
    create(width, height) {
      const canvas = new OffscreenCanvas(width, height);
      return { canvas, context: canvas.getContext("2d", { alpha: false }) };
    },
    reset(pair, width, height) { pair.canvas.width = width; pair.canvas.height = height; },
    destroy(pair) { pair.canvas.width = 0; pair.canvas.height = 0; pair.canvas = null; pair.context = null; },
  };
  const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!context) throw new Error("当前浏览器无法创建离屏画布，请使用新版 Chrome、Edge 或 Firefox");
  await page.render({ canvasContext: context, viewport, background: "#ffffff", canvasFactory }).promise;
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  return { canvas, viewport, imageData, gray: grayFromImage(imageData) };
}
async function getOCRWorker() {
  if (ocrWorker) return ocrWorker;
  if (typeof Tesseract === "undefined") importScripts("./vendor/tesseract.min.js");
  ocrWorker = await Tesseract.createWorker("eng", 1, {
    workerPath: new URL("vendor/tesseract-worker.min.js", baseURL).href,
    corePath: new URL("vendor/core", baseURL).href,
    langPath: new URL("vendor/lang", baseURL).href,
    gzip: true,
    cacheMethod: "write",
    logger: message => {
      if (message.status === "recognizing text") postProgress(30 + (message.progress || 0) * 28, "浏览器 OCR 识别刻度", `OCR ${Math.round((message.progress || 0) * 100)}%`, "axes");
      else if (message.status) postProgress(27, "初始化浏览器 OCR", message.status, "axes");
    },
  });
  await ocrWorker.setParameters({ tessedit_pageseg_mode: "11", preserve_interword_spaces: "1" });
  return ocrWorker;
}
function ocrWords(data) {
  if (Array.isArray(data.words) && data.words.length) return data.words;
  const words = [];
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) for (const word of line.words || []) words.push(word);
    }
  }
  return words;
}
const OCR_DIGITS = "0123456789.,-";
// 扫描件刻度数字通常又小又浅：先灰度化，再按 2% 分位裁掉背景做对比度拉伸，
// 最后放大到接近 Tesseract 的最佳字号，可显著提升小字号刻度的识别率。
function enhanceCanvas(canvas, scale, binarize) {
  const width = Math.max(1, Math.round(canvas.width * scale));
  const height = Math.max(1, Math.round(canvas.height * scale));
  const output = new OffscreenCanvas(width, height);
  const context = output.getContext("2d", { willReadFrequently: true });
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(canvas, 0, 0, width, height);
  const image = context.getImageData(0, 0, width, height);
  const data = image.data;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    const value = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    data[i] = data[i + 1] = data[i + 2] = value;
    histogram[value]++;
  }
  const total = width * height;
  let low = 0;
  let high = 255;
  let accumulated = 0;
  for (let value = 0; value < 256; value++) {
    accumulated += histogram[value];
    if (accumulated > total * 0.02) { low = value; break; }
  }
  accumulated = 0;
  for (let value = 255; value >= 0; value--) {
    accumulated += histogram[value];
    if (accumulated > total * 0.02) { high = value; break; }
  }
  const span = Math.max(1, high - low);
  if (binarize) {
    // Otsu 自适应阈值：低清扫描件的灰底、模糊边缘用固定阈值会连成一片，
    // 自适应阈值能把刻度数字重新分离成清晰的黑白笔画。
    let sum = 0;
    for (let value = 0; value < 256; value++) sum += value * histogram[value];
    let backgroundWeight = 0;
    let backgroundSum = 0;
    let bestVariance = -1;
    let threshold = 128;
    for (let value = 0; value < 256; value++) {
      backgroundWeight += histogram[value];
      if (!backgroundWeight) continue;
      const foregroundWeight = total - backgroundWeight;
      if (!foregroundWeight) break;
      backgroundSum += value * histogram[value];
      const backgroundMean = backgroundSum / backgroundWeight;
      const foregroundMean = (sum - backgroundSum) / foregroundWeight;
      const variance = backgroundWeight * foregroundWeight * (backgroundMean - foregroundMean) ** 2;
      if (variance > bestVariance) { bestVariance = variance; threshold = value; }
    }
    for (let i = 0; i < data.length; i += 4) {
      const value = data[i] > threshold ? 255 : 0;
      data[i] = data[i + 1] = data[i + 2] = value;
    }
    context.putImageData(image, 0, 0);
    return output;
  }
  for (let i = 0; i < data.length; i += 4) {
    const value = Math.max(0, Math.min(255, ((data[i] - low) * 255) / span));
    data[i] = data[i + 1] = data[i + 2] = value;
  }
  context.putImageData(image, 0, 0);
  return output;
}
function rotateCanvas(canvas, clockwise) {
  const output = new OffscreenCanvas(canvas.height, canvas.width);
  const context = output.getContext("2d");
  if (clockwise) {
    context.translate(canvas.height, 0);
    context.rotate(Math.PI / 2);
  } else {
    context.translate(0, canvas.width);
    context.rotate(-Math.PI / 2);
  }
  context.drawImage(canvas, 0, 0);
  return output;
}
async function recognizeBoxes(canvas, whitelist) {
  const worker = await getOCRWorker();
  if (whitelist) await worker.setParameters({ tessedit_char_whitelist: whitelist });
  try {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    const result = await worker.recognize(blob, {}, { blocks: true, text: true });
    return ocrWords(result.data).filter(word => word.text && word.text.trim() && word.bbox).map(word => {
      const { x0, y0, x1, y1 } = word.bbox;
      return { text: word.text.trim(), x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, confidence: word.confidence || 0 };
    });
  } finally {
    if (whitelist) await worker.setParameters({ tessedit_char_whitelist: "" });
  }
}
// 把旋转过、放大过的画布上识别到的文字框还原到原始页面像素坐标。
function restoreBox(box, rotate, pageWidth, pageHeight, scale) {
  const scaledWidth = pageWidth * scale;
  const scaledHeight = pageHeight * scale;
  let x0 = box.x0;
  let y0 = box.y0;
  let x1 = box.x1;
  let y1 = box.y1;
  if (rotate === 1) {
    x0 = box.y0; y0 = scaledHeight - box.x1;
    x1 = box.y1; y1 = scaledHeight - box.x0;
  } else if (rotate === -1) {
    x0 = scaledWidth - box.y1; y0 = box.x0;
    x1 = scaledWidth - box.y0; y1 = box.x1;
  }
  const restored = { x0: x0 / scale, y0: y0 / scale, x1: x1 / scale, y1: y1 / scale };
  return { ...box, ...restored, cx: (restored.x0 + restored.x1) / 2, cy: (restored.y0 + restored.y1) / 2 };
}
async function selectCandidates(pdf, options, textCache) {
  if (options.pageNumber) {
    if (options.pageNumber < 1 || options.pageNumber > pdf.numPages) throw new Error(`PDF 页码超出范围：共 ${pdf.numPages} 页`);
    return [{ index: options.pageNumber - 1, score: 999, source: "手动指定" }];
  }
  const candidates = [];
  for (let index = 0; index < pdf.numPages; index++) {
    const page = await pdf.getPage(index + 1);
    const content = await page.getTextContent();
    const text = content.items.map(item => item.str).join(" ");
    textCache.set(index, content);
    const score = pageTextScore(text);
    if (score > 0) candidates.push({ index, score, source: "PDF 文字评分" });
    page.cleanup();
    if (index % 3 === 0 || index === pdf.numPages - 1) postProgress(4 + 12 * (index + 1) / pdf.numPages, "搜索 PQ 曲线页", `读取第 ${index + 1} / ${pdf.numPages} 页`, "read");
  }
  if (candidates.length) return candidates.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 4);

  if (pdf.numPages === 1) return [{ index: 0, score: 1, source: "单页扫描 PDF" }];

  postProgress(16, "文字层为空，扫描图框候选", "正在低分辨率检查页面", "read");
  const frameCandidates = [];
  const scanCount = Math.min(pdf.numPages, 100);
  for (let index = 0; index < scanCount; index++) {
    const page = await pdf.getPage(index + 1);
    let rendered;
    try {
      rendered = await renderPage(page, 60);
    } catch (_) {
      page.cleanup();
      continue;
    }
    const score = engine.quickFrameScore(rendered.gray);
    frameCandidates.push({ index, score, source: "页面图框评分" });
    page.cleanup();
    postProgress(16 + 10 * (index + 1) / scanCount, "扫描图框候选", `检查第 ${index + 1} / ${scanCount} 页`, "read");
  }
  if (!frameCandidates.length) throw new Error("此多页扫描 PDF 无法在当前浏览器中自动缩图选页；请手动输入 PQ 图所在页码后重试");
  frameCandidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const bestScore = frameCandidates[0] ? frameCandidates[0].score : 0;
  return frameCandidates.filter(item => item.score >= Math.max(2, bestScore * 0.55)).slice(0, 4);
}
async function processPDF(buffer, options) {
  postProgress(2, "加载 PDF 解析器", "初始化本地 PDF.js Worker", "read");
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false });
  const pdf = await loadingTask.promise;
  const textCache = new Map();
  const failures = [];
  try {
    postProgress(4, "读取 PDF", `共 ${pdf.numPages} 页`, "read");
    const candidates = await selectCandidates(pdf, options, textCache);
    if (!candidates.length) throw new Error("未找到可能的 PQ 曲线页；请手动输入 PDF 页码后重试");
    for (let attempt = 0; attempt < candidates.length; attempt++) {
      const candidate = candidates[attempt];
      const pageNumber = candidate.index + 1;
      try {
        postProgress(20 + attempt * 5, "渲染候选页面", `尝试 PDF 第 ${pageNumber} 页（${candidate.source}）`, "axes");
        const page = await pdf.getPage(pageNumber);
        const dpi = options.dpi || 220;
        const rendered = await renderPage(page, dpi);
        let content = textCache.get(candidate.index);
        if (!content) { content = await page.getTextContent(); textCache.set(candidate.index, content); }
        let boxes = textBoxesFromContent(content, rendered.viewport);
        let calibration = engine.calibrate(rendered.gray, boxes, options);
        let source = "PDF 文字层 + 网格线";
        const warnings = [`自动选择 PDF 第 ${pageNumber} 页（${candidate.source}，评分 ${candidate.score}）`];

        const missingUnits = calibration && (!(options.xUnit || calibration.x.unit) || !(options.yUnit || calibration.y.unit));
        if (!calibration || missingUnits) {
          postProgress(27, "文字标定不足，启动 OCR", `识别第 ${pageNumber} 页刻度与单位`, "axes");
          const unitCompleteness = value => value ? Number(Boolean(options.xUnit || value.x.unit)) + Number(Boolean(options.yUnit || value.y.unit)) : -1;
          const calibrationRank = value => value ? unitCompleteness(value) * 1e9 + value.score : -1;
          const pageWidth = rendered.canvas.width;
          const pageHeight = rendered.canvas.height;
          // 内存上限约 2400 万像素，避免放大后在高分屏或移动端爆内存。
          const enhanceScale = Math.max(1, Math.min(1.8, Number(Math.sqrt(24000000 / (pageWidth * pageHeight)).toFixed(2))));
          const textUnits = boxes.filter(box => engine.detectFlowUnit(box.text) || engine.detectPressureUnit(box.text));
          const variants = [
            { label: "整页", rotate: 0, enhance: false, binarize: false, whitelist: "" },
            { label: "顺时针旋转", rotate: 1, enhance: false, binarize: false, whitelist: "" },
            { label: "逆时针旋转", rotate: -1, enhance: false, binarize: false, whitelist: "" },
            { label: "数字白名单", rotate: 0, enhance: false, binarize: false, whitelist: OCR_DIGITS },
            { label: "数字白名单并顺时针旋转", rotate: 1, enhance: false, binarize: false, whitelist: OCR_DIGITS },
            { label: "数字白名单并逆时针旋转", rotate: -1, enhance: false, binarize: false, whitelist: OCR_DIGITS },
            { label: "增强整页", rotate: 0, enhance: true, binarize: false, whitelist: "" },
            { label: "增强并顺时针旋转", rotate: 1, enhance: true, binarize: false, whitelist: "" },
            { label: "增强并逆时针旋转", rotate: -1, enhance: true, binarize: false, whitelist: "" },
            { label: "二值化整页", rotate: 0, enhance: true, binarize: true, whitelist: "" },
            { label: "二值化并顺时针旋转", rotate: 1, enhance: true, binarize: true, whitelist: "" },
            { label: "二值化并逆时针旋转", rotate: -1, enhance: true, binarize: true, whitelist: "" },
            { label: "增强数字白名单", rotate: 0, enhance: true, binarize: false, whitelist: OCR_DIGITS },
            { label: "二值化数字白名单", rotate: 0, enhance: true, binarize: true, whitelist: OCR_DIGITS },
          ];
          const ocrDeadline = Date.now() + 90000;
          let ocrBoxes = [];
          let ocrCalibration = null;
          let usedRotation = false;
          let usedEnhancement = false;
          let usedWhitelist = false;
          for (let index = 0; index < variants.length; index++) {
            if (ocrCalibration && unitCompleteness(ocrCalibration) === 2) break;
            if (Date.now() > ocrDeadline) break;
            const variant = variants[index];
            postProgress(27 + Math.min(5, index), "多轮 OCR 识别", `第 ${pageNumber} 页：${variant.label}`, "axes");
            const scale = variant.enhance ? enhanceScale : 1;
            let canvas = rendered.canvas;
            try {
              if (variant.enhance) canvas = enhanceCanvas(canvas, scale, variant.binarize);
              if (variant.rotate) canvas = rotateCanvas(canvas, variant.rotate === 1);
            } catch (_) {
              continue;
            }
            let found = [];
            try {
              found = await recognizeBoxes(canvas, variant.whitelist);
            } catch (_) {
              found = [];
            }
            if (!found.length) continue;
            ocrBoxes = ocrBoxes.concat(found.map(box => restoreBox(box, variant.rotate, pageWidth, pageHeight, scale)));
            let candidate = engine.calibrate(rendered.gray, ocrBoxes, options);
            if (!candidate && textUnits.length) candidate = engine.calibrate(rendered.gray, ocrBoxes.concat(textUnits), options);
            if (candidate && calibrationRank(candidate) > calibrationRank(ocrCalibration)) {
              ocrCalibration = candidate;
              usedRotation = variant.rotate !== 0;
              usedEnhancement = Boolean(variant.enhance);
              usedWhitelist = Boolean(variant.whitelist);
            }
          }
          if (ocrCalibration && calibrationRank(ocrCalibration) >= calibrationRank(calibration)) {
            // OCR 结果必须足够可靠才采纳：刻度太少或拟合误差偏大时宁可明确失败，
            // 也不要给出看似正常但实际错误的坐标。
            const reliable = ocrCalibration.x.samples.length >= 5
              && ocrCalibration.y.samples.length >= 5
              && ocrCalibration.x.relative <= 0.02
              && ocrCalibration.y.relative <= 0.02;
            if (!reliable) {
              throw new Error("OCR 识别到的刻度不足以可靠标定（刻度数量或线性度不足）；请提高 PDF 清晰度、改用更高 DPI，或在“处理选项”中手动指定页码与坐标轴单位后重试");
            }
            calibration = ocrCalibration;
            source = usedEnhancement
              ? (usedRotation ? "浏览器增强旋转 OCR + 网格线" : "浏览器增强 OCR + 网格线")
              : (usedRotation ? "浏览器旋转 OCR + 网格线" : "浏览器 OCR + 网格线");
            warnings.push("PDF 文字层不足以完成标定，已使用本地 Tesseract OCR");
            if (usedRotation) warnings.push("已通过旋转页面识别竖排刻度并转换回原坐标");
            if (usedEnhancement) warnings.push(`已对第 ${pageNumber} 页做灰度对比度拉伸与 ${enhanceScale}× 放大后重新识别刻度`);
            if (usedWhitelist) warnings.push("已用数字白名单模式重新识别刻度数字");
            warnings.push("扫描件 OCR 为实验功能：请重点核对双单位刻度列、页码与叠图后再使用 CSV");
          }
        }
        if (!calibration) throw new Error("无法组成可靠的线性坐标刻度组");
        if (!(options.xUnit || calibration.x.unit) || !(options.yUnit || calibration.y.unit)) {
          throw new Error("坐标轴单位未能可靠识别；请在“处理选项”中手动选择流量轴和静压轴单位后重试（扫描件的竖排单位尤其需要人工核对）");
        }

        postProgress(66, "标定完成", `X: ${calibration.x.samples.length} 个刻度；Y: ${calibration.y.samples.length} 个刻度`, "curve");
        const extracted = engine.extractCurve(rendered.gray, calibration.box, calibration.grid, rendered.imageData.data);
        postProgress(82, "曲线提取完成", `正在换算并采样 ${options.sampleCount || 201} 个数据点`, "curve");
        const sampled = engine.resampleCurve(calibration, extracted.pixels, options.sampleCount || 201, options);
        warnings.push(...calibration.warnings, ...extracted.warnings);
        warnings.push(`单位换算：${engine.unitLabel("x", sampled.xKey)} → CFM（×${sampled.xCoefficient}）；${engine.unitLabel("y", sampled.yKey)} → inH₂O（×${sampled.yCoefficient}）`);
        warnings.push("请通过叠图核对曲线位置与端点后再用于工程计算");
        postProgress(96, "生成叠图与 CSV", "整理本地下载结果", "output");
        const qMax = sampled.rows[sampled.rows.length - 1].q;
        const pMax = sampled.rows[0].p;
        const result = {
          fileName: options.fileName || "curve.pdf",
          pageNumber, pageCount: pdf.numPages, dpi,
          source, warnings,
          box: calibration.box,
          x: { slope: calibration.x.slope, intercept: calibration.x.intercept, samples: calibration.x.samples, unit: sampled.xKey, label: engine.unitLabel("x", sampled.xKey), rms: calibration.x.rms },
          y: { slope: calibration.y.slope, intercept: calibration.y.intercept, samples: calibration.y.samples, unit: sampled.yKey, label: engine.unitLabel("y", sampled.yKey), rms: calibration.y.rms },
          rows: sampled.rows,
          pixels: extracted.pixels,
          sampledPixels: sampled.sampledPixels,
          qMax, pMax,
          image: { width: rendered.imageData.width, height: rendered.imageData.height, buffer: rendered.imageData.data.buffer },
        };
        page.cleanup();
        self.postMessage({ type: "done", result }, [result.image.buffer]);
        return;
      } catch (error) {
        failures.push(`第 ${pageNumber} 页：${error.message || error}`);
        if (options.pageNumber) break;
      }
    }
    throw new Error(`未能可靠提取 PQ 曲线。${failures.join("；")}。可尝试手动指定页码、提高 DPI 或指定坐标单位`);
  } finally {
    if (ocrWorker) { try { await ocrWorker.terminate(); } catch (_) { /* no-op */ } ocrWorker = null; }
    try { await pdf.destroy(); } catch (_) { /* no-op */ }
  }
}

self.onmessage = async event => {
  if (event.data.type !== "start") return;
  try {
    await processPDF(event.data.buffer, event.data.options || {});
  } catch (error) {
    self.postMessage({ type: "error", message: error && error.message ? error.message : String(error) });
  }
};
