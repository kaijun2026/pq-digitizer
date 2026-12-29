/* global importScripts, self, pdfjsLib, Tesseract, OffscreenCanvas, ImageData */
"use strict";

importScripts("./vendor/pdf.min.js", "./engine.js?v=20261229-2");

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
async function recognizeBoxes(canvas) {
  const worker = await getOCRWorker();
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const result = await worker.recognize(blob, {}, { blocks: true, text: true });
  const words = ocrWords(result.data);
  if (!words.length) throw new Error("OCR 未识别到可用文字");
  const boxes = words.filter(word => word.text && word.text.trim() && word.bbox).map(word => {
    const { x0, y0, x1, y1 } = word.bbox;
    return { text: word.text.trim(), x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, confidence: word.confidence || 0 };
  });
  return boxes;
}
async function recognizeRotatedBoxes(canvas, clockwise) {
  const rotated = new OffscreenCanvas(canvas.height, canvas.width);
  const context = rotated.getContext("2d");
  if (clockwise) {
    context.translate(canvas.height, 0);
    context.rotate(Math.PI / 2);
  } else {
    context.translate(0, canvas.width);
    context.rotate(-Math.PI / 2);
  }
  context.drawImage(canvas, 0, 0);
  const boxes = await recognizeBoxes(rotated);
  return boxes.map(box => {
    const original = clockwise ? {
      x0: box.y0, y0: canvas.height - box.x1,
      x1: box.y1, y1: canvas.height - box.x0,
    } : {
      x0: canvas.width - box.y1, y0: box.x0,
      x1: canvas.width - box.y0, y1: box.x1,
    };
    return { ...box, ...original, cx: (original.x0 + original.x1) / 2, cy: (original.y0 + original.y1) / 2 };
  });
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
          let ocrBoxes = await recognizeBoxes(rendered.canvas);
          let ocrCalibration = engine.calibrate(rendered.gray, ocrBoxes, options);
          if (!ocrCalibration && calibration && missingUnits) {
            const unitBoxes = boxes.filter(box => engine.detectFlowUnit(box.text) || engine.detectPressureUnit(box.text));
            ocrCalibration = engine.calibrate(rendered.gray, ocrBoxes.concat(unitBoxes), options);
          }
          const unitCompleteness = value => value ? Number(Boolean(options.xUnit || value.x.unit)) + Number(Boolean(options.yUnit || value.y.unit)) : -1;
          const calibrationRank = value => value ? unitCompleteness(value) * 1e9 + value.score : -1;
          let usedRotation = false;
          for (const clockwise of [true, false]) {
            if (ocrCalibration && unitCompleteness(ocrCalibration) === 2) break;
            postProgress(30, "识别竖排刻度", clockwise ? "顺时针旋转页面补充 OCR" : "逆时针旋转页面补充 OCR", "axes");
            ocrBoxes = ocrBoxes.concat(await recognizeRotatedBoxes(rendered.canvas, clockwise));
            const rotatedCalibration = engine.calibrate(rendered.gray, ocrBoxes, options);
            if (rotatedCalibration && calibrationRank(rotatedCalibration) > calibrationRank(ocrCalibration)) {
              ocrCalibration = rotatedCalibration;
              usedRotation = true;
            }
          }
          if (ocrCalibration && calibrationRank(ocrCalibration) >= calibrationRank(calibration)) {            calibration = ocrCalibration;
            source = usedRotation ? "浏览器旋转 OCR + 网格线" : "浏览器 OCR + 网格线";
            warnings.push("PDF 文字层不足以完成标定，已使用本地 Tesseract OCR");
            if (usedRotation) warnings.push("普通 OCR 标定不完整，已通过旋转页面识别竖排刻度并转换回原坐标");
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
