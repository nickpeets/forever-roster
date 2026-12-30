// Forever Roster: Stripe webhook. Records an order as paid, with its shipping address, when checkout completes.
// Deploy with "Verify JWT" off. Needs the secret STRIPE_WEBHOOK_SECRET (the signing secret Stripe shows for this endpoint).
// Orders with add-ons (magnets, stickers) are also sent to Printful, which prints and ships them in their own envelope.
// That part needs the secret PRINTFUL_TOKEN.
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const UNIT: Record<string, number> = { trade18: 1900, trade36: 2900 };
// Same prices as fr-checkout. Printful catalog variants: die-cut magnet 4x4 in, kiss-cut sticker 3x3 in.
const ADDON: Record<string, { cents: number; variant: number }> = { magnet: { cents: 900, variant: 16367 }, sticker: { cents: 500, variant: 10163 } };
const ADDON_SHIP_CENTS = 499;
const PRINTFUL = Deno.env.get("PRINTFUL_TOKEN") ?? "";
type Ship = { name: string; line1: string; line2: string; city: string; state: string; postal_code: string; country: string };
type Addon = { type: string; file: string };

// Places (and confirms) one Printful order for the add-ons. Printful refuses a second order with the same
// external_id, so a webhook retry cannot print twice. The result is saved next to the order's files.
// A gift note goes on Printful's packing slip (Printful never prints prices on packing slips).
async function sendToPrintful(id: string, ship: Ship, email: string | null, addons: Addon[], gift: { note?: string } | null) {
  const done = await sb.storage.from("forever-roster-orders").download(`${id}/printful.json`);
  if (!done.error) return;
  const items = [];
  for (const a of addons) {
    const link = await sb.storage.from("forever-roster-orders").createSignedUrl(`${id}/${a.file}`, 14 * 86400);
    if (link.error) throw new Error(`no print file ${a.file}`);
    items.push({ variant_id: ADDON[a.type].variant, quantity: 1, name: a.type, files: [{ type: "default", url: link.data.signedUrl }] });
  }
  const r = await fetch("https://api.printful.com/orders?confirm=true", {
    method: "POST", headers: { Authorization: `Bearer ${PRINTFUL}`, "Content-Type": "application/json" },
    body: JSON.stringify({ external_id: id.replace(/-/g, ""), shipping: "STANDARD", recipient: { name: ship.name, address1: ship.line1, address2: ship.line2, city: ship.city, state_code: ship.state, zip: ship.postal_code, country_code: ship.country, email }, items, ...(gift?.note ? { gift: { subject: "A gift for you", message: gift.note.slice(0, 200) } } : {}) }),
  });
  const out = await r.json();
  // printful.json marks success (a retry then skips); a failure is logged separately so the retry tries again.
  await sb.storage.from("forever-roster-orders").upload(`${id}/${r.ok ? "printful" : "printful-error"}.json`, JSON.stringify({ ok: r.ok, at: new Date().toISOString(), result: out }, null, 2), { contentType: "application/json", upsert: true });
  if (!r.ok) throw new Error(out?.error?.message ?? out?.result ?? "printful error");
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
// Stripe signs "<timestamp>.<raw body>" with HMAC-SHA256; reject anything unsigned, mis-signed or older than 5 minutes.
async function signed(body: string, header: string) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  if (!SECRET || !parts.t || !parts.v1 || Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${parts.t}.${body}`)));
  if (mac.length !== parts.v1.length) return false;
  let diff = 0; for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const body = await req.text();
  if (!(await signed(body, req.headers.get("stripe-signature") ?? ""))) return new Response("bad signature", { status: 400 });

  const event = JSON.parse(body);
  if (event.type !== "checkout.session.completed") return new Response("ignored");
  const s = event.data.object;
  const id = s.client_reference_id ?? "";
  if (!/^FR-\d{6}-[A-Z0-9]{5}$/.test(id) || s.payment_status !== "paid") return new Response("ignored");

  // The product comes from the order file the site saved before checkout; quantity follows from the subtotal.
  const file = await sb.storage.from("forever-roster-orders").download(`${id}/order.json`);
  if (file.error) return new Response("order files not found", { status: 500 });
  const saved = JSON.parse(await file.data.text());
  const product = saved.product as string;
  const addons: Addon[] = (saved.addons ?? []).filter((a: Addon) => ADDON[a.type]);
  // Add-on quantities are fixed on the Checkout page, so whatever is left of the subtotal is packs.
  const extra = addons.length ? addons.reduce((t, a) => t + ADDON[a.type].cents, 0) + ADDON_SHIP_CENTS : 0;
  // The $99 Friends Set is five trade18 packs, whatever the subtotal divides to.
  const qty = s.metadata?.offer === "set5" ? 5 : UNIT[product] ? Math.round(((s.amount_subtotal ?? 0) - extra) / UNIT[product]) : 0;
  if (qty < 1) return new Response("could not work out quantity", { status: 500 });

  const to = s.collected_information?.shipping_details ?? s.shipping_details ?? {};
  const a = to.address ?? {};
  const ship: Ship = { name: to.name ?? s.customer_details?.name ?? "", line1: a.line1 ?? "", line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", postal_code: a.postal_code ?? "", country: a.country ?? "US" };
  const email = s.customer_details?.email ?? null;
  const { error } = await sb.from("orders").upsert({
    id, product, qty, total_cents: s.amount_total, shipping_cents: s.total_details?.amount_shipping ?? null,
    email, stripe_session: s.id, updated_at: new Date().toISOString(), ship,
  }, { onConflict: "id", ignoreDuplicates: true });
  if (error) return new Response(error.message, { status: 500 });
  // A failure here makes Stripe retry the webhook; the order row above is already saved and won't duplicate.
  if (addons.length) { try { await sendToPrintful(id, ship, email, addons, saved.gift ?? null); } catch (e) { return new Response(`printful: ${(e as Error).message}`, { status: 500 }); } }
  return new Response("ok");
});
