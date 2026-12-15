// Forever Roster: cuts the pet out of its photo so the card can show it on a chosen backdrop.
// POST a JPEG (the browser shrinks it to 1024 px first) -> transparent PNG back.
// Uses fal.ai Bria RMBG 2.0 with a "keep the pet" prompt ($0.03 per new photo).
// Each result is cached by the photo's hash, so the same photo is never paid for twice.
// Deployed with "Verify JWT" off. Secret: FAL_KEY (a fal key limited to this one model; auto top-up is off).
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const BUCKET = "forever-roster-orders";
const ORIGINS = ["https://foreverrostercards.com", "https://www.foreverrostercards.com", "https://nickpeets.github.io", "http://localhost:8765", "http://localhost:8768"];

function b64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const cors = {
    "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
  };
  const reply = (msg: string, status = 200) => new Response(msg, { status, headers: cors });
  if (req.method === "OPTIONS") return reply("ok");
  if (req.method !== "POST") return reply("method not allowed", 405);
  if (!ORIGINS.includes(origin)) return reply("forbidden", 403);

  const body = new Uint8Array(await req.arrayBuffer());
  if (body.length < 1000 || body.length > 3_000_000) return reply("bad size", 413);
  if (!(body[0] === 0xff && body[1] === 0xd8)) return reply("jpeg only", 415);

  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", body)))
    .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  const path = `cutouts/${hash}.png`;
  const png = (bytes: Uint8Array, hit: string) =>
    new Response(bytes, { headers: { ...cors, "content-type": "image/png", "x-cache": hit } });

  const cached = await sb.storage.from(BUCKET).download(path);
  if (!cached.error && cached.data) return png(new Uint8Array(await cached.data.arrayBuffer()), "hit");

  const r = await fetch("https://fal.run/fal-ai/bria/background/remove", {
    method: "POST",
    headers: { Authorization: `Key ${Deno.env.get("FAL_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({ image_url: `data:image/jpeg;base64,${b64(body)}`, prompt: "the pet", sync_mode: true }),
  });
  if (!r.ok) return reply(`cutout failed (${r.status})`, 502);
  const out = await r.json();
  const url: string = out?.image?.url ?? "";
  let bytes: Uint8Array;
  if (url.startsWith("data:")) {
    const bin = atob(url.slice(url.indexOf(",") + 1));
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } else if (url) {
    bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  } else return reply("cutout failed (no image)", 502);

  await sb.storage.from(BUCKET).upload(path, bytes, { contentType: "image/png", upsert: true });
  return png(bytes, "miss");
});
