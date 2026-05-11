/**
 * ARCHIVE — Previous roadmap FAAS handler (inactive).
 * Uses d3 + jsdom + Prajna + Smriti. Not loaded by platform; kept for paste-back.
 */

import * as d3 from "d3";
import { JSDOM } from "jsdom";
import { smriti } from "/runtime/runtime-sdks/smriti.js";
import { prajna } from "/runtime/runtime-sdks/prajna.js";

const { select } = d3;

function parseISO(s) {
  if (!s || typeof s !== "string") {
    return new Date(NaN);
  }
  return new Date(s.trim());
}

function utcDayTicks(d) {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function differenceInDays(later, earlier) {
  return Math.round((utcDayTicks(later) - utcDayTicks(earlier)) / 86400000);
}

function addDaysUTC(base, deltaDays) {
  const out = new Date(base.getTime());
  out.setUTCDate(out.getUTCDate() + deltaDays);
  return out;
}

function formatMonthDayUTC(d) {
  const mo = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getUTCMonth()];
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${mo} ${day}`;
}

function safeJsonSnippet(o, len) {
  try {
    const s = JSON.stringify(o);
    return typeof s === "string" ? s.slice(0, len) : "";
  } catch {
    return "[unserializable]";
  }
}

function tracePush(steps, phase, extra = {}) {
  steps.push({ n: steps.length + 1, phase, atMs: Date.now(), ...extra });
}

function validDate(d) {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

function slugForFileName(title) {
  const t = String(title ?? "roadmap")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 48);
  return t || "roadmap";
}

function resolveUploadedLocation(upload) {
  if (!upload || typeof upload !== "object") {
    return null;
  }
  const d = upload.data && typeof upload.data === "object" ? upload.data : null;
  for (const s of [d?.fileUrl, d?.url, d?.location, d?.path, upload.fileUrl, upload.url, upload.location]) {
    if (typeof s === "string" && s.length > 0) {
      return s;
    }
  }
  const id = d?.fileId ?? d?.id ?? upload.fileId ?? upload.id;
  return id != null && id !== "" ? String(id) : null;
}

async function uploadSvgToSmriti({ svgBase64, title, steps }) {
  tracePush(steps, "upload_check", { hasBase64: Boolean(svgBase64), smritiFileUpload: Boolean(smriti?.file?.fileUpload) });

  if (!svgBase64) {
    tracePush(steps, "upload_skip", { reason: "no_svg_to_upload" });
    return { uploadedFileUrl: null, uploadError: "no_svg_to_upload" };
  }
  if (!smriti?.file?.fileUpload) {
    tracePush(steps, "upload_skip", { reason: "smriti_file_api_unavailable" });
    return { uploadedFileUrl: null, uploadError: "smriti_file_api_unavailable" };
  }

  const slug = slugForFileName(title);
  const fileName = `Roadmap_${slug}_${Date.now()}.svg`;

  try {
    tracePush(steps, "upload_call", { fileName });
    const upload = await smriti.file.fileUpload({
      fileName,
      mimeType: "image/svg+xml",
      fileData: svgBase64,
    });
    const uploadedFileUrl = resolveUploadedLocation(upload);
    if (!uploadedFileUrl) {
      tracePush(steps, "upload_done", { ok: false });
      return { uploadedFileUrl: null, uploadError: "upload_response_missing_url_or_id" };
    }
    tracePush(steps, "upload_done", { ok: true });
    return { uploadedFileUrl, uploadError: null };
  } catch (e) {
    tracePush(steps, "upload_error", { message: e?.message ?? String(e) });
    return { uploadedFileUrl: null, uploadError: e?.message ?? String(e) };
  }
}

async function renderGanttSVG(data, steps) {
  try {
    tracePush(steps, "render_enter", { rawItemCount: data?.items?.length ?? 0 });
    if (!data.items?.length) {
      tracePush(steps, "render_exit", { outcome: "no_items" });
      return { svgString: "", svgBase64: "" };
    }

    const width = 1200;
    const rowHeight = 45;
    const paddingLeft = 280;
    const paddingRight = 60;
    const chartWidth = width - paddingLeft - paddingRight;

    const rawItems = data.items.map((d) => ({ ...d, startObj: parseISO(d.start), endObj: parseISO(d.end) }));
    const items = rawItems.filter((d) => validDate(d.startObj) && validDate(d.endObj));
    tracePush(steps, "render_parsed_dates", { validItemCount: items.length });

    if (!items.length) {
      tracePush(steps, "render_exit", { outcome: "no_parseable_dates" });
      return { svgString: "", svgBase64: "", renderWarn: "no items with parseable ISO dates" };
    }

    const minDate = new Date(Math.min(...items.map((i) => i.startObj.getTime())));
    const maxDate = new Date(Math.max(...items.map((i) => i.endObj.getTime())));
    const totalDays = differenceInDays(maxDate, minDate) || 1;
    const maxRow = Math.max(...items.map((i) => i.row ?? 0), 0);
    const height = (maxRow + 1) * rowHeight + 120;
    const getX = (date) => paddingLeft + (differenceInDays(date, minDate) / totalDays) * chartWidth;

    tracePush(steps, "render_d3_jsdom_ready", { staticImport: true });
    const { window } = new JSDOM(`<!DOCTYPE html><html><body></body></html>`);
    const bodyNode = window.document.body;
    if (!bodyNode) throw new Error("JSDOM: missing body");

    const body = select(bodyNode);
    const svg = body
      .append("svg")
      .attr("width", width)
      .attr("height", height)
      .attr("xmlns", "http://www.w3.org/2000/svg")
      .style("background", "#ffffff")
      .style("font-family", "sans-serif");

    const defs = svg.append("defs");
    const grad = defs
      .append("linearGradient")
      .attr("id", "headerGrad")
      .attr("x1", "0%")
      .attr("y1", "0%")
      .attr("x2", "100%")
      .attr("y2", "0%");
    grad.append("stop").attr("offset", "0%").attr("style", "stop-color:#f8f9fa;stop-opacity:1");
    grad.append("stop").attr("offset", "100%").attr("style", "stop-color:#e9ecef;stop-opacity:1");

    svg.append("rect").attr("width", "100%").attr("height", "100%").attr("fill", "#ffffff");
    svg.append("rect").attr("width", "100%").attr("height", 70).attr("fill", "url(#headerGrad)");

    svg
      .append("text")
      .attr("x", 30)
      .attr("y", 40)
      .attr("font-size", 22)
      .attr("font-weight", 700)
      .attr("fill", "#1a1d21")
      .text(data.title || "Project Roadmap");

    svg
      .append("text")
      .attr("x", 30)
      .attr("y", 58)
      .attr("font-size", 14)
      .attr("fill", "#6c757d")
      .text(data.subtitle || "");

    svg
      .append("line")
      .attr("x1", paddingLeft)
      .attr("y1", 70)
      .attr("x2", paddingLeft)
      .attr("y2", height - 50)
      .attr("stroke", "#dee2e6")
      .attr("stroke-width", 1.5);

    const chart = svg.append("g");

    for (const item of items) {
      if ((item.row || 0) % 2 !== 0) continue;
      const ry = (item.row || 0) * rowHeight + 90;
      chart
        .append("rect")
        .attr("fill", "#fcfcfc")
        .attr("x", 0)
        .attr("y", ry - 15)
        .attr("width", width)
        .attr("height", rowHeight);
    }

    for (const item of items) {
      const x = getX(item.startObj);
      const w = Math.max(12, getX(item.endObj) - x);
      const y = (item.row || 0) * rowHeight + 90;
      chart
        .append("text")
        .attr("x", 30)
        .attr("y", y + 12)
        .attr("font-size", 14)
        .attr("font-weight", 500)
        .attr("fill", "#343a40")
        .text(item.name);
      if (item.type === "milestone") {
        const mx = x;
        const my = y + 5;
        const pathD =
          `M ${mx} ${my - 12} L ${mx + 12} ${my} L ${mx} ${my + 12} L ${mx - 12} ${my} Z`;
        chart.append("path").attr("d", pathD).attr("fill", item.color).attr("stroke", "#fff").attr("stroke-width", 2);
      } else {
        chart.append("rect").attr("x", x).attr("y", y - 4).attr("width", w).attr("height", 22).attr("rx", 6).attr("fill", item.color);
        chart
          .append("rect")
          .attr("x", x)
          .attr("y", y - 4)
          .attr("width", w)
          .attr("height", 8)
          .attr("rx", 6)
          .attr("fill", "#ffffff")
          .attr("fill-opacity", 0.15);
      }
    }

    svg
      .append("line")
      .attr("x1", paddingLeft)
      .attr("y1", height - 40)
      .attr("x2", width - paddingRight)
      .attr("y2", height - 40)
      .attr("stroke", "#adb5bd")
      .attr("stroke-width", 2);

    for (let i = 0; i <= 8; i++) {
      const tickDate = addDaysUTC(minDate, Math.floor(totalDays * (i / 8)));
      const tx = getX(tickDate);
      const lbl = formatMonthDayUTC(tickDate);
      svg.append("line").attr("x1", tx).attr("y1", height - 40).attr("x2", tx).attr("y2", height - 32).attr("stroke", "#adb5bd").attr("stroke-width", 1.5);
      svg
        .append("text")
        .attr("x", tx)
        .attr("y", height - 15)
        .attr("font-size", 11)
        .attr("font-weight", 600)
        .attr("fill", "#6c757d")
        .attr("text-anchor", "middle")
        .text(lbl);
      svg
        .append("line")
        .attr("x1", tx)
        .attr("y1", 70)
        .attr("x2", tx)
        .attr("y2", height - 40)
        .attr("stroke", "#e9ecef")
        .attr("stroke-dasharray", "4,4");
    }

    tracePush(steps, "render_d3_build_ok", { chartWidthUsed: chartWidth });

    const svgString = svg.node()?.outerHTML ?? "";
    const svgBase64 = Buffer.from(svgString).toString("base64");

    tracePush(steps, "render_exit", { outcome: "ok", svgChars: svgString.length });

    return { svgString, svgBase64 };
  } catch (e) {
    tracePush(steps, "render_error", { message: e?.message ?? String(e) });
    return { svgString: "", svgBase64: "", renderWarn: `SVG render failed: ${e?.message ?? String(e)}` };
  }
}

export default async function legacyHandler(event) {
  const steps = [];
  try {
    tracePush(steps, "1_handler_start", { hasContext: Boolean(event?.context) });
    const context = event.context;
    const input = context?.input || {};
    const prompt = input.prompt || "";
    tracePush(steps, "2_read_input", { promptLength: prompt.length });
    if (!prompt) throw new Error("Missing required input: 'prompt'");
    if (!prajna?.llm) throw new Error("Prajna SDK not available");

    const systemContext = `You are a project roadmap generator. Rules: flat items array with Planning/Execution/Testing/Closure, ISO dates.`;
    const schema = {
      type: "object",
      properties: {
        title: { type: "string" },
        subtitle: { type: "string" },
        startDate: { type: "string" },
        endDate: { type: "string" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              start: { type: "string" },
              end: { type: "string" },
              type: { type: "string", enum: ["task", "milestone"] },
              phase: { type: "string", enum: ["Planning", "Execution", "Testing", "Closure"] },
            },
            required: ["id", "name", "start", "end", "type", "phase"],
          },
        },
      },
      required: ["title", "subtitle", "startDate", "endDate", "items"],
    };

    tracePush(steps, "4_askStructured_call");
    const extraction = await prajna.llm.askStructured({ question: prompt, schema, context: systemContext });
    tracePush(steps, "5_askStructured_return", { hasData: Boolean(extraction?.data) });

    const data =
      extraction && typeof extraction.data === "object" && extraction.data !== null ? extraction.data : {};
    if (!Array.isArray(data.items)) data.items = [];
    tracePush(steps, "6_data_normalize", { itemCount: data.items.length });

    const palette = {
      Planning: "#007bff",
      Execution: "#6f42c1",
      Testing: "#ffc107",
      Closure: "#28a745",
      Milestone: "#dc3545",
    };
    const phaseConfig = {
      Planning: { start: 1, end: 4 },
      Execution: { start: 5, end: 12 },
      Testing: { start: 13, end: 16 },
      Closure: { start: 17, end: 20 },
    };
    const rowRegistry = {};

    data.items = [...data.items].sort((a, b) => parseISO(a.start).getTime() - parseISO(b.start).getTime());
    data.items = data.items.map((item) => {
      const startTime = parseISO(item.start).getTime();
      if (item.type === "milestone") {
        item.color = palette.Milestone;
        item.row = 0;
      } else {
        const phase = item.phase || "Execution";
        const range = phaseConfig[phase] || { start: 5, end: 20 };
        item.color = palette[phase] || palette.Execution;
        let assignedRow = range.start;
        const endTime = parseISO(item.end).getTime();
        for (let r = range.start; r <= range.end; r++) {
          if (!rowRegistry[r] || rowRegistry[r] < startTime) {
            assignedRow = r;
            break;
          }
        }
        item.row = assignedRow;
        rowRegistry[assignedRow] = endTime;
      }
      return item;
    });

    tracePush(steps, "7_layout_rows", { laidOutCount: data.items.length });

    const { svgString, svgBase64, renderWarn } = await renderGanttSVG(data, steps);
    const { uploadedFileUrl, uploadError } = await uploadSvgToSmriti({
      svgBase64,
      title: data.title,
      steps,
    });

    tracePush(steps, "9_handler_done", { success: true });
    return {
      success: true,
      steps,
      data,
      image: { format: "svg", mimeType: "image/svg+xml", base64: svgBase64, svg: svgString },
      uploadedFileUrl,
      ...(uploadError ? { uploadError } : {}),
      ...(renderWarn ? { renderWarn } : {}),
    };
  } catch (error) {
    tracePush(steps, "error", { message: error?.message ?? String(error), type: error?.constructor?.name });
    return {
      success: false,
      steps,
      error: error?.message ?? String(error),
      errorType: error?.constructor?.name,
    };
  }
}
