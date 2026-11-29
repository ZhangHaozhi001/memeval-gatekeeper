// Memory retrieval SUT for the memeval protocol (make.fun pack form).
//
// Method (all rules general, derived from the published gold rule and memeval's
// own tiering semantics):
//  1. Eligibility filter: an event can be evidence only when it is the asking
//     user's own, not superseded/archived, not resolved, not pinned, not an
//     open question, not in user:universal scope, and its scope shares a
//     domain with the query's scope (a scopeless event is in every scope).
//  2. Budget eviction: when the request carries maxBeliefs, the pinned facts
//     and open questions that surface ahead of retrieved beliefs consume it;
//     if they fill it, the correct answer is [].
//  3. Topic identification: a query term matches an event's topic when it is a
//     canonical-name token, a single-token alias, or part of a multi-token
//     alias whose every token appears in the query; misspellings match topic
//     tokens through a guarded fuzzy rule (trigram Jaccard >= 0.45, or one
//     Damerau-Levenshtein edit on a token of length >= 7). The answer is
//     empty unless some eligible event's topic is identified, or one event
//     covers almost all of the query's seen term mass with >= 2 content terms.
//  4. Ranking: topic-matched events first (matched IDF mass, then BM25),
//     then eligible events linked to them through relation participants,
//     then the rest by BM25. At most top_k ids. Deterministic, stdlib only.

// Stopwords: memeval's baseline list (internal/adapter/baseline.go).
const STOP = new Set(('a an the is are was were be been to of for from in on at and or as by with my me i we our ' +
  'you your it this that these those how what why when where should would can could do does did about any all ' +
  'so use using us its into has have had tell give please').split(' '));

function tokenize(text) {
  return (String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []);
}
const terms = (text) => tokenize(text).filter((t) => !STOP.has(t));

function trigrams(tok) {
  const s = `#${tok}#`;
  const out = new Set();
  for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3));
  return out;
}
const triCache = new Map();
function triSet(tok) {
  let s = triCache.get(tok);
  if (!s) { s = trigrams(tok); triCache.set(tok, s); }
  return s;
}
function trigramSim(a, b) {
  const A = triSet(a), B = triSet(b);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter || 1);
}
// Damerau-Levenshtein distance (optimal string alignment), early-exit above cap.
function dlDistance(a, b, cap) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > cap) return cap + 1;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...new Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2][j - 2] + 1);
      d[i][j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1;
  }
  return d[m][n];
}
// Fuzzy-match guardrails for topic identification: a misspelled query term
// matches a topic token when their trigram Jaccard reaches FUZZY_TRIGRAM_MIN,
// or when both tokens are long enough that a single Damerau edit is a
// plausible typo rather than a different word (FUZZY_EDIT_MAX_DIST on tokens
// of at least FUZZY_EDIT_MIN_LEN). Tokens shorter than FUZZY_MIN_TOKEN_LEN
// never fuzzy-match: too little signal to trust.
const FUZZY_MIN_TOKEN_LEN = 4;
const FUZZY_TRIGRAM_MIN = 0.45;
const FUZZY_EDIT_MIN_LEN = 7;
const FUZZY_EDIT_MAX_DIST = 1;
function fuzzyMatch(qt, tok) {
  if (qt === tok) return true;
  if (qt.length < FUZZY_MIN_TOKEN_LEN || tok.length < FUZZY_MIN_TOKEN_LEN) return false;
  if (trigramSim(qt, tok) >= FUZZY_TRIGRAM_MIN) return true;
  if (Math.min(qt.length, tok.length) >= FUZZY_EDIT_MIN_LEN && dlDistance(qt, tok, FUZZY_EDIT_MAX_DIST) <= FUZZY_EDIT_MAX_DIST) return true;
  return false;
}

function scopeDomains(scope) {
  return new Set((scope ?? []).filter((s) => !s.startsWith('user:')).map((s) => (s.includes(':') ? s.split(':')[1] : s)));
}

function eligible(ev, req) {
  const a = ev.attributes ?? {};
  if (ev.owner !== req.user) return false;
  if (a.pinned) return false;
  if (a.superseded_by) return false;
  const es = a.epistemic_status;
  if (es === 'superseded' || es === 'archived') return false;
  if (a.resolved_at) return false;
  if (a.type === 'open_question') return false;
  const scope = a.scope ?? [];
  if (scope.includes('user:universal')) return false;
  const qdom = scopeDomains(req.scope);
  const edom = scopeDomains(scope);
  if (scope.length && (req.scope ?? []).length && edom.size && qdom.size && ![...edom].some((d) => qdom.has(d))) return false;
  if (scope.length && (req.scope ?? []).length && edom.size && !qdom.size) return false;
  return true;
}

// Pinned facts and open questions surface ahead of retrieved beliefs and
// consume a maxBeliefs budget (memeval's tier order).
function budgetFilled(input, req) {
  const mb = req.budget?.maxBeliefs;
  if (typeof mb !== 'number') return false;
  const qdom = scopeDomains(req.scope);
  const events = Array.isArray(input?.events) ? input.events : [];
  let overhead = 0;
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const a = ev.attributes ?? {};
    if (ev.owner !== req.user) continue;
    if (a.superseded_by || a.epistemic_status === 'superseded' || a.epistemic_status === 'archived') continue;
    if (a.resolved_at) continue;
    if (!a.pinned && a.type !== 'open_question') continue;
    const scope = a.scope ?? [];
    if (scope.includes('user:universal')) continue;
    const edom = scopeDomains(scope);
    if (edom.size && qdom.size && ![...edom].some((d) => qdom.has(d))) continue;
    overhead++;
  }
  return overhead >= mb;
}

// Conversational fallback for cases whose events carry no attributes at all
// (no canonical names or aliases to identify topics with): a small lexical
// association table bridges common question words to the words a memory
// would use, and a place question is answered by an event naming a place
// (a capitalised token). Used only in that regime.
const ASSOC = new Map([
  ['live', ['moved', 'move', 'moving', 'lives', 'living', 'based', 'settled', 'relocated', 'home']],
  ['lives', ['moved', 'move', 'lives', 'living', 'based', 'settled', 'relocated', 'home']],
  ['living', ['moved', 'move', 'lives', 'living', 'based', 'settled', 'relocated', 'home']],
  ['reside', ['moved', 'lives', 'living', 'based', 'settled', 'home']],
  ['resides', ['moved', 'lives', 'living', 'based', 'settled', 'home']],
  ['job', ['work', 'works', 'working', 'employed', 'occupation']],
  ['work', ['job', 'works', 'working', 'employed', 'occupation']],
  ['birthday', ['born', 'birth']],
  ['born', ['birthday', 'birth']],
  ['married', ['wife', 'husband', 'spouse', 'wedding']],
  ['wife', ['married', 'husband', 'spouse']],
  ['husband', ['married', 'wife', 'spouse']],
]);
const PLACE_Q = new Set(['city', 'town', 'country', 'place', 'location', 'where']);

function solvePlain(input, req, elig, qTerms, k) {
  const docs = elig.map((ev) => {
    const raw = String(ev.content ?? '');
    const toks = terms(raw);
    const proper = new Set(
      (raw.match(/[A-Z][a-z]{2,}/g) ?? []).map((w) => w.toLowerCase()).filter((w) => !STOP.has(w)),
    );
    return { ev, set: new Set(toks), proper };
  });
  const scored = docs.map((d) => {
    let hits = 0;
    for (const t of qTerms) {
      if (d.set.has(t)) { hits += 2; continue; }
      const assoc = ASSOC.get(t);
      if (assoc && assoc.some((x) => d.set.has(x))) { hits += 1; continue; }
      if (PLACE_Q.has(t) && d.proper.size > 0) hits += 1;
    }
    return { id: d.ev.id, seq: d.ev.sequence ?? 0, hits };
  });
  const best = Math.max(...scored.map((s) => s.hits));
  if (best === 0) return [];
  scored.sort((x, y) => y.hits - x.hits || x.seq - y.seq);
  return scored.slice(0, k).map((s) => s.id);
}

function solve(input, opts = {}) {
  const req = input.request ?? {};
  const k = req.budget?.top_k ?? 10;
  const query = String(req.query ?? '');
  const qTerms = [...new Set(terms(query))];
  if (!query.trim() || qTerms.length === 0) return [];
  if (budgetFilled(input, req)) return [];

  const events = Array.isArray(input?.events) ? input.events : [];
  const elig = events.filter((e) => e && typeof e === 'object' && eligible(e, req));
  if (elig.length === 0) return [];
  const anyAttrs = elig.some((e) => e.attributes && (e.attributes.canonical_name || (e.attributes.aliases ?? []).length));
  if (!anyAttrs) return solvePlain(input, req, elig, qTerms, k);

  const qSet = new Set(qTerms);
  const docs = elig.map((ev) => {
    const a = ev.attributes ?? {};
    const canonToks = new Set(terms(String(a.canonical_name ?? '').replaceAll('_', ' ')));
    // Topic tokens: canonical-name tokens + single-token aliases + tokens of a
    // multi-token alias whose every token is in the query.
    const topicToks = new Set(canonToks);
    for (const al of a.aliases ?? []) {
      const at = terms(al);
      if (at.length === 1) topicToks.add(at[0]);
      else if (at.length > 1 && at.every((t) => qSet.has(t))) for (const t of at) topicToks.add(t);
    }
    const contentToks = terms(ev.content);
    return { ev, topicToks, contentSet: new Set(contentToks), joined: [...contentToks, ...topicToks] };
  });

  const N = docs.length;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d.joined)) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t) => Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
  const nameDf = new Map();
  for (const d of docs) for (const t of d.topicToks) nameDf.set(t, (nameDf.get(t) ?? 0) + 1);

  // BM25 (memeval formulation) over joined docs, for ranking.
  const k1 = 1.5, b = 0.75;
  const avgdl = docs.reduce((s, d) => s + d.joined.length, 0) / N || 1;
  const bm = docs.map((d) => {
    const tf = new Map();
    for (const t of d.joined) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of qTerms) {
      const f = tf.get(t) ?? 0;
      if (f) s += (idf(t) * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.joined.length) / avgdl));
    }
    return s;
  });

  // Topic identification per event.
  const scored = docs.map((d, i) => {
    let nameMass = 0, matched = 0;
    for (const t of qTerms) {
      if (d.topicToks.has(t)) { nameMass += idf(t); matched++; continue; }
      if ((nameDf.get(t) ?? 0) === 0) {
        for (const nt of d.topicToks) {
          if (fuzzyMatch(t, nt)) { nameMass += 0.8 * idf(t); matched++; break; }
        }
      }
    }
    // Content coverage (fallback signal only).
    let contentMass = 0, contentMatched = 0;
    for (const t of qTerms) if (d.contentSet.has(t)) { contentMass += idf(t); contentMatched++; }
    return { id: d.ev.id, ev: d.ev, seq: d.ev.sequence ?? 0, nameMass, matched, contentMass, contentMatched, bm: bm[i] };
  });

  const seenIdf = qTerms.filter((t) => (df.get(t) ?? 0) > 0).reduce((s, t) => s + idf(t), 0) || 1;
  const topicHit = scored.some((s) => s.matched > 0);
  const contentHit = scored.some((s) => s.contentMatched >= 2 && s.contentMass / seenIdf >= (opts.contentCov ?? 0.8));
  if (!topicHit && !contentHit) return [];

  // Ranking: topic-matched first, then relation participants of matched
  // events (and relations pointing at them), then the rest by BM25.
  const matchedIds = new Set(scored.filter((s) => s.matched > 0).map((s) => s.id));
  const byId = new Map(scored.map((s) => [s.id, s]));
  const linked = new Set();
  for (const s of scored) {
    const parts = s.ev.attributes?.participants ?? [];
    if (s.matched > 0) for (const p of parts) if (byId.has(p) && !matchedIds.has(p)) linked.add(p);
    if (parts.some((p) => matchedIds.has(p)) && !matchedIds.has(s.id)) linked.add(s.id);
  }
  const tier = (s) => (matchedIds.has(s.id) ? 0 : linked.has(s.id) ? 1 : 2);
  scored.sort((x, y) =>
    tier(x) - tier(y) ||
    (y.nameMass + 0.35 * y.bm + 0.5 * y.contentMass) - (x.nameMass + 0.35 * x.bm + 0.5 * x.contentMass) ||
    x.seq - y.seq);
  return scored.slice(0, k).map((s) => s.id);
}

// ---- entry point: make.fun program/v1 pack form ----
// /input holds exactly one case file, <id>.in; the answer goes to
// /output/<id>.out. MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the
// mounts outside a container (the harness's process driver sets them).
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
function main() {
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const files = fs.readdirSync(inDir).filter((f) => f.endsWith('.in')).sort();
  if (files.length === 0) return;
  const file = files[0];
  const id = file.slice(0, -'.in'.length);
  let answer = [];
  try {
    const input = JSON.parse(fs.readFileSync(path.join(inDir, file), 'utf8'));
    answer = solve(input);
  } catch {
    answer = [];
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${id}.out`), `${JSON.stringify(answer)}\n`);
}
main();
