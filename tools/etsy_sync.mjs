#!/usr/bin/env node
// Forever Roster: turns new Etsy orders into print-ready decks, hands-off.
// Runs on a schedule in GitHub Actions (.github/workflows/etsy-orders.yml):
//   1. asks fr-etsy for paid Etsy orders not printed yet
//   2. waits until the buyer has checked their cards on foreverrostercards.com/etsy/ and said go; then prints exactly those cards
//   3. RELEASE=<Etsy order number> prints an order without the buyer's page, for a buyer who confirmed in Etsy messages:
//      reads the photos and typed answers, and fills blank stats (with Claude if ANTHROPIC_API_KEY is set, otherwise from
//      built-in fun lists). An order whose photos and pet lines don't match up is held, never printed on a guess.
//   4. opens the live site headless and builds the deck PDF with the site's own renderer (window.FR.deckPdf)
//   5. uploads deck.pdf + order.json like a site order, then records it as paid, so ShipStation sends it to SuperiorPOD
//   6. sends tracking for shipped Etsy orders back to Etsy
// Env: ETSY_SYNC_KEY (required), ANTHROPIC_API_KEY (optional), SITE (default https://foreverrostercards.com),
//      RELEASE (optional, order numbers separated by commas), DRY_RUN=1 to build decks into ./out without uploading or recording anything.
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { FILL, MIX, MIX_REMEMBER, REMEMBER, answers, cap, comma, cut, num, parseBoxes, parseLines, pick, prefill } from '../etsy/order.mjs';

const BASE = 'https://jwlzgadfsnuqqswrrrzd.supabase.co/functions/v1';
const ETSY = `${BASE}/fr-etsy`, UPLOAD = `${BASE}/fr-upload`;
const SITE = process.env.SITE || 'https://foreverrostercards.com';
const KEY = process.env.ETSY_SYNC_KEY || '';
const DRY = process.env.DRY_RUN === '1';
const RELEASE = new Set(String(process.env.RELEASE || '').split(/[^\d]+/).filter(Boolean));
const MAX_PETS = 10; // Etsy takes at most 10 photos per order line
const auth = { authorization: `Bearer ${KEY}` };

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

// The cards the buyer said yes to, with their photos loaded. Nothing is reworded or filled in here.
async function approvedPets(order) {
  const out = [];
  for (const p of order.approved) {
    const load = async (u) => {
      if (!u) return '';
      if (u.url) return dataUrl(u.url);
      const r = await fetch(`${ETSY}?action=upload&receipt=${order.receipt_id}&file=${u.file}`, { headers: auth });
      if (!r.ok) throw new Error(`buyer photo ${r.status}`);
      return `data:image/jpeg;base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
    };
    out.push({ ...p, photo1: await load(p.photo1), photo2: await load(p.photo2) });
  }
  return out;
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
  const ready = orders.filter((o) => o.approved?.length || RELEASE.has(String(o.receipt_id)));
  console.log(`${orders.length} new Etsy order line(s), ${ready.length} ready to print`);
  // Shown in the run's summary so a waiting buyer gets a reminder (Etsy has no way to send one automatically).
  for (const o of orders) if (!ready.includes(o)) console.log(`WAITING for the buyer: order ${o.receipt_id}, paid ${o.paid_at ? new Date(o.paid_at * 1000).toISOString().slice(0, 10) : 'date unknown'}, page ${o.opened ? 'opened' : 'not opened'}`);

  if (ready.length) {
    // The browser is only installed when there is something to build, so empty runs stay quick.
    if (process.env.CI) execSync('npx playwright install --with-deps chromium', { stdio: 'inherit' });
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`${SITE}/?printer=spod`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.FR && window.FR.deckPdf);
    if ((await page.evaluate(() => window.FR.printer())) !== 'spod') throw new Error('site is not rendering for SuperiorPOD');
    const colors = await page.evaluate(() => window.FR.COLORS);

    for (const o of ready) {
      try {
        const { photos, product, packs } = answers(o);
        if (!o.approved?.length && !photos.length) { console.log(`receipt ${o.receipt_id}: no photos yet, skipping`); continue; }
        let pets;
        if (o.approved?.length) pets = await approvedPets(o);
        else {
          const photoData = [];
          for (const u of photos.slice(0, MAX_PETS * 2 + 1)) photoData.push(await dataUrl(u));
          pets = await buildPets(o, photoData, colors);
        }
        // A photo the browser can't read (an iPhone HEIC, say) would print as an empty frame, so hold the order instead.
        const bad = await page.evaluate((list) => Promise.all(list.map((src) => new Promise((res) => { const i = new Image(); i.onload = () => res(false); i.onerror = () => res(true); i.src = src; }))), pets.flatMap((p) => [p.photo1, p.photo2].filter(Boolean)));
        if (bad.some(Boolean)) throw new Error("HELD: a photo can't be read; ask the buyer for a JPG or PNG");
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
  // The buyer's page never refuses an order: what doesn't line up comes back as a note.
  const pre = (variations, photos, title = 'Set of 5') => prefill({ title, variations }, photos, [['red'], ['blue']]);
  let q = pre([...two, v('Breeds', 'beagle\nlab\npug')], ['a', 'b', 'c']);
  assert.deepEqual([q.pets.map((x) => [x.name, x.photo1]), q.notes], [[['Biscuit', 'a'], ['Luna', 'b'], ['', 'c']], ['beagle\nlab\npug']]);
  q = pre([...two, v('Breeds', 'beagle\nlab')], ['a', 'b']);
  assert.deepEqual([q.pets[0].breed, q.pets[1].breed, q.pets[1].memorial, q.pets[0].auto.includes('breed'), q.pets[0].auto.includes('snack')], ['Beagle', 'Lab', true, false, true]);
  q = pre(two, ['a', 'b', 'c', 'd']); assert.deepEqual(q.pets.map((x) => x.photo1 + x.photo2), ['ab', 'cd']);
  q = pre([v('Pet names', 'A\nB\nC')], ['a']); assert.deepEqual(q.pets.map((x) => x.photo1), ['a', '', '']);
  q = pre([], []); assert.equal(q.pets.length, 0);
  q = pre([v('Mystery box', 'hm'), v('Pet names', 'A')], ['a']); assert.deepEqual(q.notes, ['hm']);
  q = pre([v('Pet names', 'A')], ['a'], 'Pet Memorial'); assert.equal(q.pets[0].memorial, true);
  console.log('reader tests passed');
}
else main().catch((e) => { console.error(e.message); process.exit(1); });
