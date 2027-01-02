// Forever Roster: a coach leaves an email to hear when team packs open.
//   POST { email, team, color, source, website }  ->  { ok: true }
// "website" is a hidden field only bots fill in. Deploy with "Verify JWT" off. Needs supabase/teams.sql.
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const ORIGINS = ["https://foreverrostercards.com", "https://www.foreverrostercards.com"];
const DAILY = 300; // more than this in a day is a bot, not coaches
const text = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n) || null;

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const cors = { "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", "Cache-Control": "no-store" };
  const say = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { ...cors, "content-type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST" || !ORIGINS.includes(origin)) return say({ error: "no" }, 403);
  let b: Record<string, unknown>;
  try { b = JSON.parse((await req.text()).slice(0, 2000)) ?? {}; } catch { return say({ error: "bad" }, 400); }
  if (b.website) return say({ ok: true });
  const email = String(b.email ?? "").trim().toLowerCase();
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return say({ error: "email" }, 400);
  const since = new Date(Date.now() - 864e5).toISOString();
  const { count, error: e1 } = await sb.from("team_list").select("email", { count: "exact", head: true }).gte("created_at", since);
  if (e1) return say({ error: "save" }, 500);
  if ((count ?? 0) >= DAILY) return say({ error: "busy" }, 429);
  const { error } = await sb.from("team_list").upsert({ email, team: text(b.team, 24), color: text(b.color, 12), source: text(b.source, 20) }, { onConflict: "email", ignoreDuplicates: true });
  return error ? say({ error: "save" }, 500) : say({ ok: true });
});
