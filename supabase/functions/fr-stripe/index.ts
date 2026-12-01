// Forever Roster: Stripe webhook. Records an order as paid, with its shipping address, when checkout completes.
// Deploy with "Verify JWT" off. Needs the secret STRIPE_WEBHOOK_SECRET (the signing secret Stripe shows for this endpoint).
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const UNIT: Record<string, number> = { trade18: 1900, trade36: 2900 };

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
  const product = JSON.parse(await file.data.text()).product as string;
  const qty = UNIT[product] ? Math.round((s.amount_subtotal ?? 0) / UNIT[product]) : 0;
  if (qty < 1) return new Response("could not work out quantity", { status: 500 });

  const to = s.collected_information?.shipping_details ?? s.shipping_details ?? {};
  const a = to.address ?? {};
  const { error } = await sb.from("orders").upsert({
    id, product, qty, total_cents: s.amount_total, shipping_cents: s.total_details?.amount_shipping ?? null,
    email: s.customer_details?.email ?? null, stripe_session: s.id, updated_at: new Date().toISOString(),
    ship: { name: to.name ?? s.customer_details?.name ?? "", line1: a.line1 ?? "", line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", postal_code: a.postal_code ?? "", country: a.country ?? "US" },
  }, { onConflict: "id", ignoreDuplicates: true });
  return error ? new Response(error.message, { status: 500 }) : new Response("ok");
});
