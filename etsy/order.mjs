// Forever Roster: reads what an Etsy buyer typed and turns it into cards.
// Shared by the buyer's check page (etsy/index.html, in the browser) and the print job (tools/etsy_sync.mjs, in Node),
// so the cards a buyer sees and the cards we print come from the same words.

export const pick = (a) => a[Math.floor(Math.random() * a.length)];
export const num = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
export const comma = (n) => n.toLocaleString('en-US');

export const FILL = {
  position: ['Couch Captain', 'Head of Security', 'Snack Inspector', 'Mailman Heckler', 'Nap Coordinator', 'Zoomies Specialist', 'Lap Warmer', 'Treat Scout', 'Squirrel Patrol', 'Sunbeam Analyst'],
  superpower: ['Can hear a cheese wrapper from three rooms away', 'Finds the treat drawer with eyes closed', 'Turns any lap into a bed in under a minute', 'Knows when you are leaving before you do', 'Wins every staring contest', 'Can fit into any box, no matter the size', 'Hears the fridge open from upstairs', 'Clears a room with one yawn'],
  toy: ['Squeaky hedgehog', 'Tennis ball', 'Rope tug', 'Crinkle mouse', 'Stuffed duck', 'Bottle cap', 'Old sock', 'Feather wand'],
  snack: ['String cheese', 'Peanut butter', 'Carrot sticks', 'Chicken jerky', 'Salmon bites', 'Apple slices', 'Whatever you are eating', 'Blueberries'],
  tagline: ['Eat. Nap. Repeat.', 'Undefeated at naps.', 'Big plans today.', 'Professional best friend.', 'Here for the snacks.', 'Born to zoom.', 'Certified lap inspector.', 'Always on the roster.'],
};

export const REMEMBER = { tagline: ['Always on the roster.', 'Loved every single day.', 'Forever part of the team.', 'Best friend, always.'] };

// The "Card style" choice on the listing. Anything else (or "Mix") deals a different style to each pet.
const STYLES = [[/1909|portrait/i, 'old'], [/woodgrain/i, 'wood'], [/90s|wild/i, 'wild'], [/comic/i, 'comic'], [/headliner/i, 'gig'], [/arcade/i, 'arcade'], [/rookie|starburst/i, 'rookie'], [/ribbon/i, 'ribbon'], [/70s|retro/i, 'retro'], [/prime/i, 'prime']];
export const MIX = ['comic', 'old', 'wood', 'arcade', 'gig', 'wild', 'ribbon', 'retro', 'rookie', 'prime'], MIX_REMEMBER = ['old', 'ribbon', 'gig'];

// The separate boxes on the listings, by title. Rewording a box's title there means updating this list.
const BOXES = [['nickname', /nickname/i], ['breed', /breed/i], ['years', /years/i], ['faves', /superpower|favorite/i], ['name', /\bnames?\b/i]];
const plain = (s) => String(s ?? '').replace(/&quot;|&#0?34;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&');

// Pulls buyer answers out of the Etsy transaction: photo links and either the separate boxes (names, breeds, ...)
// or the older single box that holds one line per pet.
export function answers(order) {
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
export function parseLines(text) {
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
export function parseBoxes(boxes, photoCount) {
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

export const cap = (s) => String(s).replace(/(^|\s)\S/g, (m) => m.toUpperCase());
export const cut = (s, n) => String(s ?? '').trim().slice(0, n);

const QUIET = ['Made every room feel like home', 'Always knew when you needed company', 'Could turn any day into a good one', 'Loved everyone at first sight'];
const KEYS = ['name', 'breed', 'nickname', 'position', 'superpower', 'toy', 'snack', 'tagline', 'years', 'number', 'naps', 'zoomies', 'treats'];
export const LIMIT = { name: 18, breed: 22, nickname: 26, position: 20, superpower: 90, toy: 22, snack: 22, tagline: 100, years: 20, number: 3, naps: 7, zoomies: 7, treats: 7 };

// A full card from whatever the buyer gave. `auto` lists the blanks we wrote, so the page can say so.
export function fillCard(l, used = new Set()) {
  const name = cut(l.name, LIMIT.name), memorial = !!l.memorial; let number;
  do { number = String(num(1, 99)).padStart(2, '0'); } while ((used.has(number) && used.size < 90) || number === '69'); used.add(number);
  const ours = {
    breed: 'Best friend', nickname: name ? `The ${name}` : '', position: pick(FILL.position), superpower: pick(memorial ? QUIET : FILL.superpower),
    toy: pick(FILL.toy), snack: pick(FILL.snack), tagline: pick((memorial ? REMEMBER : FILL).tagline), years: memorial ? 'Forever' : 'Since forever',
    number, naps: comma(num(1200, 9800)), zoomies: comma(num(150, 2900)), treats: '.' + num(950, 999),
  };
  const card = { name, memorial, auto: [] };
  for (const k of KEYS.slice(1)) { const v = cut(l[k], LIMIT[k]); card[k] = (k === 'breed' ? cap(v) : v) || cut(ours[k], LIMIT[k]); if (!v) card.auto.push(k); }
  return card;
}

// The buyer's page: pairs photos and pets as well as it can and never gives up. Words we can't place come back in `notes`
// so the buyer sees them, and the buyer puts the right name on each photo.
export function prefill(item, photoIds, colors) {
  const { texts, boxes, style, memorial } = answers(item), notes = [...(boxes.name ? texts : [])];
  let lines;
  if (!boxes.name) lines = parseLines(texts.join('\n'));
  else {
    const n = photoIds.length;
    lines = parseBoxes({ name: boxes.name }, n);
    for (const key of ['breed', 'nickname', 'years', 'faves']) {
      if (!boxes[key]) continue;
      // Read each extra box by itself, so one that doesn't line up can't spoil the others.
      try { parseBoxes({ name: boxes.name, [key]: boxes[key] }, n).forEach((l, i) => { for (const k of ['breed', 'nickname', 'years', 'superpower', 'toy', 'snack']) if (l[k]) lines[i][k] = l[k]; }); }
      catch { notes.push(boxes[key]); }
    }
  }
  const two = lines.length > 0 && photoIds.length === lines.length * 2;
  const count = Math.min(18, Math.max(lines.length, two ? 0 : photoIds.length)), mix = memorial ? MIX_REMEMBER : MIX, used = new Set();
  const pets = Array.from({ length: count }, (_, i) => ({
    ...fillCard({ ...(lines[i] || {}), memorial: memorial || lines[i]?.memorial }, used),
    tpl: style || mix[i % mix.length], team: colors[i % colors.length][0],
    photo1: (two ? photoIds[i * 2] : photoIds[i]) || '', photo2: (two && photoIds[i * 2 + 1]) || '',
  }));
  return { pets, notes };
}
