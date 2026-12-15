// Forever Roster: order feed for a ShipStation "Custom Store".
//   GET  ?action=export&start_date=..&end_date=..&page=1  -> paid orders as XML, each with a link to its print-ready deck PDF
//   POST ?action=shipnotify&order_number=..&carrier=..&service=..&tracking_number=..  -> marks the order shipped
// Deploy with "Verify JWT" off. Needs the secrets FEED_USER and FEED_PASS; ShipStation sends them as HTTP Basic auth.
// DRAFT: field names follow ShipStation's Custom Store guide; confirm against a live connection before relying on it.
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const USER = Deno.env.get("FEED_USER") ?? "", PASS = Deno.env.get("FEED_PASS") ?? "";
const PRODUCT: Record<string, { sku: string; name: string; cents: number }> = {
  trade18: { sku: "FR-TRADE18", name: "Forever Roster Trade Pack (18 cards + box)", cents: 1900 },
  trade36: { sku: "FR-TRADE36", name: "Forever Roster Double Pack (36 cards + box)", cents: 2900 },
};
const PAGE = 50;

const cdata = (v: unknown) => `<![CDATA[${String(v ?? "").replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
const money = (cents: number | null) => ((cents ?? 0) / 100).toFixed(2);
const stamp = (iso: string) => { const d = new Date(iso), p = (n: number) => String(n).padStart(2, "0"); return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`; };
const parse = (v: string | null, fallback: string) => { const d = v ? new Date(v.replace(" ", "T") + ":00Z") : new Date(NaN); return isNaN(d.getTime()) ? fallback : d.toISOString(); };

function allowed(req: Request) {
  const h = req.headers.get("authorization") ?? "";
  if (!USER || !PASS || !h.startsWith("Basic ")) return false;
  try { return atob(h.slice(6)) === `${USER}:${PASS}`; } catch { return false; }
}

Deno.serve(async (req) => {
  if (!allowed(req)) return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Forever Roster orders"' } });
  const url = new URL(req.url), action = url.searchParams.get("action");

  if (req.method === "GET" && action === "export") {
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
    const from = parse(url.searchParams.get("start_date"), "2000-01-01T00:00:00Z"), to = parse(url.searchParams.get("end_date"), new Date().toISOString());
    const { data, error, count } = await sb.from("orders").select("*", { count: "exact" }).gte("updated_at", from).lte("updated_at", to).order("updated_at").range((page - 1) * PAGE, page * PAGE - 1);
    if (error) return new Response(error.message, { status: 500 });
    const rows = await Promise.all((data ?? []).map(async (o) => {
      const p = PRODUCT[o.product] ?? { sku: o.product, name: o.product, cents: 0 };
      // The print file link is good for 14 days, which covers the 3 to 5 business day turnaround with room to spare.
      const link = (await sb.storage.from("forever-roster-orders").createSignedUrl(`${o.id}/deck.pdf`, 14 * 86400)).data?.signedUrl ?? "";
      // Gift orders: the buyer's note travels as ShipStation's gift message; the packing slip should show no prices.
      const saved = await sb.storage.from("forever-roster-orders").download(`${o.id}/order.json`);
      const gift = saved.error ? null : (JSON.parse(await saved.data.text()).gift ?? null) as { note?: string } | null;
      const addr = `<Name>${cdata(o.ship.name)}</Name><Company></Company><Address1>${cdata(o.ship.line1)}</Address1><Address2>${cdata(o.ship.line2)}</Address2><City>${cdata(o.ship.city)}</City><State>${cdata(o.ship.state)}</State><PostalCode>${cdata(o.ship.postal_code)}</PostalCode><Country>${cdata(o.ship.country)}</Country>`;
      return `<Order><OrderID>${cdata(o.id)}</OrderID><OrderNumber>${cdata(o.id)}</OrderNumber><OrderDate>${stamp(o.paid_at)}</OrderDate><OrderStatus>${cdata(o.status)}</OrderStatus><LastModified>${stamp(o.updated_at)}</LastModified>` +
        `<ShippingMethod>${cdata("Standard")}</ShippingMethod><PaymentMethod>${cdata("Stripe")}</PaymentMethod><OrderTotal>${money(o.total_cents)}</OrderTotal><TaxAmount>0.00</TaxAmount><ShippingAmount>${money(o.shipping_cents)}</ShippingAmount>` +
        `<InternalNotes>${cdata(`${gift ? "GIFT ORDER: please use a packing slip with no prices. " : ""}Print file (one PDF, each card front then its back): ${link}`)}</InternalNotes>` +
        (gift ? `<Gift>true</Gift><GiftMessage>${cdata(String(gift.note ?? "").slice(0, 1000))}</GiftMessage>` : "") +
        `<Customer><CustomerCode>${cdata(o.email)}</CustomerCode><BillTo><Name>${cdata(o.ship.name)}</Name><Email>${cdata(o.email)}</Email></BillTo><ShipTo>${addr}</ShipTo></Customer>` +
        `<Items><Item><SKU>${cdata(p.sku)}</SKU><Name>${cdata(p.name)}</Name><Quantity>${o.qty}</Quantity><UnitPrice>${money(p.cents)}</UnitPrice><Options><Option><Name>${cdata("Print file")}</Name><Value>${cdata(link)}</Value></Option></Options></Item></Items></Order>`;
    }));
    const pages = Math.max(1, Math.ceil((count ?? 0) / PAGE));
    return new Response(`<?xml version="1.0" encoding="utf-8"?><Orders pages="${pages}">${rows.join("")}</Orders>`, { headers: { "content-type": "text/xml; charset=utf-8" } });
  }

  if (req.method === "POST" && action === "shipnotify") {
    const id = url.searchParams.get("order_number") ?? "";
    const { error } = await sb.from("orders").update({ status: "shipped", carrier: url.searchParams.get("carrier"), service: url.searchParams.get("service"), tracking: url.searchParams.get("tracking_number"), shipped_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", id);
    return error ? new Response(error.message, { status: 500 }) : new Response("ok");
  }
  return new Response("bad request", { status: 400 });
});
