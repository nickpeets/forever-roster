// Forever Roster: saves an order's print files to the private "forever-roster-orders" bucket.
// Deployed with "Verify JWT" off; uploads only accept order-shaped names; PNG/JSON under 8 MB pass through here,
// and the deck PDF goes straight to storage through a one-time signed link.
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const ORIGINS = ["https://foreverrostercards.com", "https://www.foreverrostercards.com", "https://nickpeets.github.io", "http://localhost:8765"];

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const cors = {
    "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
  };
  const reply = (msg: string, status = 200) => new Response(msg, { status, headers: cors });
  if (req.method === "OPTIONS") return reply("ok");
  // Daily keep-alive ping (GitHub Action) so the free project isn't paused for inactivity.
  if (req.method === "GET") {
    const { error } = await sb.storage.from("forever-roster-orders").list("", { limit: 1 });
    return error ? reply(error.message, 500) : reply("ok");
  }
  if (req.method !== "POST") return reply("method not allowed", 405);

  const url = new URL(req.url);
  const order = url.searchParams.get("order") ?? "";
  const file = url.searchParams.get("file") ?? "";
  if (!/^FR-\d{6}-[A-Z0-9]{5}$/.test(order) || !/^[a-z0-9-]{1,80}\.(png|json|pdf)$/.test(file)) return reply("bad name", 400);

  // The deck PDF is too big to pass through this function, so the browser gets a one-time link and uploads it straight to storage.
  if (url.searchParams.get("sign") === "1") {
    const { data, error } = await sb.storage.from("forever-roster-orders").createSignedUploadUrl(`${order}/${file}`);
    if (error) return reply(error.message, 500);
    return new Response(JSON.stringify({ url: data.signedUrl }), { headers: { ...cors, "content-type": "application/json" } });
  }

  const body = new Uint8Array(await req.arrayBuffer());
  if (body.length === 0 || body.length > 8_000_000) return reply("bad size", 413);

  const { error } = await sb.storage.from("forever-roster-orders").upload(`${order}/${file}`, body, {
    contentType: file.endsWith(".png") ? "image/png" : "application/json",
    upsert: false,
  });
  return error ? reply(error.message, 500) : reply("ok");
});
