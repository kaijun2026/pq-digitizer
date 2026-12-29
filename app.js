"use strict";

const $ = id => document.getElementById(id);
const input = $("pdf-input");
const dropZone = $("drop-zone");
const startButton = $("start-button");
const cancelButton = $("cancel-button");
const formError = $("form-error");
let selectedFile = null;
let worker = null;
let running = false;
let result = null;

function showError(message) {
  formError.textContent = message;
  formError.hidden = !message;
}
function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
function setFile(file) {
  showError("");
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") { showError("请选择一个 PDF 文件。"); return; }
  if (!file.size) { showError("该文件为空，请重新选择。"); return; }
  if (file.size > 150 * 1024 * 1024) { showError("首版支持不超过 150 MB 的 PDF，以避免浏览器内存不足。"); return; }
  selectedFile = file;
  result = null;
  $("result-panel").hidden = true;
  $("file-name").textContent = file.name;
  $("file-size").textContent = `${formatBytes(file.size)} · 仅在当前浏览器中读取`;
  $("file-summary").hidden = false;
  startButton.disabled = running;
}
function clearFile() {
  if (running) cancelProcessing();
  selectedFile = null;
  result = null;
  input.value = "";
  $("file-summary").hidden = true;
  $("result-panel").hidden = true;
  startButton.disabled = true;
  showError("");
}
function updateSteps(activeStep, completed = false) {
  const order = ["read", "axes", "curve", "output"];
  const activeIndex = order.indexOf(activeStep);
  for (const [index, name] of order.entries()) {
    const element = $(`step-${name}`);
    element.classList.toggle("done", completed || index < activeIndex);
    element.classList.toggle("active", !completed && index === activeIndex);
  }
}
function setProgress(data) {
  $("progress-bar").style.width = `${data.percent}%`;
  $("progress-percent").textContent = `${data.percent}%`;
  $("progress-stage").textContent = data.stage || "处理中";
  $("current-step").textContent = data.detail || "";
  updateSteps(data.step || "read");
}
function setRunning(value) {
  running = value;
  startButton.disabled = value || !selectedFile;
  cancelButton.hidden = !value;
  input.disabled = value;
  $("idle-state").hidden = value;
  $("active-state").hidden = !value && !$("active-state").dataset.finished;
  if (value) {
    delete $("active-state").dataset.finished;
    $("active-state").hidden = false;
    $("result-panel").hidden = true;
    $("status-chip").className = "status-chip running";
    $("status-chip").textContent = "处理中";
    setProgress({ percent: 0, stage: "准备解析 PDF", detail: "正在创建本地处理 Worker…", step: "read" });
  }
}
function finishStatus(success, message) {
  delete $("active-state").dataset.finished;
  $("active-state").dataset.finished = "true";
  $("idle-state").hidden = true;
  $("active-state").hidden = false;
  $("status-chip").className = `status-chip ${success ? "success" : "failed"}`;
  $("status-chip").textContent = success ? "已完成" : "未完成";
  $("current-step").textContent = message;
  if (success) {
    $("progress-bar").style.width = "100%";
    $("progress-percent").textContent = "100%";
    $("progress-stage").textContent = "曲线与下载文件已生成";
    updateSteps("output", true);
  }
}
function terminateWorker() {
  if (worker) { worker.terminate(); worker = null; }
}
function cancelProcessing() {
  if (!running) return;
  terminateWorker();
  setRunning(false);
  finishStatus(false, "处理已取消，文件仍保留，可修改选项后重试。");
  $("status-chip").textContent = "已取消";
  showError("已取消处理，未生成或上传任何文件。 ");
}
async function startProcessing() {
  if (!selectedFile || running) return;
  showError("");
  if (location.protocol === "file:") { showError("浏览器不允许从 file:// 页面启动本地 Worker。请通过 GitHub Pages 或任意静态 HTTP 服务打开本工具。"); return; }
  if (!window.Worker || !window.OffscreenCanvas) { showError("当前浏览器缺少 Worker 或 OffscreenCanvas 支持，请使用新版 Chrome、Edge 或 Firefox。"); return; }
  const pageValue = $("page-number").value.trim();
  const pageNumber = pageValue ? Number(pageValue) : null;
  if (pageNumber !== null && (!Number.isInteger(pageNumber) || pageNumber < 1)) { showError("PDF 页码应为从 1 开始的整数，或留空自动选页。"); return; }
  setRunning(true);
  try {
    const buffer = await selectedFile.arrayBuffer();
    const options = {
      fileName: selectedFile.name,
      pageNumber,
      dpi: Number($("dpi").value),
      sampleCount: Number($("sample-count").value),
      xUnit: $("x-unit").value,
      yUnit: $("y-unit").value,
    };
    worker = new Worker("./worker.js");
    worker.onmessage = event => {
      const data = event.data;
      if (data.type === "progress") { setProgress(data); return; }
      terminateWorker();
      setRunning(false);
      if (data.type === "error") {
        finishStatus(false, "未生成结果。请根据提示调整选项后重试。");
        showError(data.message || "处理失败，请检查 PDF 和选项。");
        return;
      }
      if (data.type === "done") {
        result = data.result;
        displayResult(result);
        finishStatus(true, `PDF 第 ${result.pageNumber} 页处理成功，已生成 ${result.rows.length} 个数据点。`);
      }
    };
    worker.onerror = event => {
      terminateWorker();
      setRunning(false);
      finishStatus(false, "处理 Worker 启动或运行失败。 ");
      showError(`浏览器处理失败：${event.message || "无法加载本地资源"}。请确认部署文件完整，并通过 HTTP/HTTPS 打开。`);
    };
    worker.postMessage({ type: "start", buffer, options }, [buffer]);
  } catch (error) {
    terminateWorker();
    setRunning(false);
    finishStatus(false, "无法读取文件或启动处理。 ");
    showError(error.message || String(error));
  }
}
function valueAt(axis, pixel) { return axis.slope * pixel + axis.intercept; }
function formatNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return "—";
  return Number(value.toFixed(digits)).toLocaleString("zh-CN", { maximumFractionDigits: digits });
}
function drawOverlay(data) {
  const canvas = $("preview-canvas");
  const { width, height, buffer } = data.image;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  const image = new ImageData(new Uint8ClampedArray(buffer), width, height);
  context.putImageData(image, 0, 0);
  const lineWidth = Math.max(2, Math.round(width / 650));
  const box = data.box;
  context.save();
  context.strokeStyle = "#23a36d";
  context.lineWidth = lineWidth;
  context.setLineDash([lineWidth * 4, lineWidth * 3]);
  context.strokeRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
  context.setLineDash([]);
  const trace = data.sampledPixels && data.sampledPixels.length ? data.sampledPixels : data.pixels;
  if (trace && trace.length) {
    context.beginPath();
    context.moveTo(trace[0].x, trace[0].y);
    for (let i = 1; i < trace.length; i++) context.lineTo(trace[i].x, trace[i].y);
    context.strokeStyle = "rgba(0,35,50,.72)";
    context.lineWidth = lineWidth * 2.6;
    context.lineJoin = "round";
    context.lineCap = "round";
    context.stroke();
    context.strokeStyle = "#00b7db";
    context.lineWidth = lineWidth * 1.35;
    context.stroke();
    const step = Math.max(1, Math.floor(trace.length / 36));
    context.fillStyle = "#fff";
    context.strokeStyle = "#008eae";
    context.lineWidth = Math.max(1, lineWidth * 0.65);
    for (let i = 0; i < trace.length; i += step) {
      context.beginPath();
      context.arc(trace[i].x, trace[i].y, lineWidth * 1.7, 0, Math.PI * 2);
      context.fill();
      context.stroke();
    }
    for (const index of [0, trace.length - 1]) {
      context.beginPath();
      context.arc(trace[index].x, trace[index].y, lineWidth * 2.5, 0, Math.PI * 2);
      context.fillStyle = "#00b7db";
      context.fill();
      context.strokeStyle = "#fff";
      context.lineWidth = lineWidth;
      context.stroke();
    }
  }
  context.restore();
}
function displayResult(data) {
  $("result-subtitle").textContent = `${data.fileName} · 第 ${data.pageNumber} / ${data.pageCount} 页 · ${data.dpi} DPI`;
  $("q-max").textContent = formatNumber(data.qMax, 3);
  $("p-max").textContent = formatNumber(data.pMax, 4);
  $("result-page").textContent = data.pageNumber;
  $("result-points").textContent = data.rows.length;
  $("raw-x-unit").textContent = `${data.x.label}（${data.x.samples.length} 个刻度）`;
  $("raw-y-unit").textContent = `${data.y.label}（${data.y.samples.length} 个刻度）`;
  $("calibration-source").textContent = data.source;
  const x0 = valueAt(data.x, data.box.left);
  const x1 = valueAt(data.x, data.box.right);
  const y0 = valueAt(data.y, data.box.bottom);
  const y1 = valueAt(data.y, data.box.top);
  $("axis-ranges").textContent = `${formatNumber(x0, 3)}–${formatNumber(x1, 3)} ${data.x.label} / ${formatNumber(y0, 3)}–${formatNumber(y1, 3)} ${data.y.label}`;
  const list = $("warning-list");
  list.replaceChildren();
  for (const warning of data.warnings) {
    const item = document.createElement("li");
    item.textContent = warning;
    list.appendChild(item);
  }
  drawOverlay(data);
  $("result-panel").hidden = false;
  requestAnimationFrame(() => $("result-panel").scrollIntoView({ behavior: "smooth", block: "start" }));
}
function outputStem() {
  return (result ? result.fileName.replace(/\.pdf$/i, "") : "pq_curve").replace(/[\\/:*?"<>|]/g, "_") || "pq_curve";
}
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
function downloadCSV() {
  if (!result) return;
  const lines = ["Flow_CFM,Pressure_inH2O"];
  for (const row of result.rows) lines.push(`${row.q.toFixed(6)},${row.p.toFixed(6)}`);
  downloadBlob(new Blob(["﻿", lines.join("\r\n")], { type: "text/csv;charset=utf-8" }), `${outputStem()}_pq.csv`);
}

dropZone.addEventListener("click", () => { if (!running) input.click(); });
dropZone.addEventListener("keydown", event => { if ((event.key === "Enter" || event.key === " ") && !running) { event.preventDefault(); input.click(); } });
input.addEventListener("change", () => setFile(input.files[0]));
for (const eventName of ["dragenter", "dragover"]) dropZone.addEventListener(eventName, event => { event.preventDefault(); if (!running) dropZone.classList.add("dragging"); });
for (const eventName of ["dragleave", "drop"]) dropZone.addEventListener(eventName, event => { event.preventDefault(); dropZone.classList.remove("dragging"); });
dropZone.addEventListener("drop", event => { if (!running) setFile(event.dataTransfer.files[0]); });
$("remove-file").addEventListener("click", clearFile);
startButton.addEventListener("click", startProcessing);
cancelButton.addEventListener("click", cancelProcessing);
$("download-csv").addEventListener("click", downloadCSV);
$("download-overlay").addEventListener("click", () => {
  if (!result) return;
  $("preview-canvas").toBlob(blob => { if (blob) downloadBlob(blob, `${outputStem()}_overlay.png`); }, "image/png");
});
window.addEventListener("beforeunload", event => { if (running) { event.preventDefault(); event.returnValue = ""; } });
