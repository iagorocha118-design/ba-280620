import express from "express";
import cors from "cors";

const app = express();
app.use(cors());

const PORT = process.env.PORT || 3001;
const FEED_URL = process.env.FEED_URL || "https://production-superbet-offer-br.freetls.fastly.net/v3/subscription/pt-BR/live";

const state = {
  connected: false,
  lastError: null,
  lastUpdate: null,
  reconnects: 0,
  bytes: 0,
  roots: 0,
  objects: 0,
  markets: 0,
  games: new Map()
};

const first = (...v) => v.find(x => x !== undefined && x !== null && x !== "") ?? null;
const num = v => {
  if (v && typeof v === "object") return null;
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

function walk(o, cb, path = "", d = 0) {
  if (!o || typeof o !== "object" || d > 10) return;
  cb(o, path);
  if (Array.isArray(o)) {
    for (let i = 0; i < Math.min(o.length, 180); i++) walk(o[i], cb, `${path}[${i}]`, d + 1);
    return;
  }
  let c = 0;
  for (const [k, v] of Object.entries(o)) {
    if (c++ > 180) break;
    if (v && typeof v === "object") walk(v, cb, path ? `${path}.${k}` : k, d + 1);
  }
}

function parseSSEBlock(block) {
  const lines = block.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim());
  if (!lines.length) return null;
  try { return JSON.parse(lines.join("\n")); } catch { return null; }
}

const TEAMS = [
  "Atlanta Hawks","Boston Celtics","Brooklyn Nets","Charlotte Hornets","Chicago Bulls","Cleveland Cavaliers",
  "Dallas Mavericks","Denver Nuggets","Detroit Pistons","Golden State Warriors","Houston Rockets","Indiana Pacers",
  "Los Angeles Lakers","Miami Heat","Minnesota Timberwolves","New York Knicks","Oklahoma City Thunder","Phoenix Suns",
  "Toronto Raptors","Utah Jazz","Washington Wizards","Milwaukee Bucks","Sacramento Kings","Memphis Grizzlies",
  "Orlando Magic","Philadelphia 76ers","Portland Trail Blazers","San Antonio Spurs","LA Clippers","New Orleans Pelicans"
];

const getName = x => first(x?.name, x?.caption, x?.label, x?.displayName, x?.shortName, x?.title, x?.localizedName, x?.value, x?.text);

function textOf(o) {
  const out = [];
  walk(o, x => {
    for (const v of Object.values(x)) {
      if (out.length > 240) break;
      if (typeof v === "string" && v.length > 1 && v.length < 260) out.push(v);
    }
  });
  return [...new Set(out)].join(" | ");
}

function allIds(o) {
  const arr = [];
  walk(o, x => {
    for (const [k, v] of Object.entries(x)) {
      if (arr.length > 20) break;
      if ((typeof v === "string" || typeof v === "number") && /event|fixture|match|resource|id/i.test(k)) {
        const s = String(v).replace(/^(event|fixture|match|resource|tournament):/, "");
        if (/^\d{4,}$/.test(s) && !arr.includes(s)) arr.push(s);
      }
    }
  });
  return arr;
}

function bestId(o, fallback) {
  return String(first(o.event_id, o.eventId, o.fixture_id, o.fixtureId, o.match_id, o.matchId, o.fixture?.id, allIds(o)[0], fallback));
}

function findTeams(o) {
  const f = o.fixture || o.event || o.match || o;
  const arr = [f.competitors, f.participants, f.teams, o.competitors, o.participants, o.teams].find(Array.isArray);
  let home = arr?.[0] ? getName(arr[0]) : first(getName(f.home), getName(f.homeTeam), o.homeTeam, o.home);
  let away = arr?.[1] ? getName(arr[1]) : first(getName(f.away), getName(f.awayTeam), o.awayTeam, o.away);

  const title = getName(f) || getName(o) || "";
  if ((!home || !away) && title) {
    const p = String(title).split(/\s+x\s+|\s+vs\.?\s+|\s+v\s+/i);
    if (p.length >= 2) { home = home || p[0]; away = away || p[1]; }
  }

  const txt = textOf(o);
  const found = [];
  for (const t of TEAMS) {
    const m = txt.match(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:\\s*\\([^)]*\\))?", "i"));
    if (m && !found.includes(m[0])) found.push(m[0]);
  }
  if (!home && found[0]) home = found[0];
  if (!away && found[1]) away = found[1];

  return { home: home || null, away: away || null };
}

function scorePack(o) {
  const s = o.inplay_stats || o.inplayStats || o.live_stats || o.liveStats || o.stats || o.score || o.scoreboard || o;
  let homeScore = num(first(s.home_score, s.homeScore, s.scoreHome, s.home?.score, s.competitor1Score, s.participant1Score, o.homeScore, o.scoreHome));
  let awayScore = num(first(s.away_score, s.awayScore, s.scoreAway, s.away?.score, s.competitor2Score, s.participant2Score, o.awayScore, o.scoreAway));
  let homeQ1 = num(first(s.home_q1, s.homeQ1, s.q1Home, s.period1Home, o.homeQ1, o.q1Home));
  let awayQ1 = num(first(s.away_q1, s.awayQ1, s.q1Away, s.period1Away, o.awayQ1, o.q1Away));
  let ht = null, q3 = null, q4 = null, period = null, clock = null;

  walk(o, x => {
    for (const [k, v] of Object.entries(x)) {
      const key = k.toLowerCase();
      const val = num(v);
      if (typeof v === "string" && !period && /(period|phase|quarter|state|status)/.test(key)) period = v;
      if (typeof v === "string" && !clock && /(clock|time|minute)/.test(key)) clock = v;
      if (val === null) continue;
      if (homeScore === null && /home.*score|score.*home|competitor1.*score|participant1.*score|team1.*score/.test(key)) homeScore = val;
      if (awayScore === null && /away.*score|score.*away|competitor2.*score|participant2.*score|team2.*score/.test(key)) awayScore = val;
      if (homeQ1 === null && /q1.*home|home.*q1|period1.*home|first.*home|quarter1.*home/.test(key)) homeQ1 = val;
      if (awayQ1 === null && /q1.*away|away.*q1|period1.*away|first.*away|quarter1.*away/.test(key)) awayQ1 = val;
      if (ht === null && /half|ht|halftime/.test(key) && val >= 20 && val <= 130) ht = val;
      if (q3 === null && /q3|third|period3|quarter3/.test(key) && val >= 0 && val <= 90) q3 = val;
      if (q4 === null && /q4|fourth|period4|quarter4/.test(key) && val >= 0 && val <= 90) q4 = val;
    }
  });

  if (ht === null && homeScore !== null && awayScore !== null && homeScore + awayScore >= 50) ht = homeScore + awayScore;
  return { homeScore, awayScore, homeQ1, awayQ1, ht, q3, q4, period, clock };
}

function marketCandidates(o) {
  const out = [];
  walk(o, (x, path) => {
    const label = String(first(x.name, x.caption, x.marketName, x.outcomeName, x.label, x.description, x.type, x.marketType, x.templateName, "")).toLowerCase();
    let odd = num(first(x.odd, x.odds, x.price, x.value, x.decimalOdds, x.coefficient, x.currentPrice, x.displayOdds, x.outcomeOdds, x.display_price));
    let line = num(first(x.line, x.point, x.points, x.total, x.handicap, x.spread, x.threshold, x.specifier, x.argument));

    for (const [k, v] of Object.entries(x)) {
      const val = num(v);
      if (val === null) continue;
      const key = k.toLowerCase();
      if (odd === null && val > 1.01 && val < 20 && /odd|price|decimal|coefficient|value|outcome/.test(key)) odd = val;
      if (line === null && val >= 35 && val <= 180 && /line|point|total|handicap|spread|threshold|argument|specifier/.test(key)) line = val;
    }

    const over = label.includes("over") || label.includes("acima") || label.includes("mais") || label.includes("total") || label.includes("pontos") || line;
    if ((odd || line) && over) {
      out.push({
        ids: allIds(x),
        odd,
        line,
        label,
        isTotal: label.includes("total") || label.includes("pontos") || line >= 120,
        isHome: label.includes("home") || label.includes("casa") || label.includes("time 1") || label.includes("team 1"),
        isAway: label.includes("away") || label.includes("fora") || label.includes("time 2") || label.includes("team 2"),
        path
      });
    }
  });
  return out.slice(0, 180);
}

function emptyGame(id) {
  return {
    id: String(id), home: null, away: null, competition: null, period: null, clock: null,
    homeScore: null, awayScore: null, homeQ1: null, awayQ1: null, ht: null, q3: null, q4: null,
    teamTotalOdd: null, teamTotalLine: null, totalLine: null, homeLine: null, awayLine: null,
    marketHits: 0, scoreHits: 0, fixtureHits: 0, updatedAt: Date.now()
  };
}

function mergeGame(a, b) {
  const g = { ...a, updatedAt: Date.now() };
  for (const [k, v] of Object.entries(b)) {
    if (v !== null && v !== undefined && v !== "" && (g[k] === null || g[k] === undefined || g[k] === "")) g[k] = v;
  }
  for (const k of ["homeScore","awayScore","homeQ1","awayQ1","ht","q3","q4","period","clock"]) {
    if (b[k] !== null && b[k] !== undefined && b[k] !== "") g[k] = b[k];
  }
  g.marketHits = (a.marketHits || 0) + (b.marketHits || 0);
  g.scoreHits = (a.scoreHits || 0) + (b.scoreHits || 0);
  g.fixtureHits = (a.fixtureHits || 0) + (b.fixtureHits || 0);
  return g;
}

function applyMarket(g, m) {
  const out = { ...g, updatedAt: Date.now() };
  if (m.odd && (!out.teamTotalOdd || Math.abs(m.odd - 1.72) < Math.abs(out.teamTotalOdd - 1.72))) out.teamTotalOdd = m.odd;
  if (m.line) {
    if (m.isTotal || (m.line >= 120 && m.line <= 155)) out.totalLine = out.totalLine || m.line;
    if (m.isHome || (m.line >= 45 && m.line <= 78 && !out.homeLine)) out.homeLine = out.homeLine || m.line;
    else if (m.isAway || (m.line >= 45 && m.line <= 78 && out.homeLine && m.line !== out.homeLine)) out.awayLine = out.awayLine || m.line;
    if (!out.teamTotalLine) out.teamTotalLine = m.line;
  }
  out.marketHits = (out.marketHits || 0) + 1;
  return out;
}

function project(g) {
  const homeProjection = g.homeLine ? Math.round(g.homeLine + 4) : (g.homeQ1 ? Math.round(g.homeQ1 * 4) : null);
  const awayProjection = g.awayLine ? Math.round(g.awayLine + 4) : (g.awayQ1 ? Math.round(g.awayQ1 * 4) : null);
  let totalProjection = g.totalLine ? Math.round(g.totalLine + 8) : (homeProjection && awayProjection ? homeProjection + awayProjection : null);
  if (!totalProjection && g.homeScore !== null && g.awayScore !== null) {
    const total = g.homeScore + g.awayScore;
    totalProjection = total >= 50 ? Math.round(total * 1.55) : null;
  }
  return { ...g, homeProjection, awayProjection, totalProjection };
}

function getGame(id) {
  id = String(id);
  if (!state.games.has(id)) state.games.set(id, emptyGame(id));
  return state.games.get(id);
}

function processRoot(root) {
  let objects = 0;
  const pendingMarkets = [];
  walk(root, obj => {
    if (!obj || typeof obj !== "object") return;
    objects++;

    const objIds = allIds(obj);
    const id = bestId(obj, state.games.size + 1);
    const tm = findTeams(obj);
    const hasTeams = tm.home && tm.away;
    const sc = scorePack(obj);
    const hasScore = sc.homeScore !== null || sc.awayScore !== null || sc.ht !== null || sc.q3 !== null;

    if (hasTeams || hasScore || ("fixture" in obj) || ("event" in obj) || ("inplay_stats" in obj)) {
      const partial = {
        id,
        home: hasTeams ? tm.home : null,
        away: hasTeams ? tm.away : null,
        competition: first(obj.fixture?.competition?.name, obj.fixture?.competitionName, obj.competitionName, obj.tournamentName, obj.league, null),
        period: first(sc.period, obj.inplay_stats?.period, obj.inplay_stats?.currentPeriod, obj.period, obj.status, obj.liveStatus, null),
        clock: sc.clock,
        homeScore: sc.homeScore, awayScore: sc.awayScore, homeQ1: sc.homeQ1, awayQ1: sc.awayQ1, ht: sc.ht, q3: sc.q3, q4: sc.q4,
        fixtureHits: hasTeams ? 1 : 0,
        scoreHits: hasScore ? 1 : 0
      };
      state.games.set(String(id), mergeGame(getGame(id), partial));
      for (const oid of objIds.slice(0, 8)) {
        if (String(oid) !== String(id)) state.games.set(String(oid), mergeGame(getGame(oid), partial));
      }
    }

    for (const m of marketCandidates(obj)) {
      const mids = [...new Set([id, ...objIds, ...(m.ids || [])].filter(Boolean).map(String))].slice(0, 10);
      pendingMarkets.push({ ...m, ids: mids });
    }
  });

  for (const m of pendingMarkets.slice(0, 400)) {
    for (const id of m.ids) state.games.set(id, applyMarket(getGame(id), m));
  }

  state.objects += objects;
  state.markets += pendingMarkets.length;
}

async function connectFeed() {
  state.reconnects++;
  try {
    state.connected = false;
    const r = await fetch(FEED_URL, {
      headers: {
        accept: "text/event-stream,application/json,text/plain,*/*",
        origin: "https://superbet.bet.br",
        referer: "https://superbet.bet.br/",
        "user-agent": "Mozilla/5.0"
      }
    });

    if (!r.ok) throw new Error("Feed HTTP " + r.status);
    state.connected = true;
    state.lastError = null;

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buffer = "";

    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Feed encerrado");
      const text = dec.decode(chunk.value, { stream: true });
      state.bytes += text.length;
      buffer += text;

      const parts = buffer.split(/\n\s*\n/);
      buffer = parts.pop() || "";

      for (const block of parts) {
        const root = parseSSEBlock(block);
        if (root) {
          state.roots++;
          processRoot(root);
          state.lastUpdate = new Date().toISOString();
        }
      }

      // limpeza de jogos velhos
      const now = Date.now();
      for (const [id, g] of state.games.entries()) {
        if (now - (g.updatedAt || now) > 1000 * 60 * 20) state.games.delete(id);
      }
    }
  } catch (e) {
    state.connected = false;
    state.lastError = e.message || String(e);
    setTimeout(connectFeed, 2500);
  }
}

function getGames() {
  const named = [...state.games.values()].filter(g => g.home && g.away);

  // copia mercados de aliases para jogos nomeados
  for (const g of named) {
    for (const other of state.games.values()) {
      if (g.id === other.id) continue;
      if (!g.teamTotalOdd && other.teamTotalOdd) g.teamTotalOdd = other.teamTotalOdd;
      if (!g.teamTotalLine && other.teamTotalLine) g.teamTotalLine = other.teamTotalLine;
      if (!g.totalLine && other.totalLine) g.totalLine = other.totalLine;
      if (!g.homeLine && other.homeLine) g.homeLine = other.homeLine;
      if (!g.awayLine && other.awayLine) g.awayLine = other.awayLine;
      if (g.teamTotalOdd && (g.teamTotalLine || g.totalLine || g.homeLine)) break;
    }
  }

  return named
    .map(g => project({ ...g, competition: g.competition || "Superbet E-Sport Basquete", period: g.period || "Ao vivo" }))
    .filter(g => g.home && g.away)
    .sort((a, b) => ((b.teamTotalOdd ? 1 : 0) - (a.teamTotalOdd ? 1 : 0)) || ((b.teamTotalLine ? 1 : 0) - (a.teamTotalLine ? 1 : 0)) || ((b.totalProjection || 0) - (a.totalProjection || 0)) || ((b.ht || 0) - (a.ht || 0)))
    .slice(0, 160);
}

app.get("/health", (_, res) => {
  res.json({ ok: true, connected: state.connected, lastUpdate: state.lastUpdate, games: state.games.size, error: state.lastError });
});

app.get("/games", (_, res) => {
  const games = getGames();
  res.json({
    connected: state.connected,
    provider: "v31-worker-edition",
    games,
    debug: {
      feed: FEED_URL,
      connected: state.connected,
      lastUpdate: state.lastUpdate,
      lastError: state.lastError,
      reconnects: state.reconnects,
      bytes: state.bytes,
      roots: state.roots,
      objects: state.objects,
      markets: state.markets,
      cache: state.games.size,
      games: games.length
    }
  });
});

app.listen(PORT, () => {
  console.log(`E-Basket Worker rodando na porta ${PORT}`);
  connectFeed();
});
