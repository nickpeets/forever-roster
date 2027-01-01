// Forever Roster: Etsy order sync. Connects the ForeverRoster Etsy shop and hands new paid orders to the
// GitHub Action (tools/etsy_sync.mjs), which builds each deck with the site's own renderer.
//   GET  ?action=connect               -> sends the shop owner to Etsy to allow access (one time)
//   GET  /fr-etsy/callback             -> Etsy returns here; saves the tokens
//   GET  ?action=status                -> connected or not (no secrets shown)
//   GET  ?action=pending   (sync key)  -> paid, unshipped Etsy orders not printed yet
//   GET  ?action=photo&url (sync key)  -> one buyer photo, fetched from Etsy
//   GET  ?action=upload&receipt&file (sync key) -> one photo a buyer added on the check page
//   POST ?action=buyer-open   {order, zip}   -> the buyer's own order and a pass for the calls below (order number + ZIP must match)
//   POST ?action=buyer-photo  {pass, id}     -> one of that order's photos
//   POST ?action=buyer-upload {pass, jpeg}   -> saves a photo the buyer adds
//   POST ?action=buyer-save   {pass, item, pets, done} -> saves the cards; done = true is the buyer's OK to print, and is final
//   POST ?action=done      (sync key)  -> records a built deck as a paid order (ShipStation picks it up)
//   POST ?action=tracking  (sync key)  -> sends tracking for shipped Etsy orders back to Etsy
// Deploy with "Verify JWT" off. Secrets: ETSY_API_KEY ("keystring:shared secret") and ETSY_SYNC_KEY (any long random
// phrase; the GitHub Action sends the same one as a Bearer token). Optional: ETSY_SHOP (default ForeverRoster).
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const API_KEY = Deno.env.get("ETSY_API_KEY") ?? "";
const CLIENT_ID = API_KEY.split(":")[0];
const SYNC_KEY = Deno.env.get("ETSY_SYNC_KEY") ?? "";
const SHOP = (Deno.env.get("ETSY_SHOP") ?? "ForeverRoster").toLowerCase();
const SELF = `${Deno.env.get("SUPABASE_URL")}/functions/v1/fr-etsy`;
const REDIRECT = `${SELF}/callback`; // registered as the app's callback URL on Etsy (no query string)
const API = "https://api.etsy.com/v3/application";

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const page = (msg: string, status = 200) => new Response(`<!doctype html><meta name=viewport content="width=device-width"><body style="font:18px system-ui;padding:40px;max-width:560px;margin:auto">${msg}</body>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });

function synced(req: Request) {
  const h = req.headers.get("authorization") ?? "";
  if (SYNC_KEY.length < 16 || !h.startsWith("Bearer ")) return false;
  const a = h.slice(7), b = SYNC_KEY;
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function tokenRequest(params: Record<string, string>) {
  const r = await fetch("https://api.etsy.com/v3/public/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-api-key": API_KEY },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!r.ok) throw new Error(`token ${r.status}: ${await r.text()}`);
  return await r.json() as { access_token: string; refresh_token: string; expires_in: number };
}

// A fresh access token (Etsy's last one hour; refresh tokens rotate on every refresh).
async function access() {
  const { data } = await sb.from("etsy_auth").select("*").eq("id", 1).maybeSingle();
  if (!data?.refresh_token) throw new Error("Etsy shop not connected yet");
  if (data.access_token && new Date(data.expires_at).getTime() - Date.now() > 120_000) return { token: data.access_token as string, shop: data.shop_id as number };
  const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: data.refresh_token });
  await sb.from("etsy_auth").update({ access_token: t.access_token, refresh_token: t.refresh_token, expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(), updated_at: new Date().toISOString() }).eq("id", 1);
  return { token: t.access_token, shop: data.shop_id as number };
}

async function etsy(path: string, token: string, init: RequestInit = {}) {
  const r = await fetch(`${API}${path}`, { ...init, headers: { ...(init.headers ?? {}), "x-api-key": API_KEY, authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`Etsy ${path} ${r.status}: ${await r.text()}`);
  return await r.json();
}

// ShipStation carrier codes to Etsy carrier_name values; anything else goes as "other" with the tracking number.
function carrier(c: string | null) {
  const s = (c ?? "").toLowerCase();
  if (s.includes("usps") || s.includes("stamps") || s.includes("endicia")) return "usps";
  if (s.includes("ups")) return "ups";
  if (s.includes("fedex")) return "fedex";
  if (s.includes("dhl")) return "dhl";
  return "other";
}

// ----- the buyer's check page (foreverrostercards.com/etsy/) -----
const BUCKET = "forever-roster-orders";
const ORIGINS = ["https://foreverrostercards.com", "https://www.foreverrostercards.com", "http://localhost:8765"];
const TPLS = ["old", "wood", "wild", "comic", "gig", "arcade", "rookie", "ribbon", "retro", "prime"];
const TEAMS = ["#1F4E8C", "#B23A2E", "#2F6B45", "#5B3F8C", "#B5600F"];
const WORDS: Record<string, number> = { name: 18, breed: 22, nickname: 26, position: 20, superpower: 90, toy: 22, snack: 22, tagline: 100, years: 20, number: 3, naps: 7, zoomies: 7, treats: 7 };
const UPLOAD_NAME = /^[0-9a-f-]{36}\.jpg$/;
type Tx = { transaction_id: number; title: string; quantity: number; variations?: Record<string, unknown>[] };
type Receipt = { receipt_id: number; zip?: string; is_paid?: boolean; status?: string; transactions?: Tx[] };
type Draft = { transaction_id: number; pets: Record<string, unknown>[]; approved_at: string | null };

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function sign(text: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`buyer:${SYNC_KEY}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}
// A pass says "this browser proved it knows order X's number and ZIP", for 12 hours.
async function makePass(receipt: number) { const t = `${receipt}.${Date.now() + 12 * 3600_000}`; return `${t}.${await sign(t)}`; }
async function readPass(pass: unknown) {
  const m = String(pass ?? "").match(/^(\d{5,20})\.(\d{13})\.([0-9a-f]{64})$/);
  if (!m || SYNC_KEY.length < 16 || Number(m[2]) < Date.now()) return null;
  const want = await sign(`${m[1]}.${m[2]}`); let d = 0;
  for (let i = 0; i < 64; i++) d |= want.charCodeAt(i) ^ m[3].charCodeAt(i);
  return d === 0 ? m[1] : null;
}
const photoUrls = (tx: Tx) => (tx.variations ?? []).flatMap((v) => String(v.formatted_value ?? "").replaceAll("&amp;", "&").match(/https?:\/\/[^\s,]+/g) ?? []);
// Photos go by a fingerprint of their link, not their place in the list, because Etsy doesn't promise the same order twice.
async function photoIds(tx: Tx) {
  const urls = photoUrls(tx), path = (u: string) => { const x = new URL(u); return x.host + x.pathname; };
  const same = new Set(urls.map(path)).size !== urls.length;
  return await Promise.all(urls.map(async (u) => ({ url: u, id: hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(same ? u : path(u)))).slice(0, 20) })));
}
async function etsyFile(src: string, token: string) {
  let host = ""; try { host = new URL(src).hostname; } catch { /* bad url */ }
  if (!/(^|\.)(etsy\.com|etsystatic\.com|etsy\.me)$/.test(host)) return null;
  // Try plain first (signed links), then with the shop's credentials in case Etsy requires them.
  let r = await fetch(src);
  if (!r.ok) r = await fetch(src, { headers: { "x-api-key": API_KEY, authorization: `Bearer ${token}` } });
  return r;
}
const receiptOf = async (id: string) => { const { token, shop } = await access(); return { token, rc: await etsy(`/shops/${shop}/receipts/${id}`, token) as Receipt }; };

async function buyer(req: Request, action: string) {
  const origin = req.headers.get("origin") ?? "";
  const cors = { "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", "Cache-Control": "no-store" };
  const say = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { ...cors, "content-type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return say({ error: "method" }, 405);
  try {
    if (Number(req.headers.get("content-length") ?? 0) > 6_000_000) return say({ error: "too-big" }, 413);
    const b = await req.json();

    if (action === "buyer-open") {
      const order = String(b.order ?? "").replace(/\D/g, ""), zip = String(b.zip ?? "").trim().slice(0, 5);
      if (!/^\d{8,12}$/.test(order) || !/^\d{5}$/.test(zip) || SYNC_KEY.length < 16) return say({ error: "not-found" }, 404);
      // Guesses are counted per order and per visitor each day, before looking, so a ZIP can't be found by trying them all.
      const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
      for (const [k, max] of [[`order:${order}`, 12], [`ip:${ip}`, 40]] as const) {
        const { data, error } = await sb.rpc("etsy_try", { key: k });
        if (error) throw new Error(error.message);
        if (Number(data) > max) return say({ error: "slow-down" }, 429);
      }
      let rc: Receipt;
      try { rc = (await receiptOf(order)).rc; } catch (e) { if (/ (400|403|404): /.test(String(e))) return say({ error: "not-found" }, 404); throw e; }
      if (String(rc.zip ?? "").trim().slice(0, 5) !== zip || rc.is_paid === false || /cancel|refund/i.test(rc.status ?? "")) return say({ error: "not-found" }, 404);
      const ids = (rc.transactions ?? []).map((t) => t.transaction_id);
      const drafts = await sb.from("etsy_drafts").select("transaction_id, pets, approved_at").in("transaction_id", ids);
      const printed = await sb.from("etsy_imports").select("transaction_id").in("transaction_id", ids);
      if (drafts.error || printed.error) throw new Error((drafts.error ?? printed.error)!.message);
      await sb.from("etsy_tries").delete().eq("k", `order:${order}`);
      await sb.from("etsy_drafts").upsert(ids.filter((id) => !(drafts.data as Draft[]).some((d) => d.transaction_id === id)).map((id) => ({ transaction_id: id, receipt_id: rc.receipt_id, pets: [] })), { onConflict: "transaction_id", ignoreDuplicates: true });
      const items = await Promise.all((rc.transactions ?? []).map(async (t) => {
        const d = (drafts.data as Draft[]).find((x) => x.transaction_id === t.transaction_id);
        return { id: t.transaction_id, title: t.title, quantity: t.quantity, photos: (await photoIds(t)).map((p) => p.id), pets: d?.pets ?? [],
          done: !!d?.approved_at || (printed.data ?? []).some((x) => x.transaction_id === t.transaction_id),
          variations: (t.variations ?? []).filter((v) => !/https?:\/\//.test(String(v.formatted_value))).map((v) => ({ property_id: v.property_id, name: v.formatted_name, value: v.formatted_value })) };
      }));
      return say({ pass: await makePass(rc.receipt_id), items });
    }

    const receipt = await readPass(b.pass);
    if (!receipt) return say({ error: "signed-out" }, 401);

    if (action === "buyer-photo") {
      const id = String(b.id ?? "");
      if (UPLOAD_NAME.test(id)) {
        const { data, error } = await sb.storage.from(BUCKET).download(`etsy-${receipt}/${id}`);
        return error ? say({ error: "no-photo" }, 404) : new Response(data, { headers: { ...cors, "content-type": "image/jpeg" } });
      }
      const { token, rc } = await receiptOf(receipt);
      const hit = (await Promise.all((rc.transactions ?? []).map(photoIds))).flat().find((p) => p.id === id);
      const r = hit && await etsyFile(hit.url, token);
      if (!r || !r.ok) return say({ error: "no-photo" }, 404);
      const type = r.headers.get("content-type") ?? "";
      return new Response(r.body, { headers: { ...cors, "content-type": /^image\/(jpeg|png|webp|gif|heic|heif)/.test(type) ? type : "application/octet-stream" } });
    }

    if (action === "buyer-upload") {
      let bytes: Uint8Array; try { bytes = Uint8Array.from(atob(String(b.jpeg ?? "")), (c) => c.charCodeAt(0)); } catch { return say({ error: "bad-photo" }, 400); }
      if (bytes.length < 500 || bytes.length > 4_000_000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return say({ error: "bad-photo" }, 400);
      const { data: have } = await sb.storage.from(BUCKET).list(`etsy-${receipt}`, { limit: 100 });
      if ((have ?? []).length >= 80) return say({ error: "too-many" }, 429);
      const file = `${crypto.randomUUID()}.jpg`;
      const { error } = await sb.storage.from(BUCKET).upload(`etsy-${receipt}/${file}`, bytes, { contentType: "image/jpeg", upsert: false });
      return error ? say({ error: error.message }, 500) : say({ id: file });
    }

    if (action === "buyer-save") {
      const { rc } = await receiptOf(receipt);
      const tx = (rc.transactions ?? []).find((t) => t.transaction_id === Number(b.item));
      if (!tx || !Array.isArray(b.pets) || b.pets.length > 18 || /cancel|refund/i.test(rc.status ?? "")) return say({ error: "bad-order" }, 400);
      const known = new Set((await photoIds(tx)).map((p) => p.id)), photo = (v: unknown) => known.has(String(v)) || UPLOAD_NAME.test(String(v)) ? String(v) : "";
      const pets = b.pets.map((p: Record<string, unknown>) => ({
        ...Object.fromEntries(Object.entries(WORDS).map(([k, n]) => [k, String(p[k] ?? "").replace(/\s+/g, " ").trim().slice(0, n)])),
        tpl: TPLS.includes(String(p.tpl)) ? p.tpl : "ribbon", team: TEAMS.includes(String(p.team)) ? p.team : TEAMS[0], memorial: p.memorial === true,
        auto: Array.isArray(p.auto) ? p.auto.filter((k) => String(k) in WORDS).slice(0, 13) : [], photo1: photo(p.photo1), photo2: photo(p.photo2),
      }));
      const done = b.done === true;
      if (done && (!pets.length || pets.some((p: Record<string, unknown>) => !p.name || !p.photo1))) return say({ error: "unfinished" }, 400);
      const printed = await sb.from("etsy_imports").select("transaction_id").eq("transaction_id", tx.transaction_id);
      if (printed.error) throw new Error(printed.error.message);
      if (printed.data?.length) return say({ error: "already-done" }, 409);
      const { data, error } = await sb.from("etsy_drafts").update({ pets, approved_at: done ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
        .eq("transaction_id", tx.transaction_id).is("approved_at", null).select("transaction_id");
      if (error) throw new Error(error.message);
      return data?.length ? say({ ok: true }) : say({ error: "already-done" }, 409);
    }
    return say({ error: "unknown" }, 400);
  } catch (e) {
    console.error(action, String((e as Error).message ?? e)); // details stay in our logs, not on the buyer's screen
    return say({ error: "trouble" }, 500);
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url), action = url.pathname.endsWith("/callback") ? "callback" : url.searchParams.get("action");
  if (action?.startsWith("buyer-")) return await buyer(req, action);
  try {
    if (req.method === "GET" && action === "connect") {
      if (!API_KEY.includes(":")) return page("The ETSY_API_KEY secret isn't set yet.", 500);
      const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
      const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      await sb.from("etsy_auth").upsert({ id: 1, pkce_verifier: verifier, pkce_state: state, updated_at: new Date().toISOString() });
      const q = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: "transactions_r transactions_w shops_r", state, code_challenge: challenge, code_challenge_method: "S256" });
      return Response.redirect(`https://www.etsy.com/oauth/connect?${q}`, 302);
    }

    if (req.method === "GET" && action === "callback") {
      const code = url.searchParams.get("code"), state = url.searchParams.get("state");
      if (!code) return page(`Etsy didn't connect: ${url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "no code"}`, 400);
      const { data } = await sb.from("etsy_auth").select("pkce_verifier, pkce_state").eq("id", 1).maybeSingle();
      if (!data?.pkce_state || data.pkce_state !== state) return page("That link expired. Start again from the connect link.", 400);
      const t = await tokenRequest({ grant_type: "authorization_code", redirect_uri: REDIRECT, code, code_verifier: data.pkce_verifier });
      const me = await etsy("/users/me", t.access_token);
      const shop = me.shop_id ? await etsy(`/shops/${me.shop_id}`, t.access_token) : null;
      // Only the ForeverRoster shop may be connected, so no other shop's orders can reach the printer.
      if (!shop || String(shop.shop_name).toLowerCase() !== SHOP) {
        await sb.from("etsy_auth").update({ pkce_verifier: null, pkce_state: null }).eq("id", 1);
        return page(`That Etsy account's shop isn't ${SHOP}. Sign in to Etsy as ForeverRoster and try again.`, 403);
      }
      await sb.from("etsy_auth").update({ shop_id: me.shop_id, access_token: t.access_token, refresh_token: t.refresh_token, expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(), pkce_verifier: null, pkce_state: null, updated_at: new Date().toISOString() }).eq("id", 1);
      return page(`<b>Connected.</b> New Etsy orders from ${shop.shop_name} will now be printed and shipped automatically. You can close this tab.`);
    }

    if (req.method === "GET" && action === "status") {
      const { data } = await sb.from("etsy_auth").select("shop_id, refresh_token, updated_at").eq("id", 1).maybeSingle();
      return json({ connected: !!data?.refresh_token, shop_id: data?.shop_id ?? null, updated_at: data?.updated_at ?? null });
    }

    if (!synced(req)) return new Response("unauthorized", { status: 401 });

    if (req.method === "GET" && action === "pending") {
      const { token, shop } = await access();
      const out: unknown[] = [];
      // Paid, not yet shipped, from the last 30 days; anything already imported is skipped.
      const since = Math.floor(Date.now() / 1000) - 30 * 86400;
      const r = await etsy(`/shops/${shop}/receipts?was_paid=true&was_shipped=false&was_canceled=false&min_created=${since}&limit=100`, token);
      const done = new Set(((await sb.from("etsy_imports").select("transaction_id")).data ?? []).map((x) => String(x.transaction_id)));
      const txs = (r.results ?? []).flatMap((rc: Receipt) => (rc.transactions ?? []).map((t) => t.transaction_id)).filter((id: number) => !done.has(String(id)));
      const dr = await sb.from("etsy_drafts").select("transaction_id, pets, approved_at").in("transaction_id", txs);
      if (dr.error) throw new Error(dr.error.message);
      const drafts = new Map((dr.data as Draft[]).map((d) => [String(d.transaction_id), d]));
      for (const rc of r.results ?? []) {
        for (const tx of rc.transactions ?? []) {
          if (done.has(String(tx.transaction_id))) continue;
          // The buyer's approved cards, with each photo turned back into a link (Etsy) or a file name (added on our page).
          const d = drafts.get(String(tx.transaction_id)); let approved: unknown[] | null = null;
          if (d?.approved_at) {
            const links = new Map((await photoIds(tx)).map((p) => [p.id, p.url]));
            const ref = (v: unknown) => !v ? null : links.has(String(v)) ? { url: links.get(String(v)) } : { file: String(v) };
            approved = d.pets.map(({ auto: _auto, ...p }) => ({ ...p, photo1: ref(p.photo1), photo2: ref(p.photo2) }));
          }
          out.push({
            approved, opened: !!d, paid_at: rc.created_timestamp ?? rc.create_timestamp ?? null,
            receipt_id: rc.receipt_id, transaction_id: tx.transaction_id, listing_id: tx.listing_id, title: tx.title,
            quantity: tx.quantity, price_cents: tx.price ? Math.round(tx.price.amount * 100 / tx.price.divisor) : null,
            shipping_cents: rc.total_shipping_cost ? Math.round(rc.total_shipping_cost.amount * 100 / rc.total_shipping_cost.divisor) : null,
            total_cents: rc.grandtotal ? Math.round(rc.grandtotal.amount * 100 / rc.grandtotal.divisor) : null,
            email: rc.buyer_email ?? null,
            ship: { name: rc.name ?? "", line1: rc.first_line ?? "", line2: rc.second_line ?? "", city: rc.city ?? "", state: rc.state ?? "", postal_code: rc.zip ?? "", country: rc.country_iso ?? "US" },
            variations: (tx.variations ?? []).map((v: Record<string, unknown>) => ({ property_id: v.property_id, name: v.formatted_name, value: v.formatted_value })),
          });
        }
      }
      return json({ orders: out });
    }

    if (req.method === "GET" && action === "photo") {
      const src = url.searchParams.get("url") ?? "";
      const { token } = await access(), r = await etsyFile(src, token);
      if (!r) return new Response("not an Etsy file", { status: 400 });
      if (!r.ok) return new Response(`photo ${r.status}`, { status: 502 });
      return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") ?? "application/octet-stream" } });
    }

    if (req.method === "GET" && action === "upload") {
      const receipt = url.searchParams.get("receipt") ?? "", file = url.searchParams.get("file") ?? "";
      if (!/^\d+$/.test(receipt) || !UPLOAD_NAME.test(file)) return new Response("bad name", { status: 400 });
      const { data, error } = await sb.storage.from(BUCKET).download(`etsy-${receipt}/${file}`);
      return error ? new Response(error.message, { status: 502 }) : new Response(data, { headers: { "content-type": "image/jpeg" } });
    }

    if (req.method === "POST" && action === "done") {
      const b = await req.json();
      if (!/^FR-\d{6}-[A-Z0-9]{5}$/.test(b.order_id) || !["trade18", "trade36"].includes(b.product)) return new Response("bad order", { status: 400 });
      const ins = await sb.from("orders").upsert({
        id: b.order_id, product: b.product, qty: Math.max(1, Number(b.qty) || 1), total_cents: b.total_cents ?? null, shipping_cents: b.shipping_cents ?? null,
        email: b.email ?? null, ship: b.ship, source: "etsy", etsy_receipt: b.receipt_id, updated_at: new Date().toISOString(),
      }, { onConflict: "id", ignoreDuplicates: true });
      if (ins.error) return new Response(ins.error.message, { status: 500 });
      const imp = await sb.from("etsy_imports").insert({ transaction_id: b.transaction_id, receipt_id: b.receipt_id, order_id: b.order_id });
      return imp.error ? new Response(imp.error.message, { status: 500 }) : new Response("ok");
    }

    if (req.method === "POST" && action === "tracking") {
      const { token, shop } = await access();
      const { data } = await sb.from("orders").select("id, etsy_receipt, carrier, tracking").eq("source", "etsy").eq("status", "shipped").eq("etsy_tracked", false);
      const sent: string[] = [];
      for (const o of data ?? []) {
        if (!o.etsy_receipt || !o.tracking) continue;
        await etsy(`/shops/${shop}/receipts/${o.etsy_receipt}/tracking`, token, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tracking_code: o.tracking, carrier_name: carrier(o.carrier) }) });
        await sb.from("orders").update({ etsy_tracked: true, updated_at: new Date().toISOString() }).eq("id", o.id);
        sent.push(o.id);
      }
      return json({ sent });
    }

    return new Response("bad request", { status: 400 });
  } catch (e) {
    return new Response(String((e as Error).message ?? e), { status: 500 });
  }
});
