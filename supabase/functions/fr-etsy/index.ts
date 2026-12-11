// Forever Roster: Etsy order sync. Connects the ForeverRoster Etsy shop and hands new paid orders to the
// GitHub Action (tools/etsy_sync.mjs), which builds each deck with the site's own renderer.
//   GET  ?action=connect               -> sends the shop owner to Etsy to allow access (one time)
//   GET  /fr-etsy/callback             -> Etsy returns here; saves the tokens
//   GET  ?action=status                -> connected or not (no secrets shown)
//   GET  ?action=pending   (sync key)  -> paid, unshipped Etsy orders not printed yet
//   GET  ?action=photo&url (sync key)  -> one buyer photo, fetched from Etsy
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

Deno.serve(async (req) => {
  const url = new URL(req.url), action = url.pathname.endsWith("/callback") ? "callback" : url.searchParams.get("action");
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
      for (const rc of r.results ?? []) {
        for (const tx of rc.transactions ?? []) {
          if (done.has(String(tx.transaction_id))) continue;
          out.push({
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
      let host = ""; try { host = new URL(src).hostname; } catch { /* bad url */ }
      if (!/(^|\.)(etsy\.com|etsystatic\.com|etsy\.me)$/.test(host)) return new Response("not an Etsy file", { status: 400 });
      const { token } = await access();
      // Try plain first (signed links), then with the shop's credentials in case Etsy requires them.
      let r = await fetch(src);
      if (!r.ok) r = await fetch(src, { headers: { "x-api-key": API_KEY, authorization: `Bearer ${token}` } });
      if (!r.ok) return new Response(`photo ${r.status}`, { status: 502 });
      return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") ?? "application/octet-stream" } });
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
