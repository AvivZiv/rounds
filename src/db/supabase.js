// Supabase backend: auth, Postgres (with pgvector) and PRIVATE storage buckets.
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, OWNER_EMAIL } from '../config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

function check({ data, error }) { if (error) throw new Error(error.message); return data; }
const vec = (arr) => `[${Array.from(arr, (x) => x.toFixed(6)).join(',')}]`;
const parseVec = (v) => (typeof v === 'string' ? Float32Array.from(JSON.parse(v)) : v ? Float32Array.from(v) : null);
const now = () => new Date().toISOString();

const urlCache = new Map(); // path -> {url, exp}
function summarise(rows) {
  const m = {};
  for (const r of rows) {
    const p = (m[r.item_id] ||= { total: 0, read: 0, last: null, readToday: 0 });
    p.total++;
    if (r.visited_at) {
      p.read++;
      if (!p.last || r.visited_at > p.last) p.last = r.visited_at;
      if (new Date(r.visited_at).toDateString() === new Date().toDateString()) p.readToday++;
    }
  }
  return m;
}
let noteUnavailable = false;
let userId = null;

async function uidPrefix() {
  if (!userId) userId = (await sb.auth.getUser()).data.user?.id;
  return userId;
}

async function inBatches(rows, size, fn) {
  for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size));
}

export const supabase = {
  mode: 'supabase',
  // ---- auth: single owner, password only
  async session() { return (await sb.auth.getSession()).data.session; },
  async signIn(password) {
    const data = check(await sb.auth.signInWithPassword({ email: OWNER_EMAIL, password }));
    userId = data.user.id;
    return data.session;
  },
  async signOut() { userId = null; await sb.auth.signOut(); },

  // ---- lists
  async listLists() { return check(await sb.from('lists').select('*').order('position')); },
  async createList(row) { return check(await sb.from('lists').insert({ position: Date.now(), ...row }).select().single()); },
  async updateList(id, patch) { return check(await sb.from('lists').update(patch).eq('id', id).select().single()); },
  async deleteList(id) { check(await sb.from('lists').delete().eq('id', id)); },

  // ---- items
  async listItems() { return check(await sb.from('items').select('*').order('position')); },
  async getItem(id) { return check(await sb.from('items').select('*').eq('id', id).maybeSingle()); },
  async createItem(row) { return check(await sb.from('items').insert({ position: Date.now(), ...row }).select().single()); },
  async updateItem(id, patch) { return check(await sb.from('items').update({ ...patch, updated_at: now() }).eq('id', id).select().single()); },
  async deleteItem(id) { check(await sb.from('items').delete().eq('id', id)); },

  // ---- books
  async listBooks() { return check(await sb.from('books').select('*').order('created_at')); },
  async getBook(id) { return check(await sb.from('books').select('*').eq('id', id).maybeSingle()); },
  async createBook(row) { return check(await sb.from('books').insert(row).select().single()); },
  async updateBook(id, patch) { return check(await sb.from('books').update(patch).eq('id', id).select().single()); },
  // A big textbook has tens of thousands of rows and thousands of figure files. Deleting them
  // in one request exceeds Supabase's per-request time limit, so everything goes in small steps.
  async deleteBook(id, onProgress = () => {}) {
    await this.clearBookIndex(id, (f) => onProgress(f * 0.8));
    const uid = await uidPrefix();
    const folder = `${uid}/${id}`;
    for (;;) {
      const { data: files, error } = await sb.storage.from('figures').list(folder, { limit: 500 });
      if (error) throw new Error(error.message);
      if (!files?.length) break;
      check(await sb.storage.from('figures').remove(files.map((f) => `${folder}/${f.name}`)));
      onProgress(0.9);
    }
    await sb.storage.from('books').remove([`${uid}/${id}.pdf`]);
    check(await sb.from('books').delete().eq('id', id));
    onProgress(1);
  },
  async clearBookIndex(id, onProgress = () => {}) {
    const book = check(await sb.from('books').select('page_count').eq('id', id).maybeSingle());
    const pages = Math.max(book?.page_count || 0, 1);
    const STEP = 50; // pages per request (~350 passages)
    for (let p = 0; p <= pages + STEP; p += STEP) {
      // ord = page * 1000 + n for chunks and sections; figures use page directly
      check(await sb.from('chunks').delete().eq('book_id', id).gte('ord', p * 1000).lt('ord', (p + STEP) * 1000));
      check(await sb.from('book_sections').delete().eq('book_id', id).gte('ord', p * 1000).lt('ord', (p + STEP) * 1000));
      check(await sb.from('figures').delete().eq('book_id', id).gte('page', p).lt('page', p + STEP));
      onProgress(Math.min(1, (p + STEP) / pages));
    }
    // anything left outside the expected ranges
    check(await sb.from('chunks').delete().eq('book_id', id));
    check(await sb.from('book_sections').delete().eq('book_id', id));
    check(await sb.from('figures').delete().eq('book_id', id));
  },
  async uploadBookFile(bookId, file) {
    const path = `${await uidPrefix()}/${bookId}.pdf`;
    check(await sb.storage.from('books').upload(path, file, { upsert: true, contentType: 'application/pdf' }));
    return path;
  },
  async downloadBookFile(path) { return check(await sb.storage.from('books').download(path)); },

  // ---- index
  async insertSections(rows) { await inBatches(rows, 500, async (b) => check(await sb.from('book_sections').insert(b))); },
  async insertChunks(rows) {
    await inBatches(rows, 100, async (b) =>
      check(await sb.from('chunks').insert(b.map((r) => ({ ...r, embedding: vec(r.embedding) })))));
  },
  async insertFigures(rows) { await inBatches(rows, 200, async (b) => check(await sb.from('figures').insert(b))); },
  async uploadFigure(bookId, name, blob) {
    const path = `${await uidPrefix()}/${bookId}/${name}`;
    check(await sb.storage.from('figures').upload(path, blob, { upsert: true, contentType: blob.type }));
    return path;
  },
  async figureUrl(path) {
    const c = urlCache.get(path);
    if (c && c.exp > Date.now()) return c.url;
    const { signedUrl } = check(await sb.storage.from('figures').createSignedUrl(path, 3600));
    urlCache.set(path, { url: signedUrl, exp: Date.now() + 50 * 60 * 1000 });
    return signedUrl;
  },
  async figuresForBook(bookId) { return check(await sb.from('figures').select('*').eq('book_id', bookId)); },
  async figuresByLabels(bookId, labels) {
    if (!labels.length) return [];
    return check(await sb.from('figures').select('*').eq('book_id', bookId).in('label', labels.slice(0, 200)));
  },
  async figuresForPages(bookId, pages) {
    if (!pages.length) return [];
    return check(await sb.from('figures').select('*').eq('book_id', bookId).in('page', pages.slice(0, 300)));
  },

  async searchChunks(embedding, queryText, k = 60, bookIds = null) {
    return check(await sb.rpc('match_chunks', {
      query_embedding: vec(embedding), query_text: queryText, match_count: k, book_filter: bookIds,
    }));
  },
  async sectionChunks(keys) {
    if (!keys.length) return [];
    const rows = check(await sb.rpc('section_chunks', { keys }));
    return rows.map((r) => ({ ...r, embedding: parseVec(r.embedding) }));
  },

  // ---- lessons & highlights
  async getLesson(itemId, depth) {
    return check(await sb.from('lessons').select('*').eq('item_id', itemId).eq('depth', depth).maybeSingle());
  },
  async saveLesson(itemId, depth, content, library_sig) {
    return check(await sb.from('lessons').upsert({ item_id: itemId, depth, content, library_sig, built_at: now() }, { onConflict: 'item_id,depth' }).select().single());
  },
  async listHighlights(lessonId) { return check(await sb.from('highlights').select('*').eq('lesson_id', lessonId)); },
  async addHighlight(row) { return check(await sb.from('highlights').insert(row).select().single()); },
  async deleteHighlight(id) { check(await sb.from('highlights').delete().eq('id', id)); },
  async clearHighlights(lessonId) { check(await sb.from('highlights').delete().eq('lesson_id', lessonId)); },

  // ---- settings
  async getSettings() {
    return check(await sb.from('settings').select('*').maybeSingle()) || { career_interest: '', emphasis: [], theme: 'auto' };
  },
  async saveSettings(s) {
    const { user_id, ...rest } = s;
    return check(await sb.from('settings').upsert({ ...rest, updated_at: now() }).select().single());
  },

  // ---- knowledge tree: nodes are written by the laptop generator; the app only queues requests.
  async listNodes(itemId) { return check(await sb.from('tree_nodes').select('*').eq('item_id', itemId).order('depth').order('ord')); },
  async requestTree(itemId, nodeId = null) {
    // One open request per target is enough.
    let q = sb.from('tree_requests').select('id').eq('item_id', itemId).in('status', ['pending', 'running']);
    q = nodeId ? q.eq('node_id', nodeId) : q.is('node_id', null);
    if ((await q).data?.length) return;
    if (nodeId) await sb.from('tree_nodes').update({ children: 'pending' }).eq('id', nodeId).eq('children', 'none');
    check(await sb.from('tree_requests').insert({ item_id: itemId, node_id: nodeId }));
  },
  /** Calls onChange whenever nodes or requests for this item change (realtime), plus a slow poll as a fallback. */
  subscribeTree(itemId, onChange) {
    const ch = sb.channel(`tree-${itemId}-${Math.random().toString(36).slice(2)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tree_nodes', filter: `item_id=eq.${itemId}` }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tree_requests', filter: `item_id=eq.${itemId}` }, onChange)
      .subscribe();
    const t = setInterval(onChange, 8000);
    return () => { clearInterval(t); sb.removeChannel(ch); };
  },
  /** Saves the question as a new card under parentId right away; the generator writes the answer into it. */
  async askQuestion(itemId, parent, question) {
    const sibs = check(await sb.from('tree_nodes').select('ord').eq('parent_id', parent.id));
    const node = check(await sb.from('tree_nodes').insert({
      item_id: itemId, parent_id: parent.id, depth: parent.depth + 1, ord: Math.max(-1, ...sibs.map((x) => x.ord)) + 1,
      label: 'Your question', text: question, expandable: true, children: 'pending', topic_type: 'ask',
    }).select().single());
    check(await sb.from('tree_requests').insert({ item_id: itemId, node_id: node.id }));
    return node;
  },
  async pendingRequest(itemId, nodeId = null) {
    let q = sb.from('tree_requests').select('*').eq('item_id', itemId).order('created_at', { ascending: false }).limit(1);
    q = nodeId ? q.eq('node_id', nodeId) : q.is('node_id', null);
    return (await q).data?.[0] || null;
  },
  async listMarks(itemId) {
    const nodes = check(await sb.from('tree_nodes').select('id').eq('item_id', itemId));
    if (!nodes.length) return [];
    return check(await sb.from('node_marks').select('*').in('node_id', nodes.map((n) => n.id)));
  },
  /** item_id -> {total, read, last} over all tree nodes (paged: the API returns at most 1000 rows). */
  async treeProgress() {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const page = check(await sb.from('tree_nodes').select('item_id,visited_at').range(from, from + 999));
      rows.push(...page); if (page.length < 1000) break;
    }
    return summarise(rows);
  },
  // ---- quizzes: stored in the lessons table as depth 'quiz:<time>'; the laptop generator fills them in.
  async createQuiz(itemId) {
    return check(await sb.from('lessons').insert({ item_id: itemId, depth: `quiz:${Date.now()}`, content: { status: 'pending', created_at: now() } }).select().single());
  },
  async latestQuiz(itemId) {
    return check(await sb.from('lessons').select('*').eq('item_id', itemId).like('depth', 'quiz:%').order('built_at', { ascending: false }).limit(1).maybeSingle());
  },
  async getQuiz(id) { return check(await sb.from('lessons').select('*').eq('id', id).maybeSingle()); },
  async saveQuiz(id, content) { check(await sb.from('lessons').update({ content }).eq('id', id)); },
  async markVisited(nodeId, count) {
    await sb.from('tree_nodes').update({ visited_at: now(), visit_count: count }).eq('id', nodeId);
  },
  async setMark(nodeId, style) {
    if (!style) { check(await sb.from('node_marks').delete().eq('node_id', nodeId)); return null; }
    return check(await sb.from('node_marks').upsert({ node_id: nodeId, style }, { onConflict: 'node_id' }).select().single());
  },
  async clearTree(itemId) { check(await sb.from('tree_nodes').delete().eq('item_id', itemId)); },

  // ---- optional generated connecting note via Edge Function (returns null if not deployed/configured)
  // Optional: stops trying for this session once the function turns out not to be deployed or configured.
  async connectNote(payload) {
    if (noteUnavailable) return null;
    try {
      const { data, error } = await sb.functions.invoke('connect-note', { body: payload });
      if (error || data?.reason === 'no_api_key') { noteUnavailable = true; return null; }
      return data?.note || null;
    } catch { noteUnavailable = true; return null; }
  },
};
