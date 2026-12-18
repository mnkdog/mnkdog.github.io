// Journal app: private daily journal, action tracker and blog publishing.
// Entries live as Markdown files in a private GitHub repository (or, in
// "this device only" mode, in the browser). Claude is optional and is used
// only to suggest actions and to tidy an entry into a blog post.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = (n) => String(n).padStart(2, '0');
const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseDay(s); d.setDate(d.getDate() + n); return isoDay(d); };
const niceDay = (s) => parseDay(s).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortDay = (s) => parseDay(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const slugify = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().replace(/ +/g, '-').replace(/-+/g, '-');

// ---------- settings ----------
const SKEY = 'jn.settings';
const defaults = { mode: '', token: '', journalRepo: 'mnkdog/journal', blogRepo: 'mnkdog/mnkdog.github.io', aiKey: '', model: 'claude-opus-5-5' };
let settings = { ...defaults };
try { settings = { ...defaults, ...JSON.parse(localStorage.getItem(SKEY) || '{}') }; } catch {}
const saveSettings = () => { try { localStorage.setItem(SKEY, JSON.stringify(settings)); } catch {} };

// ---------- front matter ----------
function parseDoc(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const k = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (!k) continue;
    let v = k[2].trim();
    try { v = JSON.parse(v); } catch {
      if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      else if (v === 'true' || v === 'false') v = v === 'true';
      else v = v.replace(/^["']|["']$/g, '');
    }
    meta[k[1]] = v;
  }
  return { meta, body: m[2].replace(/^\n/, '') };
}
function writeDoc(meta, body) {
  const lines = Object.entries(meta).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}: ${typeof v === 'boolean' ? v : JSON.stringify(v)}`);
  return `---\n${lines.join('\n')}\n---\n\n${body.trim()}\n`;
}

// ---------- storage: GitHub ----------
const b64enc = (s) => { const b = new TextEncoder().encode(s); let out = ''; for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(out); };
const b64dec = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), (c) => c.charCodeAt(0)));

class GitHubError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const gh = {
  async req(method, path, body) {
    const r = await fetch('https://api.github.com' + path, {
      method,
      headers: { Authorization: 'Bearer ' + settings.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    if (r.status === 204) return null;
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new GitHubError(r.status, data.message || r.statusText);
    return data;
  },
  async get(repo, path) {
    try {
      const d = await this.req('GET', `/repos/${repo}/contents/${encodeURI(path)}`);
      return { text: b64dec(d.content), sha: d.sha };
    } catch (e) { if (e.status === 404) return null; throw e; }
  },
  async put(repo, path, text, sha, message) {
    const d = await this.req('PUT', `/repos/${repo}/contents/${encodeURI(path)}`, { message, content: b64enc(text), ...(sha ? { sha } : {}) });
    return d.content.sha;
  },
  async del(repo, path, sha, message) {
    await this.req('DELETE', `/repos/${repo}/contents/${encodeURI(path)}`, { message, sha });
  },
  async tree(repo) {
    try {
      const info = await this.req('GET', `/repos/${repo}`);
      const t = await this.req('GET', `/repos/${repo}/git/trees/${info.default_branch}?recursive=1`);
      return t.tree.filter((x) => x.type === 'blob');
    } catch (e) { if (e.status === 409 || e.status === 404) return []; throw e; } // 409: empty repository
  },
};

// ---------- store (one interface, two backends) ----------
const CKEY = 'jn.cache';
let cache = { entries: {}, tracker: null, trackerSha: null };
try { cache = { ...cache, ...JSON.parse(localStorage.getItem(CKEY) || '{}') }; } catch {}
const saveCache = () => { try { localStorage.setItem(CKEY, JSON.stringify(cache)); } catch {} };
const LKEY = 'jn.local';
let local = { entries: {}, tracker: null, posts: {} };
try { local = { ...local, ...JSON.parse(localStorage.getItem(LKEY) || '{}') }; } catch {}
const saveLocal = () => { try { localStorage.setItem(LKEY, JSON.stringify(local)); } catch { toast('This device is out of storage space.'); } };

const entryPath = (day) => `entries/${day.slice(0, 4)}/${day}.md`;
const emptyTracker = () => ({ version: 1, projects: [], actions: [] });

const store = {
  get github() { return settings.mode === 'github'; },

  // Returns [{day, sha}] newest first.
  async listEntries() {
    if (!this.github) return Object.keys(local.entries).sort().reverse().map((day) => ({ day }));
    const files = await gh.tree(settings.journalRepo);
    const list = files.map((f) => ({ day: (/(\d{4}-\d{2}-\d{2})\.md$/.exec(f.path) || [])[1], sha: f.sha, path: f.path }))
      .filter((f) => f.day && f.path === entryPath(f.day)).sort((a, b) => b.day.localeCompare(a.day));
    cache.list = list.map(({ day, sha }) => ({ day, sha }));
    saveCache();
    return list;
  },

  // Returns {day, meta, body, sha} (empty entry if none yet).
  async getEntry(day, knownSha) {
    if (!this.github) {
      const text = local.entries[day];
      return text ? { day, ...parseDoc(text) } : { day, meta: {}, body: '' };
    }
    const c = cache.entries[day];
    if (c && knownSha && c.sha === knownSha) return { day, sha: c.sha, ...parseDoc(c.text) };
    const f = await gh.get(settings.journalRepo, entryPath(day));
    if (!f) { delete cache.entries[day]; saveCache(); return { day, meta: {}, body: '' }; }
    cache.entries[day] = f; saveCache();
    return { day, sha: f.sha, ...parseDoc(f.text) };
  },
  cachedEntry(day) {
    if (!this.github) return null;
    const c = cache.entries[day];
    return c ? { day, sha: c.sha, ...parseDoc(c.text) } : null;
  },

  async saveEntry(e) {
    const meta = { date: e.day, title: e.meta.title || undefined, tags: e.meta.tags?.length ? e.meta.tags : undefined, public: !!e.meta.public, post: e.meta.post || undefined };
    const text = writeDoc(meta, e.body);
    if (!this.github) { local.entries[e.day] = text; saveLocal(); return; }
    try {
      e.sha = await gh.put(settings.journalRepo, entryPath(e.day), text, e.sha, `Journal ${e.day}`);
    } catch (err) {
      if (err.status !== 409 && err.status !== 422) throw err;
      // Changed elsewhere (another device): keep this version, as it is the one being typed.
      const cur = await gh.get(settings.journalRepo, entryPath(e.day));
      e.sha = await gh.put(settings.journalRepo, entryPath(e.day), text, cur?.sha, `Journal ${e.day}`);
    }
    cache.entries[e.day] = { text, sha: e.sha }; saveCache();
  },

  async getTracker() {
    if (!this.github) return local.tracker || emptyTracker();
    const f = await gh.get(settings.journalRepo, 'tracker.json');
    const t = f ? JSON.parse(f.text) : emptyTracker();
    cache.tracker = t; cache.trackerSha = f?.sha || null; saveCache();
    return t;
  },
  cachedTracker() { return this.github ? cache.tracker : null; },

  async saveTracker(t) {
    t.projects.sort((a, b) => a.name.localeCompare(b.name));
    const text = JSON.stringify(t, null, 2) + '\n';
    if (!this.github) { local.tracker = t; saveLocal(); return t; }
    try {
      cache.trackerSha = await gh.put(settings.journalRepo, 'tracker.json', text, cache.trackerSha, 'Update tracker');
    } catch (err) {
      if (err.status !== 409 && err.status !== 422) throw err;
      const f = await gh.get(settings.journalRepo, 'tracker.json');
      const merged = mergeTrackers(f ? JSON.parse(f.text) : emptyTracker(), t);
      Object.assign(t, merged);
      cache.trackerSha = await gh.put(settings.journalRepo, 'tracker.json', JSON.stringify(t, null, 2) + '\n', f?.sha, 'Update tracker');
    }
    cache.tracker = t; saveCache();
    return t;
  },

  async getPost(path) {
    if (!this.github) return local.posts[path] ? { text: local.posts[path] } : null;
    return gh.get(settings.blogRepo, path);
  },
  async putPost(path, text, sha) {
    if (!this.github) { local.posts[path] = text; saveLocal(); return; }
    return gh.put(settings.blogRepo, path, text, sha, `Publish ${path.split('/').pop()}`);
  },
  async deletePost(path) {
    if (!this.github) { delete local.posts[path]; saveLocal(); return; }
    const f = await gh.get(settings.blogRepo, path);
    if (f) await gh.del(settings.blogRepo, path, f.sha, `Unpublish ${path.split('/').pop()}`);
  },
};

// Two devices edited the tracker: keep the newer copy of each item.
function mergeTrackers(a, b) {
  const pick = (x, y) => {
    const m = new Map(x.map((i) => [i.id, i]));
    for (const i of y) { const o = m.get(i.id); if (!o || (i.updated || '') >= (o.updated || '')) m.set(i.id, i); }
    return [...m.values()];
  };
  return { version: 1, projects: pick(a.projects, b.projects), actions: pick(a.actions, b.actions) };
}

// ---------- Claude (optional) ----------
let anthropicClient = null;
async function claude() {
  if (!settings.aiKey) throw new Error('Add an Anthropic API key in Settings to use this.');
  if (!anthropicClient || anthropicClient._key !== settings.aiKey) {
    const { Anthropic } = await import('./vendor/anthropic-sdk-1.16.0.js');
    anthropicClient = new Anthropic({ apiKey: settings.aiKey, dangerouslyAllowBrowser: true });
    anthropicClient._key = settings.aiKey;
  }
  return anthropicClient;
}

async function askJSON(system, user, schema, effort) {
  const client = await claude();
  const msg = await client.beta.messages.create({
    model: settings.model || 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { effort, format: { type: 'json_schema', schema } },
  });
  if (msg.stop_reason === 'refusal') throw new Error('Claude declined to help with this entry.');
  if (msg.stop_reason === 'max_tokens') throw new Error('The reply was too long. Try a shorter entry.');
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(text);
}

const EXTRACT_SYSTEM = `You help one person keep a private daily journal. From their journal entry, pick out the concrete actions they intend or need to do (tasks, follow-ups, reminders) and any projects (pieces of work with several steps).
- Only include things the writer would want on their to-do list. Skip reflections, feelings, things already done, and other people's tasks unless the writer has to chase them.
- Write each action as a short instruction in UK English, e.g. "Email Sam about the contract".
- Give a due date only if the entry implies one. Work out relative dates ("Friday", "next week") from the entry date, as YYYY-MM-DD. Otherwise use an empty string.
- Put an action in an existing project when it clearly belongs there, using the project's exact name. Suggest a new project only when several actions belong together; put its name in new_projects and use it as their project. Otherwise use an empty string.
- Leave out anything already in the open actions list.
- If there are no actions, return empty lists.`;

const extractSchema = {
  type: 'object',
  properties: {
    actions: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, due: { type: 'string' }, project: { type: 'string' } }, required: ['text', 'due', 'project'], additionalProperties: false } },
    new_projects: { type: 'array', items: { type: 'string' } },
  },
  required: ['actions', 'new_projects'],
  additionalProperties: false,
};

const TIDY_SYSTEM = `You turn one person's private journal entry into a post for their public blog.
- Keep their voice, meaning and UK spelling. Fix typos, grammar and flow; split into paragraphs; add short headings only for a long piece.
- Do not add facts, opinions, examples or conclusions they did not write.
- Leave out anything that looks private: other people's names or identifying details, health, money, addresses, family matters, or confidential work details. List each thing you left out, briefly, in "removed", so the writer can check.
- Suggest a short title and one to three lowercase tags, preferring the existing tags given.
- Write the body in Markdown, without the title.`;

const tidySchema = {
  type: 'object',
  properties: { title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, body: { type: 'string' }, removed: { type: 'array', items: { type: 'string' } } },
  required: ['title', 'tags', 'body', 'removed'],
  additionalProperties: false,
};

// ---------- UI helpers ----------
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 3500); }
function syncStatus(msg, err) { const s = $('#sync'); s.textContent = msg; s.classList.toggle('err', !!err); }
function errMsg(e) {
  if (e instanceof GitHubError) {
    if (e.status === 401) return 'GitHub key not accepted. Check it in Settings.';
    if (e.status === 403) return 'GitHub refused: the key may lack access to this repository.';
    if (e.status === 404) return 'Repository not found. Check the name and the key\u2019s access in Settings.';
    return 'GitHub error: ' + e.message;
  }
  if (e?.status === 401) return 'Anthropic API key not accepted. Check it in Settings.';
  if (e?.status === 429) return 'Claude is busy or your API credit has run out. Try again shortly.';
  if (e?.name === 'TypeError' && /fetch/i.test(e.message)) return 'No connection. Your text is kept on this device.';
  return e?.message || String(e);
}
const view = () => $('#view');
const md = (s) => { // small, safe Markdown preview
  const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return s.trim().split(/\n{2,}/).map((p) => {
    if (/^#{1,6} /.test(p)) { const n = p.match(/^#+/)[0].length; return `<h${Math.min(n + 1, 6)}>${inline(p.replace(/^#+ /, ''))}</h${Math.min(n + 1, 6)}>`; }
    if (/^> /.test(p)) return `<blockquote>${inline(p.replace(/^> ?/gm, ''))}</blockquote>`;
    if (/^[-*] /.test(p)) return `<ul>${p.split('\n').map((l) => `<li>${inline(l.replace(/^[-*] /, ''))}</li>`).join('')}</ul>`;
    return `<p>${inline(p).replace(/\n/g, '<br>')}</p>`;
  }).join('');
};

// ---------- state ----------
let tracker = null;
let current = null;           // entry being edited
let saveTimer = null, trackerTimer = null;
let dirty = false;

async function loadTracker() {
  const cached = store.cachedTracker();
  if (cached && !tracker) tracker = cached;
  try { tracker = await store.getTracker(); } catch (e) { if (!tracker) tracker = emptyTracker(); syncStatus(errMsg(e), true); }
  return tracker;
}
function touch(i) { i.updated = new Date().toISOString(); }
function queueTrackerSave() {
  clearTimeout(trackerTimer);
  syncStatus('Saving\u2026');
  trackerTimer = setTimeout(async () => {
    try { await store.saveTracker(tracker); syncStatus('Saved'); } catch (e) { syncStatus(errMsg(e), true); }
  }, 800);
}
const openActions = () => tracker.actions.filter((a) => !a.deleted && a.status !== 'done');
const liveProjects = () => tracker.projects.filter((p) => !p.deleted);
const projectName = (id) => tracker.projects.find((p) => p.id === id)?.name || '';
function projectByName(name, create) {
  const n = name.trim(); if (!n) return null;
  let p = tracker.projects.find((x) => !x.deleted && x.name.toLowerCase() === n.toLowerCase());
  if (!p && create) { p = { id: uid(), name: n, status: 'active', created: isoDay() }; touch(p); tracker.projects.push(p); }
  return p;
}

// ---------- views ----------
async function showDay(day) {
  await flushEntry();
  const isToday = day === isoDay();
  current = store.cachedEntry(day) || { day, meta: {}, body: '' };
  renderDay(isToday);
  if (store.github) {
    syncStatus('Loading\u2026');
    try {
      const fresh = await store.getEntry(day);
      if (!dirty && current.day === day) { current = fresh; renderDay(isToday); }
      syncStatus('Saved');
    } catch (e) { syncStatus(errMsg(e), true); }
  } else {
    current = await store.getEntry(day); renderDay(isToday);
  }
}

function renderDay(isToday) {
  const e = current;
  const fromHere = tracker.actions.filter((a) => !a.deleted && a.entry === e.day);
  view().innerHTML = `
    <div class="daynav">
      <button id="prev" aria-label="Previous day">\u2190</button>
      <div style="text-align:center">
        <p class="date">${isToday ? 'Today' : ''}</p>
        <h1 style="margin:0;font-size:1.3rem">${esc(niceDay(e.day))}</h1>
      </div>
      <button id="next" aria-label="Next day">\u2192</button>
    </div>
    <label for="title" class="sr" style="position:absolute;left:-9999px">Title</label>
    <input id="title" class="titlein" placeholder="Title (optional)" value="${esc(e.meta.title || '')}">
    <label for="body" style="position:absolute;left:-9999px">Entry</label>
    <textarea id="body" placeholder="What\u2019s on your mind? Tap the microphone on your keyboard to dictate.">${esc(e.body)}</textarea>
    <div class="bar">
      ${speech ? '<button id="mic" class="mic" aria-pressed="false">\ud83c\udfa4 Dictate</button>' : ''}
      <button id="find" class="primary">Find actions</button>
      <button id="publish">${e.meta.public ? 'Edit blog post' : 'Make a blog post'}</button>
    </div>
    <p class="muted">${e.meta.public ? `<span class="tag pub">Published</span> as <a href="${esc(postUrl(e.meta.post))}" target="_blank" rel="noopener">${esc(e.meta.post?.split('/').pop())}</a>` : 'Private. Only you can see this entry.'}</p>
    <div id="suggestions"></div>
    ${fromHere.length ? `<h2>Actions from this entry</h2><div>${fromHere.map(actionRow).join('')}</div>` : ''}
  `;
  $('#prev').onclick = () => go('#day/' + addDays(e.day, -1));
  $('#next').onclick = () => go('#day/' + addDays(e.day, 1));
  const onEdit = () => { current.meta.title = $('#title').value.trim(); current.body = $('#body').value; queueEntrySave(); };
  $('#title').oninput = onEdit; $('#body').oninput = onEdit;
  autosize($('#body')); $('#body').addEventListener('input', () => autosize($('#body')));
  $('#find').onclick = findActions;
  $('#publish').onclick = () => { flushEntry(); go('#post/' + e.day); };
  if (speech) $('#mic').onclick = toggleMic;
  bindActionRows(view());
}
function autosize(t) { t.style.height = 'auto'; t.style.height = Math.max(t.scrollHeight + 2, window.innerHeight * 0.45) + 'px'; }
function postUrl(path) {
  if (!path) return '#';
  const m = /_posts\/\d{4}-\d{2}-\d{2}-(.+)\.md$/.exec(path);
  return m ? `/blog/posts/${m[1]}.html` : '#';
}

function queueEntrySave() {
  dirty = true; syncStatus('Saving\u2026');
  try { localStorage.setItem('jn.draft', JSON.stringify(current)); } catch {}
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushEntry, 1500);
}
async function flushEntry() {
  clearTimeout(saveTimer);
  if (!dirty || !current) return;
  const e = current; dirty = false;
  try { await store.saveEntry(e); localStorage.removeItem('jn.draft'); if (current === e) syncStatus('Saved'); }
  catch (err) { dirty = true; syncStatus(errMsg(err), true); }
}

// Dictation through the browser's speech recognition, where available.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const speech = !!SR;
let rec = null;
function toggleMic() {
  const btn = $('#mic');
  if (rec) { rec.stop(); return; }
  rec = new SR(); rec.lang = 'en-GB'; rec.continuous = true; rec.interimResults = false;
  const ta = $('#body');
  rec.onresult = (ev) => {
    let said = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) if (ev.results[i].isFinal) said += ev.results[i][0].transcript;
    said = said.trim(); if (!said) return;
    said = said.charAt(0).toUpperCase() + said.slice(1);
    const before = ta.value.slice(0, ta.selectionStart), after = ta.value.slice(ta.selectionEnd);
    const sep = before && !/\s$/.test(before) ? ' ' : '';
    ta.value = before + sep + said + after;
    ta.selectionStart = ta.selectionEnd = (before + sep + said).length;
    ta.dispatchEvent(new Event('input'));
  };
  rec.onend = () => { rec = null; if (btn.isConnected) { btn.classList.remove('on'); btn.setAttribute('aria-pressed', 'false'); btn.textContent = '\ud83c\udfa4 Dictate'; } };
  rec.onerror = (ev) => { if (ev.error === 'not-allowed') toast('Microphone not allowed. Use the keyboard\u2019s microphone instead.'); };
  rec.start();
  btn.classList.add('on'); btn.setAttribute('aria-pressed', 'true'); btn.textContent = '\u23f9 Stop';
}

async function findActions() {
  const box = $('#suggestions');
  const text = current.body.trim();
  if (!text) { toast('Write something first.'); return; }
  if (!settings.aiKey) { box.innerHTML = `<div class="note">To have Claude suggest actions, add an Anthropic API key in <a href="#settings">Settings</a>. You can still add actions yourself in the <a href="#tracker">Tracker</a>.</div>`; return; }
  const btn = $('#find'); btn.disabled = true; btn.textContent = 'Reading\u2026';
  try {
    const user = `Entry date: ${current.day} (${niceDay(current.day)})
Existing projects: ${liveProjects().filter((p) => p.status !== 'done').map((p) => p.name).join('; ') || 'none'}
Open actions: ${openActions().map((a) => a.text).join('; ') || 'none'}

Journal entry:
${current.meta.title ? current.meta.title + '\n\n' : ''}${text}`;
    const out = await askJSON(EXTRACT_SYSTEM, user, extractSchema, 'low');
    renderSuggestions(out);
  } catch (e) { box.innerHTML = `<div class="note warn">${esc(errMsg(e))}</div>`; }
  finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = 'Find actions'; } }
}

function renderSuggestions(out) {
  const box = $('#suggestions');
  if (!out.actions.length) { box.innerHTML = '<div class="note">No actions found in this entry.</div>'; return; }
  const projOptions = [...new Set([...liveProjects().map((p) => p.name), ...out.new_projects])];
  box.innerHTML = `<div class="card"><h2 style="margin-top:4px">Suggested actions</h2>
    <p class="muted">Untick any you don\u2019t want, edit the rest, then add them.</p>
    <datalist id="projlist">${projOptions.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
    ${out.actions.map((a, i) => `
      <div class="suggest">
        <input type="checkbox" id="s${i}" checked aria-label="Keep this action">
        <div class="fields">
          <input class="full" id="st${i}" value="${esc(a.text)}" aria-label="Action">
          <input id="sp${i}" list="projlist" value="${esc(a.project)}" placeholder="Project" aria-label="Project">
          <input id="sd${i}" type="date" value="${esc(/^\d{4}-\d{2}-\d{2}$/.test(a.due) ? a.due : '')}" aria-label="Due date">
        </div>
      </div>`).join('')}
    <div class="row" style="margin-top:10px"><button id="addsel" class="primary">Add to tracker</button><button id="dismiss" class="link">Dismiss</button></div></div>`;
  $('#dismiss').onclick = () => (box.innerHTML = '');
  $('#addsel').onclick = () => {
    let n = 0;
    out.actions.forEach((_, i) => {
      if (!$('#s' + i).checked) return;
      const text = $('#st' + i).value.trim(); if (!text) return;
      const p = projectByName($('#sp' + i).value, true);
      const a = { id: uid(), text, project: p?.id || '', status: 'todo', due: $('#sd' + i).value || '', entry: current.day, created: isoDay() };
      touch(a); tracker.actions.push(a); n++;
    });
    queueTrackerSave();
    toast(n ? `Added ${n} action${n > 1 ? 's' : ''}.` : 'Nothing added.');
    renderDay(current.day === isoDay());
  };
}

// ----- entries list -----
async function showEntries() {
  await flushEntry();
  view().innerHTML = `<h1>Entries</h1>
    <input id="q" type="search" placeholder="Search entries" aria-label="Search entries">
    <p class="muted" id="count"></p><ul class="list" id="elist"></ul>`;
  let list = [];
  const draw = () => {
    const q = $('#q').value.trim().toLowerCase();
    const rows = list.map((x) => ({ ...x, e: store.cachedEntry(x.day) || (!store.github && x.e) })).filter((x) => {
      if (!q) return true;
      const e = x.e; return e && (e.body + ' ' + (e.meta.title || '') + ' ' + (e.meta.tags || []).join(' ')).toLowerCase().includes(q);
    });
    $('#count').textContent = list.length ? `${rows.length} of ${list.length} entries` : 'No entries yet.';
    $('#elist').innerHTML = rows.map((x) => `<li><a class="item" href="#day/${x.day}">
      <span class="when">${esc(niceDay(x.day))}</span> ${x.e?.meta.public ? '<span class="tag pub">Published</span>' : ''}
      <div><strong>${esc(x.e?.meta.title || '')}</strong></div>
      <div class="snip">${esc((x.e?.body || '').slice(0, 220))}</div></a></li>`).join('');
  };
  $('#q').oninput = draw;
  try {
    if (store.github && cache.list) { list = cache.list; draw(); }
    syncStatus('Loading\u2026');
    list = await store.listEntries();
    if (!store.github) for (const x of list) x.e = await store.getEntry(x.day);
    draw();
    if (store.github) { // fetch any entries not cached yet, a few at a time
      const need = list.filter((x) => cache.entries[x.day]?.sha !== x.sha);
      for (let i = 0; i < need.length; i += 6) { await Promise.all(need.slice(i, i + 6).map((x) => store.getEntry(x.day))); draw(); }
    }
    syncStatus('Up to date');
  } catch (e) { syncStatus(errMsg(e), true); }
}

// ----- tracker -----
function actionRow(a) {
  const today = isoDay();
  const over = a.due && a.status !== 'done' && a.due < today;
  const icon = a.status === 'done' ? '\u2713' : a.status === 'doing' ? '\u25d0' : '';
  return `<div class="act ${a.status}" data-id="${esc(a.id)}">
    <button class="st" data-act="cycle" aria-label="Status: ${a.status === 'todo' ? 'to do' : a.status}. Change">${icon}</button>
    <div><div class="txt" data-act="edit">${esc(a.text)}</div>
      <div class="meta">${a.due ? `<span class="${over ? 'over' : ''}">${over ? 'Overdue ' : 'Due '}${esc(shortDay(a.due))}</span> \u00b7 ` : ''}${a.project ? esc(projectName(a.project)) + ' \u00b7 ' : ''}${a.entry ? `<a href="#day/${esc(a.entry)}">from ${esc(shortDay(a.entry))}</a>` : ''}</div></div>
    <button class="link" data-act="edit" aria-label="Edit">Edit</button></div>`;
}
function bindActionRows(root) {
  $$('.act [data-act]', root).forEach((el) => {
    el.onclick = (ev) => {
      if (ev.target.tagName === 'A') return;
      const a = tracker.actions.find((x) => x.id === el.closest('.act').dataset.id); if (!a) return;
      if (el.dataset.act === 'cycle') {
        a.status = a.status === 'todo' ? 'doing' : a.status === 'doing' ? 'done' : 'todo';
        a.done_at = a.status === 'done' ? isoDay() : undefined;
        touch(a); queueTrackerSave(); route();
      } else editAction(a);
    };
  });
}
function editAction(a) {
  const isNew = !a;
  a = a || { id: uid(), text: '', project: '', status: 'todo', due: '', entry: '', created: isoDay() };
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog">
    <h2 style="margin-top:0">${isNew ? 'New action' : 'Edit action'}</h2>
    <label for="ea-t">Action</label><input id="ea-t" value="${esc(a.text)}" required>
    <label for="ea-p">Project</label><input id="ea-p" list="ea-pl" value="${esc(projectName(a.project))}" placeholder="None">
    <datalist id="ea-pl">${liveProjects().map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist>
    <label for="ea-d">Due date</label><input id="ea-d" type="date" value="${esc(a.due)}">
    <label for="ea-s">Status</label><select id="ea-s">${['todo', 'doing', 'done'].map((s) => `<option value="${s}" ${a.status === s ? 'selected' : ''}>${s === 'todo' ? 'To do' : s === 'doing' ? 'Doing' : 'Done'}</option>`).join('')}</select>
    <div class="row between" style="margin-top:18px">
      ${isNew ? '<span></span>' : '<button value="delete" class="danger" formnovalidate>Delete</button>'}
      <div class="row"><button value="cancel" formnovalidate>Cancel</button><button value="save" class="primary">Save</button></div>
    </div></form>`;
  document.body.append(d);
  d.addEventListener('close', () => {
    if (d.returnValue === 'save' && $('#ea-t', d).value.trim()) {
      a.text = $('#ea-t', d).value.trim();
      a.project = projectByName($('#ea-p', d).value, true)?.id || '';
      a.due = $('#ea-d', d).value; a.status = $('#ea-s', d).value;
      a.done_at = a.status === 'done' ? (a.done_at || isoDay()) : undefined;
      touch(a); if (isNew) tracker.actions.push(a); queueTrackerSave(); route();
    } else if (d.returnValue === 'delete') { a.deleted = true; touch(a); queueTrackerSave(); route(); }
    d.remove();
  });
  d.showModal();
}

let showDone = false;
async function showTracker(refresh = true) {
  await flushEntry();
  const today = isoDay(), week = addDays(today, 7);
  const open = openActions();
  const due = open.filter((a) => a.due && a.due <= week).sort((a, b) => a.due.localeCompare(b.due));
  const byProject = (pid) => tracker.actions.filter((a) => !a.deleted && a.project === pid && (showDone || a.status !== 'done'))
    .sort((a, b) => (a.status === 'done') - (b.status === 'done') || (a.due || '9').localeCompare(b.due || '9'));
  const loose = byProject('');
  const projects = liveProjects().sort((a, b) => (a.status === 'done') - (b.status === 'done') || a.name.localeCompare(b.name));
  view().innerHTML = `<div class="row between"><h1>Tracker</h1><button id="addact" class="primary">+ Action</button></div>
    <h2>Due this week</h2>
    ${due.length ? due.map(actionRow).join('') : '<p class="muted">Nothing due in the next seven days.</p>'}
    <div class="row between"><h2>Projects</h2><div class="row"><button id="togdone" class="link">${showDone ? 'Hide done' : 'Show done'}</button><button id="addproj" class="link">+ Project</button></div></div>
    ${projects.map((p) => { const acts = byProject(p.id); const n = tracker.actions.filter((a) => !a.deleted && a.project === p.id && a.status !== 'done').length;
      return (p.status === 'done' && !showDone) ? '' : `<details class="proj card" ${n ? 'open' : ''} data-pid="${esc(p.id)}"><summary><span>${esc(p.name)}${p.status === 'done' ? ' <span class="tag">done</span>' : ''}</span><span class="n">${n} open</span></summary>
      ${acts.map(actionRow).join('') || '<p class="muted">No open actions.</p>'}
      <div class="row"><button class="link" data-padd>+ Action</button><button class="link" data-prename>Rename</button><button class="link" data-pdone>${p.status === 'done' ? 'Reopen' : 'Mark project done'}</button></div></details>`; }).join('') || '<p class="muted">No projects yet. Use \u201cFind actions\u201d on an entry, or add one here.</p>'}
    ${loose.length ? `<h2>Other actions</h2>${loose.map(actionRow).join('')}` : ''}`;
  bindActionRows(view());
  $('#addact').onclick = () => editAction(null);
  $('#togdone').onclick = () => { showDone = !showDone; showTracker(false); };
  $('#addproj').onclick = () => promptText('New project', '', (name) => { projectByName(name, true); queueTrackerSave(); showTracker(false); });
  $$('details.proj').forEach((el) => {
    const p = tracker.projects.find((x) => x.id === el.dataset.pid);
    $('[data-padd]', el).onclick = () => { editAction(null); setTimeout(() => { const i = $('#ea-p'); if (i) i.value = p.name; }); };
    $('[data-prename]', el).onclick = () => promptText('Rename project', p.name, (name) => { p.name = name; touch(p); queueTrackerSave(); showTracker(false); });
    $('[data-pdone]', el).onclick = () => { p.status = p.status === 'done' ? 'active' : 'done'; touch(p); queueTrackerSave(); showTracker(false); };
  });
  if (refresh && store.github) { const before = JSON.stringify(tracker); await loadTracker(); if (JSON.stringify(tracker) !== before && location.hash === '#tracker') showTracker(false); syncStatus('Up to date'); }
}
function promptText(title, value, done) {
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog"><h2 style="margin-top:0">${esc(title)}</h2><input id="pt" value="${esc(value)}" required aria-label="${esc(title)}">
    <div class="row" style="justify-content:flex-end;margin-top:16px"><button value="cancel" formnovalidate>Cancel</button><button value="ok" class="primary">Save</button></div></form>`;
  document.body.append(d);
  d.addEventListener('close', () => { const v = $('#pt', d).value.trim(); if (d.returnValue === 'ok' && v) done(v); d.remove(); });
  d.showModal();
}

// ----- publish -----
async function showPost(day) {
  await flushEntry();
  let e = current?.day === day ? current : null;
  if (!e) { try { e = await store.getEntry(day); } catch (err) { view().innerHTML = `<div class="note warn">${esc(errMsg(err))}</div>`; return; } }
  current = e;
  const existing = e.meta.post ? await store.getPost(e.meta.post).catch(() => null) : null;
  const ex = existing ? parseDoc(existing.text) : null;
  const draft = { title: ex?.meta.title || e.meta.title || '', tags: (ex?.meta.tags || e.meta.tags || []).join(', '), body: ex?.body || e.body, removed: [] };
  view().innerHTML = `<p class="muted"><a href="#day/${day}">\u2190 Back to entry</a></p>
    <h1>${ex ? 'Edit blog post' : 'Make a blog post'}</h1>
    <p class="muted">From your entry of ${esc(niceDay(day))}. Nothing is public until you tap Publish.</p>
    ${settings.aiKey ? `<div class="bar"><button id="tidy">\u2728 Tidy with Claude</button></div>` : '<p class="note">Add an Anthropic API key in <a href="#settings">Settings</a> to have Claude tidy the text and suggest a title.</p>'}
    <div id="removed"></div>
    <label for="pt-title">Title</label><input id="pt-title" value="${esc(draft.title)}">
    <label for="pt-tags">Tags</label><input id="pt-tags" value="${esc(draft.tags)}" placeholder="e.g. thinking, testing">
    <label for="pt-body">Post (Markdown)</label><textarea id="pt-body" rows="14">${esc(draft.body)}</textarea>
    <div class="bar"><button id="prev-btn">Preview</button><button id="pub" class="primary">${ex ? 'Update post' : 'Publish'}</button>${ex ? '<button id="unpub" class="danger">Unpublish</button>' : ''}</div>
    <div id="pv"></div>`;
  const tidy = $('#tidy');
  if (tidy) tidy.onclick = async () => {
    tidy.disabled = true; tidy.textContent = 'Tidying\u2026';
    try {
      const out = await askJSON(TIDY_SYSTEM, `Existing blog tags: thinking, testing, tech, music\n\nJournal entry (${niceDay(day)}):\n${e.meta.title ? e.meta.title + '\n\n' : ''}${e.body}`, tidySchema, 'medium');
      $('#pt-title').value = out.title; $('#pt-tags').value = out.tags.join(', '); $('#pt-body').value = out.body;
      $('#removed').innerHTML = out.removed.length ? `<div class="note warn"><strong>Claude left these out as possibly private:</strong><ul>${out.removed.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>Check the post before publishing.</div>` : '';
    } catch (err) { $('#removed').innerHTML = `<div class="note warn">${esc(errMsg(err))}</div>`; }
    finally { tidy.disabled = false; tidy.textContent = '\u2728 Tidy with Claude'; }
  };
  $('#prev-btn').onclick = () => { $('#pv').innerHTML = `<div class="preview"><h1>${esc($('#pt-title').value)}</h1>${md($('#pt-body').value)}</div>`; };
  $('#pub').onclick = () => confirmBox(ex ? 'Update the public post?' : 'Publish this post on your public blog?', ex ? 'Update' : 'Publish', async () => {
    const title = $('#pt-title').value.trim();
    if (!title) { toast('Add a title first.'); return; }
    const tags = $('#pt-tags').value.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    const path = e.meta.post || `_posts/${day}-${slugify(title) || day}.md`;
    const now = new Date();
    const text = writeDoc({ title, date: ex?.meta.date || `${day} ${pad(now.getHours())}:${pad(now.getMinutes())}:00 ${tzOffset(now)}`, tags }, $('#pt-body').value);
    syncStatus('Publishing\u2026');
    try {
      await store.putPost(path, text, existing?.sha);
      e.meta.public = true; e.meta.post = path; e.meta.tags = tags; dirty = true; await flushEntry();
      syncStatus('Published');
      toast(store.github ? 'Published. Your blog updates in a minute or two.' : 'Saved as published (this device only mode).');
      go('#day/' + day);
    } catch (err) { syncStatus(errMsg(err), true); }
  });
  if (ex) $('#unpub').onclick = () => confirmBox('Remove this post from your public blog? Your journal entry stays.', 'Unpublish', async () => {
    try {
      await store.deletePost(e.meta.post);
      e.meta.public = false; e.meta.post = ''; dirty = true; await flushEntry();
      toast('Post removed from the blog.'); go('#day/' + day);
    } catch (err) { syncStatus(errMsg(err), true); }
  });
}
function tzOffset(d) { const m = -d.getTimezoneOffset(); const s = m >= 0 ? '+' : '-'; return s + pad(Math.floor(Math.abs(m) / 60)) + pad(Math.abs(m) % 60); }
function confirmBox(question, okLabel, fn) {
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog"><p style="margin-top:0">${esc(question)}</p>
    <div class="row" style="justify-content:flex-end;margin-top:16px"><button value="cancel">Cancel</button><button value="ok" class="primary">${esc(okLabel)}</button></div></form>`;
  document.body.append(d);
  d.addEventListener('close', () => { if (d.returnValue === 'ok') fn(); d.remove(); });
  d.showModal();
}

// ----- settings -----
function showSettings(first) {
  view().innerHTML = `<h1>${first ? 'Welcome' : 'Settings'}</h1>
    ${first ? '<p>Your journal is saved as Markdown files in a private GitHub repository that only you can see. To try it first, choose \u201cThis device only\u201d.</p>' : ''}
    <label for="s-mode">Where to keep your journal</label>
    <select id="s-mode">
      <option value="github" ${settings.mode === 'github' ? 'selected' : ''}>My private GitHub repository</option>
      <option value="local" ${settings.mode === 'local' ? 'selected' : ''}>This device only (for trying it out)</option>
    </select>
    <div id="ghfields">
      <label for="s-token">GitHub key (fine-grained personal access token)</label>
      <input id="s-token" type="password" autocomplete="off" value="${esc(settings.token)}" placeholder="github_pat_\u2026">
      <p class="muted">Give it read and write access to <em>Contents</em> on your journal and blog repositories only. It is kept on this device.</p>
      <label for="s-jrepo">Journal repository (private)</label><input id="s-jrepo" value="${esc(settings.journalRepo)}">
      <label for="s-brepo">Blog repository</label><input id="s-brepo" value="${esc(settings.blogRepo)}">
    </div>
    <h2>Claude (optional)</h2>
    <p class="muted">Used to suggest actions and tidy posts. Your entries go to Anthropic only when you tap those buttons.</p>
    <label for="s-ai">Anthropic API key</label>
    <input id="s-ai" type="password" autocomplete="off" value="${esc(settings.aiKey)}" placeholder="sk-ant-\u2026">
    <label for="s-model">Model</label><input id="s-model" value="${esc(settings.model)}">
    <div class="bar"><button id="s-save" class="primary">Save</button><button id="s-test">Test connection</button></div>
    <div id="s-out"></div>
    ${!first && settings.mode === 'local' && Object.keys(local.entries).length ? `<h2>Move to GitHub</h2><p class="muted">Copy the ${Object.keys(local.entries).length} entries and tracker kept on this device to your GitHub repository.</p><button id="s-move">Copy to GitHub</button>` : ''}
    <p class="muted" style="margin-top:28px">Tip: add this page to your home screen (Share \u2192 Add to Home Screen) so it opens like an app. The home-screen app keeps its own settings, so enter them there.</p>`;
  const sync = () => ($('#ghfields').hidden = $('#s-mode').value !== 'github');
  $('#s-mode').onchange = sync; sync();
  const read = () => ({ mode: $('#s-mode').value, token: $('#s-token').value.trim(), journalRepo: $('#s-jrepo').value.trim().replace(/^https:\/\/github\.com\//, ''), blogRepo: $('#s-brepo').value.trim().replace(/^https:\/\/github\.com\//, ''), aiKey: $('#s-ai').value.trim(), model: $('#s-model').value.trim() || 'claude-opus-5-5' });
  $('#s-save').onclick = async () => {
    const changedStore = settings.mode !== $('#s-mode').value || settings.journalRepo !== read().journalRepo;
    settings = { ...settings, ...read() }; saveSettings();
    if (changedStore) { cache = { entries: {}, tracker: null, trackerSha: null }; saveCache(); tracker = null; }
    toast('Saved.'); await loadTracker(); go('#today');
  };
  $('#s-test').onclick = async () => {
    const out = $('#s-out'); const s = read(); const old = settings; settings = { ...settings, ...s };
    const lines = [];
    if (s.mode === 'github') {
      for (const [label, repo] of [['Journal', s.journalRepo], ['Blog', s.blogRepo]]) {
        try { const r = await gh.req('GET', `/repos/${repo}`); lines.push(`\u2713 ${label}: ${repo}${r.private ? ' (private)' : ' (public)'}${r.permissions?.push === false ? ' \u2014 read only!' : ''}`); if (label === 'Journal' && !r.private) lines.push('\u26a0 Your journal repository is public. Make it private on GitHub.'); }
        catch (e) { lines.push(`\u2717 ${label}: ${errMsg(e)}`); }
      }
    }
    if (s.aiKey) {
      try { const c = await claude(); await c.models.retrieve(s.model); lines.push(`\u2713 Claude: ${s.model}`); } catch (e) { lines.push(`\u2717 Claude: ${errMsg(e)}`); }
    }
    settings = old;
    out.innerHTML = `<div class="note">${lines.map(esc).join('<br>') || 'Nothing to test.'}</div>`;
  };
  const mv = $('#s-move');
  if (mv) mv.onclick = () => confirmBox('Copy everything on this device to GitHub? Entries already there for the same day are replaced.', 'Copy', async () => {
    const s = read(); if (!s.token) { toast('Enter your GitHub key first.'); return; }
    settings = { ...settings, ...s, mode: 'github' }; saveSettings();
    let n = 0;
    try {
      for (const [day, text] of Object.entries(local.entries)) {
        const f = await gh.get(settings.journalRepo, entryPath(day));
        await gh.put(settings.journalRepo, entryPath(day), text, f?.sha, `Journal ${day}`); n++; syncStatus(`Copied ${n}\u2026`);
      }
      if (local.tracker) { const f = await gh.get(settings.journalRepo, 'tracker.json'); cache.trackerSha = f?.sha; await store.saveTracker(f ? mergeTrackers(JSON.parse(f.text), local.tracker) : local.tracker); }
      toast(`Copied ${n} entries to GitHub.`); tracker = null; await loadTracker(); go('#entries');
    } catch (e) { syncStatus(errMsg(e), true); }
  });
}

// ---------- routing ----------
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
async function route() {
  const h = location.hash || '#today';
  const tab = h.startsWith('#tracker') ? 'tracker' : h.startsWith('#entries') ? 'entries' : h.startsWith('#settings') ? 'settings' : 'today';
  $$('.tabs a').forEach((a) => (a.dataset.tab === tab ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  if (!settings.mode) { showSettings(true); return; }
  if (!tracker) await loadTracker();
  const m = /^#(day|post)\/(\d{4}-\d{2}-\d{2})$/.exec(h);
  if (m && m[1] === 'day') return showDay(m[2]);
  if (m && m[1] === 'post') return showPost(m[2]);
  if (h === '#entries') return showEntries();
  if (h === '#tracker') return showTracker();
  if (h === '#settings') return showSettings(false);
  return showDay(isoDay());
}
addEventListener('hashchange', route);
addEventListener('pagehide', () => { flushEntry(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushEntry(); });

// Restore an entry that was typed but not saved (e.g. the app was closed offline).
try {
  const d = JSON.parse(localStorage.getItem('jn.draft') || 'null');
  if (d && d.day) { current = d; dirty = true; }
} catch {}
route().then(() => { if (dirty) flushEntry(); });
