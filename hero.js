'use strict';

/* ── LiftLog · Training hero (body scan) ─────────────────────────────────────
   Port of AgentOS Health → Training hero (Prime, 2026-11-27): the pgx3 hologram
   (hero/holo-body.jpg) with each muscle lit from LiftLog history. Muscle shapes
   are hero/bodyMap.json; scoring + exercise→muscle rules port musclemap.py.
   Keep RULES / FALLBACK / thresholds identical to AgentOS so both agree; if a
   rule changes here, tell Prime so AgentOS changes too. */

var HERO_MUSCLES = ['chest','front_delts','side_delts','rear_delts','traps','biceps','triceps','forearms','abs','obliques',
  'lats','mid_back','lower_back','glutes','quads','hamstrings','calves'];

// [pattern, body part it must have or null, {muscle: weight}]; first match wins (order matters).
var HERO_RULES = [
  [/bike|treadmill|elliptical|rower machine|stair|\brun\b|\bwalk/, null, { cardio: 1 }],
  [/leg press/, null, { quads: 1, glutes: .5, hamstrings: .4 }],
  [/leg ext/, null, { quads: 1 }],
  [/leg curl/, null, { hamstrings: 1 }],
  [/calf/, null, { calves: 1 }],
  [/squat|lunge/, null, { quads: 1, glutes: .7, hamstrings: .3 }],
  [/back ext|lower back|hyperext/, null, { lower_back: 1, glutes: .5, hamstrings: .3 }],
  [/shrug/, null, { traps: 1 }],
  [/face ?pull|back fly|rear delt|reverse fly|back cable ?cross/, null, { rear_delts: 1, mid_back: .5, traps: .3 }],
  [/cable ?cross/, 'Shoulders', { rear_delts: 1, mid_back: .4 }],
  [/shoulder\/tri raise/, null, { side_delts: 1, triceps: .4 }],
  [/lat raise|lateral|cable raise/, null, { side_delts: 1 }],
  [/shoulder press|chest\/shoulder press|overhead press|military/, null, { front_delts: 1, side_delts: .5, triceps: .5 }],
  [/close grip.*(bench|press)/, null, { triceps: 1, chest: .5 }],
  [/incline/, null, { chest: 1, front_delts: .5, triceps: .3 }],
  [/chest press|bench|push ?up|dip/, null, { chest: 1, front_delts: .3, triceps: .5 }],
  [/fly|cable ?cross/, null, { chest: 1, front_delts: .3 }],
  [/tri|skull|kickback/, null, { triceps: 1 }],
  [/pulldown|pull ?up|\bchin/, null, { lats: 1, biceps: .5, mid_back: .3 }],
  [/row/, null, { mid_back: 1, lats: .7, rear_delts: .3, biceps: .4 }],
  [/one arm.*pull/, null, { lats: .8, biceps: .4 }],
  [/hammer curl|elbow/, null, { biceps: .7, forearms: .7 }],
  [/curl/, null, { biceps: 1, forearms: .3 }],
  [/rotation|oblique|twist|woodchop/, null, { obliques: 1, abs: .3 }],
  [/crunch|sit ?up|\bab\b|plank|leg raise/, null, { abs: 1 }],
  [/deadlift/, null, { hamstrings: .8, glutes: .8, lower_back: .7, traps: .3 }]
];
var HERO_FALLBACK = {
  Chest: { chest: 1 }, Back: { lats: .6, mid_back: .6 }, Shoulders: { front_delts: .5, side_delts: .5 },
  Arms: { biceps: .5, triceps: .5 }, Legs: { quads: .5, hamstrings: .5, glutes: .3 }, Core: { abs: 1 },
  Cardio: { cardio: 1 }
};
var HERO_WORD = { worked: 'Worked, recovering', ready: 'Recovered, ready', due: 'Needs work' };

var heroBody = null;                       // bodyMap.json, fetched once
var heroState = { mode: 'status', pin: null, m: null, last: null, view: 'front' };
try { if (localStorage.getItem('heroView') === 'back') heroState.view = 'back'; } catch (e) {}
// One figure at a time on the phone: crop the 1024² hologram to that figure (image px).
var HERO_VIEWBOX = { front: '94 30 400 990', back: '600 30 400 990' };

function heroMusclesFor(name, part) {
  var n = String(name || '').toLowerCase();
  for (var i = 0; i < HERO_RULES.length; i++) {
    var r = HERO_RULES[i];
    if ((r[1] === null || r[1] === part) && r[0].test(n)) return r[2];
  }
  return HERO_FALLBACK[part || ''] || {};
}

// Whole days between two YYYY-MM-DD strings (calendar days, no DST drift).
function heroDays(from, to) {
  var a = from.split('-').map(Number), b = to.split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
}
function heroLocalToday() {
  var d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* LiftLog → the session shape musclemap.py reads: newest first,
   {date, exercises:[{name, part, sets[]}]}. Finished workouts count every set
   (same as AgentOS); the in-progress one counts only checked sets. */
function heroSessions() {
  var bySet = {};
  DATA.sets.forEach(function(s) { (bySet[s.workoutId] = bySet[s.workoutId] || []).push(s); });
  var out = [];
  DATA.workouts.forEach(function(w) {
    var live = !w.finishedAt;
    if (live && !(active && active.id === w.id)) return;
    var sets = (bySet[w.id] || []).filter(function(s) { return !live || s.done; })
      .sort(function(a, b) { return (a.seq || 0) - (b.seq || 0); });
    if (!sets.length) return;
    var order = [], groups = {};
    sets.forEach(function(s) {
      if (!groups[s.exerciseId]) {
        var ex = exerciseById(s.exerciseId);
        groups[s.exerciseId] = { name: (ex && ex.name) || s.exerciseName || '', part: ex ? ex.bodyPart : null, sets: [] };
        order.push(s.exerciseId);
      }
      groups[s.exerciseId].sets.push(s);
    });
    out.push({ date: w.date || String(w.startedAt || '').slice(0, 10), t: w.startedAt || w.date || '',
      exercises: order.map(function(k) { return groups[k]; }) });
  });
  out.sort(function(a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : (a.t < b.t ? 1 : -1); });
  return out;
}

function heroStatusMap(sessions, today) {
  var out = {};
  HERO_MUSCLES.forEach(function(m) { out[m] = { last: null, days: null, sets7: 0, sets14: 0, sets28: 0, ex: {} }; });
  var cardio = { last: null, days: null, sessions14: 0, minutes14: 0 };
  sessions.forEach(function(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) return;
    var age = heroDays(s.date, today), didCardio = false;
    s.exercises.forEach(function(g) {
      var w = heroMusclesFor(g.name, g.part), n = g.sets.length;
      if (w.cardio) {
        didCardio = true;
        if (age <= 14) cardio.minutes14 += g.sets.reduce(function(t, x) { return t + (x.duration || 0); }, 0) / 60;
        return;
      }
      Object.keys(w).forEach(function(m) {
        var o = out[m], k = w[m];
        if (o.last === null) { o.last = s.date; o.days = age; }
        if (age <= 7) o.sets7 += n * k;
        if (age <= 14) o.sets14 += n * k;
        if (age <= 28) {
          o.sets28 += n * k;
          if (k >= .7) o.ex[g.name] = (o.ex[g.name] || 0) + n;
        }
      });
    });
    if (didCardio) {
      if (cardio.last === null) { cardio.last = s.date; cardio.days = age; }
      if (age <= 14) cardio.sessions14 += 1;
    }
  });
  HERO_MUSCLES.forEach(function(m) {
    var o = out[m], d = o.days;
    o.status = (d === null || d >= 7 || o.sets14 < 2) ? 'due' : d <= 2 ? 'worked' : 'ready';
    o.top = Object.keys(o.ex).sort(function(a, b) { return o.ex[b] - o.ex[a]; }).slice(0, 3);
    delete o.ex;
    ['sets7', 'sets14', 'sets28'].forEach(function(k) { o[k] = Math.round(o[k] * 10) / 10; });
  });
  cardio.minutes14 = Math.round(cardio.minutes14);
  var due = HERO_MUSCLES.filter(function(m) { return out[m].status === 'due'; })
    .sort(function(a, b) { return (out[b].days == null ? 999 : out[b].days) - (out[a].days == null ? 999 : out[a].days); });
  return { muscles: out, cardio: cardio, due: due };
}

function heroLastHit(sessions) {
  if (!sessions.length) return null;
  var s = sessions[0], hit = {};
  s.exercises.forEach(function(g) {
    var w = heroMusclesFor(g.name, g.part);
    Object.keys(w).forEach(function(m) { if (m !== 'cardio') hit[m] = (hit[m] || 0) + g.sets.length * w[m]; });
  });
  Object.keys(hit).forEach(function(m) { hit[m] = Math.round(hit[m] * 10) / 10; });
  return { date: s.date, hit: hit };
}

function heroAgo(d) {
  return d == null ? 'not in your log' : d === 0 ? 'today' : d === 1 ? 'yesterday' : d + ' days ago';
}
function heroLabel(k) { return (heroBody && heroBody.labels[k]) || k; }

// ── Open / render ────────────────────────────────────────────────────────────
async function openHero() {
  if (!heroBody) {
    try { heroBody = await (await fetch('hero/bodyMap.json?v=20')).json(); }
    catch (e) { toast('Body map unavailable offline'); return; }
  }
  var sessions = heroSessions();
  heroState.m = heroStatusMap(sessions, heroLocalToday());
  heroState.last = heroLastHit(sessions);
  heroState.pin = null;
  renderHero();
  openModal('hero-modal');
}
function closeHero() { closeModal('hero-modal'); }
function heroSetMode(mode) { heroState.mode = mode; heroState.pin = null; renderHero(); }
function heroPick(k) { heroState.pin = heroState.pin === k ? null : k; heroPaint(); }
function heroSetView(v) {
  if (v === heroState.view) return;
  heroState.view = v;
  try { localStorage.setItem('heroView', v); } catch (e) {}
  renderHero();
}
// Picking from the list: flip to the side of the body where that muscle is drawn.
function heroPickFromList(k) {
  var cur = heroBody[heroState.view].muscles;
  var other = heroState.view === 'front' ? 'back' : 'front';
  if (!cur[k] && heroBody[other].muscles[k]) {
    heroState.pin = k; heroState.view = other;
    try { localStorage.setItem('heroView', other); } catch (e) {}
    renderHero(); return;
  }
  heroPick(k);
}

function heroLook() {
  var m = heroState.m, out = {};
  var src = heroState.mode === 'last' ? ((heroState.last && heroState.last.hit) || {}) : null;
  var max = 1;
  if (src) Object.keys(src).forEach(function(k) { if (src[k] > max) max = src[k]; });
  Object.keys(heroBody.labels).forEach(function(k) {
    if (!src) {
      var s = (m.muscles[k] && m.muscles[k].status) || 'due';
      out[k] = { cls: s, a: s === 'ready' ? .35 : 1 };
    } else {
      var v = src[k] || 0;
      out[k] = { cls: v ? 'worked' : 'off', a: v ? .45 + .55 * (v / max) : 0 };
    }
  });
  return out;
}

function heroSVG(look) {
  var v = heroState.view, view = heroBody[v], vb = HERO_VIEWBOX[v];
  var c = vb.split(' ');   // clip to the crop so the other figure never peeks in at the sides
  var h = '<svg viewBox="' + vb + '" preserveAspectRatio="xMidYMid meet" class="th-base" aria-hidden="true">' +
    '<defs><clipPath id="th-crop"><rect x="' + c[0] + '" y="' + c[1] + '" width="' + c[2] + '" height="' + c[3] + '"/></clipPath></defs>' +
    '<image href="hero/holo-body.jpg?v=20" x="0" y="0" width="1024" height="1024" clip-path="url(#th-crop)"/></svg>' +
    '<svg viewBox="' + vb + '" preserveAspectRatio="xMidYMid meet" class="th-svg">' +
    '<defs><filter id="th-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="7"/></filter>' +
    '<filter id="th-soft" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="2.2"/></filter></defs>';
  Object.keys(view.muscles).forEach(function(k) {
    var d = view.muscles[k], L = look[k];
    [0, 1].forEach(function(side) {
      h += '<g class="th-m th-' + L.cls + '" data-m="' + k + '" style="--a:' + L.a + '"' +
        (side ? ' transform="matrix(-1 0 0 1 ' + (2 * view.cx) + ' 0)"' : '') + '>' +
        '<path d="' + d + '" class="th-halo" filter="url(#th-glow)"/>' +
        '<path d="' + d + '" class="th-core" filter="url(#th-soft)"/>' +
        '<path d="' + d + '" class="th-hit"/></g>';
    });
  });
  return h + '</svg>';
}

function renderHero() {
  var m = heroState.m, mode = heroState.mode, last = heroState.last, look = heroLook();
  var title = m.due.length ? m.due.length + ' muscle group' + (m.due.length === 1 ? ' needs' : 's need') + ' work'
    : 'Every muscle group trained this week';
  var legend = mode === 'status'
    ? '<span><i class="th-sw due"></i>Needs work · 7+ days or under 2 sets in 2 weeks</span>' +
      '<span><i class="th-sw worked"></i>Worked · last 2 days, recovering</span>' +
      '<span><i class="th-sw ready"></i>Recovered · 3–6 days, ready</span>'
    : '<span><i class="th-sw worked"></i>Brighter = more sets' + (last ? ' on ' + escapeHtml(last.date) : '') + '</span>';

  var groups = ['due', 'worked', 'ready'].map(function(s) {
    var items = Object.keys(heroBody.labels).filter(function(k) { return m.muscles[k] && m.muscles[k].status === s; })
      .sort(function(a, b) {
        var da = m.muscles[a].days == null ? 999 : m.muscles[a].days, db = m.muscles[b].days == null ? 999 : m.muscles[b].days;
        return s === 'due' ? db - da : da - db;
      });
    if (!items.length) return '';
    return '<div class="th-group th-g-' + s + '"><h3>' + HERO_WORD[s] + ' <span class="th-muted">' + items.length + '</span></h3><ul>' +
      items.map(function(k) {
        return '<li data-m="' + k + '"><span>' + escapeHtml(heroLabel(k)) + '</span><span class="th-muted">' + heroAgo(m.muscles[k].days) + '</span></li>';
      }).join('') + '</ul></div>';
  }).join('');

  var c = m.cardio;
  var cardio = '<p class="th-cardio">♥ Cardio: ' + (c.last
    ? 'last ' + heroAgo(c.days) + ', ' + c.sessions14 + ' session' + (c.sessions14 === 1 ? '' : 's') + ' and ' + c.minutes14 + ' min logged in 2 weeks'
    : 'none logged') + '</p>';
  var waiting = m.due.length
    ? '<p class="th-note">Still waiting: ' + m.due.slice(0, 4).map(function(k) { return heroLabel(k).toLowerCase(); }).join(', ') + '.</p>' : '';

  $('hero-body').innerHTML =
    '<div class="th-hero">' +
      '<div class="th-top">' +
        '<div><span class="th-kicker">Body scan · LiftLog · ' + heroLocalToday() + '</span>' +
          '<h2 class="th-title">' + title + '</h2></div>' +
        '<button class="th-close" onclick="closeHero()" aria-label="Close">✕</button>' +
      '</div>' +
      '<div class="th-modes" role="tablist">' +
        '<button role="tab" class="' + (mode === 'status' ? 'active' : '') + '" onclick="heroSetMode(\'status\')">Freshness</button>' +
        '<button role="tab" class="' + (mode === 'last' ? 'active' : '') + '" onclick="heroSetMode(\'last\')">Last workout</button>' +
      '</div>' +
      '<div class="th-stage" id="th-stage">' +
        heroSVG(look) +
        '<div class="th-scan" aria-hidden="true"></div><div class="th-lines" aria-hidden="true"></div>' +
        '<div class="th-views" role="tablist" aria-label="Side of the body">' +
          '<button role="tab" class="' + (heroState.view === 'front' ? 'active' : '') + '" onclick="heroSetView(\'front\')">Front</button>' +
          '<button role="tab" class="' + (heroState.view === 'back' ? 'active' : '') + '" onclick="heroSetView(\'back\')">Back</button>' +
        '</div>' +
      '</div>' +
      '<div id="th-read" class="th-read"></div>' +
      '<div class="th-side">' +
        '<div class="th-legend">' + legend + '</div>' + groups + cardio + waiting +
      '</div>' +
      '<p class="th-foot">Hologram rendered on pgx3. Muscles come from exercise names in LiftLog (its body-part tags are too broad), so treat it as a guide. Tap a muscle to hold its details.</p>' +
    '</div>';

  var root = $('hero-body');
  root.querySelectorAll('.th-m').forEach(function(el) {
    el.addEventListener('click', function(e) { e.stopPropagation(); heroPick(el.getAttribute('data-m')); });
  });
  root.querySelectorAll('.th-group li').forEach(function(el) {
    el.addEventListener('click', function(e) { e.stopPropagation(); heroPickFromList(el.getAttribute('data-m')); });
  });
  // swipe sideways on the figure to flip front/back
  var stage = $('th-stage'), x0 = null, y0 = null;
  stage.addEventListener('touchstart', function(e) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  stage.addEventListener('touchend', function(e) {
    if (x0 == null) return;
    var dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) heroSetView(dx < 0 ? 'back' : 'front');
  });
  heroPaint();
}

// Highlight the pinned muscle + its readout, without rebuilding the SVG.
function heroPaint() {
  var k = heroState.pin, root = $('hero-body'); if (!root) return;
  root.querySelectorAll('.th-m').forEach(function(g) {
    var on = g.getAttribute('data-m') === k;
    g.classList.toggle('on', on); g.classList.toggle('dim', !!k && !on);
  });
  root.querySelectorAll('.th-group li').forEach(function(li) { li.classList.toggle('on', li.getAttribute('data-m') === k); });
  var read = $('th-read'); if (!read) return;
  var f = k ? heroState.m.muscles[k] : null;
  if (!f) {
    read.className = 'th-read th-empty';
    read.innerHTML = '<span class="th-muted">Tap a muscle for details · swipe to flip front/back</span>';
    return;
  }
  var lastHit = heroState.last && heroState.last.hit[k];
  read.className = 'th-read th-' + f.status;
  read.innerHTML = '<div class="th-read-h"><b>' + escapeHtml(heroLabel(k)) + '</b><span class="th-badge">' + HERO_WORD[f.status] + '</span></div>' +
    '<span>Last trained ' + heroAgo(f.days) + ' · ' + f.sets7 + ' sets this week · ' + f.sets28 + ' in 4 weeks</span>' +
    (f.top.length ? '<span class="th-muted">' + f.top.map(escapeHtml).join(' · ') + '</span>' : '') +
    (heroState.mode === 'last' && lastHit != null ? '<span class="th-amber">Last workout: ' + lastHit + ' sets</span>' : '');
}
