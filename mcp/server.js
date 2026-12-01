#!/usr/bin/env node
'use strict';

// ── LiftLog MCP server ────────────────────────────────────────────────────────
// Exposes your finished workouts (stored in Supabase by the LiftLog PWA) to an
// AI health agent as structured tools. Reads workouts; writes only templates
// (create_template / delete_template).
//
// Config via env (see .env.example):
//   LIFTLOG_SUPABASE_URL          e.g. https://ztklvpjydltpytqgleqo.supabase.co
//   LIFTLOG_SUPABASE_SERVICE_KEY  the service_role key (server-side secret)
//   LIFTLOG_USER_ID               the one user whose rows this server serves.
//                                 Required once the project has more than one
//                                 user; without it every tool refuses rather
//                                 than guess (or mix users).
//
// The service_role key bypasses Row-Level Security — keep it local (.env, never
// committed). Every read and write is filtered to the one resolved user.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Minimal .env loader (no dependency): KEY=VALUE lines next to this file are
// loaded into process.env unless already set. Keeps the service_role key in a
// local gitignored file rather than in Claude's MCP config or anywhere shared.
(function loadDotEnv() {
  try {
    const envPath = join(dirname(fileURLToPath(import.meta.url)), '.env');
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* no .env — rely on real env vars */ }
})();

const URL = process.env.LIFTLOG_SUPABASE_URL;
const KEY = process.env.LIFTLOG_SUPABASE_SERVICE_KEY;
const USER_ID = process.env.LIFTLOG_USER_ID || null;

if (!URL || !KEY) {
  console.error('[liftlog-mcp] Missing LIFTLOG_SUPABASE_URL or LIFTLOG_SUPABASE_SERVICE_KEY env vars.');
  process.exit(1);
}

// ── Supabase REST helpers ─────────────────────────────────────────────────────
// Supabase caps every response at its max-rows setting (default 1000) no matter
// what limit you request, so page through until a page comes back empty.
const PAGE = 1000;
async function fetchTable(table) {
  const uid = await resolveUserId();
  const out = [];
  for (let offset = 0; ; ) {
    const url = `${URL}/rest/v1/${table}?select=id,data,deleted&deleted=eq.false&user_id=eq.${encodeURIComponent(uid)}&order=id.asc&limit=${PAGE}&offset=${offset}`;
    const res = await fetch(url, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }
    });
    if (!res.ok) throw new Error(`Supabase ${table} ${res.status}: ${await res.text()}`);
    const rows = await res.json();
    for (const r of rows) if (r.data) out.push(r.data);
    if (!rows.length) break;
    offset += rows.length;
  }
  return out;
}

// ── Domain helpers ────────────────────────────────────────────────────────────
const epley = (w, r) => (!w || !r) ? 0 : Math.round(w * (1 + r / 30));
const round = n => Math.round(n * 100) / 100;

async function loadAll() {
  const [workouts, sets, exercises] = await Promise.all([
    fetchTable('workouts'), fetchTable('sets'), fetchTable('exercises')
  ]);
  const setsByWorkout = {};
  for (const s of sets) {
    if (!s.done) continue;
    (setsByWorkout[s.workoutId] = setsByWorkout[s.workoutId] || []).push(s);
  }
  for (const k in setsByWorkout) setsByWorkout[k].sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const finished = workouts.filter(w => w.finishedAt)
    .sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt));
  return { workouts, finished, sets, setsByWorkout, exercises };
}

function summarizeWorkout(w, setsByWorkout) {
  const sets = setsByWorkout[w.id] || [];
  const vol = sets.reduce((a, s) => a + (s.weight || 0) * (s.reps || 0), 0);
  const prCount = sets.reduce((a, s) => a + (s.prTypes ? s.prTypes.length : 0), 0);
  const durationMin = w.finishedAt && w.startedAt
    ? Math.round((new Date(w.finishedAt) - new Date(w.startedAt)) / 60000) : null;
  const order = (w.exerciseOrder && w.exerciseOrder.length)
    ? w.exerciseOrder
    : [...new Set(sets.map(s => s.exerciseId))];
  const exercises = order.map(exId => {
    const es = sets.filter(s => s.exerciseId === exId);
    if (!es.length) return null;
    return {
      name: es[0].exerciseName || exId,
      sets: es.map(s => ({
        weight_lb: s.weight, reps: s.reps, est_1rm: epley(s.weight, s.reps),
        ...(s.prTypes && s.prTypes.length ? { prs: s.prTypes } : {})
      }))
    };
  }).filter(Boolean);
  return {
    id: w.id, label: w.label || 'Workout', date: w.date || (w.finishedAt || '').slice(0, 10),
    location: w.location || null, finishedAt: w.finishedAt, durationMin,
    totalVolumeLb: round(vol), prCount, exercises
  };
}

const ok = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

// ── Server ────────────────────────────────────────────────────────────────────
const server = new McpServer({ name: 'liftlog', version: '1.0.0' });

server.tool(
  'list_recent_workouts',
  'List finished workouts, newest first, each with exercises, sets (weight/reps/est 1RM), volume, duration, location, and PR count. Use this to see what was trained recently.',
  { since: z.string().optional().describe('ISO date/time; only workouts finished after this'),
    limit: z.number().int().positive().max(200).optional().describe('max workouts (default 20)') },
  async ({ since, limit }) => {
    const { finished, setsByWorkout } = await loadAll();
    let list = finished;
    if (since) { const t = new Date(since); list = list.filter(w => new Date(w.finishedAt) > t); }
    list = list.slice(0, limit || 20);
    return ok({ count: list.length, workouts: list.map(w => summarizeWorkout(w, setsByWorkout)) });
  }
);

server.tool(
  'get_workout',
  'Get the full detail of one workout by its id (every exercise and set, with est 1RM and PR flags).',
  { workout_id: z.string().describe('the workout id') },
  async ({ workout_id }) => {
    const { finished, workouts, setsByWorkout } = await loadAll();
    const w = workouts.find(x => x.id === workout_id);
    if (!w) return ok({ error: 'workout not found', workout_id });
    return ok(summarizeWorkout(w, setsByWorkout));
  }
);

server.tool(
  'get_exercise_history',
  'Chronological performance for one exercise (matched by name, case-insensitive) — every session with its sets and best est 1RM. Optionally scope to one location, since the same lift at different gyms is not directly comparable.',
  { exercise: z.string().describe('exercise name, e.g. "Smith Bench"'),
    location: z.string().optional().describe('only this location, e.g. "PF Highland Village"'),
    limit: z.number().int().positive().max(200).optional().describe('max sessions (default 30)') },
  async ({ exercise, location, limit }) => {
    const { finished, setsByWorkout } = await loadAll();
    const q = exercise.trim().toLowerCase();
    const out = [];
    for (const w of finished) {
      if (location && w.location !== location) continue;
      const es = (setsByWorkout[w.id] || []).filter(s => (s.exerciseName || '').toLowerCase() === q);
      if (!es.length) continue;
      const best1rm = Math.max(...es.map(s => epley(s.weight, s.reps)));
      out.push({
        date: w.date || (w.finishedAt || '').slice(0, 10), finishedAt: w.finishedAt,
        location: w.location || null, best_est_1rm: best1rm,
        sets: es.map(s => ({ weight_lb: s.weight, reps: s.reps, est_1rm: epley(s.weight, s.reps),
          ...(s.prTypes && s.prTypes.length ? { prs: s.prTypes } : {}) }))
      });
      if (out.length >= (limit || 30)) break;
    }
    return ok({ exercise, location: location || 'all', sessions: out.length, history: out });
  }
);

server.tool(
  'list_exercises',
  'List the exercise library (name, body part, category) the user has defined.',
  {},
  async () => {
    const { exercises } = await loadAll();
    return ok({ count: exercises.length, exercises: exercises
      .map(e => ({ name: e.name, bodyPart: e.bodyPart || null, category: e.category || null }))
      .sort((a, b) => a.name.localeCompare(b.name)) });
  }
);

server.tool(
  'get_personal_records',
  'List sets flagged as personal records (1RM / VOL / WEIGHT), newest first. Optionally filter to one exercise.',
  { exercise: z.string().optional().describe('only this exercise (name, case-insensitive)'),
    limit: z.number().int().positive().max(200).optional() },
  async ({ exercise, limit }) => {
    const { finished, setsByWorkout } = await loadAll();
    const q = exercise ? exercise.trim().toLowerCase() : null;
    const lim = limit || 50;
    const prs = [];
    for (const w of finished) {
      for (const s of (setsByWorkout[w.id] || [])) {
        if (!s.prTypes || !s.prTypes.length) continue;
        if (q && (s.exerciseName || '').toLowerCase() !== q) continue;
        prs.push({ date: w.date || (w.finishedAt || '').slice(0, 10), exercise: s.exerciseName,
          location: w.location || null, weight_lb: s.weight, reps: s.reps,
          est_1rm: epley(s.weight, s.reps), types: s.prTypes });
        if (prs.length >= lim) break;
      }
      if (prs.length >= lim) break;
    }
    return ok({ count: prs.length, personal_records: prs });
  }
);

server.tool(
  'get_training_summary',
  'Aggregate training stats over a window: workout count, total volume, sets, and a breakdown of sets per body part. Good for a periodic check-in.',
  { since: z.string().optional().describe('ISO date/time (default: last 30 days)') },
  async ({ since }) => {
    const { finished, setsByWorkout, exercises } = await loadAll();
    const bodyByName = {};
    exercises.forEach(e => { bodyByName[(e.name || '').toLowerCase()] = e.bodyPart || 'Other'; });
    const cut = since ? new Date(since) : new Date(Date.now() - 30 * 864e5);
    const inWin = finished.filter(w => new Date(w.finishedAt) > cut);
    let vol = 0, setCt = 0; const byPart = {}; const byLoc = {};
    for (const w of inWin) {
      byLoc[w.location || 'Unspecified'] = (byLoc[w.location || 'Unspecified'] || 0) + 1;
      for (const s of (setsByWorkout[w.id] || [])) {
        vol += (s.weight || 0) * (s.reps || 0); setCt++;
        const part = bodyByName[(s.exerciseName || '').toLowerCase()] || 'Other';
        byPart[part] = (byPart[part] || 0) + 1;
      }
    }
    return ok({ since: cut.toISOString(), workouts: inWin.length, totalSets: setCt,
      totalVolumeLb: round(vol), setsByBodyPart: byPart, workoutsByLocation: byLoc });
  }
);


// ── Write helpers (templates only — this is the one thing this server writes) ─
// The one user this server serves: LIFTLOG_USER_ID, or — only while the project
// has exactly one user — that user. A second user makes the guess unsafe, so
// every tool then refuses until LIFTLOG_USER_ID is set.
let _cachedUserId = null;
async function resolveUserId() {
  if (_cachedUserId) return _cachedUserId;
  if (USER_ID) { _cachedUserId = USER_ID; return _cachedUserId; }
  const get = async (q) => {
    const res = await fetch(`${URL}/rest/v1/workouts?select=user_id${q}&limit=1`, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }
    });
    if (!res.ok) throw new Error(`Supabase workouts (user_id lookup) ${res.status}: ${await res.text()}`);
    return res.json();
  };
  const first = await get('');
  if (!first.length) throw new Error('Could not resolve a user_id — no existing rows to read it from.');
  const other = await get(`&user_id=neq.${encodeURIComponent(first[0].user_id)}`);
  if (other.length) throw new Error('This LiftLog project has more than one user. Set LIFTLOG_USER_ID in mcp/.env to the user this server is for.');
  _cachedUserId = first[0].user_id;
  return _cachedUserId;
}

function genTemplateId() {
  return 'id_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function fetchAllTemplateRows() { return fetchTable('templates'); }

server.tool(
  'list_templates',
  'List saved workout templates (name, location, exercises with set counts). Use this to check what already exists, or to find an id to overwrite.',
  {},
  async () => {
    const templates = await fetchAllTemplateRows();
    return ok({ count: templates.length, templates: templates.map(t => ({
      id: t.id, name: t.name, location: t.location || null,
      items: (t.items || []).map(i => ({ exerciseName: i.exerciseName, sets: i.sets })),
      createdAt: t.createdAt || null
    })) });
  }
);

server.tool(
  'create_template',
  "Create (or overwrite, via overwrite_id) a workout template in LiftLog — it appears as a tile in the app's Templates list, and tapping it starts a workout pre-loaded with those exercises (set count only; weight/reps default to the last time each exercise was done, same as any other LiftLog template). Exercise names are matched case-insensitively against the user's existing exercise library (see list_exercises) — names with no match are skipped and reported back, never silently invented, since LiftLog has no fixed exercise catalog. This WRITES to the user's live app data — only call it when actually pushing a plan the user wants to see in the app.",
  {
    name: z.string().min(1).describe('Template name as it will appear in the app, e.g. "Plan — Sep 13"'),
    items: z.array(z.object({
      exerciseName: z.string().describe('Must match an existing exercise name from list_exercises (case-insensitive)'),
      sets: z.number().int().positive().describe('Number of sets for this exercise')
    })).min(1).describe('Exercises in the order they should appear'),
    location: z.string().optional().describe('Optional gym/location tag, e.g. "PFHV"'),
    overwrite_id: z.string().regex(/^[\w-]+$/).optional().describe('If set, overwrites this existing "Plan…" template id instead of creating a new one (other templates are refused)')
  },
  async ({ name, items, location, overwrite_id }) => {
    const [{ exercises }, uid] = await Promise.all([loadAll(), resolveUserId()]);
    const byLower = {};
    exercises.forEach(e => { byLower[(e.name || '').toLowerCase()] = e; });

    const matched = [];
    const unmatched = [];
    for (const it of items) {
      const ex = byLower[it.exerciseName.trim().toLowerCase()];
      if (ex) matched.push({ exerciseId: ex.id, exerciseName: ex.name, sets: it.sets });
      else unmatched.push(it.exerciseName);
    }
    if (!matched.length) {
      return ok({ error: 'No exercise names matched the existing library — nothing created.', unmatched });
    }

    const id = overwrite_id || genTemplateId();
    const nowIso = new Date().toISOString();
    let createdAt = nowIso;
    if (overwrite_id) {
      // Same rule as delete_template: only an existing "Plan…" template can be replaced.
      const existing = await fetchAllTemplateRows();
      const prior = existing.find(t => t.id === overwrite_id);
      if (!prior) return ok({ error: `No template with id ${overwrite_id} — nothing written.` });
      if (!/^Plan\b/.test((prior.name || '').trim())) return ok({ error: `Template "${prior.name}" is not a Plan template — overwrite refused.` });
      if (prior.createdAt) createdAt = prior.createdAt;
    }
    const data = { id, name: name.trim(), location: location || '', items: matched, createdAt, updatedAt: nowIso };

    const row = { id, user_id: uid, data, updated_at: nowIso, deleted: false };
    const res = await fetch(`${URL}/rest/v1/templates`, {
      method: 'POST',
      headers: {
        apikey: KEY, Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify(row)
    });
    if (!res.ok) throw new Error(`Supabase templates write ${res.status}: ${await res.text()}`);

    return ok({
      created: { id, name: data.name, location: data.location, items: matched },
      unmatched: unmatched.length ? unmatched : undefined,
      note: unmatched.length
        ? 'Some exercise names had no match in the library and were skipped — add them in the app first, or adjust the names.'
        : undefined
    });
  }
);

server.tool(
  'delete_template',
  "Soft-delete LiftLog workout templates by id — ONLY templates whose name starts with \"Plan\" (the nightly plan tiles); any other template is refused, so hand-made templates can never be removed this way. Sets deleted=true with a fresh updated_at, the same tombstone the app writes, so the phone drops the tile on its next sync. The template's contents are kept in the row, so it can be restored by setting deleted=false. Use dry_run first to see what would go.",
  {
    ids: z.array(z.string().min(1)).min(1).describe('Template ids to delete (from list_templates)'),
    dry_run: z.boolean().optional().describe('If true, report what would be deleted and change nothing')
  },
  async ({ ids, dry_run }) => {
    const [templates, uid] = await Promise.all([fetchAllTemplateRows(), resolveUserId()]);
    const byId = {};
    templates.forEach(t => { byId[t.id] = t; });
    const deleted = [], refused = [], missing = [];
    const nowIso = new Date().toISOString();
    for (const id of ids) {
      const t = byId[id];
      if (!t) { missing.push(id); continue; }
      if (!/^Plan\b/.test((t.name || '').trim())) { refused.push({ id, name: t.name, reason: 'name does not start with "Plan"' }); continue; }
      if (!dry_run) {
        const res = await fetch(`${URL}/rest/v1/templates?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ deleted: true, updated_at: nowIso })
        });
        if (!res.ok) throw new Error(`Supabase templates delete ${res.status}: ${await res.text()}`);
      }
      deleted.push({ id, name: t.name });
    }
    return ok({ dry_run: !!dry_run, deleted, refused: refused.length ? refused : undefined, missing: missing.length ? missing : undefined });
  }
);

// ── Start ─────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[liftlog-mcp] ready — 9 tools (6 read, 3 write — templates only), reading from ' + URL);
