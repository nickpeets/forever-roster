#!/usr/bin/env node
// Forever Roster: turns new Etsy orders into print-ready decks, hands-off.
// Runs on a schedule in GitHub Actions (.github/workflows/etsy-orders.yml):
//   1. asks fr-etsy for paid Etsy orders not printed yet
//   2. reads the buyer's photos (one per pet, or front + back per pet) and text (one line per pet)
//      An order whose photos and pet lines don't match up is held, never printed on a guess.
//   3. fills any blank stats (with Claude if ANTHROPIC_API_KEY is set, otherwise from built-in fun lists)
//   4. opens the live site headless and builds the deck PDF with the site's own renderer (window.FR.deckPdf)
//   5. uploads deck.pdf + order.json like a site order, then records it as paid, so ShipStation sends it to SuperiorPOD
//   6. sends tracking for shipped Etsy orders back to Etsy
// Env: ETSY_SYNC_KEY (required), ANTHROPIC_API_KEY (optional), SITE (default https://foreverrostercards.com),
//      DRY_RUN=1 to build decks into ./out without uploading or recording anything.
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const BASE = 'https://jwlzgadfsnuqqswrrrzd.supabase.co/functions/v1';
const ETSY = `${BASE}/fr-etsy`, UPLOAD = `${BASE}/fr-upload`;
const SITE = process.env.SITE || 'https://foreverrostercards.com';
const KEY = process.env.ETSY_SYNC_KEY || '';
const DRY = process.env.DRY_RUN === '1';
const MAX_PETS = 10; // Etsy takes at most 10 photos per order line
const auth = { authorization: `Bearer ${KEY}` };

const pick = (a) => a[Math.floor(Math.random() * a.length)];
const num = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
const comma = (n) => n.toLocaleString('en-US');

const FILL = {
  position: ['Couch Captain', 'Head of Security', 'Snack Inspector', 'Mailman Heckler', 'Nap Coordinator', 'Zoomies Specialist', 'Lap Warmer', 'Treat Scout', 'Squirrel Patrol', 'Sunbeam Analyst'],
  superpower: ['Can hear a cheese wrapper from three rooms away', 'Finds the treat drawer with eyes closed', 'Turns any lap into a bed in under a minute', 'Knows when you are leaving before you do', 'Wins every staring contest', 'Can fit into any box, no matter the size', 'Hears the fridge open from upstairs', 'Clears a room with one yawn'],
  toy: ['Squeaky hedgehog', 'Tennis ball', 'Rope tug', 'Crinkle mouse', 'Stuffed duck', 'Bottle cap', 'Old sock', 'Feather wand'],
  snack: ['String cheese', 'Peanut butter', 'Carrot sticks', 'Chicken jerky', 'Salmon bites', 'Apple slices', 'Whatever you are eating', 'Blueberries'],
  tagline: ['Eat. Nap. Repeat.', 'Undefeated at naps.', 'Big plans today.', 'Professional best friend.', 'Here for the snacks.', 'Born to zoom.', 'Certified lap inspector.', 'Always on the roster.'],
};

const REMEMBER = { tagline: ['Always on the roster.', 'Loved every single day.', 'Forever part of the team.', 'Best friend, always.'] };

// The "Card style" choice on the listing. Anything else (or "Mix") deals a different style to each pet.
const STYLES = [[/1909|portrait/i, 'old'], [/woodgrain/i, 'wood'], [/90s|wild/i, 'wild'], [/comic/i, 'comic'], [/headliner/i, 'gig'], [/arcade/i, 'arcade'], [/rookie|starburst/i, 'rookie'], [/ribbon/i, 'ribbon'], [/70s|retro/i, 'retro'], [/prime/i, 'prime']];
const MIX = ['comic', 'old', 'wood', 'arcade', 'gig', 'wild', 'ribbon', 'retro', 'rookie', 'prime'], MIX_REMEMBER = ['old', 'ribbon', 'gig'];

// The separate boxes on the listings, by title. Rewording a box's title there means updating this list.
const BOXES = [['nickname', /nickname/i], ['breed', /breed/i], ['years', /years/i], ['faves', /superpower|favorite/i], ['name', /\bnames?\b/i]];
const plain = (s) => String(s ?? '').replace(/&quot;|&#0?34;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&');

// Pulls buyer answers out of the Etsy transaction: photo links and either the separate boxes (names, breeds, ...)
// or the older single box that holds one line per pet.
function answers(order) {
  const photos = [], texts = [], boxes = {};
  for (const v of order.variations || []) {
    const val = plain(v.value), title = plain(v.name);
    const urls = val.match(/https?:\/\/[^\s,]+/g);
    if (urls) { photos.push(...urls); continue; }
    const oneBox = /name/i.test(title) && /breed/i.test(title);
    const key = oneBox ? null : BOXES.find(([, re]) => re.test(title))?.[0];
    if (key) boxes[key] = val; else if (v.property_id === 54 || /pet|name|breed/i.test(title)) texts.push(val);
  }
  const pack = (order.variations || []).find((v) => /pack/i.test(String(v.name)) && !/https?:/.test(String(v.value)));
  const label = String(pack?.value ?? order.title ?? ''), product = /36|double/i.test(label) ? 'trade36' : 'trade18';
  // The Friends Set is five identical 18-card packs sold as one item.
  const packs = /\b(5|five)[ -]?packs?\b|set of (5|five)|friends set/i.test(label) ? 5 : 1;
  const chosen = String((order.variations || []).find((v) => /style/i.test(String(v.name)))?.value ?? '');
  const memorial = /memorial|remembrance|in memory/i.test(String(order.title ?? ''));
  return { photos, text: texts.join('\n'), texts, boxes, product, packs, style: STYLES.find(([re]) => re.test(chosen))?.[1] ?? null, memorial };
}

// Rule-based reading of "Biscuit, beagle, The Biscuit, steals cheese  RIP 2009-2023", one pet per line.
function parseLines(text) {
  return String(text || '').split(/\r?\n|;/).map((l) => l.trim()).filter(Boolean).map((line) => {
    const memorial = /\b(rip|r\.i\.p|rest in peace|passed|in memory|memorial|hall of fame)\b/i.test(line);
    const ym = line.match(/(\d{4})\s*(?:-|–|—|to)\s*(\d{4})/);
    const clean = line.replace(/\b(rip|r\.i\.p\.?|rest in peace|passed away|passed|in memory|memorial|hall of fame)\b/ig, '').replace(/(\d{4})\s*(?:-|–|—|to)\s*(\d{4})/, '').replace(/^\s*\d+[.)]\s*/, '');
    const parts = clean.split(/\s*[,|/]\s*|\s+[-–—]\s+|:\s+/).map((p) => p.trim()).filter(Boolean);
    return { name: parts[0] || '', breed: parts[1] || '', nickname: parts[2] || '', superpower: parts.slice(3).join(', '), memorial, years: ym ? `${ym[1]} – ${ym[2]}` : '' };
  });
}

// Reads the separate boxes into the same shape as parseLines. Every box is one line per pet, in photo order.
// A box that can't be matched to the pets is held, so nobody gets another pet's details.
function parseBoxes(boxes, photoCount) {
  const split = (t, re) => String(t ?? '').split(re).map((l) => l.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean);
  const fits = (a) => a.length === photoCount || a.length * 2 === photoCount;
  let names = split(boxes.name, /\r?\n|;/);
  if (!fits(names)) names = [split(boxes.name, /\r?\n|;|,/), split(boxes.name, /\r?\n|;|,|\s+&\s+|\s+and\s+/i)].find(fits) ?? names;
  const pets = names.map((n) => parseLines(n)[0] ?? { name: '' });
  const BLANK = /^(-+|–|—|n\/?a|none|skip|unknown|not sure|\?+)$/i, esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const key of ['breed', 'nickname', 'years', 'faves']) {
    let rows = split(boxes[key], /\r?\n|;/);
    if (!rows.length) continue;
    const byName = pets.map((p) => p.name && rows.find((r) => new RegExp(`^${esc(p.name)}\\s*[:=–—-]\\s*\\S`, 'i').test(r)));
    if (byName.filter(Boolean).length === rows.length) rows = byName.map((r, i) => (r ? r.slice(pets[i].name.length).replace(/^\s*[:=–—-]\s*/, '') : ''));
    else if (pets.length === 1) rows = [rows.join(', ')];
    else if (rows.length !== pets.length && key !== 'faves' && rows.length === 1 && split(rows[0], /,/).length === pets.length) rows = split(rows[0], /,/);
    if (rows.length !== pets.length) throw new Error(`HELD: ${pets.length} pet(s) but ${rows.length} line(s) for ${key}; message the buyer`);
    rows.forEach((r, i) => {
      if (!r || BLANK.test(r)) return;
      if (key === 'faves') {
        const part = r.split(',').map((x) => x.trim()).filter(Boolean);
        if (part.length >= 3) { pets[i].snack = part.pop(); pets[i].toy = part.pop(); }
        const power = part.join(', '); if (!BLANK.test(power)) pets[i].superpower = power;
        for (const k of ['toy', 'snack']) if (BLANK.test(pets[i][k] ?? '')) pets[i][k] = '';
      } else pets[i][key] = key === 'years' ? r.replace(/\s*(?:-|–|—|\bto\b)\s*/, ' – ') : r;
    });
  }
  return pets;
}

// Optional: Claude reads messy text and writes the blank stats in the same playful voice as the site.
async function claudeFill(text, count) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const prompt = `A buyer ordered custom pet trading cards for ${count} pet(s). Their notes, one pet per line in photo order:\n"""\n${text || '(no notes)'}\n"""\n` +
    `Return ONLY a JSON array of exactly ${count} objects with keys: name, breed, nickname, superpower, position, toy, snack, tagline, memorial (boolean), years.\n` +
    `Keep what the buyer wrote. Fill anything missing with short, warm, funny trading-card text. Limits: name 18 chars, breed 22, nickname 24, superpower 70, position 20, toy 22, snack 22, tagline 30. ` +
    `memorial is true only if the buyer says the pet passed (RIP etc.); years like "2009 – 2023" if given, else "". If a name is missing use "Pet 1", "Pet 2" etc. No made-up facts about health or death.`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: 2000, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!r.ok) { console.log('Claude fill skipped:', r.status); return null; }
    const out = (await r.json()).content?.map((c) => c.text || '').join('') || '';
    const arr = JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1));
    return Array.isArray(arr) ? arr : null;
  } catch (e) { console.log('Claude fill skipped:', e.message); return null; }
}

const cap = (s) => String(s).replace(/(^|\s)\S/g, (m) => m.toUpperCase());
const cut = (s, n) => String(s ?? '').trim().slice(0, n);

async function buildPets(order, photoData, colors) {
  const { text: oneBox, texts, boxes, style, memorial: remember } = answers(order);
  const got = photoData.length;
  if (boxes.name && texts.length) throw new Error('HELD: an answer box was not recognized; check the box titles in tools/etsy_sync.mjs');
  const lines = boxes.name ? parseBoxes(boxes, got) : parseLines(oneBox), n = lines.length;
  const text = boxes.name ? lines.map((l) => ['name', 'breed', 'nickname', 'superpower', 'toy', 'snack', 'years'].filter((k) => l[k]).map((k) => `${k}: ${l[k]}`).join(', ') + (l.memorial ? ', RIP' : '')).join('\n') : oneBox;
  if (!n || lines.some((l) => !l.name)) throw new Error('HELD: no pet names; message the buyer');
  if (n > MAX_PETS || (got !== n && got !== n * 2)) throw new Error(`HELD: ${n} pet line(s) but ${got} photo(s); message the buyer`);
  const mix = remember ? MIX_REMEMBER : MIX;
  const ai = await claudeFill(text, n);
  const used = new Set();
  return Array.from({ length: n }, (_, i) => {
    const l = lines[i] || {}, a = (ai && ai[i]) || {};
    const two = got === n * 2;
    const photo1 = two ? photoData[i * 2] : photoData[i];
    const photo2 = two ? photoData[i * 2 + 1] : '';
    let number; do { number = String(num(1, 99)).padStart(2, '0'); } while (used.has(number) || number === '69'); used.add(number);
    const name = cut(l.name || a.name || `Pet ${i + 1}`, 18);
    const memorial = !!(remember || l.memorial || a.memorial);
    return {
      tpl: style || mix[i % mix.length], name, breed: cut(cap(l.breed || a.breed || 'Best friend'), 22), nickname: cut(l.nickname || a.nickname || `The ${name}`, 24),
      number, years: cut(l.years || a.years || (memorial ? 'Forever' : 'Since forever'), 20), position: cut(a.position || pick(FILL.position), 20),
      toy: cut(l.toy || a.toy || pick(FILL.toy), 22), snack: cut(l.snack || a.snack || pick(FILL.snack), 22), tagline: cut(a.tagline || pick((memorial ? REMEMBER : FILL).tagline), 30),
      superpower: cut(l.superpower || a.superpower || pick(FILL.superpower), 70),
      naps: comma(num(1200, 9800)), zoomies: comma(num(150, 2900)), treats: '.' + num(950, 999),
      team: colors[i % colors.length][0], memorial, photo1, photo2,
    };
  });
}

async function dataUrl(url) {
  const r = await fetch(`${ETSY}?action=photo&url=${encodeURIComponent(url)}`, { headers: auth });
  if (!r.ok) throw new Error(`photo ${r.status}`);
  const type = r.headers.get('content-type') || 'image/jpeg';
  return `data:${type};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
}

const newId = () => 'FR-' + new Date().toISOString().slice(2, 10).replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 7).toUpperCase().padEnd(5, 'X');

async function upload(id, file, body, type) {
  if (file === 'deck.pdf') {
    const link = await fetch(`${UPLOAD}?order=${id}&file=deck.pdf&sign=1`, { method: 'POST' }).then((r) => { if (!r.ok) throw new Error(`sign ${r.status}`); return r.json(); });
    const up = await fetch(link.url, { method: 'PUT', headers: { 'Content-Type': type }, body });
    if (!up.ok) throw new Error(`deck upload ${up.status}`);
  } else {
    const r = await fetch(`${UPLOAD}?order=${id}&file=${file}`, { method: 'POST', headers: { 'Content-Type': type }, body });
    if (!r.ok) throw new Error(`${file} upload ${r.status}`);
  }
}

async function main() {
  if (KEY.length < 16) { console.log('ETSY_SYNC_KEY is not set yet; nothing to do.'); return; }
  const res = await fetch(`${ETSY}?action=pending`, { headers: auth });
  if (!res.ok) {
    const why = await res.text();
    // Before the function is deployed or the shop is connected, stay quiet instead of failing every 15 minutes.
    if (res.status === 404 || /not connected/i.test(why)) { console.log('Etsy sync not set up yet:', res.status, why); return; }
    throw new Error(`pending ${res.status}: ${why}`);
  }
  const { orders } = await res.json();
  console.log(`${orders.length} new Etsy order line(s)`);

  if (orders.length) {
    // The browser is only installed when there is something to build, so empty runs stay quick.
    if (process.env.CI) execSync('npx playwright install --with-deps chromium', { stdio: 'inherit' });
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`${SITE}/?printer=spod`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.FR && window.FR.deckPdf);
    if ((await page.evaluate(() => window.FR.printer())) !== 'spod') throw new Error('site is not rendering for SuperiorPOD');
    const colors = await page.evaluate(() => window.FR.COLORS);

    for (const o of orders) {
      try {
        const { photos, product, packs } = answers(o);
        if (!photos.length) { console.log(`receipt ${o.receipt_id}: no photos yet, skipping`); continue; }
        const photoData = [];
        for (const u of photos.slice(0, MAX_PETS * 2 + 1)) photoData.push(await dataUrl(u));
        const pets = await buildPets(o, photoData, colors);
        const size = product === 'trade36' ? 36 : 18;
        const b64 = await page.evaluate(async ({ pets, size }) => {
          const blob = await window.FR.deckPdf(pets, size, () => {});
          const buf = new Uint8Array(await blob.arrayBuffer()); let s = '';
          for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          return btoa(s);
        }, { pets, size });
        const pdf = Buffer.from(b64, 'base64');
        const id = newId();
        const meta = { id, product, printer: 'spod', source: 'etsy', etsy_receipt: o.receipt_id, created: new Date().toISOString(), deck: size,
          pets: pets.map(({ photo1, photo2, ...rest }) => rest) };
        if (DRY) {
          fs.mkdirSync('out', { recursive: true }); fs.writeFileSync(`out/${id}.pdf`, pdf); fs.writeFileSync(`out/${id}.json`, JSON.stringify(meta, null, 2));
          console.log(`DRY ${id}: ${pets.length} pets, ${size} cards, ${pdf.length} bytes, ${o.quantity * packs} pack(s), ${pets.map((p) => `${p.name}=${p.tpl}`).join(' ')}`); continue;
        }
        await upload(id, 'deck.pdf', pdf, 'application/pdf');
        await upload(id, 'order.json', JSON.stringify(meta, null, 2), 'application/json');
        const done = await fetch(`${ETSY}?action=done`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({
          order_id: id, product, qty: o.quantity * packs, receipt_id: o.receipt_id, transaction_id: o.transaction_id,
          total_cents: o.total_cents, shipping_cents: o.shipping_cents, email: o.email, ship: o.ship }) });
        if (!done.ok) throw new Error(`done ${done.status}: ${await done.text()}`);
        console.log(`receipt ${o.receipt_id} -> ${id}: ${pets.length} pets, ${size} cards x${o.quantity * packs}`);
      } catch (e) { console.log(`receipt ${o.receipt_id} failed: ${e.message}`); process.exitCode = 1; }
    }
    await browser.close();
  }

  if (!DRY) {
    const t = await fetch(`${ETSY}?action=tracking`, { method: 'POST', headers: auth });
    console.log('tracking:', t.ok ? await t.text() : `${t.status} ${await t.text()}`);
  }
}

// Self-test of the text reader: node tools/etsy_sync.mjs --test
if (process.argv.includes('--test')) {
  const assert = (await import('node:assert')).strict, v = (name, value) => ({ property_id: 54, name, value });
  const two = [v('One photo per pet', 'https://x/1, https://x/2'), v('Pet names', 'Biscuit\nLuna RIP 2009-2023')];
  const build = (variations, n, title = 'Set of 5') => buildPets({ title, variations }, Array(n).fill('p'), [['red'], ['blue']]);
  const faves = 'Superpower, favorite toy, favorite snack';
  let p = await build([...two, v('Breeds', 'beagle\n-'), v('Nicknames', 'Luna: Moon Dog'), v(faves, 'Steals cheese, ball, ham\nHowls &amp; sings')], 2);
  assert.deepEqual(p.map((x) => [x.name, x.breed, x.nickname, x.superpower, x.memorial]), [['Biscuit', 'Beagle', 'The Biscuit', 'Steals cheese', false], ['Luna', 'Best Friend', 'Moon Dog', 'Howls & sings', true]]);
  assert.deepEqual([p[0].toy, p[0].snack, p[1].years], ['ball', 'ham', '2009 – 2023']);
  p = await build([v('Pet names', 'Bing, Mochi and Frank')], 3); assert.deepEqual(p.map((x) => x.name), ['Bing', 'Mochi', 'Frank']);
  p = await build([v('Pet names', 'Luna'), v('Years', '2009 to 2023'), v(faves, 'Naps\nduck\nham')], 1, 'Pet Memorial');
  assert.deepEqual([p[0].years, p[0].superpower, p[0].toy, p[0].snack, p[0].memorial], ['2009 – 2023', 'Naps', 'duck', 'ham', true]);
  p = await build([v('Each pet: name, breed, nickname, superpower', 'Biscuit, beagle, The B, steals cheese\nMochi')], 2); assert.deepEqual([p[0].breed, p[0].nickname, p[1].name], ['Beagle', 'The B', 'Mochi']);
  await assert.rejects(build([v('Pet names', 'A\nB\nC'), v('Breeds', 'pug\nlab')], 3), /HELD/);
  await assert.rejects(build([...two], 3), /HELD/);
  await assert.rejects(build([...two, v('Mystery box', 'hm')], 2), /HELD/);
  console.log('reader tests passed');
}
else main().catch((e) => { console.error(e.message); process.exit(1); });
