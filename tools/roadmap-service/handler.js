
import { prajna } from '/runtime/runtime-sdks/prajna.js';
import { smriti } from '/runtime/runtime-sdks/smriti.js';
import { createHash } from 'crypto';

function toIsoZ(value) {
  if (value == null || value === '') return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

/** Calendar dates (YYYY-MM-DD) → UTC midnight Z; otherwise parse as ISO. */
function normalizeRoadmapDate(value) {
  if (value == null || value === '') return value;
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.000Z`;
  return toIsoZ(s);
}

function tryParseObjectLoose(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return null;
}

function looksLikeRoadmapShape(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  if (Array.isArray(o.items) && o.items.length > 0) return true;
  if (Array.isArray(o.rows) && o.rows.length > 0) return true;
  if (Array.isArray(o.swimlanes) && o.swimlanes.length > 0) return true;
  if (Array.isArray(o.tasks) && o.tasks.length > 0) return true;
  if (Array.isArray(o.phases) && o.phases.length > 0) return true;
  return false;
}

function findRoadmapObjectDeep(root, maxDepth = 12) {
  if (root == null || maxDepth < 0) return null;
  const visited = new WeakSet();

  function walk(node, depth) {
    if (node == null || typeof node !== 'object') return null;
    if (visited.has(node)) return null;
    if (depth > maxDepth) return null;
    visited.add(node);

    if (looksLikeRoadmapShape(node)) return node;

    if (Array.isArray(node)) {
      for (const el of node) {
        const found = walk(el, depth + 1);
        if (found) return found;
      }
      return null;
    }

    for (const k of Object.keys(node)) {
      const found = walk(node[k], depth + 1);
      if (found) return found;
    }
    return null;
  }

  return walk(root, 0);
}

/** Unwrap common Prajna shapes and optional JSON string payloads. */
function peelRoadmapFromLlmResult(llmResult) {
  const candidates = [
    llmResult?.data?.response,
    llmResult?.data?.data?.response,
    llmResult?.data?.result,
    llmResult?.data?.output,
    llmResult?.data?.structured,
    llmResult?.data?.extracted,
    llmResult?.data?.payload,
    llmResult?.data?.answer,
    llmResult?.data?.content,
    llmResult?.data,
    llmResult?.response,
    llmResult?.answer,
  ];

  for (const raw of candidates) {
    let d = tryParseObjectLoose(raw);
    if (!d || typeof d !== 'object') continue;

    if (d.response != null && typeof d.response === 'object' && !Array.isArray(d.response)) {
      const inner = d.response;
      if (
        Array.isArray(inner.items) ||
        Array.isArray(inner.rows) ||
        Array.isArray(inner.tasks) ||
        Array.isArray(inner.milestones) ||
        Array.isArray(inner.phases) ||
        inner.title != null
      ) {
        d = inner;
      }
    }

    if (looksLikeRoadmapShape(d)) return d;

    for (const key of ['payload', 'output', 'data', 'result', 'structured', 'content']) {
      const inner = tryParseObjectLoose(d[key]);
      if (inner && looksLikeRoadmapShape(inner)) return inner;
    }
  }

  return findRoadmapObjectDeep(llmResult?.data ?? llmResult);
}

/** Extract JSON object from free-form LLM text (markdown fences, leading prose). */
function extractRoadmapJsonFromText(text) {
  if (text == null || typeof text !== 'string') return null;
  let s = text.replace(/^\uFEFF/, '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```/im.exec(s);
  if (fence) s = fence[1].trim();
  try {
    const parsed = JSON.parse(s);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    /* fall through */
  }
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Models sometimes paste flat roadmap JSON instead of invoking this tool — accept it and skip LLM. */
const EMBEDDED_TASK_PALETTE = ['#0288D1', '#7E57C2', '#FF8A65', '#FFD54F', '#66BB6A', '#00897B'];

function isFlatRoadmapShape(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.items) || obj.items.length === 0) return false;
  for (const it of obj.items) {
    if (!it || typeof it !== 'object') return false;
    const st = it.start ?? it.begin;
    const en = it.end ?? it.finish;
    if (st == null || String(st).trim() === '' || en == null || String(en).trim() === '') return false;
  }
  return true;
}

/** milestones[].date + phases[].start/end (week buckets from many models) */
function isPhasesMilestonesRoadmapShape(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (!Array.isArray(obj.phases) || obj.phases.length === 0) return false;
  for (const p of obj.phases) {
    if (!p || typeof p !== 'object') return false;
    const st = p.start ?? p.begin;
    const en = p.end ?? p.finish;
    if (st == null || String(st).trim() === '' || en == null || String(en).trim() === '') return false;
  }
  if (obj.milestones != null) {
    if (!Array.isArray(obj.milestones)) return false;
    for (const m of obj.milestones) {
      if (!m || typeof m !== 'object') return false;
      const d = m.date ?? m.start ?? m.end;
      if (d == null || String(d).trim() === '') return false;
    }
  }
  return true;
}

function normalizeEmbeddedPhasesMilestonesRoadmap(raw) {
  const items = [];
  let taskColorIdx = 0;
  const mstones = Array.isArray(raw.milestones) ? raw.milestones : [];
  for (let i = 0; i < mstones.length; i++) {
    const m = mstones[i];
    const dateStr = m.date ?? m.start ?? m.end;
    const d = normalizeRoadmapDate(dateStr);
    const id = m.id != null && String(m.id).trim() !== '' ? String(m.id) : `m${i + 1}`;
    const name = String(m.name ?? m.label ?? '').trim() || `Milestone ${i + 1}`;
    items.push({
      id,
      name,
      start: d,
      end: d,
      type: 'milestone',
      color: '#29B6F6',
    });
  }
  const phases = Array.isArray(raw.phases) ? raw.phases : [];
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    const color =
      p.color != null && String(p.color).trim() !== ''
        ? String(p.color)
        : EMBEDDED_TASK_PALETTE[taskColorIdx++ % EMBEDDED_TASK_PALETTE.length];
    const id = p.id != null && String(p.id).trim() !== '' ? String(p.id) : `p${i + 1}`;
    const name = String(p.name ?? p.label ?? p.title ?? '').trim() || `Phase ${i + 1}`;
    items.push({
      id,
      name,
      start: normalizeRoadmapDate(p.start ?? p.begin),
      end: normalizeRoadmapDate(p.end ?? p.finish),
      type: 'task',
      color,
    });
  }
  const span = deriveDomainDatesFromItems(items);
  const title = String(raw.title ?? 'Roadmap').trim() || 'Roadmap';
  const subtitle = raw.subtitle != null ? String(raw.subtitle) : '';
  return {
    title,
    subtitle,
    startDate:
      raw.startDate != null && String(raw.startDate).trim() !== ''
        ? normalizeRoadmapDate(raw.startDate)
        : span?.startDate ?? '',
    endDate:
      raw.endDate != null && String(raw.endDate).trim() !== ''
        ? normalizeRoadmapDate(raw.endDate)
        : span?.endDate ?? '',
    items,
  };
}

/** Alternate model shape: tasks[] + milestones[] with milestone.date */
function isMilestonesTasksRoadmapShape(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) return false;
  for (const t of obj.tasks) {
    if (!t || typeof t !== 'object') return false;
    if (t.start == null || t.end == null || String(t.start).trim() === '' || String(t.end).trim() === '') return false;
  }
  if (obj.milestones != null) {
    if (!Array.isArray(obj.milestones)) return false;
    for (const m of obj.milestones) {
      if (!m || typeof m !== 'object') return false;
      const d = m.date ?? m.start ?? m.end;
      if (d == null || String(d).trim() === '') return false;
    }
  }
  return true;
}

function tryEmbeddedRoadmapFromPrompt(prompt) {
  const s = String(prompt ?? '').replace(/^\uFEFF/, '').trim();
  if (!s) return null;
  let obj = null;
  if (s.startsWith('{')) {
    try {
      obj = JSON.parse(s);
    } catch {
      obj = extractRoadmapJsonFromText(s);
    }
  } else {
    obj = extractRoadmapJsonFromText(s);
  }
  if (!obj || typeof obj !== 'object') return null;
  if (isFlatRoadmapShape(obj)) return obj;
  if (isPhasesMilestonesRoadmapShape(obj)) return obj;
  if (isMilestonesTasksRoadmapShape(obj)) return obj;
  return null;
}

function normalizeEmbeddedMilestonesTasksRoadmap(raw) {
  const items = [];
  let taskColorIdx = 0;
  const mstones = Array.isArray(raw.milestones) ? raw.milestones : [];
  for (let i = 0; i < mstones.length; i++) {
    const m = mstones[i];
    const dateStr = m.date ?? m.start ?? m.end;
    const d = normalizeRoadmapDate(dateStr);
    const id = m.id != null && String(m.id).trim() !== '' ? String(m.id) : `m${i + 1}`;
    const name = String(m.name ?? m.label ?? '').trim() || `Milestone ${i + 1}`;
    items.push({
      id,
      name,
      start: d,
      end: d,
      type: 'milestone',
      color: '#29B6F6',
    });
  }
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const color =
      t.color != null && String(t.color).trim() !== ''
        ? String(t.color)
        : EMBEDDED_TASK_PALETTE[taskColorIdx++ % EMBEDDED_TASK_PALETTE.length];
    const id = t.id != null && String(t.id).trim() !== '' ? String(t.id) : `t${i + 1}`;
    const name = String(t.name ?? t.label ?? '').trim() || `Task ${i + 1}`;
    items.push({
      id,
      name,
      start: normalizeRoadmapDate(t.start),
      end: normalizeRoadmapDate(t.end),
      type: 'task',
      color,
    });
  }
  const span = deriveDomainDatesFromItems(items);
  const title = String(raw.title ?? 'Roadmap').trim() || 'Roadmap';
  const subtitle = raw.subtitle != null ? String(raw.subtitle) : '';
  return {
    title,
    subtitle,
    startDate:
      raw.startDate != null && String(raw.startDate).trim() !== ''
        ? normalizeRoadmapDate(raw.startDate)
        : span?.startDate ?? '',
    endDate:
      raw.endDate != null && String(raw.endDate).trim() !== ''
        ? normalizeRoadmapDate(raw.endDate)
        : span?.endDate ?? '',
    items,
  };
}

/** Normalize embedded prompts OR peeled LLM payloads that use tasks[] + milestones[] instead of flat items[]. */
function normalizeAnyEmbeddedRoadmapShape(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (isPhasesMilestonesRoadmapShape(raw)) return normalizeEmbeddedPhasesMilestonesRoadmap(raw);
  if (isMilestonesTasksRoadmapShape(raw)) return normalizeEmbeddedMilestonesTasksRoadmap(raw);
  if (isFlatRoadmapShape(raw)) return normalizeEmbeddedFlatRoadmap(raw);
  return null;
}

/** When peel returns milestones/tasks shape with no usable items[], fold into flat items before rows normalization. */
function normalizePeelIfAltShape(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (Array.isArray(raw.items) && raw.items.length > 0) return raw;
  const n = normalizeAnyEmbeddedRoadmapShape(raw);
  return n ?? raw;
}

/**
 * Excel WORKDAY equivalent — advances `daysToAdd` business days (skipping Sat/Sun) from `startDate`.
 * Negative `daysToAdd` walks backwards. Returns a UTC Date.
 */
function workday(startDate, daysToAdd) {
  const d = new Date(startDate);
  if (!Number.isFinite(d.getTime())) return d;
  const n = Math.trunc(daysToAdd);
  if (n === 0) return d;
  const step = n > 0 ? 1 : -1;
  let remaining = Math.abs(n);
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + step);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) remaining -= 1;
  }
  return d;
}

const CSOD_TEMPLATE_COLORS = {
  discovery: '#0288D1',
  design: '#7E57C2',
  integration: '#FF8A65',
  training: '#66BB6A',
  uat: '#FFD54F',
};

/**
 * Canonical CSOD implementation template (ONE plan per chart — LMS Only OR Performance).
 *
 * Each row is a pure data declaration. The schedule is computed by walking this list once,
 * chaining each row's start from a previously-declared row (or the kickoff itself) and using
 * `duration` (business days) to derive the end. This makes the bandwidths explicit and lets
 * you tweak the workbook without touching code paths.
 *
 *   anchor.kind:
 *     • 'kickoff'   → start = workday(kickoff,      anchor.offset)
 *     • 'taskStart' → start = workday(<ref>.start,  anchor.offset)
 *     • 'taskEnd'   → start = workday(<ref>.end,    anchor.offset)
 *   anchor.offset:
 *     • number — same offset for every plan
 *     • { LMS, Performance, default } — per-plan override
 *   duration:
 *     • business days; END = workday(start, duration)
 *     • 0 ⇒ milestone marker (single point in time)
 *   color:
 *     • '#hex' literal, OR a key into CSOD_TEMPLATE_COLORS (resolved at compute time)
 *
 * Re-order / add / remove rows freely; downstream rows simply re-anchor.
 */
const CSOD_TEMPLATE_ROWS = [
  { id: 'kickoff',           name: 'Kick Off',                       type: 'milestone', color: '#29B6F6',     anchor: { kind: 'kickoff',   offset: 0 },                                          duration: 0  },
  { id: 'discovery',         name: 'Discovery',                      type: 'task',      color: 'discovery',   anchor: { kind: 'kickoff',   offset: 5 },                                          duration: 5  },
  { id: 'discovery-signoff', name: 'Discovery Sign-off',             type: 'milestone', color: '#29B6F6',     anchor: { kind: 'taskEnd',   ref: 'discovery', offset: 0 },                        duration: 0  },
  { id: 'design',            name: 'Design & Implement',             type: 'task',      color: 'design',      anchor: { kind: 'taskEnd',   ref: 'discovery', offset: 0 },                        duration: 15 },
  { id: 'prototype-signoff', name: 'Prototype Sign-off',             type: 'milestone', color: '#29B6F6',     anchor: { kind: 'taskStart', ref: 'design',    offset: { LMS: 3, Performance: 5 } }, duration: 0  },
  { id: 'sso-pilot',         name: 'Connector Standard (SSO) Pilot', type: 'task',      color: 'integration', anchor: { kind: 'taskStart', ref: 'design',    offset: 0 },                        duration: 5  },
  { id: 'mdll-pilot',        name: 'MDLL HDLL',                      type: 'task',      color: 'integration', anchor: { kind: 'taskStart', ref: 'design',    offset: 0 },                        duration: 10 },
  { id: 'teams-pilot',       name: 'MS Teams Integration',           type: 'task',      color: 'integration', anchor: { kind: 'taskStart', ref: 'design',    offset: 0 },                        duration: 5  },
  { id: 'comm',              name: 'Community Training',             type: 'task',      color: 'training',    anchor: { kind: 'taskStart', ref: 'design',    offset: 0 },                        duration: 25 },
  { id: 'admin',             name: 'Admin Training',                 type: 'task',      color: 'training',    anchor: { kind: 'taskEnd',   ref: 'design',    offset: 1 },                        duration: 10 },
  { id: 'uatprep',           name: 'UAT Prep',                       type: 'task',      color: 'uat',         anchor: { kind: 'taskStart', ref: 'admin',     offset: 0 },                        duration: 10 },
  { id: 'uat',               name: 'UAT',                            type: 'task',      color: 'uat',         anchor: { kind: 'taskEnd',   ref: 'uatprep',   offset: 0 },                        duration: 10 },
  { id: 'uat-signoff',       name: 'UAT Sign-off',                   type: 'milestone', color: '#29B6F6',     anchor: { kind: 'taskEnd',   ref: 'uat',       offset: 0 },                        duration: 0  },
  { id: 'sso-prod',          name: 'Connector Standard (SSO) Prod',  type: 'task',      color: 'integration', anchor: { kind: 'taskEnd',   ref: 'uat',       offset: 0 },                        duration: 10 },
  { id: 'mdll-prod',         name: 'MDLL HDLL Prod',                 type: 'task',      color: 'integration', anchor: { kind: 'taskStart', ref: 'sso-prod',  offset: 0 },                        duration: 7  },
  { id: 'teams-prod',        name: 'MS Teams Integration Prod',      type: 'task',      color: 'integration', anchor: { kind: 'taskStart', ref: 'sso-prod',  offset: 0 },                        duration: 10 },
  { id: 'golive',            name: 'Go-Live',                        type: 'milestone', color: '#29B6F6',     anchor: { kind: 'taskEnd',   ref: 'teams-prod', offset: 0 },                       duration: 0  },
];

/** Pick a per-plan offset value when `anchor.offset` is declared as { LMS, Performance, default }. */
function resolveCsodAnchorOffset(rawOffset, planLabel) {
  if (typeof rawOffset === 'number' && Number.isFinite(rawOffset)) return rawOffset;
  if (rawOffset && typeof rawOffset === 'object') {
    const key = /performance/i.test(planLabel) ? 'Performance' : 'LMS';
    if (Number.isFinite(rawOffset[key])) return rawOffset[key];
    if (Number.isFinite(rawOffset.default)) return rawOffset.default;
  }
  return 0;
}

function resolveCsodColor(colorSpec) {
  if (typeof colorSpec !== 'string' || colorSpec.trim() === '') return '#7E57C2';
  if (colorSpec.startsWith('#')) return colorSpec;
  return CSOD_TEMPLATE_COLORS[colorSpec] ?? '#7E57C2';
}

/**
 * Walk CSOD_TEMPLATE_ROWS once, resolving each row's start (via its anchor) and end (start + duration).
 * Returns the ordered items plus the overall kickoff / go-live anchors for chart domain.
 * Returns null when kickoffDate is invalid or a row references an unknown predecessor.
 */
function computeCsodSchedule(kickoffDate, planLabel) {
  const kickoff = new Date(kickoffDate);
  if (!Number.isFinite(kickoff.getTime())) return null;

  const byId = Object.create(null);
  const items = [];
  let taskRow = 2;

  for (const row of CSOD_TEMPLATE_ROWS) {
    const offset = resolveCsodAnchorOffset(row.anchor?.offset, planLabel);
    let start;
    switch (row.anchor?.kind) {
      case 'kickoff':
        start = workday(kickoff, offset);
        break;
      case 'taskStart': {
        const ref = byId[row.anchor.ref];
        if (!ref) {
          logWarn('csod_template_unknown_ref', { id: row.id, ref: row.anchor.ref });
          return null;
        }
        start = workday(ref.start, offset);
        break;
      }
      case 'taskEnd': {
        const ref = byId[row.anchor.ref];
        if (!ref) {
          logWarn('csod_template_unknown_ref', { id: row.id, ref: row.anchor.ref });
          return null;
        }
        start = workday(ref.end, offset);
        break;
      }
      default:
        logWarn('csod_template_unknown_anchor_kind', { id: row.id, kind: row.anchor?.kind });
        return null;
    }

    const end = row.duration > 0 ? workday(start, row.duration) : new Date(start);
    byId[row.id] = { start, end };
    items.push({
      id: row.id,
      name: row.name,
      type: row.type === 'milestone' ? 'milestone' : 'task',
      color: resolveCsodColor(row.color),
      start,
      end,
      row: row.type === 'milestone' ? 1 : taskRow++,
    });
  }

  return {
    items,
    kickoff,
    goLive: byId.golive?.end ?? items.find((it) => it.id === 'golive')?.end ?? null,
  };
}

/**
 * Build a single CSOD template plan (LMS Only OR Performance — never both in one chart).
 * Tasks occupy rows 2..N; milestones (Kick Off, Discovery Sign-off, Prototype Sign-off, UAT
 * Sign-off, Go-Live) all share row 1.
 */
function buildCsodTemplatePlan({ kickoffDate, planLabel, customerName }) {
  if (kickoffDate == null) return null;
  const label = typeof planLabel === 'string' && planLabel.trim() ? planLabel.trim() : 'LMS Only';
  const idPrefix = /performance/i.test(label) ? 'perf' : 'lms';

  const schedule = computeCsodSchedule(kickoffDate, label);
  if (!schedule || !schedule.items.length || !schedule.kickoff || !schedule.goLive) return null;

  const items = schedule.items.map((it) => ({
    id: `${idPrefix}-${it.id}`,
    name: it.name,
    start: it.start.toISOString(),
    end: it.end.toISOString(),
    type: it.type,
    color: it.color,
    row: it.row,
    phase: label,
  }));

  const customer = typeof customerName === 'string' ? customerName.trim() : '';
  const title = customer
    ? `${customer} — CSOD Implementation Roadmap`
    : 'CSOD Implementation Roadmap';
  const subtitle = `${label} plan`;

  return {
    title,
    subtitle,
    startDate: schedule.kickoff.toISOString(),
    endDate: schedule.goLive.toISOString(),
    items,
  };
}

/** Strong textual signal that this prompt is asking for the canonical CSOD kickoff plan. */
function isCsodTemplatePrompt(prompt) {
  if (!prompt) return false;
  const s = String(prompt).toLowerCase();
  const hasCsodWord = /\b(csod|cornerstone)\b/.test(s);
  if (!hasCsodWord) return false;
  const hasLmsOrPerf = /\blms\b/.test(s) || /\bperformance\b/.test(s);
  const hasTemplateTask =
    /\b(mdll\s*hdll|sso\s*pilot|sso\s*prod|connector\s*standard|community\s*training|admin\s*training|uat\s*prep)\b/.test(s);
  return hasLmsOrPerf || hasTemplateTask;
}

const MONTH_ALIASES = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

/** Two-digit year normalization mirroring the CSOD spec (00–69 → 20YY, 70–99 → 19YY). */
function normalizeTwoDigitYear(yStr) {
  const y = String(yStr).trim();
  if (/^\d{4}$/.test(y)) return Number(y);
  if (/^\d{2}$/.test(y)) {
    const n = Number(y);
    return n <= 69 ? 2000 + n : 1900 + n;
  }
  return null;
}

function toIsoDateString(year, monthZeroBased, day) {
  if (!Number.isFinite(year) || monthZeroBased == null || !Number.isFinite(day)) return null;
  if (day < 1 || day > 31 || monthZeroBased < 0 || monthZeroBased > 11) return null;
  const d = new Date(Date.UTC(year, monthZeroBased, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== monthZeroBased ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(monthZeroBased + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Best-effort calendar-date parser for the formats listed in the CSOD system context.
 * Returns YYYY-MM-DD or null when the date is unparseable / impossible.
 */
function tryParseLooseDate(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;

  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (m) return toIsoDateString(Number(m[1]), Number(m[2]) - 1, Number(m[3]));

  m = /^(\d{1,2})[-\s/]([A-Za-z]{3,9})[-\s/](\d{2,4})$/.exec(s);
  if (m) {
    const month = MONTH_ALIASES[m[2].toLowerCase()];
    const year = normalizeTwoDigitYear(m[3]);
    if (month == null || year == null) return null;
    return toIsoDateString(year, month, Number(m[1]));
  }

  m = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
  if (m) {
    const month = MONTH_ALIASES[m[1].toLowerCase()];
    if (month == null) return null;
    return toIsoDateString(Number(m[3]), month, Number(m[2]));
  }

  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) {
    /** Default DD/MM/YYYY (non-US). When the first field can only be a month (>12), reinterpret as MM/DD/YYYY. */
    const a = Number(m[1]);
    const b = Number(m[2]);
    const year = Number(m[3]);
    if (a > 12 && b >= 1 && b <= 12) return toIsoDateString(year, b - 1, a);
    if (b > 12 && a >= 1 && a <= 12) return toIsoDateString(year, a - 1, b);
    return toIsoDateString(year, b - 1, a);
  }

  return null;
}

/**
 * Scan the prompt for the FIRST recognizable calendar date. Prefers a date that immediately
 * follows the words "kickoff" or "kick off" so multi-date prompts (e.g. "kickoff 05-May-26
 * with go-live 22-Jul-26") still pick the kickoff anchor and not a later milestone.
 */
function findKickoffDateInText(prompt) {
  const text = String(prompt ?? '');
  if (!text) return null;

  const datePatterns = [
    /\b(\d{1,2}[-\s/][A-Za-z]{3,9}[-\s/]\d{2,4})\b/g,
    /\b(\d{4}-\d{1,2}-\d{1,2})\b/g,
    /\b([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\b/g,
    /\b(\d{1,2}\/\d{1,2}\/\d{4})\b/g,
  ];

  const collectMatches = (scopeText) => {
    const found = [];
    for (const pat of datePatterns) {
      pat.lastIndex = 0;
      for (const match of scopeText.matchAll(pat)) {
        const iso = tryParseLooseDate(match[1] ?? match[0]);
        if (iso) found.push(iso);
      }
    }
    return found;
  };

  const kickoffNear = /kick[\s-]?off\b[^.\n]{0,80}/i.exec(text);
  if (kickoffNear) {
    const near = collectMatches(kickoffNear[0]);
    if (near.length) return near[0];
  }

  const all = collectMatches(text);
  return all[0] ?? null;
}

/** Decide LMS vs Performance from positional cues; default to LMS Only. */
function detectCsodPlanType(prompt) {
  const s = String(prompt ?? '').toLowerCase();
  const lmsIdx = s.search(/\blms\b/);
  const perfIdx = s.search(/\bperformance\b/);
  if (lmsIdx === -1 && perfIdx === -1) return 'LMS Only';
  if (lmsIdx === -1) return 'Performance';
  if (perfIdx === -1) return 'LMS Only';
  return lmsIdx <= perfIdx ? 'LMS Only' : 'Performance';
}

/** Heuristic customer-name extractor for prompts like "for AcmeCo" / "customer: Acme Corp". */
function extractCustomerNameFromPrompt(prompt) {
  const text = String(prompt ?? '');
  const patterns = [
    /\bfor\s+([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){0,4})/,
    /\bcustomer\s*(?:name)?\s*[:=-]?\s*([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){0,4})/i,
    /\bclient\s*(?:name)?\s*[:=-]?\s*([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){0,4})/i,
  ];
  for (const p of patterns) {
    const m = p.exec(text);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

/**
 * Parse {customerName, planType, kickoffDate} from the prompt without calling the LLM.
 * Returns null when no kickoff date is recognizable (caller falls back to LLM extraction).
 */
function extractCsodMetaLocal(prompt) {
  const kickoffDate = findKickoffDateInText(prompt);
  if (!kickoffDate) return null;
  return {
    kickoffDate,
    planType: detectCsodPlanType(prompt),
    customerName: extractCustomerNameFromPrompt(prompt),
  };
}

/** Generic peel for small structured-output payloads (not the full roadmap shape). */
function peelGenericStructured(llmResult) {
  const candidates = [
    llmResult?.data?.response,
    llmResult?.data?.data?.response,
    llmResult?.data?.result,
    llmResult?.data?.output,
    llmResult?.data?.structured,
    llmResult?.data?.payload,
    llmResult?.data?.answer,
    llmResult?.data?.content,
    llmResult?.data,
    llmResult?.response,
    llmResult?.answer,
  ];
  for (const c of candidates) {
    if (c == null) continue;
    if (typeof c === 'object' && !Array.isArray(c)) return c;
    if (typeof c === 'string') {
      try {
        const p = JSON.parse(c);
        if (p && typeof p === 'object' && !Array.isArray(p)) return p;
      } catch {
        /* try next */
      }
    }
  }
  return null;
}

function normalizeEmbeddedFlatRoadmap(raw) {
  let taskColorIdx = 0;
  const items = [];
  for (let i = 0; i < raw.items.length; i++) {
    const it = raw.items[i];
    const rawType = String(it.type ?? 'task').toLowerCase();
    const type = rawType === 'milestone' ? 'milestone' : 'task';
    const displayName = String(it.name ?? it.label ?? it.title ?? '').trim() || `Item ${i + 1}`;
    const color =
      it.color != null && String(it.color).trim() !== ''
        ? String(it.color)
        : type === 'milestone'
          ? '#29B6F6'
          : EMBEDDED_TASK_PALETTE[taskColorIdx % EMBEDDED_TASK_PALETTE.length];
    if (type === 'task') taskColorIdx += 1;
    const id = it.id != null && String(it.id).trim() !== '' ? String(it.id) : String(i + 1);
    items.push({
      id,
      name: displayName,
      start: normalizeRoadmapDate(it.start ?? it.begin),
      end: normalizeRoadmapDate(it.end ?? it.finish),
      type,
      color,
    });
  }
  const span = deriveDomainDatesFromItems(items);
  const title = String(raw.title ?? 'Roadmap').trim() || 'Roadmap';
  const subtitle = raw.subtitle != null ? String(raw.subtitle) : '';
  return {
    title,
    subtitle,
    startDate:
      raw.startDate != null && String(raw.startDate).trim() !== ''
        ? normalizeRoadmapDate(raw.startDate)
        : span?.startDate ?? '',
    endDate:
      raw.endDate != null && String(raw.endDate).trim() !== ''
        ? normalizeRoadmapDate(raw.endDate)
        : span?.endDate ?? '',
    items,
  };
}

function rowLaneBucket(row) {
  if (!row || typeof row !== 'object') return null;
  const b = row.items ?? row.tasks ?? row.activities ?? row.bars;
  return Array.isArray(b) ? b : null;
}

function tryNormalizeRowsTimelinePayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let rows = raw.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    if (Array.isArray(raw.swimlanes) && raw.swimlanes.length > 0) rows = raw.swimlanes;
    else return null;
  }

  const hasFlatItems = Array.isArray(raw.items) && raw.items.length > 0;
  if (hasFlatItems) return null;

  const title = String(raw.title ?? '');
  const subtitle = String(raw.subtitle ?? '');
  const timeline = raw.timeline && typeof raw.timeline === 'object' ? raw.timeline : {};
  const startSrc = timeline.start ?? raw.startDate ?? '';
  const endSrc = timeline.end ?? raw.endDate ?? '';

  const items = [];
  let idCounter = 1;

  const indexed = rows.map((row, i) => ({ row, i }));
  indexed.sort((a, b) => {
    const ia = Number(a.row?.id);
    const ib = Number(b.row?.id);
    if (Number.isFinite(ia) && Number.isFinite(ib)) return ia - ib;
    return a.i - b.i;
  });

  indexed.forEach(({ row }, swimlaneIdx) => {
    const bucket = rowLaneBucket(row);
    if (!bucket || bucket.length === 0) return;
    const swimlaneRow = swimlaneIdx + 1;
    for (const it of bucket) {
      const rawType = String(it.type ?? 'task').toLowerCase();
      const type = rawType === 'milestone' ? 'milestone' : 'task';
      const label = String(it.name ?? it.label ?? it.title ?? '').trim();
      if (!label) continue;
      const itemId =
        it.id != null && String(it.id).trim() !== '' ? String(it.id).trim() : String(idCounter++);
      items.push({
        id: itemId,
        name: label,
        start: normalizeRoadmapDate(it.start),
        end: normalizeRoadmapDate(it.end),
        type,
        color: String(it.color ?? '#0288D1'),
        row: swimlaneRow,
      });
    }
  });

  if (items.length === 0) return null;

  return {
    title,
    subtitle,
    startDate: normalizeRoadmapDate(startSrc),
    endDate: normalizeRoadmapDate(endSrc),
    items,
  };
}

/** Smriti / S3 responses sometimes nest the URL under uncommon keys — shallow scan as last resort. */
function collectHttpsUrlsFromObject(obj, depth, maxDepth) {
  if (obj == null || depth > maxDepth) return [];
  if (typeof obj === 'string' && /^https?:\/\//i.test(obj)) return [obj];
  if (typeof obj !== 'object') return [];
  const out = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) out.push(v);
    else if (v != null && typeof v === 'object' && depth < maxDepth)
      out.push(...collectHttpsUrlsFromObject(v, depth + 1, maxDepth));
  }
  return out;
}

/** Smriti file.upload responses vary by environment — scan common shapes and prefer presigned URLs (bare s3.amazonaws.com links often return Access Denied). */
function extractUploadedFileUrl(uploadResult) {
  if (uploadResult == null) return null;
  if (typeof uploadResult === 'string' && /^https?:\/\//i.test(uploadResult)) return uploadResult;
  if (typeof uploadResult !== 'object') return null;

  const candidates = [
    uploadResult.presignedUrl,
    uploadResult.presignedURL,
    uploadResult.signedUrl,
    uploadResult.signedURL,
    uploadResult.downloadUrl,
    uploadResult.accessUrl,
    uploadResult.getUrl,
    uploadResult.fileUrl,
    uploadResult.url,
    uploadResult.publicUrl,
    uploadResult.data?.presignedUrl,
    uploadResult.data?.presignedURL,
    uploadResult.data?.signedUrl,
    uploadResult.data?.downloadUrl,
    uploadResult.data?.fileUrl,
    uploadResult.data?.url,
    uploadResult.data?.publicUrl,
    uploadResult.data?.data?.presignedUrl,
    uploadResult.data?.data?.fileUrl,
    uploadResult.result?.presignedUrl,
    uploadResult.result?.signedUrl,
    uploadResult.result?.fileUrl,
    uploadResult.result?.url,
    uploadResult.response?.url,
    uploadResult.response?.fileUrl,
    uploadResult.payload?.url,
    uploadResult.payload?.fileUrl,
    uploadResult.file?.url,
    uploadResult.media?.url,
    uploadResult.asset?.url,
    typeof uploadResult.Location === 'string' ? uploadResult.Location : undefined,
    typeof uploadResult.location === 'string' ? uploadResult.location : undefined,
  ];

  const urls = [...new Set(candidates.filter((c) => typeof c === 'string' && /^https?:\/\//i.test(c)))];
  if (urls.length === 0 && uploadResult != null && typeof uploadResult === 'object') {
    const discovered = collectHttpsUrlsFromObject(uploadResult, 0, 4);
    for (const u of discovered) {
      if (!urls.includes(u)) urls.push(u);
    }
  }
  if (urls.length === 0) return null;

  const uniqUrls = [...new Set(urls)];
  const presigned = uniqUrls.find((u) => /[?&]X-Amz-Signature=/i.test(u) || /[?&]signature=/i.test(u));
  return presigned ?? uniqUrls[0];
}

/** Smriti file.upload responses include a file id under varying paths — we need it so callers can pass macroPlanFileId / imageId to deck-render tools that resolve the URL internally via smriti.file.getFileMetadata. */
function extractUploadedFileId(uploadResult) {
  if (uploadResult == null) return null;
  if (typeof uploadResult === 'string') return null;
  if (typeof uploadResult !== 'object') return null;
  const candidates = [
    uploadResult.fileId,
    uploadResult.file_id,
    uploadResult.id,
    uploadResult._id,
    uploadResult.uuid,
    uploadResult.smritiFileId,
    uploadResult.data?.fileId,
    uploadResult.data?.file_id,
    uploadResult.data?.id,
    uploadResult.data?._id,
    uploadResult.data?.uuid,
    uploadResult.data?.data?.fileId,
    uploadResult.data?.data?.id,
    uploadResult.result?.fileId,
    uploadResult.result?.id,
    uploadResult.result?.uuid,
    uploadResult.payload?.fileId,
    uploadResult.payload?.id,
    uploadResult.file?.id,
    uploadResult.file?.fileId,
    uploadResult.media?.id,
    uploadResult.asset?.id,
  ];
  for (const c of candidates) {
    if (c == null) continue;
    const s = typeof c === 'string' ? c.trim() : String(c).trim();
    if (s !== '') return s;
  }
  return null;
}

/** True when URL is probably not anonymously readable (private object path without signing params). */
function isBarePrivateS3ObjectUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (/[?&]X-Amz-Signature=/i.test(url)) return false;
  return /\.s3[.-][a-z0-9-]+\.amazonaws\.com\//i.test(url) || /\/s3[.-][a-z0-9-]+\.amazonaws\.com\//i.test(url);
}

/** Same bytes are used for Smriti upload and client preview (base64 / data URL). */
function buildChartArtifact({ fileUrl, svgBase64ForClient, svgSha256Hex, svgCharLen }) {
  return {
    sha256: svgSha256Hex,
    /** `image.base64` decodes to the exact SVG bytes uploaded to the hosted chartUrl when both exist. */
    previewMatchesStoredFile: Boolean(fileUrl && svgBase64ForClient),
    svgLengthChars: svgCharLen ?? 0,
  };
}

/** API/tool response: only these fields (no rows/timeline leakage). */
function buildRoadmapPayload(data, chartDisplayUrl, renderError) {
  const items = (data.items ?? []).map((it) => {
    const out = {
      id: it.id,
      name: it.name,
      start: it.start,
      end: it.end,
      type: it.type,
      color: it.color,
      row: it.row,
    };
    if (it.phase != null && String(it.phase).trim() !== '') out.phase = it.phase;
    return out;
  });

  /** Same URL surfaced under every name downstream tools / agents might read. The kickoff deck pipeline was written against the V1 response (uploadedFileUrl / fileUrl / storedChartUrl) so V2 has to keep those aliases populated to avoid placeholder/stale images in the rendered PPT. */
  const url = chartDisplayUrl ?? null;

  return {
    title: data.title,
    subtitle: data.subtitle,
    startDate: data.startDate,
    endDate: data.endDate,
    items,
    /** Single hosted SVG URL (null when upload failed; in that case use image.base64). */
    chartUrl: url,
    chaturl: url,
    fileUrl: url,
    uploadedFileUrl: url,
    storedChartUrl: url,
    previewImageUrl: url,
    indicativeMacroPlanningImage: url,
    indicativeMacroPlanningImageUrl: url,
    ...(renderError ? { renderError } : {}),
  };
}

function mapUsage(u) {
  if (!u || typeof u !== 'object') {
    return { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 };
  }
  const prompt_tokens = u.prompt_tokens ?? u.promptTokens ?? 0;
  const completion_tokens = u.completion_tokens ?? u.completionTokens ?? 0;
  const total_tokens = u.total_tokens ?? u.totalTokens ?? prompt_tokens + completion_tokens;
  return { completion_tokens, prompt_tokens, total_tokens };
}

function addUsageFields(a, b) {
  const x = mapUsage(a);
  const y = mapUsage(b);
  const prompt_tokens = x.prompt_tokens + y.prompt_tokens;
  const completion_tokens = x.completion_tokens + y.completion_tokens;
  return {
    completion_tokens,
    prompt_tokens,
    total_tokens: prompt_tokens + completion_tokens,
  };
}

/** When structured output omits chart window, derive from item dates. */
function deriveDomainDatesFromItems(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const times = [];
  for (const it of items) {
    for (const key of ['start', 'end']) {
      const t = new Date(it[key]).getTime();
      if (Number.isFinite(t)) times.push(t);
    }
  }
  if (times.length === 0) return null;
  const lo = Math.min(...times);
  const hi = Math.max(...times);
  return {
    startDate: new Date(lo).toISOString(),
    endDate: new Date(hi).toISOString(),
  };
}

function functionsResultEntry({ skillId, usage, success, data, error }) {
  return {
    skill_id: skillId,
    timestamp: new Date().toISOString(),
    usage: mapUsage(usage),
    result: success ? { success: true, data } : { success: false, error: error ?? 'Unknown error' },
  };
}

const LOG_PREFIX = '[roadmap-service]';

function logInfo(message, meta) {
  if (meta !== undefined) console.log(LOG_PREFIX, message, meta);
  else console.log(LOG_PREFIX, message);
}

function logWarn(message, meta) {
  if (meta !== undefined) console.warn(LOG_PREFIX, message, meta);
  else console.warn(LOG_PREFIX, message);
}

function preview(text, max = 160) {
  if (text == null || text === '') return '';
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function coercePromptValue(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'object') {
    if (typeof v.content === 'string') return v.content.trim();
    if (typeof v.text === 'string') return v.text.trim();
    if (typeof v.prompt === 'string') return v.prompt.trim();
    try {
      return JSON.stringify(v);
    } catch {
      return '';
    }
  }
  return String(v).trim();
}

/** Resolve prompt when platforms nest arguments differently than tool.yaml names */
function extractPrompt(event, context, input) {
  const nestedArgs =
    input?.arguments ??
    input?.tool_arguments ??
    input?.params ??
    input?.payload ??
    event?.context?.input ??
    event?.input;

  const buckets = [input, nestedArgs];
  const keys = [
    'prompt',
    'message',
    'text',
    'query',
    'user_message',
    'userMessage',
    'projectDescription',
    'description',
    'instruction',
    'content',
  ];

  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const k of keys) {
      const s = coercePromptValue(bucket[k]);
      if (s) return s;
    }
  }

  const topLevel = [
    context?.prompt,
    context?.user_message,
    context?.message,
    context?.userMessage,
    event?.prompt,
    event?.message,
  ];

  for (const v of topLevel) {
    const s = coercePromptValue(v);
    if (s) return s;
  }

  return '';
}

/**
 * When milestones are close on the X axis, stack label lanes upward so text does not collide
 * or intrude on task rows below.
 */
function computeMilestoneLabelLanes(sortedMilestones, xPosFn, minDxPx = 100) {
  const lanes = [];
  for (let i = 0; i < sortedMilestones.length; i++) {
    let lane = 0;
    const xi = xPosFn(sortedMilestones[i].start);
    for (let j = 0; j < i; j++) {
      const xj = xPosFn(sortedMilestones[j].start);
      if (Math.abs(xi - xj) < minDxPx) lane = Math.max(lane, lanes[j] + 1);
    }
    lanes.push(lane);
  }
  const maxLane = lanes.length ? Math.max(...lanes) : 0;
  const laneByMilestone = new Map(sortedMilestones.map((m, i) => [m, lanes[i]]));
  return { laneByMilestone, maxLane };
}

/**
 * Swimlane row 1 is reserved for milestones (diamond strip).
 * Tasks pack from row 2 upward unless the model sets integer `row` (preserved; task rows clamp to >= 2).
 */
function assignRoadmapRows(items) {
  const milestones = items.filter((d) => d.type === 'milestone');
  const tasks = items.filter((d) => d.type === 'task');

  milestones.forEach((item) => {
    item.row = 1;
    item.color = '#64B5F6';
  });

  const occupancy = {};
  const explicit = [];
  const implicit = [];

  for (const item of tasks) {
    const raw = item.row;
    const r = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(r) && Number.isInteger(r)) {
      explicit.push(item);
    } else {
      implicit.push(item);
    }
  }

  explicit.forEach((item) => {
    let r = Math.round(Number(item.row));
    if (r < 2) r = 2;
    item.row = r;
    const endMs = new Date(item.end).getTime();
    occupancy[r] = Math.max(occupancy[r] ?? 0, endMs);
  });

  implicit.sort((a, b) => new Date(a.start) - new Date(b.start));
  implicit.forEach((item) => {
    const startMs = new Date(item.start).getTime();
    const endMs = new Date(item.end).getTime();
    let row = 2;
    while (occupancy[row] != null && occupancy[row] > startMs) {
      row += 1;
    }
    occupancy[row] = endMs;
    item.row = row;
  });

  items.forEach((item) => {
    const r = Number(item.row);
    if (!Number.isFinite(r) || r < 1) {
      item.row = item.type === 'milestone' ? 1 : 2;
    }
  });
}

/** Heuristic abbreviations so narrow bars still read clearly (matches typical Gantt phrasing). */
const BAR_PHRASE_ABBR = [
  [/\buser\s+acceptance\s+testing\b/gi, 'UAT'],
  [/\buser\s+acceptance\b/gi, 'UAT'],
  [/\bquality\s+assurance\b/gi, 'QA'],
  [/\bwire-?framing\b/gi, 'Wireframes'],
  [/\bbuild\s+core\s+screens\b/gi, 'Core UI & API'],
];

/**
 * Fit label inside bar width using abbreviation, dynamic font size, then ellipsis.
 * Returns { text, fontPx } for SVG.
 */
function fitBarLabel(name, barWidthPx) {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!n) return { text: '', fontPx: 11 };
  let s = n;
  for (const [re, rep] of BAR_PHRASE_ABBR) s = s.replace(re, rep);
  let fontPx = 12;
  if (barWidthPx < 90) fontPx = 9;
  else if (barWidthPx < 130) fontPx = 10;
  else if (barWidthPx < 180) fontPx = 11;
  const charPx = fontPx * 0.52;
  const pad = 20;
  const budget = Math.max(4, Math.floor((barWidthPx - pad) / charPx));
  if (s.length <= budget) return { text: s, fontPx };
  return { text: `${s.slice(0, Math.max(3, budget - 1))}…`, fontPx };
}

const DAY_MS_FULL = 86400000;
function weekAxisTicks(start, end) {
  const WEEK_MS = 7 * DAY_MS_FULL;
  const out = [];
  let cur = start.getTime();
  const endT = end.getTime();
  out.push(new Date(cur));
  cur += WEEK_MS;
  while (cur <= endT) {
    out.push(new Date(cur));
    cur += WEEK_MS;
  }
  const last = out[out.length - 1]?.getTime() ?? 0;
  if (last < endT - DAY_MS_FULL) out.push(new Date(endT));
  return out;
}
function linearTimeTicks(start, end, divisions) {
  const s = start.getTime();
  const e = end.getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return [start];
  const out = [];
  const n = Math.max(1, divisions);
  for (let i = 0; i <= n; i++) out.push(new Date(s + ((e - s) * i) / n));
  return out;
}

/** Horizontal month bands (Jan / Feb / …) aligned to the time scale — matches in-app roadmap preview. */
function buildMonthSegments(d3, domainStart, domainEnd, xScale) {
  const endClamped = domainEnd > domainStart ? domainEnd : new Date(domainStart.getTime() + 86400000);
  const segments = [];
  let cur = d3.timeMonth.floor(domainStart);
  const limit = endClamped.getTime();
  while (cur.getTime() < limit) {
    const next = d3.timeMonth.offset(cur, 1);
    const segStart = cur.getTime() < domainStart.getTime() ? domainStart : cur;
    const segEnd = next.getTime() > limit ? endClamped : next;
    if (segEnd > segStart) {
      segments.push({
        label: d3.timeFormat('%b')(cur),
        x0: xScale(segStart),
        x1: xScale(segEnd),
      });
    }
    cur = next;
  }
  return segments;
}

/** Unit 5-point star path centered at origin (SVG coords). */
function fivePointStarPath(outerR, innerR) {
  let d = '';
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const px = r * Math.cos(a);
    const py = r * Math.sin(a);
    d += `${i === 0 ? 'M' : 'L'}${px.toFixed(4)},${py.toFixed(4)}`;
  }
  return `${d}Z`;
}

async function handler(event) {
  const context = event?.context ?? {};
  const inputRaw = context?.input ?? event?.input ?? {};
  const input = typeof inputRaw === 'object' && inputRaw !== null ? inputRaw : {};

  const skillId =
    context.skillName ??
    context.skill_name ??
    context.skill_id ??
    input.skill_id ??
    'Roadmap Generator';

  try {
    const prompt = extractPrompt(event, context, input);

    if (!prompt) {
      logWarn('validation_failed', {
        reason: 'missing_prompt',
        inputKeys: input && typeof input === 'object' ? Object.keys(input) : [],
      });
      const err =
        "Missing roadmap text: provide non-empty 'prompt' (or message/text/query/description under input).";
      return {
        success: false,
        error: err,
        functionsResults: [functionsResultEntry({ skillId, usage: {}, success: false, error: err })],
      };
    }

    logInfo('invoke', {
      skillId,
      promptChars: prompt.length,
      promptPreview: preview(prompt, 200),
    });

    let data = null;
    let combinedUsage = {};
    let llmResult = null;

    const embeddedRaw = tryEmbeddedRoadmapFromPrompt(prompt);
    if (embeddedRaw) {
      try {
        data = normalizeAnyEmbeddedRoadmapShape(embeddedRaw);
        if (!Array.isArray(data?.items) || data.items.length === 0) data = null;
        else logInfo('embedded_roadmap_skip_llm', { itemCount: data.items.length });
      } catch (e) {
        logWarn('embedded_roadmap_failed', { error: String(e?.message ?? e) });
        data = null;
      }
    }

    /**
     * CSOD canonical-plan code path: when the prompt names CSOD/Cornerstone + at least one of
     * "LMS"/"Performance", we extract the Kick Off anchor(s) via a small structured LLM call
     * and then compute the entire 12-task schedule deterministically via WORKDAY formulas.
     * Bypasses the general roadmap LLM call entirely so dates cannot drift.
     */
    if (!data && isCsodTemplatePrompt(prompt)) {
      /**
       * Two-stage extraction so the deterministic CSOD path doesn't depend on an LLM being healthy:
       *   1) Local regex parser for the common date formats listed in the CSOD spec — covers
       *      essentially every prompt the kickoff agent emits. No network call.
       *   2) Only if the local parser cannot find a kickoff date, fall back to a small structured
       *      LLM call.
       * Either source produces { customerName, planType, kickoffDate } in YYYY-MM-DD form, which
       * is then handed to the deterministic WORKDAY scheduler.
       */
      let csodMeta = extractCsodMetaLocal(prompt);
      let csodSource = csodMeta ? 'local' : null;

      if (!csodMeta) {
        const csodSchema = {
          type: 'object',
          properties: {
            customerName: { type: 'string' },
            planType: { type: 'string' },
            kickoffDate: { type: 'string' },
          },
          required: ['customerName', 'planType', 'kickoffDate'],
          additionalProperties: false,
        };
        const csodContext = `
Extract a SINGLE CSOD plan's kickoff metadata from the user description.

Output rules:
- customerName: the client / customer name as written. Use "" if not mentioned.
- planType: exactly one of "LMS" or "Performance".
   • If only one plan is mentioned, return that one.
   • If BOTH "LMS" and "Performance" are mentioned, return the plan whose kickoff date is described first / most prominently. If still ambiguous, prefer "LMS".
   • If neither word appears but the description is clearly CSOD-related, default to "LMS".
- kickoffDate: the chosen plan's kickoff date as YYYY-MM-DD. Use "" if the description does not name a kickoff date.
- Accepted input patterns to recognize and emit as YYYY-MM-DD:
  • DD-MMM-YY (2-digit year: 00–69 → 20YY, 70–99 → 19YY)
  • DD-MMM-YYYY, D-MMM-YY, D-MMM-YYYY
  • MMM D, YYYY  /  MMM D YYYY
  • YYYY-MM-DD (pass through)
  • DD/MM/YYYY, MM/DD/YYYY, YYYY/MM/DD (use the user's stated order; default DD/MM/YYYY outside US)
  • Full ISO 8601 — keep date portion
- Do NOT invent dates. If the description has no kickoff date, return "" for kickoffDate.
- One Gantt chart represents ONE plan only. Never combine LMS and Performance into a single chart.`;
        try {
          const csodResult = await prajna.llm.askStructured({
            question: `User description:\n${prompt}`,
            schema: csodSchema,
            context: csodContext,
          });
          combinedUsage = csodResult?.usage;
          const peeled = peelGenericStructured(csodResult);
          if (peeled && typeof peeled === 'object') {
            csodMeta = {
              customerName: typeof peeled.customerName === 'string' ? peeled.customerName : '',
              planType: typeof peeled.planType === 'string' ? peeled.planType : '',
              kickoffDate: typeof peeled.kickoffDate === 'string' ? peeled.kickoffDate : '',
            };
            csodSource = 'llm';
          }
        } catch (e) {
          logWarn('csod_template_extract_failed', { error: String(e?.message ?? e) });
        }
      }

      if (csodMeta) {
        const planTypeRaw = typeof csodMeta.planType === 'string' ? csodMeta.planType.trim() : '';
        const planLabel = /performance/i.test(planTypeRaw) ? 'Performance' : 'LMS Only';
        const kickoffRaw = csodMeta.kickoffDate;
        const kickoffDate =
          typeof kickoffRaw === 'string' && kickoffRaw.trim()
            ? normalizeRoadmapDate(kickoffRaw.trim())
            : null;
        const templatePlan = buildCsodTemplatePlan({
          kickoffDate,
          planLabel,
          customerName: csodMeta.customerName,
        });
        if (templatePlan) {
          data = templatePlan;
          logInfo('csod_template_used', {
            source: csodSource,
            customerName: preview(csodMeta.customerName, 80),
            planLabel,
            kickoffDate,
            itemCount: data.items.length,
          });
        } else {
          logInfo('csod_template_skipped_no_dates', {
            source: csodSource,
            planTypeRaw: preview(planTypeRaw, 40),
            kickoffRaw: preview(String(kickoffRaw ?? ''), 40),
          });
        }
      } else {
        logInfo('csod_template_no_meta', { prompt: preview(prompt, 160) });
      }
    }

    if (!data) {
      const llmcontext = `
You are a project roadmap generator. Output must be valid JSON matching the schema.

Three equivalent shapes (pick one):
(A) Flat Gantt: startDate, endDate, items[] — each item needs start, end, type, color; name OR label for title; optional row (number). Milestones use type milestone; tasks and gates use type task or gate.
(B) Grouped swimlanes: timeline.start, timeline.end, rows[] or swimlanes[] — each row may use items[], tasks[], activities[], or bars[]. Row order follows rows[].id when present. Items may use name, label, or title; type may be task, milestone, or gate.
(C) Split lists: milestones[] (each with name and date as YYYY-MM-DD) plus tasks[] (each with name, start, end). Provide title, subtitle, startDate, endDate when known.
(D) Phases + milestones: milestones[] (name + date) plus phases[] (each phase: name, start, end) for week blocks — equivalent to tasks for rendering.

Palette — colors only from:
- Milestones (type "milestone", start equals end): "#29B6F6"
- Planning / UI / docs: "#0288D1"
- Development / architecture / setup: "#7E57C2"
- Integration / testing / bugfix: "#FF8A65"
- Reviews / UAT / audits / gates: "#FFD54F"
- Training / deployment / hypercare: "#66BB6A"

Discipline (date fidelity — STRICT):
- When the description specifies exact calendar days (any of the patterns below), use the EXACT day for each item — do NOT round to week buckets, do NOT shift by a day, do NOT invent intermediate dates.
- Accepted input date patterns (any case for month name, leading zero optional for day and month) — convert ALL of them to "YYYY-MM-DD" in your output:
  • DD-MMM-YY        (2-digit year; 00–69 → 20YY, 70–99 → 19YY)
  • DD-MMM-YYYY
  • D-MMM-YY / D-MMM-YYYY
  • MMM D, YYYY  /  MMM D YYYY
  • YYYY-MM-DD       (already canonical — pass through)
  • DD/MM/YYYY  /  MM/DD/YYYY  /  YYYY/MM/DD  (use the user's stated order; default DD/MM/YYYY when ambiguous and the description originates outside the US)
  • Full ISO 8601 with time and "Z" — keep the date portion
- Match each task NAME from the description to its dates exactly (case-insensitive). Do not re-order, rename, drop, or merge tasks the user listed.
- If the user lists exact milestones and dates, emit only those milestones — no duplicates or extra gates.
- Honor title, subtitle, and date span from the user request.
- Example shape (placeholder values shown — substitute the user's actual task names and dates verbatim):
    { "name": "<Task Name>", "start": "<YYYY-MM-DD>", "end": "<YYYY-MM-DD>", "type": "task", "color": "<palette hex>", "row": <int> }
    { "name": "<Milestone Name>", "start": "<YYYY-MM-DD>", "end": "<YYYY-MM-DD>", "type": "milestone", "color": "#29B6F6", "row": 1 }

Single-plan-per-chart rule:
- One Gantt chart MUST represent exactly ONE plan. Never interleave or stack multiple parallel plans (e.g., "LMS Only" and "Performance") into the same chart.
- If the description names ONLY ONE plan, emit that plan's tasks only.
- If the description names MULTIPLE parallel plans (e.g., both "LMS Only" and "Performance"), pick the plan whose kickoff date is described first / most prominently and emit only that one. If still ambiguous, prefer the first plan named. Do NOT mix tasks from the other plan into this chart.
- Set "phase" on every task to the chosen plan's label (e.g., "LMS Only" or "Performance"). All tasks share that single track.
- Subtitle should reflect the single chosen plan — e.g., "LMS Only plan" or "Performance plan". Do NOT mention the other plan in the subtitle when it is not rendered.

Strict JSON schema (your reply is validated against it):
- additionalProperties is false — output ONLY keys defined by the schema.
- You MUST include every root property on every response: title, subtitle, startDate, endDate, timeline, items, milestones, phases, rows, swimlanes, tasks.
- timeline.start MUST equal startDate and timeline.end MUST equal endDate (identical strings).
- Use "" for unused strings, [] for unused arrays. Never omit a key.
- items[] may be [] only when you instead populate phases[] (non-empty) OR tasks[] (non-empty with milestones as needed). Otherwise items[] must contain at least one element.
- tasks[] is [] when using flat items[] or phases-only shapes; fill tasks[] when using milestones+tasks layout.
- Every nested object must include all of its required fields; use sensible defaults (e.g. type "task", color from palette, row 2 for generic tasks, row 1 for milestones when single-lane).
- For milestones[] entries: set date to the milestone calendar day and set start and end to that same date string when using milestone markers.

OpenAI / single-default-model gateways (no per-request model picker):
- Put the roadmap at the top level of structured output: prefer title, subtitle, startDate, endDate, items[] (non-empty when phases/tasks are empty). Do not bury the plan inside narrative keys like analysis, reasoning, thoughts, or commentary.
- Every task row needs coherent start and end dates within the project span; milestones use type "milestone" with start === end.
- If using schema-guided JSON, fill fields literally — never leave items[], phases[], tasks[], milestones[] all empty at once.
`;

      const roadmapItemSchema = {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          label: { type: 'string' },
          title: { type: 'string' },
          start: { type: 'string' },
          end: { type: 'string' },
          type: { type: 'string' },
          color: { type: 'string' },
          row: { type: 'number' },
          phase: { type: 'string' },
        },
        required: ['id', 'name', 'label', 'title', 'start', 'end', 'type', 'color', 'row', 'phase'],
        additionalProperties: false,
      };

      const rowItemSchema = {
        type: 'object',
        properties: {
          label: { type: 'string' },
          name: { type: 'string' },
          id: { type: 'number' },
          items: { type: 'array', items: roadmapItemSchema },
          tasks: { type: 'array', items: roadmapItemSchema },
        },
        required: ['label', 'name', 'id', 'items', 'tasks'],
        additionalProperties: false,
      };

      const milestoneEntrySchema = {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          label: { type: 'string' },
          date: { type: 'string' },
          start: { type: 'string' },
          end: { type: 'string' },
        },
        required: ['id', 'name', 'label', 'date', 'start', 'end'],
        additionalProperties: false,
      };

      const topLevelTaskSchema = {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          label: { type: 'string' },
          start: { type: 'string' },
          end: { type: 'string' },
          color: { type: 'string' },
        },
        required: ['id', 'name', 'label', 'start', 'end', 'color'],
        additionalProperties: false,
      };

      const timelineSchema = {
        type: 'object',
        properties: {
          start: { type: 'string' },
          end: { type: 'string' },
        },
        required: ['start', 'end'],
        additionalProperties: false,
      };

      const schema = {
        type: 'object',
        properties: {
          title: { type: 'string' },
          subtitle: { type: 'string' },
          startDate: { type: 'string' },
          endDate: { type: 'string' },
          timeline: timelineSchema,
          items: {
            type: 'array',
            items: roadmapItemSchema,
          },
          milestones: {
            type: 'array',
            items: milestoneEntrySchema,
          },
          phases: {
            type: 'array',
            items: topLevelTaskSchema,
          },
          rows: {
            type: 'array',
            items: rowItemSchema,
          },
          swimlanes: {
            type: 'array',
            items: rowItemSchema,
          },
          tasks: {
            type: 'array',
            items: roadmapItemSchema,
          },
        },
        required: [
          'title',
          'subtitle',
          'startDate',
          'endDate',
          'timeline',
          'items',
          'milestones',
          'phases',
          'rows',
          'swimlanes',
          'tasks',
        ],
        additionalProperties: false,
      };

      llmResult = await prajna.llm.askStructured({
        question: `Generate a roadmap based on this request: ${prompt}`,
        schema: schema,
        context: llmcontext,
      });

      data = normalizePeelIfAltShape(peelRoadmapFromLlmResult(llmResult));
      combinedUsage = llmResult?.usage;

      const rowsNormalized = tryNormalizeRowsTimelinePayload(data);
      if (rowsNormalized) {
        logInfo('normalized_rows_timeline_shape', { itemCount: rowsNormalized.items.length });
        data = rowsNormalized;
      } else if (data?.timeline && typeof data.timeline === 'object') {
        if (!data.startDate && data.timeline.start != null) data.startDate = data.timeline.start;
        if (!data.endDate && data.timeline.end != null) data.endDate = data.timeline.end;
      }

      logInfo('llm_response_shape', {
        hasData: Boolean(data),
        itemCount: Array.isArray(data?.items) ? data.items.length : 0,
        usage: mapUsage(combinedUsage),
      });

      if (!data || !Array.isArray(data.items) || data.items.length === 0) {
        logWarn('structured_empty_trying_ask_fallback', {
          snippet: preview(JSON.stringify(llmResult?.data ?? llmResult), 400),
        });
        const askQ =
          `Return ONLY a single JSON object (no markdown fences, no code blocks, no commentary before or after). Allowed shapes: flat items[]; OR milestones[] + tasks[]; OR milestones[] + phases[] (phases use start/end like tasks). Include title and subtitle when possible. Include timeline bars with valid dates.\n\nUser request:\n${prompt}`;
        try {
          const askResult = await prajna.llm.ask({
            question: askQ,
            context: `${llmcontext}\nYour entire reply must be parseable as one JSON object.`,
          });
          combinedUsage = addUsageFields(llmResult?.usage, askResult?.usage);
          const fromAnswer =
            peelRoadmapFromLlmResult({ data: { response: askResult?.answer } }) ??
            extractRoadmapJsonFromText(askResult?.answer);
          if (fromAnswer && typeof fromAnswer === 'object') {
            const shaped = normalizePeelIfAltShape(fromAnswer);
            data =
              tryNormalizeRowsTimelinePayload(shaped) ??
              (Array.isArray(shaped.items) && shaped.items.length > 0 ? shaped : null);
            if (data && !data.title) data.title = String(fromAnswer.title ?? 'Roadmap');
            if (data && data.subtitle == null) data.subtitle = String(fromAnswer.subtitle ?? '');
          }
          logInfo('ask_fallback_shape', {
            hasData: Boolean(data),
            itemCount: Array.isArray(data?.items) ? data.items.length : 0,
          });
        } catch (e) {
          logWarn('ask_fallback_failed', { error: String(e?.message ?? e) });
        }
      }
    }

    if (!data || !Array.isArray(data.items) || data.items.length === 0) {
      logWarn('validation_failed', {
        reason: 'empty_llm_data',
        snippet: preview(
          JSON.stringify(llmResult?.data ?? llmResult ?? { noStructuredCall: !llmResult }),
          900,
        ),
      });
      const err =
        'LLM failed to return roadmap data after structured output and text fallback. Try a shorter prompt or retry.';
      return {
        success: false,
        error: err,
        functionsResults: [functionsResultEntry({ skillId, usage: combinedUsage, success: false, error: err })],
      };
    }

    if (data.title == null || String(data.title).trim() === '') data.title = 'Roadmap';
    if (data.subtitle == null) data.subtitle = '';

    data.startDate = normalizeRoadmapDate(data.startDate);
    data.endDate = normalizeRoadmapDate(data.endDate);
    data.items = data.items.map((item, i) => {
      const rawType = String(item.type ?? '').toLowerCase();
      const type = rawType === 'milestone' ? 'milestone' : 'task';
      const rawRow = item.row;
      const parsedRow = typeof rawRow === 'number' ? rawRow : Number(rawRow);
      const row = Number.isFinite(parsedRow) ? Math.round(parsedRow) : undefined;
      const displayName = String(item.name ?? item.label ?? '').trim() || `Item ${i + 1}`;
      return {
        ...item,
        id: item.id != null && String(item.id).trim() !== '' ? String(item.id) : String(i + 1),
        name: displayName,
        type,
        start: normalizeRoadmapDate(item.start),
        end: normalizeRoadmapDate(item.end),
        ...(row !== undefined ? { row } : {}),
      };
    });

    assignRoadmapRows(data.items);
    data.items.forEach((item, idx) => {
      item._itemIndex = idx;
    });

    const domainTrialStart = new Date(data.startDate);
    const domainTrialEnd = new Date(data.endDate);
    if (!Number.isFinite(domainTrialStart.getTime()) || !Number.isFinite(domainTrialEnd.getTime())) {
      const span = deriveDomainDatesFromItems(data.items);
      if (span) {
        data.startDate = span.startDate;
        data.endDate = span.endDate;
        logInfo('derived_domain_from_items', { startDate: data.startDate, endDate: data.endDate });
      }
    }

    delete data.timeline;
    delete data.rows;
    delete data.swimlanes;

    const domainStart = new Date(data.startDate);
    const domainEnd = new Date(data.endDate);
    if (!Number.isFinite(domainStart.getTime()) || !Number.isFinite(domainEnd.getTime())) {
      logWarn('validation_failed', {
        reason: 'invalid_domain_dates',
        startDate: data.startDate,
        endDate: data.endDate,
      });
      const err = 'Invalid startDate or endDate for roadmap.';
      return {
        success: false,
        error: err,
        functionsResults: [functionsResultEntry({ skillId, usage: combinedUsage, success: false, error: err })],
      };
    }

    const tasks = data.items.filter((d) => d.type === 'task').sort((a, b) => new Date(a.start) - new Date(b.start));
    const milestones = data.items
      .filter((d) => d.type === 'milestone')
      .sort((a, b) => new Date(a.start) - new Date(b.start));

    const chartDomainEnd =
      domainEnd > domainStart ? domainEnd : new Date(domainStart.getTime() + 86400000);

    const marginBase = {
      right: Math.max(72, 56 + Math.min(milestones.length * 14, 120)),
      bottom: 52,
      left: 60,
    };

    const rowNumbers = data.items.map((d) => Number(d.row)).filter((n) => Number.isFinite(n) && n >= 1);
    const maxRow = rowNumbers.length ? Math.max(...rowNumbers, 1) : 1;
    const width = 1280;
    const height = 720;

    for (const item of data.items) {
      if (
        !Number.isFinite(new Date(item.start).getTime()) ||
        !Number.isFinite(new Date(item.end).getTime())
      ) {
        logWarn('validation_failed', {
          reason: 'invalid_item_dates',
          itemId: item.id,
          name: preview(item.name, 80),
        });
        const err = 'Roadmap item has invalid start or end date.';
        return {
          success: false,
          error: err,
          functionsResults: [functionsResultEntry({ skillId, usage: combinedUsage, success: false, error: err })],
        };
      }
    }

    let fileUrl;
    /** Smriti file id of the uploaded SVG (used as a stable handle for deck-render tools). */
    let fileIdSvg = null;
    /** When hosted upload fails, inline SVG so clients can still render ![Roadmap](…) markdown. */
    let svgDataUrlFallback = null;
    /** Raw base64 (no data: prefix) — UI attachment widgets often expect this (legacy contract). */
    let svgBase64ForClient = null;
    let svgXmlForClient = null;
    let svgSha256Hex = null;
    let renderError;

    try {
      const d3 = await import('d3');
      const { JSDOM } = await import('jsdom');

      const milestonesDraw = [...milestones].sort((a, b) => new Date(a.start) - new Date(b.start));

      const x = d3.scaleTime().domain([domainStart, chartDomainEnd]).range([marginBase.left, width - marginBase.right]);

      const xPos = (d) => {
        const v = x(new Date(d));
        return Number.isFinite(v) ? v : marginBase.left;
      };

      const { laneByMilestone, maxLane } = computeMilestoneLabelLanes(milestonesDraw, (dt) => xPos(dt));

      const CARD_TOP = 88;
      const MONTH_H = 40;
      const SUMMARY_H = 44;
      const INNER_PAD = 12;
      const milestoneRibbonH = milestonesDraw.length ? Math.max(48, 40 + maxLane * 22) : 10;

      const margin = {
        top: CARD_TOP + INNER_PAD + MONTH_H + SUMMARY_H + milestoneRibbonH,
        right: marginBase.right,
        bottom: marginBase.bottom,
        left: marginBase.left,
      };

      /** Scale rows so all tasks fit inside the fixed 720 height (clamped so bars stay readable). */
      const availableRowsHeight = Math.max(80, height - margin.top - margin.bottom);
      const rowHeight = Math.max(18, Math.floor(availableRowsHeight / Math.max(1, maxRow)));
      const taskPadding = Math.max(3, Math.min(10, Math.floor(rowHeight * 0.2)));

      logInfo('layout', {
        tasks: tasks.length,
        milestones: milestones.length,
        maxRow,
        chartHeight: height,
        domain: { start: data.startDate, end: data.endDate },
        chartDomainEnd: chartDomainEnd.toISOString(),
      });

      logInfo('render_start', { width, height });

      const dom = new JSDOM('<!DOCTYPE html><html><body><div id="chart"></div></body></html>');
      const container = d3.select(dom.window.document).select('#chart');

      const svg = container
        .append('svg')
        .attr('width', width)
        .attr('height', height)
        .attr('viewBox', `0 0 ${width} ${height}`)
        .attr('xmlns', 'http://www.w3.org/2000/svg')
        .attr('overflow', 'visible')
        .style('background-color', '#ffffff');

      svg.append('style').text(`
      text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .subtitle { font-size: 14px; fill: #616161; }
      .bar-label { font-size: 12px; font-weight: 600; fill: #ffffff; }
      .milestone-label { font-size: 11px; font-weight: 700; fill: #212121; paint-order: stroke fill; stroke: #ffffff; stroke-width: 3px; stroke-linejoin: round; }
    `);

      const innerTop = CARD_TOP + INNER_PAD;
      const cardBottom = margin.top + maxRow * rowHeight + 20;
      const cardPadX = 14;

      svg
        .insert('rect', ':first-child')
        .attr('x', margin.left - cardPadX)
        .attr('y', CARD_TOP - 8)
        .attr('width', width - margin.left - margin.right + 2 * cardPadX)
        .attr('height', cardBottom - CARD_TOP + 4)
        .attr('rx', 14)
        .attr('fill', '#ffffff')
        .attr('stroke', '#c8c8c8')
        .attr('stroke-width', 1.5)
        .attr('stroke-dasharray', '10 7');

      svg
        .append('text')
        .attr('class', 'subtitle')
        .attr('x', margin.left)
        .attr('y', 72)
        .text(String(data.subtitle ?? ''));

      const monthY = innerTop;
      let segments = buildMonthSegments(d3, domainStart, chartDomainEnd, x);
      if (!segments.length) {
        segments = [{ label: d3.timeFormat('%b')(domainStart), x0: margin.left, x1: width - margin.right }];
      }
      for (const seg of segments) {
        const segW = Math.max(2, seg.x1 - seg.x0);
        svg
          .append('rect')
          .attr('x', seg.x0)
          .attr('y', monthY)
          .attr('width', segW)
          .attr('height', MONTH_H)
          .attr('fill', '#0d7377');
        svg
          .append('text')
          .attr('x', (seg.x0 + seg.x1) / 2)
          .attr('y', monthY + MONTH_H / 2 + 6)
          .attr('text-anchor', 'middle')
          .attr('fill', '#ffffff')
          .attr('font-size', '15px')
          .attr('font-weight', '700')
          .text(seg.label);
      }

      const sumY = monthY + MONTH_H;
      svg
        .append('rect')
        .attr('x', margin.left)
        .attr('y', sumY)
        .attr('width', width - margin.left - margin.right)
        .attr('height', SUMMARY_H)
        .attr('fill', '#90caf9');
      const summaryCenter = (margin.left + width - margin.right) / 2;
      const summaryCopy =
        String(data.subtitle ?? '').trim() !== ''
          ? String(data.subtitle ?? '').trim()
          : String(data.title ?? '').trim();
      svg
        .append('text')
        .attr('x', summaryCenter)
        .attr('y', sumY + SUMMARY_H / 2 + 5)
        .attr('text-anchor', 'middle')
        .attr('fill', '#ffffff')
        .attr('font-size', '13px')
        .attr('font-weight', '600')
        .text(summaryCopy);

      const ribbonTop = sumY + SUMMARY_H;
      const starY = ribbonTop + milestoneRibbonH - 14;

      const gridTicks = linearTimeTicks(domainStart, chartDomainEnd, 20);
      const gridG = svg.append('g').attr('class', 'grid');
      for (const tdate of gridTicks) {
        const xv = xPos(tdate);
        gridG
          .append('line')
          .attr('x1', xv)
          .attr('x2', xv)
          .attr('y1', margin.top)
          .attr('y2', cardBottom - 14)
          .attr('stroke', '#f0f0f0')
          .attr('stroke-width', 1);
      }

      svg
        .selectAll('.task-bar')
        .data(tasks)
        .enter()
        .append('rect')
        .attr('class', 'task-bar')
        .attr('x', (d) => xPos(d.start))
        .attr('y', (d) => margin.top + (d.row - 1) * rowHeight + taskPadding)
        .attr('width', (d) => Math.max(10, xPos(d.end) - xPos(d.start)))
        .attr('height', rowHeight - taskPadding * 2)
        .attr('rx', 10)
        .attr('fill', (d) => {
          const c = d3.color(d.color);
          return c ? c.formatRgb() : '#7E57C2';
        });

      const taskLabelNodes = svg
        .selectAll('.task-text')
        .data(tasks)
        .enter()
        .append('text')
        .attr('class', 'bar-label')
        .attr('text-anchor', 'middle')
        .attr('dominant-baseline', 'central')
        .attr('x', (d) => (xPos(d.start) + xPos(d.end)) / 2)
        .attr('y', (d) => margin.top + (d.row - 1) * rowHeight + rowHeight / 2);

      taskLabelNodes.each(function (d) {
        const w = Math.max(10, xPos(d.end) - xPos(d.start));
        const { text, fontPx } = fitBarLabel(d.name ?? '', w);
        d3.select(this).style('font-size', `${fontPx}px`).text(text);
      });

      for (const d of milestonesDraw) {
        const mx = xPos(d.start);
        const nearRight = mx > width - margin.right - 80;
        const lane = laneByMilestone.get(d) ?? 0;
        const labelRaw = String(d.name ?? '').trim();
        const labelText = preview(labelRaw, nearRight ? 20 : 26);
        const labelY = ribbonTop + 14 + lane * 18;

        svg
          .append('line')
          .attr('x1', mx)
          .attr('x2', mx)
          .attr('y1', starY + 12)
          .attr('y2', cardBottom - 22)
          .attr('stroke', '#f44336')
          .attr('stroke-dasharray', '6 5')
          .attr('stroke-width', 1.8);

        svg
          .append('path')
          .attr('transform', `translate(${mx},${starY})`)
          .attr('d', fivePointStarPath(11, 4.5))
          .attr('fill', '#64b5f6')
          .attr('stroke', '#1e88e5')
          .attr('stroke-width', 1);

        svg
          .append('text')
          .attr('class', 'milestone-label')
          .attr('text-anchor', nearRight ? 'end' : 'middle')
          .attr('x', nearRight ? mx - 14 : mx)
          .attr('y', labelY)
          .text(labelText);
      }

      svg
        .append('line')
        .attr('x1', margin.left)
        .attr('x2', width - margin.right)
        .attr('y1', cardBottom - 8)
        .attr('y2', cardBottom - 8)
        .attr('stroke', '#e0e0e0')
        .attr('stroke-width', 1);

      const svgNode = container.select('svg').node();
      if (!svgNode?.outerHTML) {
        throw new Error('SVG serialization failed (empty chart DOM).');
      }
      const svgContent = svgNode.outerHTML;
      const svgString = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n${svgContent}`;
      const base64Svg = Buffer.from(svgString).toString('base64');
      svgSha256Hex = createHash('sha256').update(svgString, 'utf8').digest('hex');
      svgXmlForClient = svgString;
      svgBase64ForClient = base64Svg;

      const MAX_INLINE_BASE64 = 900_000;
      if (base64Svg.length > 0 && base64Svg.length < MAX_INLINE_BASE64) {
        svgDataUrlFallback = `data:image/svg+xml;base64,${base64Svg}`;
      } else if (base64Svg.length >= MAX_INLINE_BASE64) {
        logWarn('svg_too_large_for_data_url', { base64Chars: base64Svg.length });
      }

      logInfo('svg_built', {
        svgChars: svgString.length,
        base64Chars: base64Svg.length,
        hasDataUrlFallback: Boolean(svgDataUrlFallback),
      });

      const uploadResult = await smriti.file.fileUpload({
        fileName: `Roadmap_${Date.now()}.svg`,
        mimeType: 'image/svg+xml',
        fileData: base64Svg,
      });

      fileUrl = extractUploadedFileUrl(uploadResult);
      fileIdSvg = extractUploadedFileId(uploadResult);

      if (!fileUrl) {
        logWarn('upload_missing_fileUrl', {
          uploadSnippet: preview(JSON.stringify(uploadResult), 800),
        });
      } else {
        logInfo('upload_ok', { fileUrl: preview(fileUrl, 300), fileIdSvg: preview(fileIdSvg, 60) });
        if (isBarePrivateS3ObjectUrl(fileUrl)) {
          logWarn('upload_unsigned_s3_url', {
            hint: 'Smriti returned a bare S3 object URL; browsers often get Access Denied unless bucket/policy allows public read.',
          });
        }
      }

    } catch (renderErr) {
      renderError = renderErr?.message ?? String(renderErr);
      logWarn('render_or_upload_failed', {
        message: renderError,
        stack: preview(renderErr?.stack, 1200),
      });
    }

    /** Shareable HTTPS URL — hosted SVG, inline data URL fallback. */
    const chartUrlResolved = fileUrl ?? svgDataUrlFallback ?? null;
    /** Markdown ![alt](url) — hosted SVG when available, inline data URL otherwise. */
    const messageImageHref = fileUrl ?? svgDataUrlFallback ?? null;
    /** Single best file id for downstream tools (SVG file id from Smriti). */
    const chartFileId = fileIdSvg ?? null;
    const usedDataUrlFallback = Boolean(!fileUrl && svgDataUrlFallback);
    const usedInlineDataUrlInMessage = Boolean(!fileUrl && svgDataUrlFallback && messageImageHref === svgDataUrlFallback);
    const hasHostedChart = Boolean(fileUrl);

    data.items.forEach((item) => {
      delete item._itemIndex;
    });

    const roadmapPayload = buildRoadmapPayload(data, chartUrlResolved, renderError);
    const hostedLikelyPrivate = Boolean(fileUrl && isBarePrivateS3ObjectUrl(fileUrl));
    if (hostedLikelyPrivate) {
      roadmapPayload.hostedChartLikelyPrivate = true;
      roadmapPayload.hostedChartNote =
        'This hosted URL may return Access Denied in a browser (private S3 object without presigned query). Use the chart preview in chat or decode image.base64 from this tool result.';
    }
    if (chartFileId) {
      roadmapPayload.chartFileId = chartFileId;
    }
    if (usedDataUrlFallback) {
      roadmapPayload.chartSource = 'inline_svg_data_url';
    }
    const chartArtifact =
      svgBase64ForClient != null
        ? buildChartArtifact({
            fileUrl,
            svgBase64ForClient,
            svgSha256Hex: svgSha256Hex ?? '',
            svgCharLen: svgXmlForClient?.length ?? 0,
          })
        : null;

    let outward = roadmapPayload;
    if (svgBase64ForClient != null) {
      outward = {
        ...roadmapPayload,
        ...(chartArtifact ? { chartArtifact } : {}),
        image: {
          format: 'svg',
          mimeType: 'image/svg+xml',
          width: 1280,
          height: 720,
          base64: svgBase64ForClient,
        },
      };
    }

    const integrityNote =
      fileUrl && svgSha256Hex
        ? `\n\nPreview matches the hosted file (same bytes; SHA-256 \`${svgSha256Hex.slice(0, 16)}…\`).`
        : '';

    const stableLinkLines = [
      fileUrl ? `**Hosted roadmap (SVG):** ${fileUrl}` : null,
    ].filter(Boolean);
    const stableLinkBlock = stableLinkLines.length ? `\n\n${stableLinkLines.join('\n')}` : '';

    const MAX_MARKDOWN_IMG_HREF = 24_000;
    let legacyStyleMessage;
    if (messageImageHref != null) {
      const hrefLen = String(messageImageHref).length;
      const hostedUnderLimit =
        fileUrl != null && String(fileUrl).length <= MAX_MARKDOWN_IMG_HREF ? fileUrl : null;
      if (hrefLen > MAX_MARKDOWN_IMG_HREF && hostedUnderLimit) {
        legacyStyleMessage = `Visual roadmap updated.\n\n![Roadmap chart](${hostedUnderLimit})${integrityNote}`;
      } else if (hrefLen > MAX_MARKDOWN_IMG_HREF && !hostedUnderLimit) {
        legacyStyleMessage =
          `Visual roadmap updated. The SVG bytes are in **image.base64** on this tool result (too large for inline markdown here).${integrityNote}`;
      } else {
        legacyStyleMessage = `Visual roadmap updated.\n\n![Roadmap chart](${messageImageHref})${integrityNote}`;
      }
    } else {
      legacyStyleMessage = `Roadmap JSON returned without an SVG preview.${renderError ? ` (${renderError})` : ''}`;
    }

    legacyStyleMessage += stableLinkBlock;

    if (hostedLikelyPrivate) {
      legacyStyleMessage +=
        '\n\n_If the hosted link shows **Access Denied**, it targets a **private** S3 object (no presigned token). Use the chart preview in chat or **`image.base64`** from this tool result—or configure uploads to return a presigned URL._';
    }

    const MAX_AGENT_CONTEXT = 6000;
    const ctxParts = [];

    ctxParts.push(
      'STRICT: never use this tool result to invite slide-by-slide PowerPoint authoring, draft each slide, speaker notes, slide outlines, or review slide content. This tool produces ONE Gantt chart asset (SVG only). If a kickoff / deck flow is consuming this, the chart is a TEMPLATE PLACEHOLDER IMAGE only — never propose per-slide PowerPoint editing.',
    );

    if (chartUrlResolved) {
      ctxParts.push(
        'Roadmap chart generated successfully. The single asset is an SVG. The agent reply embeds the chart EXACTLY ONCE using markdown image syntax and provides ONE SVG download link — do NOT post a second preview, a second hosted-format link, or any PNG/raster variant.',
      );
      if (fileUrl) ctxParts.push(`SVG URL (use as IndicativeMacroPlanningImageUrl in kickoff flow): ${fileUrl}`);
      if (chartFileId) ctxParts.push(`SVG file id (use as MacroPlanFileId in kickoff flow): ${chartFileId}`);
      if (chartArtifact?.previewMatchesStoredFile && chartArtifact.sha256) {
        ctxParts.push(`sha256:${chartArtifact.sha256.slice(0, 20)}…`);
      }
      if (usedInlineDataUrlInMessage) {
        ctxParts.push('Hosted upload returned no URL; chart bytes are in image.base64. PowerPoint pipelines cannot use data URLs — flag this and ask the user to retry.');
      } else if (usedDataUrlFallback) {
        ctxParts.push('Hosted upload returned no URL; only inline preview is available. Kickoff deck pipelines need a hosted SVG — flag this and offer to regenerate.');
      }
      if (hostedLikelyPrivate) {
        ctxParts.push('hostedChartLikelyPrivate: bare S3 URL — Access Denied risk in browsers is fine; the kickoff deck service can still retrieve it via the Smriti file id, so prefer chartFileId over the URL when handing off.');
      }

      ctxParts.push(
        'KICKOFF FLOW HAND-OFF: when this tool was invoked because the kickoff specialist asked for a macro-planning Gantt for the deck, the next step is — in the SAME turn or the immediately following kickoff-agent turn — for the kickoff agent to: (1) silently capture chartFileId as MacroPlanFileId AND chartUrl (the SVG URL) as IndicativeMacroPlanningImageUrl; (2) acknowledge the macro chart is captured for the deck template in AT MOST one short sentence; (3) immediately call CsodPptFetchHITLConfig pre-filled with every value already gathered (transcript-derived integrations, focus business impact / value realisation 6+6 ≤15-word bullets, customer context, web-research enrichment, logo file id, plus indicativeMacroPlanningImage and macroPlanFileId from this result) so the user can review and complete client-name / project managers / business consultants / integration consultants / portfolio owner / executive sponsor / start date / purchased products / purchased services / on-demand trainings — those fields ARE NOT asked in chat. (4) After the user submits the form, the kickoff agent shows a short data confirmation and asks "Ready to generate the deck?" — only on an explicit go-signal does it call kickoff_ppt_processor.',
      );
    } else {
      ctxParts.push(
        'Roadmap could not be rendered (no chart available). Summarize the project phases verbally, do not claim a chart link, and let the user know we will skip the macro-planning image in the kickoff deck. Then proceed to call CsodPptFetchHITLConfig pre-filled with the rest of the captured data (no indicativeMacroPlanningImage / macroPlanFileId).',
      );
      if (renderError) ctxParts.push(`renderError: ${renderError}`);
    }

    const agentResponseContext = String(ctxParts.join(' ')).slice(0, MAX_AGENT_CONTEXT);

    logInfo('done', {
      success: true,
      chartUrlPresent: Boolean(chartUrlResolved),
      hostedChartUrlPresent: Boolean(fileUrl),
      chartFileIdPresent: Boolean(chartFileId),
      primaryAsset: fileUrl ? 'svg' : 'inline',
      previewMatchesStored: Boolean(chartArtifact?.previewMatchesStoredFile),
      sha256: preview(chartArtifact?.sha256, 24),
      markdownUsesInlineDataUrl: usedInlineDataUrlInMessage,
      messageApproxChars: legacyStyleMessage.length,
      inlineDataUrlFallback: usedDataUrlFallback,
      hadRenderError: Boolean(renderError),
      hostedLikelyPrivate,
    });

    return {
      success: true,
      message: String(legacyStyleMessage ?? ''),
      /** Single hosted SVG URL. Use this as IndicativeMacroPlanningImageUrl in deck flows. */
      chartUrl: chartUrlResolved,
      /** Legacy V1 aliases — the kickoff deck pipeline reads any one of these depending on which build is consuming the response. */
      chaturl: chartUrlResolved,
      fileUrl: chartUrlResolved,
      uploadedFileUrl: chartUrlResolved,
      storedChartUrl: chartUrlResolved,
      previewImageUrl: chartUrlResolved,
      indicativeMacroPlanningImage: chartUrlResolved,
      indicativeMacroPlanningImageUrl: chartUrlResolved,
      /** Smriti file id for the SVG. Use this as MacroPlanFileId in deck flows so the renderer resolves the URL internally. */
      chartFileId: chartFileId,
      macroPlanFileId: chartFileId,
      chartArtifact: chartArtifact ?? null,
      ...(svgBase64ForClient
        ? {
            image: {
              format: 'svg',
              mimeType: 'image/svg+xml',
              width: 1280,
              height: 720,
              base64: svgBase64ForClient,
            },
          }
        : {}),
      data: outward,
      agentResponseContext,
      functionsResults: [
        functionsResultEntry({
          skillId,
          usage: combinedUsage,
          success: true,
          data: outward,
        }),
      ],
    };
  } catch (error) {
    console.error(LOG_PREFIX, 'handler_error', error?.stack || error);
    const message = error?.message ?? String(error);
    return {
      success: false,
      error: message,
      functionsResults: [functionsResultEntry({ skillId, usage: {}, success: false, error: message })],
    };
  }
}

