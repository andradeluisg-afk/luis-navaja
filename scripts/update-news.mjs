#!/usr/bin/env node
/**
 * Curador automático de noticias & trivia para Luis Navaja.
 * Corre en GitHub Actions usando GEMINI_API_KEY y REQUESTY_API_KEY desde GitHub Secrets.
 * Nunca expone claves en el navegador ni en el repositorio.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NEWS_PATH = path.resolve(__dirname, '../data/news.json');

const ALLOWED_CATS = new Set(['IA', 'Tech', 'Ciberseguridad', 'Ciencia', 'Cine & TV']);

const FEEDS = [
  { rss: 'https://techcrunch.com/category/artificial-intelligence/feed/', cat: 'IA', source: 'TechCrunch AI' },
  { rss: 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml', cat: 'IA', source: 'The Verge AI' },
  { rss: 'https://www.espinof.com/feedburner.xml', cat: 'Cine & TV', source: 'Espinof' },
  { rss: 'https://www.xatakaciencia.com/feedburner.xml', cat: 'Ciencia', source: 'Xataka Ciencia' },
  { rss: 'https://www.muycomputerpro.com/feed/', cat: 'Ciberseguridad', source: 'MuyComputerPRO' }
];

function normUrl(u) {
  return String(u || '').trim().toLowerCase().split('?')[0].split('#')[0].replace(/\/+$/, '');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripHtmlToParagraphs(html) {
  if (!html) return [];
  const cleaned = decodeXmlEntities(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|br|blockquote)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\r/g, '');
  return cleaned
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 28 && !/^(leer m[aá]s|en xataka|en genbeta|v[ií]a |imagen:|fuente:|compartir)/i.test(p));
}

function getTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

function parseRssOrAtom(xml) {
  const items = [];
  const rssMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of rssMatches) {
    const title = getTag(block, 'title').replace(/<[^>]+>/g, '').trim();
    const link = getTag(block, 'link').replace(/<[^>]+>/g, '').trim();
    const pubDate = getTag(block, 'pubDate') || getTag(block, 'dc:date') || getTag(block, 'published');
    const content = getTag(block, 'content:encoded') || getTag(block, 'description');
    if (title) items.push({ title, link, pubDate, content });
  }
  if (items.length) return items;

  const atomMatches = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const block of atomMatches) {
    const title = getTag(block, 'title').replace(/<[^>]+>/g, '').trim();
    const linkAttr = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i);
    const link = linkAttr ? decodeXmlEntities(linkAttr[1]).trim() : getTag(block, 'link');
    const pubDate = getTag(block, 'published') || getTag(block, 'updated');
    const content = getTag(block, 'content') || getTag(block, 'summary');
    if (title) items.push({ title, link, pubDate, content });
  }
  return items;
}

async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, json, text };
  } finally {
    clearTimeout(t);
  }
}

async function fetchCandidates(existingUrls, existingKeys) {
  const candidates = [];

  // 1) Hacker News Top Stories
  try {
    const rIds = await fetchJson('https://hacker-news.firebaseio.com/v0/topstories.json');
    if (rIds.ok && Array.isArray(rIds.json)) {
      const ids = rIds.json.slice(0, 14);
      const stories = await Promise.allSettled(
        ids.map((id) => fetchJson(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, {}, 10000))
      );
      for (const sr of stories) {
        if (sr.status !== 'fulfilled' || !sr.value.ok || !sr.value.json?.title) continue;
        const st = sr.value.json;
        const hnUrl = st.url || `https://news.ycombinator.com/item?id=${st.id}`;
        const key = st.title.slice(0, 48).toLowerCase();
        if (existingUrls.has(normUrl(hnUrl)) || existingKeys.has(key)) continue;
        candidates.push({
          headline: st.title.trim(),
          snippet: st.title.trim(),
          fullText: st.title.trim(),
          source: 'Hacker News',
          url: hnUrl,
          date: new Date((st.time || Date.now() / 1000) * 1000).toISOString(),
          cat: 'IA'
        });
      }
    }
  } catch (e) {
    console.warn('Hacker News fetch skipped:', e.message);
  }

  // 2) RSS / Atom feeds directly from Node (no rss2json or CORS needed)
  const rssResults = await Promise.allSettled(
    FEEDS.map(async (fd) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      try {
        const r = await fetch(fd.rss, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'LuisNavajaNewsBot/1.0 (+https://github.com/andradeluisg-afk/luis-navaja)' }
        });
        if (!r.ok) return { fd, items: [] };
        const xml = await r.text();
        return { fd, items: parseRssOrAtom(xml).slice(0, 5) };
      } finally {
        clearTimeout(t);
      }
    })
  );

  for (const res of rssResults) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const { fd, items } = res.value;
    for (const it of items) {
      const headline = (it.title || '').trim();
      const itemUrl = (it.link || '').trim();
      const key = headline.slice(0, 48).toLowerCase();
      if (!headline || (itemUrl && existingUrls.has(normUrl(itemUrl))) || existingKeys.has(key)) continue;
      const paras = stripHtmlToParagraphs(it.content);
      const parsedDate = it.pubDate && !Number.isNaN(Date.parse(it.pubDate))
        ? new Date(it.pubDate).toISOString()
        : new Date().toISOString();
      candidates.push({
        headline,
        snippet: paras.slice(0, 2).join(' ').slice(0, 280) || headline,
        fullText: paras.slice(0, 8).join('\n\n') || headline,
        source: fd.source,
        url: itemUrl,
        date: parsedDate,
        cat: fd.cat
      });
    }
  }

  // Mix across sources so one feed doesn't monopolize the 14 candidate slots
  const bySource = new Map();
  for (const c of candidates) {
    if (!bySource.has(c.source)) bySource.set(c.source, []);
    bySource.get(c.source).push(c);
  }
  const mixed = [];
  let idx = 0;
  while (mixed.length < 16) {
    let pushed = false;
    for (const arr of bySource.values()) {
      if (arr[idx]) {
        mixed.push(arr[idx]);
        pushed = true;
        if (mixed.length >= 16) break;
      }
    }
    if (!pushed) break;
    idx++;
  }
  return mixed;
}

function buildPrompt(candidates) {
  return `Eres el curador de datos curiosos e interesantes de cultura general, tecnología, IA y Cine & TV para Luis (Quito, Ecuador).
A partir de los siguientes titulares y fragmentos, selecciona los que realmente valgan la pena recordar.
REGLAS CLAVE:
1. Prioriza ángulos CURIOSOS, sorprendentes, récords, cifras, comparaciones o contexto llamativo — redactados como un DATO INTERESANTE atemporal o reciente (1–2 frases autosuficientes en español, tono claro y entretenido, SIN estilo frío de titular de prensa).
2. De UNA misma noticia puedes extraer 1, 2 o hasta 3 datos clave distintos SI realmente lo merece; si una noticia es aburrida, relleno, oferta/chollo, publicidad o suceso local sin interés general, descártala.
3. Incluye Cine & TV / series / streaming cuando sea relevante o curioso, etiquetándolo EXACTAMENTE como "Cine & TV" (nunca como "IA"). Categorías válidas: "IA", "Tech", "Ciberseguridad", "Ciencia", "Cine & TV".
4. Por cada dato, crea una pregunta de trivia concreta con 4 opciones y explicación breve.
5. Devuelve EXCLUSIVAMENTE un JSON array válido (máximo 10 datos en total, sin markdown ni texto adicional):
[{"idx":0,"cat":"IA","headline":"Titular limpio en español","text":"Dato curioso o interesante completo en español","q":"Pregunta concreta","opts":["Correcta","Distractor 1","Distractor 2","Distractor 3"],"ans":0,"exp":"Explicación breve"}]

Candidatos:
` + candidates.slice(0, 14).map((x, i) => `[${i}] (${x.source}) ${x.headline} — ${x.snippet.slice(0, 260)}`).join('\n');
}

function extractJsonArray(rawText) {
  if (!rawText) return null;
  const cleaned = String(rawText)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1) return null;
  const slice = end > start ? cleaned.slice(start, end + 1) : cleaned.slice(start);
  try {
    const parsed = JSON.parse(slice);
    return Array.isArray(parsed) && parsed.length ? parsed : null;
  } catch {
    // Fallback: recover complete JSON objects if response was truncated near the end
    const objs = [];
    const re = /\{[^{}]*"text"\s*:\s*"[\s\S]*?"[^{}]*\}/g;
    let m;
    while ((m = re.exec(slice)) !== null) {
      try { objs.push(JSON.parse(m[0])); } catch {}
    }
    return objs.length ? objs : null;
  }
}

async function tryGemini(key, prompt) {
  if (!key) return null;
  let discovered = [];
  try {
    const listRes = await fetchJson('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': key }
    }, 15000);
    if (listRes.ok && Array.isArray(listRes.json?.models)) {
      discovered = listRes.json.models
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''))
        .filter((m) => /(flash-lite|flash|gemma)/i.test(m) && !/(pro|ultra|imagen|veo|embedding|aqa|tts|audio|live|robotics|computer-use|image|preview-tts)/i.test(m));
    } else {
      console.warn(`Gemini model list HTTP ${listRes.status}: ${(listRes.json?.error?.message || '').slice(0, 120)}`);
    }
  } catch (e) {
    console.warn('Gemini model list error:', e.message);
  }

  // Prioritize user-preferred gemini-3.5-flash-lite first, then other newest flash-lite / flash models
  const rank = (m) => {
    if (m === 'gemini-3.5-flash-lite') return 200;
    if (/^gemini-3\.5-flash-lite/i.test(m)) return 180;
    if (m === 'gemini-3.5-flash') return 150;
    let s = 0;
    if (/flash-lite/i.test(m)) s += 30;
    else if (/flash/i.test(m)) s += 25;
    else if (/gemma/i.test(m)) s += 15;
    if (/3\.5/.test(m)) s += 30;
    else if (/3\.1|3\.0|3-/.test(m)) s += 20;
    else if (/2\.5/.test(m)) s += 10;
    if (/latest/i.test(m)) s += 8;
    if (/thinking|exp/i.test(m)) s -= 10;
    return s;
  };
  discovered.sort((a, b) => rank(b) - rank(a));
  console.log(`Gemini live models discovered (${discovered.length}):`, discovered.slice(0, 10).join(', '));

  const preferred = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'];
  const ordered = [...new Set([...preferred, ...discovered])].slice(0, 6);

  for (const model of ordered) {
    try {
      const res = await fetchJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.25 }
          })
        },
        45000
      );
      if (!res.ok) {
        const errMsg = res.json?.error?.message || res.text?.slice(0, 120) || '';
        console.warn(`Gemini (${model}) HTTP ${res.status}: ${errMsg.replace(/\s+/g, ' ').slice(0, 140)}`);
        continue;
      }
      const txt = res.json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const parsed = extractJsonArray(txt);
      if (parsed) {
        return { provider: 'Gemini', model, items: parsed };
      }
      console.warn(`Gemini (${model}) returned non-JSON (len=${txt.length})`);
    } catch (e) {
      console.warn(`Gemini (${model}) error:`, e.message);
    }
  }
  return null;
}

async function tryRequesty(key, prompt) {
  if (!key) return null;
  let models = [];
  try {
    const res = await fetchJson('https://router.requesty.ai/v1/models', {
      headers: { Authorization: `Bearer ${key}` }
    }, 15000);
    if (res.ok && Array.isArray(res.json?.data)) {
      const raw = res.json.data;
      const isFree = (m) => {
        const id = String(m.id || '');
        if (/(:free|\bfree\b)/i.test(id)) return true;
        const ip = m.input_price ?? m.pricing?.prompt ?? m.pricing?.input;
        const op = m.output_price ?? m.pricing?.completion ?? m.pricing?.output;
        return ip !== undefined && op !== undefined && Number(ip) === 0 && Number(op) === 0;
      };
      const allIds = raw.map((m) => m.id).filter(Boolean);
      const gemma4Free = raw.filter((m) => isFree(m) && /gemma-4/i.test(String(m.id || ''))).map((m) => m.id);
      const gemma4Any = allIds.filter((id) => /gemma-4/i.test(id));
      const otherFree = raw.filter((m) => isFree(m) && !/gemma-4/i.test(String(m.id || ''))).map((m) => m.id);
      const rankGemma4 = (id) => {
        if (id === 'google/gemma-4-31b-it') return 200;
        if (/^google\/gemma-4/i.test(id)) return 160;
        if (/26B|27B|12B/i.test(id)) return 130;
        return 100;
      };
      gemma4Free.sort((a, b) => rankGemma4(b) - rankGemma4(a));
      gemma4Any.sort((a, b) => rankGemma4(b) - rankGemma4(a));
      console.log(`Requesty Gemma 4 models found (${gemma4Any.length}):`, gemma4Any.slice(0, 8).join(', '));
      models = [...new Set([...gemma4Free, ...gemma4Any, ...otherFree])].slice(0, 6);
    }
  } catch (e) {
    console.warn('Requesty models list error:', e.message);
  }
  if (!models.length) {
    models = ['google/gemma-4-31b-it', 'deepinfra/google/gemma-4-26B-A4B-it', 'deepinfra/google/gemma-4-31B-it'];
  }

  for (const model of models) {
    try {
      const res = await fetchJson('https://router.requesty.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'Responde únicamente con un JSON array válido, sin texto adicional ni razonamiento.' },
            { role: 'user', content: prompt }
          ],
          temperature: 0.2,
          max_tokens: 3500
        })
      }, 75000);
      if (!res.ok) {
        const errMsg = res.json?.error?.message || res.text?.slice(0, 120) || '';
        console.warn(`Requesty (${model}) HTTP ${res.status}: ${errMsg.replace(/\s+/g, ' ').slice(0, 120)}`);
        continue;
      }
      const msg = res.json?.choices?.[0]?.message || {};
      const txt = msg.content || '';
      const parsed = extractJsonArray(txt);
      if (parsed) {
        return { provider: 'Requesty', model, items: parsed };
      }
      console.warn(`Requesty (${model}) returned non-JSON (len=${txt.length}): ${txt.replace(/\s+/g, ' ').slice(0, 120)}`);
    } catch (e) {
      console.warn(`Requesty (${model}) error:`, e.message);
      // Small pause if aborted so concurrency slot clears on Requesty before next attempt
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  return null;
}

async function main() {
  const gemKey = (process.env.GEMINI_API_KEY || '').trim();
  const reqKey = (process.env.REQUESTY_API_KEY || '').trim();

  if (!gemKey && !reqKey) {
    console.error('No GEMINI_API_KEY or REQUESTY_API_KEY configured in GitHub Secrets.');
    process.exit(1);
  }

  let current = { updatedAt: null, provider: null, model: null, items: [], seenUrls: [] };
  try {
    const raw = await fs.readFile(NEWS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    current = {
      updatedAt: parsed.updatedAt || null,
      provider: parsed.provider || null,
      model: parsed.model || null,
      items: Array.isArray(parsed.items) ? parsed.items : [],
      seenUrls: Array.isArray(parsed.seenUrls) ? parsed.seenUrls : []
    };
  } catch {}

  const existingUrls = new Set([...current.items.map((f) => normUrl(f.url)), ...current.seenUrls.map(normUrl)].filter(Boolean));
  const existingKeys = new Set(current.items.map((f) => (f.headline || f.text || '').slice(0, 48).toLowerCase()));

  const candidates = await fetchCandidates(existingUrls, existingKeys);
  console.log(`Fetched ${candidates.length} unseen candidate stories.`);
  if (!candidates.length) {
    console.log('No new candidates to curate.');
    return;
  }

  const prompt = buildPrompt(candidates);
  let result = await tryGemini(gemKey, prompt);
  if (!result) {
    console.log('Failing over to Requesty...');
    result = await tryRequesty(reqKey, prompt);
  }

  if (!result || !result.items.length) {
    console.error('Both Gemini and Requesty failed to return curated items.');
    process.exit(1);
  }

  const nowIso = new Date().toISOString();
  const newlyCurated = [];
  for (const ci of result.items) {
    const orig = candidates[ci.idx];
    if (!orig || !ci.text) continue;
    const cat = ALLOWED_CATS.has(ci.cat) ? ci.cat : (ALLOWED_CATS.has(orig.cat) ? orig.cat : 'Tech');
    const opts = Array.isArray(ci.opts) ? ci.opts.map((o) => String(o).trim()).filter(Boolean).slice(0, 4) : [];
    const ans = typeof ci.ans === 'number' && ci.ans >= 0 && ci.ans < opts.length ? ci.ans : 0;
    newlyCurated.push({
      id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      cat,
      date: orig.date || nowIso,
      headline: String(ci.headline || orig.headline).trim(),
      text: String(ci.text).trim(),
      fullText: orig.fullText || String(ci.text).trim(),
      source: `${orig.source} · ${result.provider}`,
      url: orig.url || '',
      q: String(ci.q || '').trim(),
      opts,
      ans,
      exp: String(ci.exp || ci.text).trim()
    });
  }

  const nextSeen = [...current.seenUrls];
  for (const c of candidates.slice(0, 14)) {
    const nu = normUrl(c.url);
    if (nu && !nextSeen.includes(nu)) nextSeen.push(nu);
  }

  const updated = {
    updatedAt: nowIso,
    provider: result.provider,
    model: result.model,
    items: [...newlyCurated, ...current.items].slice(0, 120),
    seenUrls: nextSeen.slice(-500)
  };

  await fs.mkdir(path.dirname(NEWS_PATH), { recursive: true });
  await fs.writeFile(NEWS_PATH, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  console.log(`Curated +${newlyCurated.length} facts using ${result.provider} (${result.model}). Total stored: ${updated.items.length}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
