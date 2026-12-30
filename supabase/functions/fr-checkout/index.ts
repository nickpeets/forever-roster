// Forever Roster: makes a Stripe Checkout page for orders that include add-ons (magnets, stickers).
// Orders with no add-ons keep using the Stripe Payment Links. Prices are set here, never taken from the browser;
// the add-on list comes from order.json, which the site saved to storage before calling this.
// Deploy with "Verify JWT" off. Needs the secret STRIPE_SECRET_KEY (a restricted key that can write Checkout Sessions).
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const SITE = "https://foreverrostercards.com";
const ORIGINS = [SITE, "https://www.foreverrostercards.com", "https://nickpeets.github.io", "http://localhost:8765"];
const PACK: Record<string, { name: string; cents: number }> = {
  trade18: { name: "Trade Pack · 18 cards", cents: 1900 },
  trade36: { name: "Double Pack · 36 cards", cents: 2900 },
};
// Friends Set: five of the same 18-card pack for $99, shipping included. Printed and shipped as five trade18 packs.
const SET5 = { name: "Friends Set · 5 packs of 18 cards", cents: 9900 };
const ADDON: Record<string, { name: string; cents: number }> = {
  magnet: { name: "Card magnet (4 in)", cents: 900 },
  sticker: { name: "Card sticker (3 in)", cents: 500 },
};
const ADDON_SHIP = { name: "Add-on shipping (separate envelope)", cents: 499 };
const PACK_SHIP_CENTS = 799;

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const cors = { "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : SITE, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type" };
  const reply = (body: string, status = 200, type = "text/plain") => new Response(body, { status, headers: { ...cors, "content-type": type } });
  if (req.method === "OPTIONS") return reply("ok");
  if (req.method !== "POST") return reply("method not allowed", 405);
  if (!KEY) return reply("checkout not configured", 500);

  const { order, session } = await req.json().catch(() => ({}));
  // After payment, the thank-you page asks what the order really came to, so ad tracking reports the true value.
  // Only the amount goes back: nothing about the buyer.
  if (session) {
    if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(session)) return reply("bad session", 400);
    const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${session}`, { headers: { Authorization: `Bearer ${KEY}` } });
    const s = await r.json().catch(() => ({}));
    if (!r.ok || s.payment_status !== "paid") return reply("not paid", 404);
    return reply(JSON.stringify({ cents: s.amount_total }), 200, "application/json");
  }
  if (!/^FR-\d{6}-[A-Z0-9]{5}$/.test(order ?? "")) return reply("bad order", 400);
  const file = await sb.storage.from("forever-roster-orders").download(`${order}/order.json`);
  if (file.error) return reply("order not found", 404);
  const o = JSON.parse(await file.data.text());
  const pack = PACK[o.product];
  const addons = (o.addons ?? []).filter((a: { type: string }) => ADDON[a.type]);
  const set5 = o.offer === "set5" && o.product === "trade18";
  if (!pack || (!addons.length && !set5)) return reply("nothing to check out", 400);

  // Stripe's API takes form-encoded bodies.
  const f = new URLSearchParams();
  let n = 0;
  const line = (name: string, cents: number, qty: number, adjustable = false) => {
    f.set(`line_items[${n}][price_data][currency]`, "usd");
    f.set(`line_items[${n}][price_data][unit_amount]`, String(cents));
    f.set(`line_items[${n}][price_data][product_data][name]`, name);
    f.set(`line_items[${n}][quantity]`, String(qty));
    if (adjustable) { f.set(`line_items[${n}][adjustable_quantity][enabled]`, "true"); f.set(`line_items[${n}][adjustable_quantity][minimum]`, "1"); f.set(`line_items[${n}][adjustable_quantity][maximum]`, "20"); }
    n++;
  };
  if (set5) line(SET5.name, SET5.cents, 1);
  else line(pack.name, pack.cents, 1, true); // packs: one per friend, chosen on Stripe's page
  for (const type of Object.keys(ADDON)) { const q = addons.filter((a: { type: string }) => a.type === type).length; if (q) line(ADDON[type].name, ADDON[type].cents, q); }
  if (addons.length) line(ADDON_SHIP.name, ADDON_SHIP.cents, 1);
  f.set("mode", "payment");
  f.set("client_reference_id", order);
  f.set("success_url", `${SITE}/?paid={CHECKOUT_SESSION_ID}`);
  f.set("cancel_url", `${SITE}/`);
  f.set("shipping_address_collection[allowed_countries][0]", "US");
  f.set("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
  f.set("shipping_options[0][shipping_rate_data][display_name]", set5 ? "Standard shipping, included" : "Standard shipping");
  f.set("shipping_options[0][shipping_rate_data][fixed_amount][amount]", String(set5 ? 0 : PACK_SHIP_CENTS));
  f.set("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "usd");
  f.set("metadata[order]", order);
  if (set5) f.set("metadata[offer]", "set5"); // the webhook reads this, so an order counts as a set only if it was sold as one

  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/x-www-form-urlencoded" }, body: f });
  const s = await r.json();
  if (!r.ok) return reply(s?.error?.message ?? "stripe error", 502);
  return reply(JSON.stringify({ url: s.url }), 200, "application/json");
});
