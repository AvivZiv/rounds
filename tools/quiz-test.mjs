#!/usr/bin/env node
// Dry run: build a quiz for one of your topics from your real reading marks and print it. Saves nothing.
//   node tools/quiz-test.mjs                 # lists topics with how many nodes you have read
//   node tools/quiz-test.mjs "part of title"
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { generateQuiz } from './quiz-gen.mjs';
import { readSet } from './quiz-prompt.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(path.join(here, '..', '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
const { error } = await sb.auth.signInWithPassword({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD });
if (error) { console.error('sign-in failed:', error.message); process.exit(2); }
const items = (await sb.from('items').select('id,title,note')).data;
const q = (process.argv[2] || '').toLowerCase();

const nodesOf = async (id) => (await sb.from('tree_nodes').select('id,parent_id,label,text,depth,ord,visited_at').eq('item_id', id)).data;
if (!q) {
  for (const it of items) { const ns = await nodesOf(it.id); const r = readSet(ns); console.log(`${String(r.visitedCount).padStart(3)} visited · ${String(r.nodes.length).padStart(3)} in read set${r.fallback ? ' (fallback)' : ''} — ${it.title}`); }
  process.exit(0);
}
const it = items.find((i) => i.title.toLowerCase().includes(q));
const all = await nodesOf(it.id);
const t0 = Date.now();
const quiz = await generateQuiz({ topic: it.title, note: it.note }, all);
const byId = new Map(all.map((n) => [n.id, n]));
console.log(`reviewed: ${quiz.reviewed ?? "-"} rewritten`); console.log(`# ${it.title}  — ${quiz.questions.length} questions from ${quiz.basedOn} notes (${quiz.visitedCount} visited${quiz.fallback ? ', FALLBACK to first level' : ''}) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
if (quiz.case) console.log(`CASE: ${quiz.case.age}-year-old ${quiz.case.sex}: ${quiz.case.complaint}`);
quiz.questions.forEach((x, i) => {
  console.log(`\n${i + 1}. ${x.reveal ? `[${x.reveal}] ` : ''}${x.q}`);
  x.options.forEach((o, k) => console.log(`   ${k === x.answer ? '*' : ' '} ${'ABCD'[k]}. ${o}`));
  const n = byId.get(x.node);
  console.log(`   why: ${x.why}\n   section: ${n?.label} — evidence "${x.evidence}" ${n && n.text.toLowerCase().includes(x.evidence.toLowerCase().slice(0, 12)) ? 'OK' : '??'}`);
});
