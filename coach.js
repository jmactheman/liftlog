'use strict';

// ── LiftLog · coach notes ─────────────────────────────────────────────────────
// After a workout is finished (and synced), the app asks Supabase for a coach
// card (public.coach_request). A worker on LiftLog's own servers claims it,
// works out the numbers in code, has a language model word them, and posts the
// card back; the app reads it with public.coach_get and shows it in the
// workout's details. Workout logging and routine only — never medical advice.
//
// Off until the user turns it on (settings.coachOn), because it sends the
// workout to a model. Needs sign-in (cards are tied to the account).
// Cards are cached in localStorage; they aren't part of the synced stores.

var COACH_DISCLAIMER = 'Workout log summary and routine suggestion only. Not medical or professional advice.';
var _coachPolls = {};

function coachAvailable() { return typeof authReady === 'function' && authReady() && typeof currentUser === 'function' && !!currentUser(); }
function coachOn() { return !!(settings && settings.coachOn); }

function _coachKey(wid) { var u = currentUser(); return 'll_coach:' + (u ? u.id : '') + ':' + wid; }
function coachCached(wid) { try { return JSON.parse(localStorage.getItem(_coachKey(wid)) || 'null'); } catch (e) { return null; } }
function _coachStore(wid, rec) { try { localStorage.setItem(_coachKey(wid), JSON.stringify(rec)); } catch (e) {} }

// ── Consent ───────────────────────────────────────────────────────────────────
function openCoachConsent(wid) {
  $('detail-modal-body').innerHTML =
    '<div class="sheet-grab"></div><h2>Coach notes</h2>' +
    '<p class="sub">After each workout, LiftLog can write a short review of the session and suggest weights and reps for next time.</p>' +
    '<div class="coach-consent">' +
      '<p>To do this, the finished workout (exercise names, sets, weights, reps, times and gym location) and your recent sets of the same exercises are sent to LiftLog\'s coach service, where a language model writes the notes. Nothing else is sent, and it is not shared with anyone else.</p>' +
      '<p>Coach notes are about your logged training only. ' + COACH_DISCLAIMER + '</p>' +
      '<p>You can turn this off any time in Profile.</p>' +
    '</div>' +
    '<div class="sheet-actions">' +
      '<button class="btn" onclick="setCoachOn(true,\'' + (wid || '') + '\')">Turn on coach notes</button>' +
      '<button class="btn btn-dark" onclick="' + (wid ? 'openWorkoutDetail(\'' + wid + '\')' : 'closeModal(\'detail-modal\')') + '">Not now</button>' +
    '</div>';
  openModal('detail-modal');
}

async function setCoachOn(on, wid) {
  settings.coachOn = !!on; await persistSettings();
  if (typeof renderProfile === 'function') { try { renderProfile(); } catch (e) {} }
  if (on && wid) { await coachRequest(wid); openWorkoutDetail(wid); }
  else if (!wid) closeModal('detail-modal');
  else openWorkoutDetail(wid);
}

// ── Request / fetch ───────────────────────────────────────────────────────────
// The workout has to reach Supabase before it can be asked about; right after
// Finish the push may still be in flight, so retry "not found" for ~45 s.
async function coachRequest(wid) {
  if (!coachAvailable() || !coachOn()) return;
  for (var i = 0; i < 15; i++) {
    var res = await sb.rpc('coach_request', { p_workout_id: wid });
    if (!res.error) { _coachStore(wid, { status: res.data.status }); coachWatch(wid); return; }
    if (res.error.code !== 'P0002') { console.warn('[coach] request failed:', res.error); _coachStore(wid, { status: 'error', msg: res.error.message }); return; }
    await new Promise(function(r) { setTimeout(r, 3000); });
  }
}

async function coachFetch(wids) {
  if (!coachAvailable() || !wids.length) return [];
  var res = await sb.rpc('coach_get', { p_workout_ids: wids.slice(0, 200) });
  if (res.error) { console.warn('[coach] get failed:', res.error); return []; }
  (res.data || []).forEach(function(c) { _coachStore(c.workout_id, { status: c.status, card: c.result || null }); });
  return res.data || [];
}

// Poll one workout until its card is done (or ~3 min), re-rendering the open
// detail sheet when it lands.
function coachWatch(wid) {
  if (_coachPolls[wid]) return;
  var tries = 0;
  _coachPolls[wid] = setInterval(async function() {
    tries++;
    var got = (await coachFetch([wid]))[0];
    var finished = got && (got.status === 'done' || got.status === 'failed');
    if (finished || tries > 36) {
      clearInterval(_coachPolls[wid]); delete _coachPolls[wid];
      var body = $('coach-slot-' + wid);
      if (body) body.innerHTML = coachHtml(wid);
    }
  }, 5000);
}

// Called from finishWorkout.
function coachAfterFinish(wid) { if (coachAvailable() && coachOn()) coachRequest(wid); }

// ── Rendering ─────────────────────────────────────────────────────────────────
function _coachNextLine(n) {
  var arrow = n.change === 'up' ? ' <span class="cc-up">▲</span>' : n.change === 'down' ? ' <span class="cc-down">▼</span>' : '';
  var main;
  if (n.duration_min != null) main = fmtW(n.duration_min) + ' min';
  else if (n.weight != null && n.weight > 0) main = (n.sets || '') + ' × ' + escapeHtml(n.reps || '') + ' @ ' + fmtW(n.weight) + ' lb';
  else if (n.reps) main = (n.sets || '') + ' × ' + escapeHtml(n.reps) + ' reps';
  else main = 'Repeat';
  return '<div class="cc-next-row"><div class="cc-next-top"><span class="cc-ex">' + escapeHtml(n.exercise) + '</span>' +
    '<span class="cc-target">' + main + arrow + '</span></div>' +
    (n.note || n.why ? '<div class="cc-why">' + escapeHtml(n.note || n.why) + '</div>' : '') + '</div>';
}

function coachHtml(wid) {
  if (!coachAvailable()) return '';
  if (!coachOn()) {
    return '<div class="coach-card coach-off" onclick="openCoachConsent(\'' + wid + '\')">' +
      '<span>Coach notes</span><span class="cc-link">Turn on ›</span></div>';
  }
  var c = coachCached(wid);
  if (c && c.status === 'done' && c.card) {
    var k = c.card;
    return '<div class="coach-card"><div class="cc-head">Coach notes</div>' +
      '<p class="cc-summary">' + escapeHtml(k.summary) + '</p>' +
      ((k.highlights || []).length ? '<ul class="cc-highs">' + k.highlights.map(function(h) { return '<li>' + escapeHtml(h) + '</li>'; }).join('') + '</ul>' : '') +
      ((k.next || []).length ? '<div class="cc-sub">Next time</div>' + k.next.map(_coachNextLine).join('') : '') +
      '<div class="cc-disclaimer">' + escapeHtml(k.disclaimer || COACH_DISCLAIMER) + '</div></div>';
  }
  if (c && (c.status === 'queued' || c.status === 'working')) {
    coachWatch(wid);
    return '<div class="coach-card coach-wait"><div class="cc-head">Coach notes</div><p class="cc-summary">On the way. This usually takes under a minute.</p></div>';
  }
  var failed = c && (c.status === 'failed' || c.status === 'error');
  return '<div class="coach-card coach-off" onclick="coachRequestFromDetail(\'' + wid + '\')">' +
    '<span>' + (failed ? 'Coach notes didn\'t come through' : 'Coach notes') + '</span>' +
    '<span class="cc-link">' + (failed ? 'Try again ›' : 'Get notes ›') + '</span></div>';
}

async function coachRequestFromDetail(wid) {
  _coachStore(wid, { status: 'queued' });
  var slot = $('coach-slot-' + wid); if (slot) slot.innerHTML = coachHtml(wid);
  await coachRequest(wid);
  slot = $('coach-slot-' + wid); if (slot) slot.innerHTML = coachHtml(wid);
}

// The detail sheet shows the cached card at once, then refreshes it.
function coachSlot(wid) {
  if (!coachAvailable()) return '';
  if (coachOn()) coachFetch([wid]).then(function() { var s = $('coach-slot-' + wid); if (s) s.innerHTML = coachHtml(wid); });
  return '<div id="coach-slot-' + escapeHtml(wid) + '">' + coachHtml(wid) + '</div>';
}
