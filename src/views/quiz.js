// Quiz: a case-based multiple-choice quiz built from the parts of a topic you have read.
// After each answer you can open the section it came from in a panel over the quiz and come
// straight back, without leaving the quiz.
import { store } from '../store.js';
import { db } from '../db/index.js';
import { esc, icon, $, toast } from '../ui.js';

let S = null; // { root, item, row, nodes, poll, waitingSince }

export async function renderQuiz(root, itemId) {
  leaveQuiz();
  const item = store.item(itemId);
  if (!item) { root.innerHTML = '<p class="empty">Item not found.</p>'; return; }
  document.body.classList.add('reading');
  S = { root, item, row: null, nodes: [], poll: null, waitingSince: null };
  root.innerHTML = `<div class="quiz">
    <div class="tree-bar">
      <a class="back" href="#/item/${item.id}" aria-label="Back to topic">${icon('back')}</a>
      <span class="bar-title">Quiz · ${esc(item.title)}</span>
    </div>
    <div class="quiz-body"><div class="reader-loading"><div class="spinner"></div></div></div>
    <div class="sheet" hidden></div></div>`;
  bind(root.firstElementChild); // the wrapper is new on every visit, so handlers never pile up on #view
  const s = S;
  const [row, nodes] = await Promise.all([db.latestQuiz(itemId), db.listNodes(itemId)]);
  if (S !== s) return;
  S.row = row; S.nodes = nodes;
  draw();
}

export function leaveQuiz() {
  if (!S) return;
  clearTimeout(S.poll);
  S = null;
  document.body.classList.remove('reading', 'lb-open');
}

// ---------------------------------------------------------------- screens
function draw() {
  const s = S; if (!s) return;
  const body = $('.quiz-body', s.root);
  const c = s.row?.content;
  if (!s.row || c?.finished_at) return startScreen(body, c);
  if (c.status === 'pending' || c.status === 'running') return waitScreen(body);
  if (c.status === 'error') {
    body.innerHTML = `<div class="q-card"><h2 class="q-h">Couldn't make this quiz</h2><p class="muted">${esc(c.error || 'Something went wrong.')}</p>
      <button class="btn primary" data-act="new">Try again</button></div>`;
    return;
  }
  const p = c.progress || { i: 0, answers: [] };
  if (p.i >= c.questions.length) return endScreen(body, c);
  questionScreen(body, c, p);
}

function startScreen(body, last) {
  const s = S;
  const read = s.nodes.filter((n) => n.visited_at).length;
  const score = last?.finished_at ? last.progress.answers.filter((a) => a.correct).length : null;
  body.innerHTML = `<div class="q-card q-start">
      <span class="pill">Quiz</span>
      <h1>${esc(s.item.title)}</h1>
      <p class="muted">${read >= 3
        ? `A patient case built from the ${read} sections you've read, one step at a time. If you get one wrong, you can read the section it came from and come straight back.`
        : `You haven't read much of this topic yet, so the quiz will cover its main sections. It gets more personal the more you explore.`}</p>
      ${score != null ? `<p class="q-last">Last quiz: <b>${score} of ${last.questions.length}</b></p>` : ''}
      <button class="btn primary big" data-act="new">${score != null ? 'New quiz' : 'Start quiz'}</button>
    </div>`;
}

function waitScreen(body) {
  const s = S;
  s.waitingSince ??= Date.now();
  const long = Date.now() - s.waitingSince > 40000 && db.mode !== 'local';
  body.innerHTML = `<div class="reader-loading"><div class="spinner"></div><p class="step">Writing your case…</p>
    ${long ? `<p class="hint">Taking a while. Quizzes are written on your laptop — it needs to be awake with the generator running.</p>` : '<p class="muted small">Usually 15–30 seconds.</p>'}</div>`;
  clearTimeout(s.poll);
  s.poll = setTimeout(async () => {
    if (S !== s) return;
    s.row = await db.getQuiz(s.row.id);
    if (S !== s) return;
    if (s.row?.content?.status === 'ready') s.waitingSince = null;
    draw();
  }, 3000);
}

function caseHTML(c, upTo) {
  if (!c.case) return '';
  const k = c.case;
  const who = [k.age ? `${k.age}-year-old` : '', k.sex === 'male' ? 'man' : k.sex === 'female' ? 'woman' : 'patient'].filter(Boolean).join(' ');
  const updates = c.questions.slice(0, upTo + 1).map((q, i) => (q.reveal ? { t: q.reveal, now: i === upTo } : null)).filter(Boolean);
  return `<details class="q-case" ${upTo === 0 || updates.some((u) => u.now) ? 'open' : ''}>
    <summary><span class="pill">Case</span> ${esc(who)}</summary>
    <p>${esc(k.complaint)}</p>
    ${updates.map((u) => `<p class="${u.now ? 'q-new' : 'q-old'}">${u.now ? '<b>New: </b>' : ''}${esc(u.t)}</p>`).join('')}
  </details>`;
}

function questionScreen(body, c, p) {
  const q = c.questions[p.i];
  const ans = p.answers[p.i];
  const n = c.questions.length;
  const node = S.nodes.find((x) => x.id === q.node);
  body.innerHTML = `
    <div class="q-progress"><span>Question ${p.i + 1} of ${n}</span><span>${p.answers.filter((a) => a?.correct).length} correct</span></div>
    <div class="pbar"><span style="width:${Math.round(100 * p.i / n)}%"></span></div>
    ${caseHTML(c, p.i)}
    <div class="q-card">
      <h2 class="q-h">${esc(q.q)}</h2>
      <div class="q-opts">${q.options.map((o, k) => {
        let cls = '';
        if (ans) cls = k === q.answer ? 'right' : k === ans.chosen ? 'wrong' : 'dim';
        return `<button class="q-opt ${cls}" data-opt="${k}" ${ans ? 'disabled' : ''}><span class="q-letter">${'ABCD'[k]}</span><span>${esc(o)}</span></button>`;
      }).join('')}</div>
      ${ans ? `<div class="q-fb ${ans.correct ? 'ok' : 'no'}">
        <p class="q-verdict">${ans.correct ? '✓ Correct' : `✗ Not quite — the answer is <b>${esc(q.options[q.answer])}</b>`}</p>
        ${q.why ? `<p>${esc(q.why)}</p>` : ''}
        ${whyNotHTML(q, ans)}
        <div class="q-actions">
          ${node ? `<button class="btn ${ans.correct ? 'ghost' : 'primary'}" data-read="${p.i}">${icon('book')} Read: ${esc(node.label)}</button>` : ''}
          <button class="btn ${ans.correct || !node ? 'primary' : 'ghost'}" data-act="next">${p.i + 1 < n ? 'Next question' : 'See results'} ${icon('chev')}</button>
        </div></div>` : ''}
    </div>`;
  if (ans) $('.q-fb', body)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** One line per wrong option: why it is wrong here. The one you picked comes first. */
function whyNotHTML(q, ans) {
  if (!q.wrong) return '';
  const rows = q.options.map((o, k) => ({ o, k, why: q.wrong[k] })).filter((r) => r.k !== q.answer && r.why);
  if (!rows.length) return '';
  rows.sort((a, b) => (b.k === ans.chosen) - (a.k === ans.chosen));
  return `<p class="q-whyhead">Why not the others</p><ul class="q-whynot">${rows.map((r) =>
    `<li class="${r.k === ans.chosen ? 'picked' : ''}"><b>${esc(r.o)}</b>: ${esc(r.why)}</li>`).join('')}</ul>`;
}

function endScreen(body, c) {
  const p = c.progress;
  const right = p.answers.filter((a) => a?.correct).length;
  const n = c.questions.length;
  const missed = c.questions.map((q, i) => ({ q, i, a: p.answers[i] })).filter((x) => !x.a?.correct);
  if (!c.finished_at) { c.finished_at = new Date().toISOString(); save(); }
  body.innerHTML = `<div class="q-card q-end">
      <span class="pill">Done</span>
      <h1>${right} of ${n}</h1>
      <p class="muted">${right === n ? 'Every question right.' : right >= n * 0.7 ? 'Solid. Review the ones you missed below.' : 'Worth another pass through the sections below.'}</p>
    </div>
    ${missed.length ? `<h2 class="q-sub">Review what you missed</h2>
    <div class="q-missed">${missed.map(({ q, i }) => {
      const node = S.nodes.find((x) => x.id === q.node);
      return `<div class="q-miss"><p class="q-mq">${esc(q.q)}</p><p class="q-ma">${esc(q.options[q.answer])}</p>
        ${node ? `<button class="btn small ghost" data-read="${i}">${icon('book')} ${esc(node.label)}</button>` : ''}</div>`;
    }).join('')}</div>` : ''}
    <div class="q-actions end"><button class="btn primary" data-act="new">New quiz</button><a class="btn ghost" href="#/tree/${S.item.id}">Back to topic</a></div>`;
}

// ---------------------------------------------------------------- the section panel
function openSection(qi) {
  const s = S;
  const q = s.row.content.questions[qi];
  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  const node = byId.get(q.node);
  if (!node) { toast('That section was rebuilt since this quiz was made.'); return; }
  const path = [];
  for (let x = byId.get(node.parent_id); x; x = byId.get(x.parent_id)) path.unshift(x.label);
  const kids = s.nodes.filter((n) => n.parent_id === node.id).sort((a, b) => a.ord - b.ord);
  const el = $('.sheet', s.root);
  el.hidden = false;
  el.className = 'sheet tall';
  el.innerHTML = `<div class="sheet-inner">
    <button class="sheet-close" aria-label="Back to question">×</button>
    <p class="crumbs">${path.map(esc).join(' <span class="sep">›</span> ')}</p>
    <h3>${esc(node.label)}</h3>
    <p class="q-sec-text">${markEvidence(node.text, q.evidence)}</p>
    ${kids.length ? `<div class="q-kids">${kids.map((k) => `<div class="q-kid"><b>${esc(k.label)}</b><span>${esc(k.text)}</span></div>`).join('')}</div>` : ''}
    <div class="sheet-actions"><button class="btn primary" data-act="close">Back to the question</button>
      <a class="btn ghost" href="#/tree/${s.item.id}/${node.id}">Open in the topic</a></div>
  </div>`;
  document.body.classList.add('lb-open');
}

function markEvidence(text, ev) {
  const i = ev ? text.toLowerCase().indexOf(ev.toLowerCase()) : -1;
  if (i < 0) return esc(text);
  return esc(text.slice(0, i)) + `<mark class="highlight">${esc(text.slice(i, i + ev.length))}</mark>` + esc(text.slice(i + ev.length));
}

function closeSection() {
  const el = S && $('.sheet', S.root);
  if (el) el.hidden = true;
  document.body.classList.remove('lb-open');
}

// ---------------------------------------------------------------- interactions
function bind(root) {
  root.addEventListener('click', async (e) => {
    const s = S; if (!s) return;
    const opt = e.target.closest('[data-opt]');
    if (opt && !opt.disabled) {
      const c = s.row.content, p = (c.progress ||= { i: 0, answers: [] });
      const chosen = +opt.dataset.opt;
      p.answers[p.i] = { chosen, correct: chosen === c.questions[p.i].answer, at: new Date().toISOString() };
      save(); draw();
      return;
    }
    const read = e.target.closest('[data-read]');
    if (read) return openSection(+read.dataset.read);
    if (e.target.closest('.sheet-close') || e.target.closest('[data-act=close]') || e.target.classList.contains('sheet')) return closeSection();
    if (e.target.closest('.sheet a[href^="#/"]')) return closeSection();
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'next') {
      const p = s.row.content.progress;
      if (!p.answers[p.i]) return; // never skip a question you haven't answered (e.g. a double tap)
      // Go to the next question you haven't answered, or to the results.
      do p.i++; while (p.i < s.row.content.questions.length && p.answers[p.i]);
      save(); draw();
      scrollTo({ top: 0, behavior: 'smooth' });
    } else if (act === 'new') {
      try {
        s.row = await db.createQuiz(s.item.id);
        s.waitingSince = Date.now();
        draw();
      } catch (err) { toast('Could not start a quiz: ' + err.message); }
    }
  });
}

/** Progress is saved after every answer, so you can leave and come back (or switch device). */
function save() {
  const s = S; if (!s?.row) return;
  db.saveQuiz(s.row.id, s.row.content).catch(() => toast('Could not save your progress'));
}
