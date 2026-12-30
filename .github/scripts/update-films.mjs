// 每星期更新 films.json：近兩年多人認識的電影。資料來自 Wikidata（CC0）和中文維基百科（CC BY-SA 4.0，見 films-LICENSE.txt）
// 舊的會留著，所以片單上的電影一直認得。抓不到或結果太少就停手，不會蓋掉原來的檔案
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const FILE = 'films.json', UA = 'film-list-updater/1.0 (weekly; node fetch)', MONTHS = 24, KEEP = 400;
const sleep = (ms) => new Promise(r => setTimeout(r, ms)), note = (t) => console.log('::notice::' + t);
let last = 0;
async function get(url, params, tries = 6) { // 慢慢問：每次隔幾秒；對方說太多就照他說的時間等
  const u = url + '?' + new URLSearchParams(params);
  for (let i = 0; ; i++) {
    await sleep(Math.max(0, last + 6500 - Date.now())); last = Date.now(); let wait = 15000 * (i + 1);
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(70000) });
      if (r.ok) return await r.json();
      wait = Math.max(wait, Math.min(180, Number(r.headers.get('retry-after')) || 0) * 1000); throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    } catch (e) { if (i >= tries - 1) throw e; console.log('再試', new URL(url).host, e.message.slice(0, 60), wait / 1000 + 's'); await sleep(wait); }
  }
}
const now = new Date(), today = now.toISOString().slice(0, 10), since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHS, 1)).toISOString().slice(0, 10);
const TYPES = 'wd:Q11424 wd:Q24869 wd:Q29168811 wd:Q20650540 wd:Q202866 wd:Q506240'; // 電影、長片、動畫長片、動畫電影、動畫片、電視電影
const find = async (min, limit, country = '') => (await get('https://query.wikidata.org/sparql', { format: 'json', query: `SELECT ?f ?n WHERE { VALUES ?t { ${TYPES} } ?f wdt:P577 ?d . FILTER(?d >= "${since}T00:00:00Z"^^xsd:dateTime && ?d <= "${today}T23:59:59Z"^^xsd:dateTime) ?f wdt:P31 ?t ; wikibase:sitelinks ?n . FILTER(?n >= ${min}) ${country && `?f wdt:P495 wd:${country} .`} ?zh schema:about ?f ; schema:isPartOf <https://zh.wikipedia.org/> . } GROUP BY ?f ?n ORDER BY DESC(?n) LIMIT ${limit}` })).results.bindings.map(b => b.f.value.split('/').pop());
const C = { hk: 'Q8646', tw: 'Q865', jp: 'Q17', kr: 'Q884', my: 'Q833', sg: 'Q334', cn: 'Q148', uk: 'Q145' }, ASIA = new Set([C.hk, C.tw, C.jp, C.kr, C.my, C.sg, C.cn]);
const ids = new Set();
for (const [min, limit, country] of [[14, 130], [4, 25, C.hk], [4, 12, C.tw], [7, 20, C.jp], [7, 15, C.kr], [3, 6, C.my], [3, 6, C.sg], [12, 20, C.uk]]) { const got = await find(min, limit, country); console.log(country || 'all', got.length); got.forEach(x => ids.add(x)); }

const entities = {};
const load = async (list, props) => { list = [...new Set(list)].filter(x => x && !(entities[x] && entities[x].claims) && !(entities[x] && !props.includes('claims'))); for (let i = 0; i < list.length; i += 50) { Object.assign(entities, (await get('https://www.wikidata.org/w/api.php', { action: 'wbgetentities', format: 'json', ids: list.slice(i, i + 50).join('|'), props, languages: 'zh-hk|zh-hant|zh-tw|zh|en', sitefilter: 'zhwiki|enwiki' })).entities); } };
await load([...ids], 'labels|claims|sitelinks');
const vals = (e, p) => { const l = ((e.claims || {})[p] || []).filter(c => c.rank !== 'deprecated' && c.mainsnak.datavalue), best = l.filter(c => c.rank === 'preferred'); return (best.length ? best : l).map(c => c.mainsnak.datavalue.value); }, refs = (e, p) => vals(e, p).map(v => v.id);
const films = [...ids].map(id => entities[id]).filter(e => e && e.claims);
await load(films.flatMap(e => [...refs(e, 'P57').slice(0, 3), ...refs(e, 'P161').slice(0, 3), ...refs(e, 'P136')]), 'labels');
const label = (id, langs) => { const l = (entities[id] || {}).labels || {}; for (const k of langs) if (l[k]) return l[k].value; return ''; }, ZH = ['zh-hk', 'zh-hant', 'zh-tw', 'zh'], han = (t) => /[\u3400-\u9fff]/.test(t);

const plain = (h) => h.replace(/<(style|script|sup)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\[[^\]]{0,12}\]/g, '').replace(/[\u200b-\u200f\u202a-\u202e]/g, '').replace(/\s+/g, ' ').trim();
const cut = (t) => { t = t.trim(); if (t.length <= 62) return /[。！？…]$/.test(t) ? t : t + '。'; const s = t.slice(0, 58), i = Math.max(s.lastIndexOf('，'), s.lastIndexOf('；')); return s.slice(0, i > 24 ? i : 56) + '……'; };
const sentences = (t) => (t.match(/[^。！？]+[。！？]?/g) || []).map(x => x.trim());
const STORY = /(講述|描述|敘述|圍繞|故事(?!片|電影))/, NOT = /(改編自[^，]*$|執導|編劇|票房|上映|首映)/;
const tidy = (t) => { t = t.replace(/^.{0,12}?(講述|描述|敘述)(了|的是)?/, '').replace(/^[，、：\s]+/, ''); return t.length > 7 ? cut(t) : ''; };
async function wiki(pages) { // 香港譯名，和一句故事簡介
  const res = {};
  for (let i = 0; i < pages.length; i += 20) {
    const q = (await get('https://zh.wikipedia.org/w/api.php', { action: 'query', prop: 'extracts', exintro: '1', explaintext: '1', exlimit: '20', titles: pages.slice(i, i + 20).join('|'), variant: 'zh-hk', format: 'json', formatversion: '2' })).query, back = Object.fromEntries((q.normalized || []).map(n => [n.to, n.from]));
    for (const p of q.pages) { const t = plain(p.extract || ''), m = t.slice(0, 90).match(/[《〈]([^》〉]{1,40})[》〉]/); res[back[p.title] || p.title] = { title: m ? m[1].trim() : '', why: tidy(sentences(t).find(x => STORY.test(x) && !NOT.test(x)) || ''), head: t.slice(0, 70) }; }
  }
  return res;
}
const TAG = { h: /comedy|parody|satire/, l: /roman/, w: /family|coming-of-age|feel-good|children|friendship/, c: /tragedy|melodrama|tearjerker|war film|war drama/, t: /action|thriller|horror|crime|disaster|monster|superhero|survival|martial|slasher|adventure|heist/, m: /mystery|science fiction|psychological|detective|spy|time travel|whodunit/, a: /anim/, s: /music/, f: /food|cook/ };
const old = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')).films : [], out = new Map(old.map(f => [f.id, f])); let fresh = 0; const skipped = {};
const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
const have = new Set(old.filter(f => f.why).map(f => f.id)), good = [];
for (const e of films) {
  const dates = ((e.claims || {}).P577 || []).filter(c => c.mainsnak.datavalue).map(c => c.mainsnak.datavalue.value.time.slice(1, 11).replace(/-00/g, '-01')).sort(), date = dates[0];
  if (!date || date < since || date > today) { skip('重映或未上映'); continue; }
  const genres = refs(e, 'P136').map(x => label(x, ['en']).toLowerCase()); if (genres.some(x => /porn|erotic|short film/.test(x))) { skip('類型'); continue; }
  const min = Math.round(Math.max(0, ...vals(e, 'P2047').filter(v => /Q7727$/.test(v.unit)).map(v => +v.amount))); if (min && min < 60) { skip('短片'); continue; }
  const rt = ((e.claims || {}).P444 || []).filter(c => c.mainsnak.datavalue && ((c.qualifiers || {}).P447 || []).some(q => q.datavalue && q.datavalue.value.id === 'Q105584')).map(c => parseInt(c.mainsnak.datavalue.value)).filter(n => n <= 100); if (rt.length && Math.max(...rt) < 50) { skip('口碑'); continue; }
  const from = refs(e, 'P495'), asian = from.length && ASIA.has(from[0]), names = (p, n) => refs(e, p).slice(0, n).map(x => { const z = label(x, ZH), en = label(x, ['en']); return asian && han(z) ? z : en || z; }).filter(Boolean), by = names('P57', 2); if (!by.length) { skip('沒有導演'); continue; }
  good.push({ e, date, genres, min, from, names, by });
}
const pages = await wiki(good.filter(x => !have.has(x.e.id)).map(x => x.e.sitelinks.zhwiki.title));
for (const { e, date, genres, min, from, names, by } of good) {
  const was = out.get(e.id), w = pages[e.sitelinks.zhwiki.title] || { title: '', why: '' }, zh = w.title || (was && was.zh) || label(e.id, ZH) || e.sitelinks.zhwiki.title.replace(/\s*[（(][^（()）]*[)）]$/, '');
  const en = (e.sitelinks.enwiki ? e.sitelinks.enwiki.title : label(e.id, ['en'])).replace(/\s*\([^)]*film[^)]*\)$/, ''), cast = names('P161', 3), tags = Object.keys(TAG).filter(k => genres.some(g => TAG[k].test(g)));
  if (from.includes(C.hk)) tags.push('k'); if (from.some(x => [C.tw, C.jp, C.kr, C.my, C.sg].includes(x))) tags.push('j'); if (from[0] === C.uk) tags.push('u');
  if (!was) fresh++;
  out.set(e.id, { id: e.id, zh, en: en === zh ? '' : en, date: date.slice(0, 7), min, by: by.join('、'), tags: tags.join(''), why: w.why || (was && was.why) || (cast.length ? `主演：${cast.join('、')}。` : ''), wiki: e.sitelinks.zhwiki.title, n: Object.keys(e.sitelinks).length });
}
const list = [...out.values()].map(({ n, ...f }) => f).sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? -1 : 1).slice(0, KEEP), recent = list.filter(f => f.date >= since.slice(0, 7)).length;
if (recent < 25) { console.log(`::error::只抓到 ${recent} 套，沒有更新`); process.exit(1); }
writeFileSync(FILE, `{"updated":"${today}","films":[\n${list.map(f => JSON.stringify(f)).join(',\n')}\n]}\n`);
note(`找到 ${ids.size}，新加 ${fresh}，共 ${list.length}；略過 ${JSON.stringify(skipped)}`);
