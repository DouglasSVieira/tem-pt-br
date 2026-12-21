// Tem PT-BR? — ajudante (Cloudflare Worker + D1, plano grátis)
// Faz o que a página sozinha não faz:
//  1) Varre tradução de fã em várias fontes, pelo servidor (sem bloqueio de CORS):
//     Steam oficial (PT-BR oficial?), GitHub, guias da Steam, Steam Workshop
//     e Nexus Mods. Guia da Steam só entra como "possível" (conferência manual).
//  2) Achou tradução forte de alguém: guarda link + fonte e atualiza o status
//     do jogo pra todo mundo (sai da enquete, entra o selo com link).
//  3) Não achou: guarda "não encontrada na varredura de <data>" — nunca afirma
//     que não existe. Achado duvidoso vira "possível", sem trocar o selo sozinho.
//  4) Bônus do mesmo ajudante: voto contando de verdade entre pessoas,
//     ranking público só top 10 e listinha completa atrás de senha (ADMIN_KEY).
//
// Segredos (só no painel da Cloudflare, nunca no chat nem no código):
//  - ADMIN_KEY: senha inventada pelo Douglas pra ver a listinha completa.
//  - STEAM_API_KEY (opcional): chave gratuita da Steam dele; sem ela, o
//    Workshop fica como "conferindo" com link de busca pronto.

const ALLOWED_ORIGINS = [
  "https://douglassvieira.github.io",
  "http://localhost:8787",
  "http://127.0.0.1:8787",
];
const DIA_MS = 24 * 60 * 60 * 1000;
// Cache: "não encontrada"/"possível" revarre em 2 dias (tradução nova não
// espera uma semana); achado forte/oficial vale 7 dias. Correção manual do
// painel NUNCA é sobrescrita sozinha — só o Douglas muda, no painel.
function freshMs(row) {
  if (!row) return 0;
  if (row.fan_source === "painel") return Infinity;
  if (row.status === "not_found_in_scan" || row.status === "possible") return 2 * DIA_MS;
  return 7 * DIA_MS;
}
const PT_TERMS = ["pt-br", "ptbr", "português", "portugues", "tradução", "traducao", "brazilian portuguese"];
const SEQUEL_WORDS = ["2", "3", "4", "5", "ii", "iii", "iv", "v", "remake", "remaster", "definitive", "termina"];
// Palavra extra no TÍTULO que não é do jogo nem termo genérico de tradução
// rebaixa pra "possível": é assim que "Undertale Yellow" (fangame) ou
// "Fear & Hunger 2: Termina" não confirmam forte pro jogo errado.
const TITULO_OK = new Set(["pt", "br", "ptbr", "portugues", "portuguese", "brazilian", "brasil",
  "traducao", "translation", "traduzido", "mod", "mods", "patch", "fan", "completo", "completa",
  "complete", "full", "versao", "version", "atualizado", "atualizada", "update", "jogo", "game",
  "steam", "pc", "windows", "linux", "para", "de", "do", "da", "em", "the", "of", "a", "e"]);

// ---------- utilidades puras (testáveis) ----------
export function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function nameTokens(name) {
  return normalize(name).split(" ").filter((t) => t.length > 1 && !["the", "of", "a"].includes(t));
}

// Pontua um achado: título/descrição precisa citar o jogo E português/tradução.
// Retorna "strong" | "possible" | "no".
export function scoreMatch(gameName, title, description) {
  const hay = normalize(`${title} ${description || ""}`);
  const tokens = nameTokens(gameName);
  if (!tokens.length) return "no";
  const hits = tokens.filter((t) => hay.split(" ").includes(t)).length;
  const nameRatio = hits / tokens.length;
  const hasPt = PT_TERMS.some((t) => hay.includes(normalize(t)));
  if (!hasPt || nameRatio < 0.6) return "no";
  // Edição/continuação diferente do jogo pedido: só "possível", nunca troca o selo.
  const gameWords = new Set(normalize(gameName).split(" "));
  const extraSequel = SEQUEL_WORDS.some(
    (w) => hay.split(" ").includes(w) && !gameWords.has(w)
  );
  // Título com palavra extra suspeita (outro jogo/fangame/edição): "possível".
  // Token colado tipo "omoriptbr" vale: é o nome do jogo + termo de tradução.
  const extraTitulo = normalize(title).split(" ").some((w) => {
    if (!w || gameWords.has(w) || TITULO_OK.has(w)) return false;
    if (tokens.some((t) => w.startsWith(t) && TITULO_OK.has(w.slice(t.length)))) return false;
    if (tokens.some((t) => w.endsWith(t) && TITULO_OK.has(w.slice(0, -t.length)))) return false;
    return true;
  });
  if (nameRatio === 1 && !extraSequel && !extraTitulo) return "strong";
  return "possible";
}

export function decideStatus(findings) {
  const strong = findings.find((f) => f.strength === "strong");
  if (strong) return { status: "fan_found", best: strong };
  // Possível de guia/Workshop é do appid certo; o do GitHub pode ser de
  // outro jogo — guia primeiro na fila de conferência.
  const ordem = { guides: 0, workshop: 1, nexus: 2, github: 3 };
  const possible = findings.filter((f) => f.strength === "possible")
    .sort((a, b) => (ordem[a.source] ?? 9) - (ordem[b.source] ?? 9))[0];
  if (possible) return { status: "possible", best: possible };
  return { status: "not_found_in_scan", best: null };
}

export function hasOfficialPtBr(supportedLanguages) {
  const s = normalize(String(supportedLanguages || "").replace(/<[^>]+>/g, " "));
  return s.includes("portuguese brazil") || s.includes("portugues brasil");
}

// ---------- fontes ----------
async function fetchJson(url, opts = {}) {
  const { timeoutMs, ...rest } = opts;
  const r = await fetch(url, {
    ...rest,
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : rest.signal,
    headers: { "User-Agent": "tem-pt-br (Douglas S. Vieira)", ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function scanSteamOfficial(appid) {
  const data = await fetchJson(`https://store.steampowered.com/api/appdetails?appids=${appid}&l=brazilian`);
  const entry = data?.[String(appid)];
  if (!entry?.success) return { source: "steam", state: "error" };
  return {
    source: "steam",
    state: "ok",
    name: entry.data.name,
    officialPtBr: hasOfficialPtBr(entry.data.supported_languages),
  };
}

export async function scanGitHub(name) {
  // Consultas separadas e apertadas, 30 resultados cada: a consulta única
  // com OR voltava milhares de resultados e a tradução certa caía fora
  // dos 10 primeiros. Para na primeira que achar forte; se uma consulta
  // falhar (limite do GitHub), usa o que as outras trouxeram.
  const slug = normalize(name).replace(/ /g, "-");
  const queries = [
    `"${name}" pt-br in:name,description`,
    `"${name}" traducao in:name,description`,
    `${slug}-ptbr in:name`,
    `"${name}" portugues in:name,description`,
  ];
  const byLink = new Map();
  let algumaOk = false;
  let algumaFalhou = false;
  let feitas = 0;
  for (const query of queries) {
    feitas++;
    try {
      const data = await fetchJson(
        `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=30`,
        { headers: { Accept: "application/vnd.github+json" }, timeoutMs: 10000 }
      );
      algumaOk = true;
      for (const repo of data.items || []) {
        if (byLink.has(repo.html_url)) continue;
        const finding = {
          source: "github",
          title: repo.full_name,
          description: repo.description || "",
          link: repo.html_url,
          updatedAt: repo.pushed_at,
          // Pontua pelo nome do repositório, sem o dono (dono não é palavra suspeita).
          stars: repo.stargazers_count || 0,
          strength: scoreMatch(name, repo.name.replace(/[-_]/g, " "), repo.description),
        };
        if (finding.strength !== "no") byLink.set(repo.html_url, finding);
      }
      // Só para depois de 2 consultas: a primeira pode achar um forte
      // qualquer e esconder a tradução conhecida da segunda.
      if (feitas >= 2 && [...byLink.values()].some((f) => f.strength === "strong")) break;
    } catch { algumaFalhou = true; }
  }
  if (!algumaOk) throw new Error("GitHub não respondeu");
  const findings = [...byLink.values()].sort((a, b) =>
    (a.strength === b.strength ? 0 : a.strength === "strong" ? -1 : 1) ||
    (b.stars || 0) - (a.stars || 0) ||
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return { findings, complete: !algumaFalhou };
}

export async function scanSteamGuides(appid, name) {
  // Guias da Steam: muita tradução brasileira mora em guia de instalação.
  // Achado aqui entra SEMPRE como "possível" (guia pode ser de outra
  // versão/edição) — quem confirma é o Douglas no painel.
  const searchLink = `https://steamcommunity.com/app/${appid}/guides/?searchText=${encodeURIComponent("tradução português")}&browsefilter=toprated&requiredtags%5B%5D=-1`;
  try {
    const r = await fetch(searchLink, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; tem-pt-br)" },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const html = await r.text();
    const findings = [];
    const seen = new Set();
    for (const m of html.matchAll(/sharedfiles\/filedetails\/\?id=(\d+)[^>]*>([\s\S]*?)<\/a>/g)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      const texto = m[2].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
      if (!texto) continue;
      const strength = scoreMatch(name, texto, "");
      if (strength === "no") continue;
      findings.push({
        source: "guides",
        title: texto.slice(0, 160),
        description: "Guia da Steam — conferir se é deste jogo/versão antes de confirmar.",
        link: `https://steamcommunity.com/sharedfiles/filedetails/?id=${m[1]}`,
        updatedAt: null,
        strength: "possible",
      });
      if (findings.length >= 5) break;
    }
    return { state: "ok", findings, searchLink };
  } catch {
    return { state: "checking", findings: [], searchLink };
  }
}

export async function scanWorkshop(env, appid, name) {
  if (!env.STEAM_API_KEY) {
    return { state: "checking", findings: [], searchLink: `https://steamcommunity.com/workshop/browse/?appid=${appid}&searchtext=${encodeURIComponent("português tradução pt-br")}` };
  }
  const params = new URLSearchParams({
    key: env.STEAM_API_KEY, query_type: "1", page: "1", cursor: "*",
    numperpage: "20", appid: String(appid),
    search_text: "português tradução pt-br", filetype: "0",
    return_short_description: "true",
  });
  const data = await fetchJson(`https://api.steampowered.com/IPublishedFileService/QueryFiles/v1/?${params}`);
  const files = data?.response?.publishedfiledetails || [];
  const findings = files.map((f) => ({
    source: "workshop",
    title: f.title,
    description: f.short_description || f.file_description || "",
    link: `https://steamcommunity.com/sharedfiles/filedetails/?id=${f.publishedfileid}`,
    updatedAt: f.time_updated ? new Date(f.time_updated * 1000).toISOString() : null,
    strength: scoreMatch(name, f.title, f.short_description),
  })).filter((f) => f.strength !== "no");
  return { state: "ok", findings };
}

export async function scanNexus(name) {
  // GraphQL público do Nexus (sem chave). Se a fonte recusar/mudar, o estado
  // fica "checking" com busca pronta — nunca "não tem".
  const searchLink = `https://www.nexusmods.com/games?keyword=${encodeURIComponent(name)}`;
  try {
    const query = `query($term:String!){ mods(filter:{name:{value:$term,op:WILDCARD}},count:10){ nodes{ name summary modId game{ domainName name } } } }`;
    const data = await fetchJson("https://api.nexusmods.com/v2/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { term: `*${name}*` } }),
      timeoutMs: 8000,
    });
    const nodes = data?.data?.mods?.nodes || [];
    // Auditoria 21/12: a consulta do Nexus responde lista vazia mesmo
    // existindo o mod (ex.: Blue Prince). Vazio aqui NÃO é "conferido":
    // fica "checking" com link de busca, nunca marca como conferido.
    if (!nodes.length) return { state: "checking", findings: [], searchLink };
    const findings = nodes.map((m) => ({
      source: "nexus",
      title: m.name,
      description: m.summary || "",
      link: `https://www.nexusmods.com/${m.game?.domainName}/mods/${m.modId}`,
      updatedAt: null,
      strength: scoreMatch(name, `${m.game?.name || ""} ${m.name}`, m.summary),
    })).filter((f) => f.strength !== "no");
    return { state: "ok", findings, searchLink };
  } catch {
    return { state: "checking", findings: [], searchLink };
  }
}

// ---------- varredura completa + persistência ----------
async function scanGame(env, appid, name, persist = true) {
  const sources = {};
  let officialPtBr = null;
  let realName = name;
  try {
    const steam = await scanSteamOfficial(appid);
    sources.steam = steam.state;
    if (steam.state === "ok") { officialPtBr = steam.officialPtBr; realName = steam.name || name; }
  } catch { sources.steam = "error"; }

  const findings = [];
  try {
    const gh = await scanGitHub(realName);
    findings.push(...gh.findings);
    sources.github = gh.complete ? "ok" : "checking";
  } catch { sources.github = "error"; }

  const guides = await scanSteamGuides(appid, realName);
  sources.guides = guides.state;
  findings.push(...guides.findings);

  const workshop = await scanWorkshop(env, appid, realName).catch(() => ({ state: "error", findings: [] }));
  sources.workshop = workshop.state;
  findings.push(...(workshop.findings || []));

  const nexus = await scanNexus(realName);
  sources.nexus = nexus.state;
  findings.push(...nexus.findings);

  const decided = officialPtBr
    ? { status: "official", best: null }
    : decideStatus(findings);

  const record = {
    appid: Number(appid),
    name: realName,
    status: decided.status,
    fan_link: decided.best?.link || null,
    fan_source: decided.best?.source || null,
    fan_title: decided.best?.title || null,
    evidence: JSON.stringify({ sources, findings, guidesSearch: guides.searchLink || null, workshopSearch: workshop.searchLink || null, nexusSearch: nexus.searchLink || null }),
    checked_at: new Date().toISOString(),
  };
  if (persist) await env.DB.prepare(
    `INSERT INTO games (appid,name,status,fan_link,fan_source,fan_title,evidence,checked_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
     ON CONFLICT(appid) DO UPDATE SET name=?2,status=?3,fan_link=?4,fan_source=?5,fan_title=?6,evidence=?7,checked_at=?8`
  ).bind(record.appid, record.name, record.status, record.fan_link, record.fan_source, record.fan_title, record.evidence, record.checked_at).run();
  return record;
}

// ---------- HTTP ----------
function cors(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Admin-Key",
    "Content-Type": "application/json; charset=utf-8",
  };
}
const json = (request, obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors(request), "Cache-Control": "no-store" },
  });

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}


function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a || ""));
  const eb = new TextEncoder().encode(String(b || ""));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}
async function sessionSignature(env, expiry) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("painel:" + expiry));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function isAdmin(request, env) {
  if (!env.ADMIN_KEY) return false;
  if (timingSafeEqual(request.headers.get("X-Admin-Key"), env.ADMIN_KEY)) return true;
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)painel_sess=([0-9]+)\.([0-9a-f]+)/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return timingSafeEqual(m[2], await sessionSignature(env, m[1]));
}
const LOGIN_HTML = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Painel — Tem PT-BR?</title>
<style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0b0f14;color:#f4f7fb;font:19px/1.5 system-ui,Arial,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px}
.card{background:#151d27;border:2px solid #33465e;border-radius:18px;padding:22px;width:min(430px,100%)}h1{font-size:27px;margin:0 0 8px}
p{color:#b9c6d6}label{font-weight:700}input,button{width:100%;min-height:58px;border-radius:14px;font:700 19px system-ui,Arial;margin-top:10px}
input{border:2px solid #33465e;background:#0e141d;color:#f4f7fb;padding:12px}button{border:2px solid #ffb020;background:#ffb020;color:#161006;cursor:pointer}
.erro{color:#ff6b6b;font-weight:700}</style></head><body>
<form class="card" method="POST" action="/painel/login"><h1>🔒 Painel do Douglas</h1>
<p>Área só do Douglas. Sem a senha, nada do painel aparece aqui.</p>
<label for="senha">Senha</label><input id="senha" name="senha" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Entrar</button><p class="erro" id="erro"></p></form>
<script>if(new URLSearchParams(location.search).has("erro"))document.getElementById("erro").textContent="Senha inválida.";</script>
</body></html>`;
const htmlHeaders = { "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://api.github.com" };
const PAINEL_HTML = "<!DOCTYPE html>\n<html lang=\"pt-BR\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex,nofollow\">\n<title>Painel do Douglas — Tem PT-BR?</title>\n<style>\n:root{color-scheme:dark;--bg:#0b0f14;--card:#151d27;--card2:#1c2836;--txt:#f4f7fb;--mut:#b9c6d6;--acc:#ffb020;--ok:#35d07f;--bad:#ff6b6b;--info:#4cc3ff;--line:#33465e}\n*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:19px/1.5 system-ui,Arial,sans-serif}\nheader{position:sticky;top:0;background:#0b0f14f2;padding:14px 16px;border-bottom:2px solid var(--line);z-index:5}\nh1{font-size:28px;margin:0}h2{font-size:24px;margin:0 0 10px}h3{font-size:21px;margin:14px 0 6px}\n.sub{color:var(--mut);margin:4px 0 0}main{max-width:900px;margin:auto;padding:16px}\nnav{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}\nbutton,a.btn{min-height:58px;border:2px solid var(--line);border-radius:14px;background:var(--card2);color:var(--txt);font:700 19px system-ui,Arial;padding:12px 16px;cursor:pointer;text-align:center;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}\nbutton:active,a.btn:active{transform:scale(.98)}button.primary{background:var(--acc);color:#161006;border-color:var(--acc)}\nbutton.danger{background:#5a1d1d;border-color:var(--bad)}button:disabled{opacity:.45}\n.card{background:var(--card);border:2px solid var(--line);border-radius:18px;padding:18px;margin:16px 0}\n.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}\n.num{font-size:38px;font-weight:900}.lab{color:var(--mut)}\ninput,select,textarea{width:100%;min-height:58px;border-radius:14px;border:2px solid var(--line);background:#0e141d;color:var(--txt);font:19px system-ui,Arial;padding:12px;margin:6px 0 12px}\nlabel{font-weight:700}.hint{color:var(--mut)}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--acc)}\n.row{display:flex;gap:10px;flex-wrap:wrap}.row>*{flex:1}\nul{list-style:none;padding:0;margin:0}li{border-top:1px solid var(--line);padding:13px 2px}\n.badge{display:inline-block;border:2px solid var(--line);border-radius:999px;padding:2px 11px;font-weight:800;font-size:16px;margin:3px 4px 3px 0}\n.b-ok{color:var(--ok)}.b-fan{color:var(--info)}.b-sem{color:var(--acc)}.b-poss{color:#d7a6ff}\na{color:var(--info)}small{color:var(--mut)}pre{white-space:pre-wrap;word-break:break-word;background:#0e141d;border:1px solid var(--line);border-radius:12px;padding:12px;font-size:16px}\n.hidden{display:none}.check{display:flex;gap:12px;align-items:flex-start;font-weight:700;margin:12px 0}\n.check input{width:30px;height:30px;flex:0 0 auto;margin:2px 0}\n</style>\n</head>\n<body>\n<header><h1>🔒 Painel do Douglas</h1><p class=\"sub\">Tem PT-BR? — só teu. Testar aqui <strong>não mexe</strong> na ferramenta das pessoas.</p></header>\n<main>\n<section class=\"card\" id=\"login\">\n<h2>Entrar</h2>\n<p class=\"hint\">Tu já entrou com tua senha. A sessão dura 12 horas neste aparelho; pra sair, fecha e usa /painel/logout. Se a lista não carregar, digita a senha aqui de novo.</p>\n<label for=\"senha\">Senha do painel</label>\n<input id=\"senha\" type=\"password\" autocomplete=\"current-password\" placeholder=\"Tua senha\">\n<button class=\"primary\" id=\"entrar\" style=\"width:100%\">Entrar e carregar</button>\n<p id=\"login-msg\" role=\"status\"></p>\n</section>\n\n<nav id=\"menu\" class=\"hidden\">\n<button data-ir=\"comparar\">Público x só eu</button><button data-ir=\"resumo\">Resumo</button><button data-ir=\"lista\">Lista completa</button>\n<button data-ir=\"testar\">Testar jogo</button><button data-ir=\"conferir\">Sem PT-BR / fã</button>\n<button data-ir=\"possiveis\">⚠ Possíveis pra conferir (<span id=\"n-possiveis\">0</span>)</button><button data-ir=\"pedidos\">Pedidos</button><button data-ir=\"aplicar\">Aplicar correção</button>\n</nav>\n\n<section class=\"card\" id=\"comparar\">\n<h2>O que o público vê x o que só eu vejo</h2>\n<p class=\"hint\">Conferido como visitante, sem senha, em 21/12/2026: o público vê o mesmo catálogo de <span class=\"n-total\">101</span> jogos (<span class=\"n-oficial\">83</span> oficial, <span class=\"n-fan\">11</span> fã, <span class=\"n-sem\">7</span> sem PT-BR; números calculados do catálogo + correções do ajudante) e só o top 10 do ranking. A lista completa sem senha responde “senha inválida”.</p>\n<div class=\"grid\">\n<div class=\"card\" style=\"margin:0\"><h3>👀 Público vê</h3><div id=\"visao-publica\"><p class=\"hint\">Carregando ranking público…</p></div></div>\n<div class=\"card\" style=\"margin:0\"><h3>🔒 Só eu vejo</h3><div id=\"visao-privada\"><p class=\"hint\">Entra com a senha: aqui aparece a lista completa, todos os votos e status.</p></div></div>\n</div>\n<h3>Modo teste de voto (não conta)</h3>\n<p class=\"hint\">Simula o voto só nesta tela, com selo de teste. <strong>Nada é enviado e o ranking de verdade não muda.</strong></p>\n<label for=\"sim-jogo\">Jogo pra simular</label><select id=\"sim-jogo\"></select>\n<div class=\"row\"><button id=\"sim-votar\">Simular voto de teste</button><button id=\"sim-limpar\">Limpar simulação</button></div>\n<div id=\"sim-resultado\"></div>\n<h3>Limpeza do voto de teste</h3>\n<p class=\"warn\" id=\"limpeza-estado\">Conferindo o ranking público ao vivo… A limpeza abaixo só apaga o voto de teste do Blue Prince se ele continuar sendo o único voto do jogo, e só com tua confirmação na tela.</p>\n<label class=\"check\"><input type=\"checkbox\" id=\"limpar-confirma\"><span>Esse voto foi meu teste e quero apagar ele do ranking público.</span></label>\n<button class=\"danger\" id=\"limpar-voto\" style=\"width:100%\">Apagar voto de teste do Blue Prince</button>\n<div id=\"limpar-msg\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"resumo\">\n<h2>Resumo</h2><div class=\"grid\" id=\"cards\"></div>\n<h3>Votos e ranking ao vivo</h3><div id=\"ranking\"><p class=\"hint\">Entra com a senha pra carregar.</p></div>\n<div class=\"row\"><button id=\"recarregar\">↻ Recarregar tudo</button>\n<a class=\"btn\" href=\"https://douglassvieira.github.io/tem-pt-br/\" target=\"_blank\" rel=\"noopener\">Abrir ferramenta pública</a></div>\n</section>\n\n<section class=\"card hidden\" id=\"lista\">\n<h2>Lista completa privada</h2>\n<p class=\"hint\">Todos os jogos que o ajudante conhece, com votos e status. O público só vê o top 10.</p>\n<input id=\"busca-lista\" type=\"search\" placeholder=\"Buscar jogo na lista completa\">\n<div id=\"lista-completa\"><p class=\"hint\">Nada carregado ainda.</p></div>\n</section>\n\n<section class=\"card hidden\" id=\"testar\">\n<h2>Testar busca de tradução</h2>\n<p class=\"hint\"><strong>Teste não publica nada.</strong> Ele só mostra o que a varredura acharia. Pra valer pra todo mundo, usa “Aplicar correção” depois e confirma.</p>\n<label for=\"teste-nome\">Nome do jogo</label><input id=\"teste-nome\" placeholder=\"Ex.: DELTARUNE\">\n<label for=\"teste-appid\">Appid da Steam</label><input id=\"teste-appid\" inputmode=\"numeric\" placeholder=\"Ex.: 1671210\">\n<button class=\"primary\" id=\"rodar-teste\" style=\"width:100%\">Testar sem publicar</button>\n<div id=\"teste-resultado\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"conferir\">\n<h2>Conferir catálogo</h2>\n<p class=\"hint\">Catálogo público (números calculados do catálogo + correções do ajudante, atualizam sozinhos): <span class=\"n-total\">101</span> jogos — <span class=\"n-oficial\">83</span> com PT-BR oficial, <span class=\"n-fan\">11</span> com tradução de fã, <span class=\"n-sem\">7</span> sem PT-BR oficial e sem fã encontrada na varredura.</p>\n<div class=\"row\"><button data-filtro=\"sem\">Sem PT-BR (<span class=\"n-sem\">7</span>)</button><button data-filtro=\"fan\">Tradução de fã (<span class=\"n-fan\">11</span>)</button><button data-filtro=\"oficial\">Oficial (<span class=\"n-oficial\">83</span>)</button></div>\n<input id=\"busca-catalogo\" type=\"search\" placeholder=\"Buscar no catálogo\">\n<div id=\"catalogo\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"possiveis\">\n<h2>⚠ Fila de possíveis pra conferir</h2>\n<p class=\"hint\">Achado que a varredura <strong>não confirmou sozinha</strong> (pode ser outra edição/continuação) e correção manual tua que vale conferir se é do jogo certo. Nada aqui trocou selo sozinho: abre o link, confere se é <strong>deste jogo mesmo</strong> e aí confirma em “Aplicar correção” — ou clica em <strong>Revarrer agora</strong> pra varredura nova decidir e publicar (isso desfaz registro manual errado).</p>\n<div id=\"fila-possiveis\"><p class=\"hint\">Entra com a senha pra carregar.</p></div>\n<div id=\"fila-msg\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"pedidos\">\n<h2>Fila de pedidos</h2>\n<p class=\"hint\">Pedidos que as pessoas fizeram pelo botão “Pedir um jogo” (GitHub Issues).</p>\n<button id=\"carregar-pedidos\" style=\"width:100%\">Carregar pedidos</button>\n<div id=\"pedidos-lista\"></div>\n<p><a href=\"https://github.com/DouglasSVieira/tem-pt-br/issues\" target=\"_blank\" rel=\"noopener\">Abrir pedidos no GitHub</a></p>\n</section>\n\n<section class=\"card hidden\" id=\"aplicar\">\n<h2>Aplicar correção na ferramenta pública</h2>\n<p class=\"warn\"><strong>Esta é a única parte que mexe pra todo mundo.</strong> Só aplica depois de tu marcar a confirmação e confirmar de novo.</p>\n<label for=\"ap-nome\">Nome do jogo</label><input id=\"ap-nome\">\n<label for=\"ap-appid\">Appid</label><input id=\"ap-appid\" inputmode=\"numeric\">\n<label for=\"ap-status\">Status novo</label>\n<select id=\"ap-status\">\n<option value=\"fan_found\">Tradução de fã encontrada</option>\n<option value=\"official\">PT-BR oficial</option>\n<option value=\"possible\">Possível tradução (conferir)</option>\n<option value=\"not_found_in_scan\">Sem PT-BR / não encontrada na varredura</option>\n</select>\n<label for=\"ap-link\">Link da tradução (se houver)</label><input id=\"ap-link\" inputmode=\"url\" placeholder=\"https://…\">\n<label class=\"check\"><input type=\"checkbox\" id=\"ap-confirma\"><span>Eu conferi e quero aplicar isso na ferramenta pública.</span></label>\n<button class=\"danger\" id=\"aplicar-btn\" style=\"width:100%\">Aplicar correção</button>\n<div id=\"aplicar-msg\"></div>\n</section>\n<p class=\"hint\">Painel separado da ferramenta pública. Se algo aqui der erro, o site das pessoas continua no ar do mesmo jeito.</p>\n</main>\n<script>\nvar DADOS={\"catalogo\":[{\"appid\":251570,\"nome\":\"7 Days to Die\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":3709690,\"nome\":\"ACCIDENTALLY\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":7},{\"appid\":813230,\"nome\":\"ANIMAL WELL\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2487060,\"nome\":\"Anonymous Hacker Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":1874880,\"nome\":\"Arma Reforger\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":3751950,\"nome\":\"Assassin's Creed Black Flag Resynced\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2840770,\"nome\":\"Avatar: Frontiers of Pandora™\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2379780,\"nome\":\"Balatro\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1086940,\"nome\":\"Baldur's Gate 3\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":2375780,\"nome\":\"Beam Eye Tracker\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":13},{\"appid\":284160,\"nome\":\"BeamNG.drive\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":13},{\"appid\":2155320,\"nome\":\"BlackThorne Keep\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":2},{\"appid\":1774880,\"nome\":\"Blight: Survival\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":16},{\"appid\":1569580,\"nome\":\"Blue Prince\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":1942280,\"nome\":\"Brotato\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":15190,\"nome\":\"Brothers in Arms: Road to Hill 30™\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1588550,\"nome\":\"Cairn\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":504230,\"nome\":\"Celeste\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":2231020,\"nome\":\"Chronicles: Medieval\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":1479730,\"nome\":\"Commandos: Origins\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1677280,\"nome\":\"Company of Heroes 3\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":1621690,\"nome\":\"Core Keeper\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":3321460,\"nome\":\"Crimson Desert Enhanced\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":368340,\"nome\":\"CrossCode\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1313140,\"nome\":\"Cult of the Lamb\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1091500,\"nome\":\"Cyberpunk 2077\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":19},{\"appid\":1868140,\"nome\":\"DAVE THE DIVER\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":588650,\"nome\":\"Dead Cells\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":548430,\"nome\":\"Deep Rock Galactic\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":5246700,\"nome\":\"Defilade\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":2010030,\"nome\":\"Denizen\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2152500,\"nome\":\"Dig In\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":7},{\"appid\":632470,\"nome\":\"Disco Elysium - The Final Cut\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":322330,\"nome\":\"Don't Starve Together\",\"ptbr\":false,\"ptpt\":true,\"idiomas\":12},{\"appid\":1239080,\"nome\":\"Door Kickers 2: Task Force North\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":742120,\"nome\":\"DRAGON QUEST® XI: Echoes of an Elusive Age™ - Digital Edition of Light\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1708850,\"nome\":\"Drug Dealer Simulator 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":534380,\"nome\":\"Dying Light 2 Stay Human: Reloaded Edition\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":17},{\"appid\":3008130,\"nome\":\"Dying Light: The Beast\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":17},{\"appid\":1245620,\"nome\":\"ELDEN RING\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":427520,\"nome\":\"Factorio\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":30},{\"appid\":1002300,\"nome\":\"Fear & Hunger\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":2884190,\"nome\":\"Fight School Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":2909400,\"nome\":\"FINAL FANTASY VII REBIRTH\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1462040,\"nome\":\"FINAL FANTASY VII REMAKE INTERGRADE\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":505460,\"nome\":\"Foxhole\",\"ptbr\":false,\"ptpt\":true,\"idiomas\":6},{\"appid\":4434550,\"nome\":\"GAME CHAT TRANSLATOR\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":10},{\"appid\":271590,\"nome\":\"Grand Theft Auto V Legacy\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":4557160,\"nome\":\"Guilty or Not\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":2980270,\"nome\":\"HackHub - Ultimate Hacker Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":30},{\"appid\":1145360,\"nome\":\"Hades\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1145350,\"nome\":\"Hades II\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":553850,\"nome\":\"HELLDIVERS™ 2\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":990080,\"nome\":\"Hogwarts Legacy\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":367520,\"nome\":\"Hollow Knight\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2677660,\"nome\":\"Indiana Jones and the Great Circle\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1092790,\"nome\":\"Inscryption\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1426210,\"nome\":\"It Takes Two\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":3585800,\"nome\":\"Keep Digging\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":6},{\"appid\":2109770,\"nome\":\"Kingmakers\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":10},{\"appid\":1122690,\"nome\":\"Last Stop\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1966720,\"nome\":\"Lethal Company\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":2072450,\"nome\":\"Like a Dragon: Infinite Wealth\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2417610,\"nome\":\"METAL GEAR SOLID Δ: SNAKE EATER\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2475490,\"nome\":\"Mouthwashing\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":16},{\"appid\":921570,\"nome\":\"OCTOPATH TRAVELER™\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":9},{\"appid\":1150690,\"nome\":\"OMORI\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":4},{\"appid\":753640,\"nome\":\"Outer Wilds\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1623730,\"nome\":\"Palworld\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":1205520,\"nome\":\"Pentiment\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1687950,\"nome\":\"Persona 5 Royal\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":9},{\"appid\":2938460,\"nome\":\"Police Chief Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":18},{\"appid\":3768320,\"nome\":\"Police Simulator: Patrol Officers: Contraband Expansion\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":620,\"nome\":\"Portal 2\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":27},{\"appid\":108600,\"nome\":\"Project Zomboid\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":24},{\"appid\":3241660,\"nome\":\"R.E.P.O.\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":21},{\"appid\":1174180,\"nome\":\"Red Dead Redemption 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":653530,\"nome\":\"Return of the Obra Dinn\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":294100,\"nome\":\"RimWorld\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":24},{\"appid\":632360,\"nome\":\"Risk of Rain 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":526870,\"nome\":\"Satisfactory\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1244090,\"nome\":\"Sea of Stars: Sunset Edition\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1262350,\"nome\":\"SIGNALIS\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":8},{\"appid\":1548850,\"nome\":\"Six Days in Fallujah\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":11},{\"appid\":646570,\"nome\":\"Slay the Spire\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":1326470,\"nome\":\"Sons Of The Forest\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":1774580,\"nome\":\"STAR WARS Jedi: Survivor™\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":413150,\"nome\":\"Stardew Valley\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1716740,\"nome\":\"Starfield\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":3160880,\"nome\":\"Tavern Legends\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":5},{\"appid\":105600,\"nome\":\"Terraria\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":2623190,\"nome\":\"The Elder Scrolls IV: Oblivion Remastered\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":2531310,\"nome\":\"The Last of Us™ Part II Remastered\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":25},{\"appid\":292030,\"nome\":\"The Witcher 3: Wild Hunt — Remastered\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":18},{\"appid\":1493440,\"nome\":\"TORMENTOR\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":391540,\"nome\":\"Undertale\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":1627840,\"nome\":\"Universe For Sale\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":8},{\"appid\":892970,\"nome\":\"Valheim\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1794680,\"nome\":\"Vampire Survivors\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":424030,\"nome\":\"War of Rights\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":1235140,\"nome\":\"Yakuza: Like a Dragon\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11}],\"fa\":{\"1569580\":{\"selo\":\"Tradução de fã em andamento\",\"autor\":\"DreamerBoyl (Nexus Mods, beta, atualizada em 06/12/2026)\",\"link\":\"https://www.nexusmods.com/blueprince/mods/34\",\"nota\":\"Em beta: F8 alterna entre português e inglês; nomes dos cômodos em inglês de propósito. Conferida em 21/12/2026.\"},\"15190\":{\"selo\":\"Tradução de fã lançada\",\"autor\":\"GameVicio (v1.05, 17/06/2010)\",\"link\":\"https://www.centraldetraducoes.net.br/2009/03/traducao-do-brothers-in-arms-road-to-hill-30-pc.html\",\"nota\":\"Tradução antiga, de 2010: a compatibilidade com a versão atual da Steam não foi confirmada.\"},\"322330\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"mod de cliente no Workshop da Steam (atualizado em 18/12/2026)\",\"link\":\"https://steamcommunity.com/sharedfiles/filedetails/?id=2785731953\",\"nota\":\"Oficialmente só tem português de Portugal; a tradução de fã brasileira é completa e está atualizada.\"},\"368340\":{\"selo\":\"Tradução de fã lançada\",\"autor\":\"CrossCode Brasil (RookieBr-2, v1.4.0)\",\"link\":\"https://github.com/RookieBr-2/CrossCode-Brasil-CCloader/releases/download/1.4.0/CrossCode-Brasil.ccmod\",\"nota\":\"Completude (jogo base + DLC) não confirmada na varredura.\"},\"391540\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"tradução 100% (~2016)\",\"link\":\"https://steamcommunity.com/app/391540/discussions/0/364041776196486345/\",\"nota\":\"Completa, mas antiga: comentários relatam que pode não funcionar na versão recente sem downgrade — compatibilidade atual não verificada.\"},\"1150690\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"OMORI Brasil (GitHub)\",\"link\":\"https://github.com/GabrielZarpellon/omoriptbr\",\"nota\":\"Completa/lançada, com ressalva de possíveis bugs.\"},\"1262350\":{\"selo\":\"Tradução de fã — ver guia\",\"autor\":\"guia de instalação PT-BR na Steam\",\"link\":\"https://steamcommunity.com/app/1262350/\",\"nota\":\"Existe guia de instalação da tradução PT-BR na Steam; a completude não foi confirmada na varredura.\"},\"1627840\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"Douglas S. Vieira (v1.0.2, 15/12/2026)\",\"link\":\"https://github.com/DouglasSVieira/Universe-for-Sale-PTBR-Translation\",\"nota\":\"Completa e testada.\"},\"1687950\":{\"selo\":\"Tradução de fã em andamento\",\"autor\":\"projetos no Nexus Mods (FB Traduções refazendo do zero)\",\"link\":\"https://www.nexusmods.com/games/persona5royal/mods?categoryName=Miscellaneous\",\"nota\":\"Em andamento: existem projetos publicados, mas a completude não foi confirmada.\"},\"5246700\":{\"selo\":\"Tradução de fã em andamento\",\"autor\":\"ZenkayMods (v2.2.1, atualizada em 17/12/2026)\",\"link\":\"https://www.nexusmods.com/defilade/mods/64\",\"nota\":\"Em andamento/beta: menus, rádio, balões, relatórios e mais de 12.000 textos; a dublagem continua em inglês. Requer o DefiladeSE.\"}},\"counts\":{\"total\":101,\"oficial\":83,\"fan\":10,\"sem\":8}};\nvar API=location.hostname.endsWith(\"workers.dev\")?location.origin:\"https://tem-pt-br-ajudante.cavalhero608.workers.dev\";\nvar senha=\"\",listaPrivada=[],ultimoTeste=null,filtroCatalogo=\"sem\";\nfunction $(id){return document.getElementById(id)}\nfunction esc(s){return String(s==null?\"\":s).replace(/[&<>\"']/g,function(c){return{\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]})}\nfunction rotuloStatus(s){return{official:\"PT-BR oficial\",fan_found:\"Tradução de fã\",possible:\"Possível — conferir\",not_found_in_scan:\"Não encontrada na varredura\"}[s]||s}\nfunction classeStatus(s){return s===\"official\"?\"b-ok\":s===\"fan_found\"?\"b-fan\":s===\"possible\"?\"b-poss\":\"b-sem\"}\nasync function api(caminho,opts){\n opts=opts||{};opts.headers=Object.assign({},opts.headers||{});\n if(senha)opts.headers[\"X-Admin-Key\"]=senha;\n if(opts.body)opts.headers[\"Content-Type\"]=\"application/json\";\n opts.cache=\"no-store\";\n var r=await fetch(API+caminho,opts);\n var dados=null;try{dados=await r.json()}catch(e){}\n if(!r.ok){var err=new Error((dados&&dados.error)||(\"HTTP \"+r.status));err.status=r.status;throw err}\n return dados;\n}\nfunction mostrarTudo(){\n [\"menu\",\"resumo\",\"lista\",\"testar\",\"conferir\",\"possiveis\",\"pedidos\",\"aplicar\"].forEach(function(id){$(id).classList.remove(\"hidden\")});\n}\nfunction tipoCatalogo(g){\n var corr=listaPrivada.find(function(x){return String(x.appid)===String(g.appid)});\n /* Mesma regra da pagina publica, pra as duas telas concordarem sempre:\n    correção manual tua (fan_source painel) decide o selo; varredura\n    automatica so sobe (official/fan_found), nunca derruba o catalogo. */\n if(corr&&corr.fan_source===\"painel\"){\n  if(corr.status===\"official\")return \"oficial\";\n  if(corr.status===\"fan_found\")return \"fan\";\n  return \"sem\";\n }\n if(corr&&corr.status===\"official\")return \"oficial\";\n if(g.ptbr)return \"oficial\";\n if(DADOS.fa[g.appid])return \"fan\";\n if(corr&&corr.status===\"fan_found\")return \"fan\";\n return \"sem\";\n}\nfunction contagens(){\n var c={total:DADOS.catalogo.length,oficial:0,fan:0,sem:0};\n DADOS.catalogo.forEach(function(g){c[tipoCatalogo(g)]++});\n return c;\n}\nfunction cards(extra){\n var c=contagens();\n var html=[[\"Catálogo\",c.total],[\"PT-BR oficial\",c.oficial],[\"Tradução de fã\",c.fan],[\"Sem PT-BR\",c.sem]]\n  .map(function(x){return '<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+x[1]+'</div><div class=\"lab\">'+x[0]+'</div></div>'}).join(\"\");\n if(extra)html+=extra;\n $(\"cards\").innerHTML=html;\n document.querySelectorAll(\".n-total\").forEach(function(el){el.textContent=c.total});\n document.querySelectorAll(\".n-oficial\").forEach(function(el){el.textContent=c.oficial});\n document.querySelectorAll(\".n-fan\").forEach(function(el){el.textContent=c.fan});\n document.querySelectorAll(\".n-sem\").forEach(function(el){el.textContent=c.sem});\n}\nfunction desenharRanking(r){\n if(!r||!r.top10){$(\"ranking\").innerHTML='<p class=\"bad\">Ranking não carregou.</p>';return}\n $(\"ranking\").innerHTML=\"<p>Total de votos: <strong>\"+esc(r.total_votes)+\"</strong></p>\"+\n  (r.top10.length?\"<ul>\"+r.top10.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> — \"+esc(g.votes)+\" voto(s) (\"+esc(g.percent)+\"%)<br><small>appid \"+esc(g.appid)+\"</small></li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum voto ainda.</p>');\n}\nfunction desenharLista(){\n var q=$(\"busca-lista\").value.toLowerCase();\n var jogos=listaPrivada.filter(function(g){return !q||String(g.name).toLowerCase().includes(q)});\n $(\"lista-completa\").innerHTML=jogos.length?\"<ul>\"+jogos.map(function(g){\n  return \"<li><strong>\"+esc(g.name)+\"</strong> <span class='badge \"+classeStatus(g.status)+\"'>\"+esc(rotuloStatus(g.status))+\"</span><br>\"+\n  esc(g.votes||0)+\" voto(s) · appid \"+esc(g.appid)+\n  (g.fan_link?'<br><a href=\"'+esc(g.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradução</a>':\"\")+\n  (g.checked_at?\"<br><small>Conferido em \"+esc(g.checked_at)+\"</small>\":\"\")+\n  '<br><button data-revarrer=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.name)+'\">↻ Revarrer agora</button></li>'}).join(\"\")+\"</ul>\"\n  :'<p class=\"hint\">Nenhum jogo nessa busca.</p>';\n document.querySelectorAll(\"[data-revarrer]\").forEach(function(b){b.onclick=function(){revarrer(b.dataset.revarrer,b.dataset.nome)}});\n}\nfunction desenharFila(){\n var fila=listaPrivada.filter(function(g){return g.status===\"possible\"||(g.status===\"fan_found\"&&g.fan_source===\"painel\")});\n $(\"n-possiveis\").textContent=fila.length;\n if(!fila.length){$(\"fila-possiveis\").innerHTML='<p class=\"ok\">Nenhum possível esperando conferência. 🎉</p>';return}\n $(\"fila-possiveis\").innerHTML=\"<ul>\"+fila.map(function(g){\n  var manual=g.status===\"fan_found\";\n  var busca=\"https://www.google.com/search?q=\"+encodeURIComponent('\"'+g.name+'\" tradução pt-br (site:tribogamer.com OR site:centraldetraducoes.net.br OR site:pkgtraducoes.com.br OR site:gamevicio.com)');\n  return \"<li><strong>\"+esc(g.name)+\"</strong> <span class='badge \"+classeStatus(g.status)+\"'>\"+esc(manual?\"Correção manual tua — confere se é deste jogo\":\"Possível — conferir\")+\"</span><br>\"+\n  \"<small>appid \"+esc(g.appid)+(g.fan_title?\" · achado: \"+esc(g.fan_title):\"\")+\"</small>\"+\n  (g.fan_link?'<br><a href=\"'+esc(g.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir o achado pra conferir</a>':\"\")+\n  '<br><a href=\"'+esc(busca)+'\" target=\"_blank\" rel=\"noopener\">Procurar nos sites de tradução</a>'+\n  '<div class=\"row\"><button data-fila-revarrer=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.name)+'\">↻ Revarrer agora e publicar</button>'+\n  '<button data-fila-preparar=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.name)+'\" data-link=\"'+esc(g.fan_link||\"\")+'\">Preparar correção</button></div></li>'}).join(\"\")+\"</ul>\";\n document.querySelectorAll(\"[data-fila-revarrer]\").forEach(function(b){b.onclick=function(){revarrer(b.dataset.filaRevarrer,b.dataset.nome)}});\n document.querySelectorAll(\"[data-fila-preparar]\").forEach(function(b){b.onclick=function(){\n  $(\"ap-nome\").value=b.dataset.nome;$(\"ap-appid\").value=b.dataset.filaPreparar;\n  $(\"ap-status\").value=\"possible\";$(\"ap-link\").value=b.dataset.link||\"\";\n  $(\"aplicar\").scrollIntoView({behavior:\"smooth\"});\n }});\n}\nfunction revarrer(appid,nome){\n /* Confirmação NA TELA, sem confirm() do navegador: diálogo nativo pode\n    ser suprimido (automação, \"impedir diálogos\") e o clique some sem\n    nenhum retorno — foi o que aconteceu em 21/12 com o Fear & Hunger. */\n $(\"fila-msg\").innerHTML='<p class=\"warn\"><strong>Revarrer '+esc(nome)+' agora e publicar o resultado novo?</strong><br>'+\n  'Isso substitui o registro atual (inclusive correção manual) pelo que a varredura achar. Pra desfazer registro errado, é isso mesmo.</p>'+\n  '<div class=\"row\"><button class=\"primary\" id=\"fila-confirmar\">Sim, revarrer e publicar</button>'+\n  '<button id=\"fila-cancelar\">Cancelar</button></div>';\n $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n $(\"fila-cancelar\").onclick=function(){$(\"fila-msg\").innerHTML='<p class=\"hint\">Revarredura cancelada. Nada foi mudado.</p>'};\n $(\"fila-confirmar\").onclick=function(){revarrerConfirmado(appid,nome)};\n}\nasync function revarrerConfirmado(appid,nome){\n $(\"fila-msg\").innerHTML=\"<p>Revarrendo \"+esc(nome)+\"… pode levar alguns segundos.</p>\";\n $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n try{\n  var d=await api(\"/admin/rescan\",{method:\"POST\",body:JSON.stringify({appid:Number(appid),name:nome,confirm:true})});\n  await carregarTudo();\n  $(\"fila-msg\").innerHTML='<p class=\"ok\"><strong>Pronto: revarredura publicada.</strong> '+esc(d.name||nome)+' → '+esc(rotuloStatus(d.status))+\n   (d.fan_link?' · <a href=\"'+esc(d.fan_link)+'\" target=\"_blank\" rel=\"noopener\">abrir achado</a>':\"\")+\n   '. Lista, fila e contadores acima já estão com o resultado novo, igual à página pública.</p>';\n  $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n }catch(e){\n  $(\"fila-msg\").innerHTML='<p class=\"bad\"><strong>Não revarri: '+esc(e.message)+'.</strong></p><p class=\"hint\">Se o ajudante novo ainda não subiu na Cloudflare, faz o Deploy primeiro e tenta de novo. Nada foi mudado.</p>';\n  $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n }\n}\nasync function carregarTudo(){\n $(\"login-msg\").innerHTML=\"Carregando…\";\n var ranking=null;try{ranking=await api(\"/ranking\")}catch(e){}\n desenharRanking(ranking);\n try{\n  var ov;\n  try{ov=await api(\"/admin/overview\")}\n  catch(e){ if(e.status!==404)throw e; ov=await api(\"/admin/list\"); }\n  listaPrivada=ov.games||[];\n  var votos=ov.total_votes!=null?ov.total_votes:listaPrivada.reduce(function(a,g){return a+(Number(g.votes)||0)},0);\n  cards('<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+esc(votos)+'</div><div class=\"lab\">Votos no ajudante</div></div>'+\n        '<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+listaPrivada.length+'</div><div class=\"lab\">Jogos no ajudante</div></div>');\n  desenharLista();desenharCatalogo();desenharPublico();desenharFila();mostrarTudo();\n  $(\"visao-privada\").innerHTML=\"<p><strong>\"+listaPrivada.length+\" jogo(s)</strong> no ajudante, <strong>\"+esc(votos)+\" voto(s)</strong> no total.</p>\"+\n   (listaPrivada.length?\"<ul>\"+listaPrivada.map(function(g){return \"<li><strong>\"+esc(g.name)+\"</strong> — \"+esc(g.votes||0)+\" voto(s) · \"+esc(rotuloStatus(g.status))+\"</li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum jogo no ajudante ainda.</p>');\n  $(\"login-msg\").innerHTML='<span class=\"ok\">Entrou. Lista completa carregada.</span>';\n }catch(e){\n  mostrarTudo();cards();desenharLista();\n  $(\"login-msg\").innerHTML='<span class=\"bad\">Não consegui carregar a lista completa: '+esc(e.message)+'.</span><br><span class=\"hint\">Se abriu o painel pelo arquivo, o navegador pode bloquear a leitura fora do endereço do ajudante. O catálogo e o teste parcial continuam funcionando aqui, e a ferramenta pública não foi mexida.</span>';\n }\n}\n$(\"entrar\").onclick=function(){senha=$(\"senha\").value.trim();if(!senha){$(\"login-msg\").textContent=\"Digita a senha primeiro.\";return}carregarTudo()};\n$(\"recarregar\").onclick=carregarTudo;\n$(\"busca-lista\").oninput=desenharLista;\ndocument.querySelectorAll(\"[data-ir]\").forEach(function(b){b.onclick=function(){$(b.dataset.ir).scrollIntoView({behavior:\"smooth\"})}});\n\nfunction desenharCatalogo(){\n var q=$(\"busca-catalogo\").value.toLowerCase();\n var jogos=DADOS.catalogo.filter(function(g){\n  var tipo=tipoCatalogo(g);\n  return tipo===filtroCatalogo&&(!q||g.nome.toLowerCase().includes(q));\n });\n $(\"catalogo\").innerHTML=\"<ul>\"+jogos.map(function(g){\n  var fa=DADOS.fa[g.appid];\n  var corr=listaPrivada.find(function(x){return String(x.appid)===String(g.appid)});\n  var tipo=tipoCatalogo(g);\n  return \"<li><strong>\"+esc(g.nome)+\"</strong> <span class='badge \"+(tipo===\"oficial\"?\"b-ok\":tipo===\"fan\"?\"b-fan\":\"b-sem\")+\"'>\"+esc(tipo===\"oficial\"?\"PT-BR oficial\":fa?fa.selo:(corr&&corr.status===\"fan_found\"?\"Tradução de fã (correção do ajudante)\":\"Sem PT-BR oficial\"))+\"</span><br><small>appid \"+esc(g.appid)+\"</small>\"+\n  (fa&&fa.link?'<br><a href=\"'+esc(fa.link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradução de fã</a>':(corr&&corr.fan_link?'<br><a href=\"'+esc(corr.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradução de fã</a>':\"\"))+\n  (fa&&fa.nota?\"<br><small>\"+esc(fa.nota)+\"</small>\":\"\")+\n  '<br><button data-testar=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.nome)+'\">Testar este jogo</button></li>'}).join(\"\")+\"</ul>\";\n document.querySelectorAll(\"[data-testar]\").forEach(function(b){b.onclick=function(){\n  $(\"teste-nome\").value=b.dataset.nome;$(\"teste-appid\").value=b.dataset.testar;\n  $(\"testar\").scrollIntoView({behavior:\"smooth\"});rodarTeste();\n }});\n}\ndocument.querySelectorAll(\"[data-filtro]\").forEach(function(b){b.onclick=function(){filtroCatalogo=b.dataset.filtro;desenharCatalogo()}});\n$(\"busca-catalogo\").oninput=desenharCatalogo;\n\nasync function testeParcial(nome,appid){\n var q=encodeURIComponent('\"'+nome+'\" (pt-br OR portugues OR traducao) in:name,description');\n var r=await fetch(\"https://api.github.com/search/repositories?q=\"+q+\"&per_page=10\");\n if(!r.ok)throw new Error(\"GitHub respondeu HTTP \"+r.status);\n var dados=await r.json();\n return{status:\"teste_parcial\",name:nome,appid:Number(appid),evidence:{sources:{github:\"ok\",steam:\"conferindo\",workshop:\"conferindo\",nexus:\"conferindo\"},\n  findings:(dados.items||[]).map(function(x){return{source:\"github\",title:x.full_name,link:x.html_url,strength:\"conferir\"}}),\n  workshopSearch:\"https://steamcommunity.com/workshop/browse/?appid=\"+appid+\"&searchtext=\"+encodeURIComponent(\"português tradução pt-br\"),\n  nexusSearch:\"https://www.nexusmods.com/games?keyword=\"+encodeURIComponent(nome)}};\n}\nasync function rodarTeste(){\n var nome=$(\"teste-nome\").value.trim(),appid=$(\"teste-appid\").value.trim();\n if(!nome||!appid){$(\"teste-resultado\").innerHTML='<p class=\"bad\">Preenche nome e appid.</p>';return}\n $(\"teste-resultado\").innerHTML=\"<p>Testando… nada será publicado.</p>\";\n try{\n  var dados;\n  try{dados=await api(\"/admin/test-scan\",{method:\"POST\",body:JSON.stringify({appid:Number(appid),name:nome})})}\n  catch(e){ if(e.status&&e.status!==404)throw e; dados=await testeParcial(nome,appid); }\n  ultimoTeste=dados;\n  var ev=dados.evidence||{},achados=ev.findings||[];\n  $(\"teste-resultado\").innerHTML='<h3>Resultado do teste</h3><p><strong>'+esc(dados.name||nome)+'</strong> '+\n   '<span class=\"badge '+classeStatus(dados.status)+'\">'+esc(dados.status===\"teste_parcial\"?\"Teste parcial — conferir\":rotuloStatus(dados.status))+'</span></p>'+\n   '<p class=\"ok\">Nada foi publicado na ferramenta.</p>'+\n   (dados.fan_link?'<p>Melhor achado: <a href=\"'+esc(dados.fan_link)+'\" target=\"_blank\" rel=\"noopener\">'+esc(dados.fan_title||dados.fan_link)+'</a></p>':\"\")+\n   (achados.length?\"<ul>\"+achados.map(function(f){return \"<li><strong>\"+esc(f.title)+\"</strong> <span class='badge'>\"+esc(f.source)+\" · \"+esc(f.strength)+\"</span><br><a href='\"+esc(f.link)+\"' target='_blank' rel='noopener'>Abrir</a></li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum achado forte neste teste. Isso não prova que não existe tradução.</p>')+\n   (ev.workshopSearch?'<p><a href=\"'+esc(ev.workshopSearch)+'\" target=\"_blank\" rel=\"noopener\">Conferir no Workshop</a> · <a href=\"'+esc(ev.nexusSearch)+'\" target=\"_blank\" rel=\"noopener\">Conferir no Nexus</a></p>':\"\")+\n   '<button id=\"preparar-correcao\" style=\"width:100%\">Preparar correção com este resultado</button>';\n  $(\"preparar-correcao\").onclick=function(){\n   $(\"ap-nome\").value=dados.name||nome;$(\"ap-appid\").value=dados.appid||appid;\n   if([\"fan_found\",\"official\",\"possible\",\"not_found_in_scan\"].includes(dados.status))$(\"ap-status\").value=dados.status;\n   $(\"ap-link\").value=dados.fan_link||\"\";$(\"ap-confirma\").checked=false;\n   $(\"aplicar\").scrollIntoView({behavior:\"smooth\"});\n  };\n }catch(e){$(\"teste-resultado\").innerHTML='<p class=\"bad\">Teste falhou: '+esc(e.message)+'. Nada foi publicado.</p>'}\n}\n$(\"rodar-teste\").onclick=rodarTeste;\n\n$(\"carregar-pedidos\").onclick=async function(){\n $(\"pedidos-lista\").innerHTML=\"<p>Carregando pedidos…</p>\";\n try{\n  var r=await fetch(\"https://api.github.com/repos/DouglasSVieira/tem-pt-br/issues?state=open&per_page=50\");\n  if(!r.ok)throw new Error(\"GitHub respondeu HTTP \"+r.status);\n  var issues=(await r.json()).filter(function(i){return !i.pull_request});\n  $(\"pedidos-lista\").innerHTML=issues.length?\"<ul>\"+issues.map(function(i){\n   return \"<li><strong>\"+esc(i.title)+\"</strong><br><small>\"+esc(new Date(i.created_at).toLocaleString(\"pt-BR\"))+\"</small><br><a href='\"+esc(i.html_url)+\"' target='_blank' rel='noopener'>Abrir pedido</a></li>\"}).join(\"\")+\"</ul>\"\n   :'<p class=\"ok\">Nenhum pedido aberto agora.</p>';\n }catch(e){$(\"pedidos-lista\").innerHTML='<p class=\"bad\">Não consegui ler os pedidos aqui: '+esc(e.message)+'.</p><p class=\"hint\">Usa o link do GitHub abaixo; a fila continua lá.</p>'}\n};\n\n$(\"aplicar-btn\").onclick=async function(){\n var corpo={appid:Number($(\"ap-appid\").value),name:$(\"ap-nome\").value.trim(),status:$(\"ap-status\").value,\n  fan_link:$(\"ap-link\").value.trim()||null,confirm:true};\n if(!corpo.appid||!corpo.name){$(\"aplicar-msg\").innerHTML='<p class=\"bad\">Preenche nome e appid.</p>';return}\n if(!$(\"ap-confirma\").checked){$(\"aplicar-msg\").innerHTML='<p class=\"bad\">Marca a confirmação primeiro.</p>';return}\n if($(\"aplicar-btn\").dataset.armado!==\"1\"){$(\"aplicar-btn\").dataset.armado=\"1\";$(\"aplicar-btn\").textContent=\"Sim, aplicar pra todo mundo\";$(\"aplicar-msg\").innerHTML='<p class=\"warn\">Confirma na tela: aplicar <strong>'+esc(corpo.name)+\" → \"+esc(rotuloStatus(corpo.status))+'</strong> na ferramenta pública? Isso vale pra todo mundo. Toca no botão de novo pra aplicar, ou desmarca a confirmação pra cancelar.</p>';return}\n $(\"aplicar-btn\").dataset.armado=\"\";$(\"aplicar-btn\").textContent=\"Aplicar correção\";\n $(\"aplicar-msg\").innerHTML=\"<p>Aplicando…</p>\";\n try{\n  var dados=await api(\"/admin/apply\",{method:\"POST\",body:JSON.stringify(corpo)});\n  $(\"aplicar-msg\").innerHTML='<p class=\"ok\">Correção aplicada: '+esc(dados.name||corpo.name)+' → '+esc(rotuloStatus(dados.status||corpo.status))+'.</p>';\n  $(\"ap-confirma\").checked=false;carregarTudo();\n }catch(e){\n  var texto=\"Correção Tem PT-BR? pra aplicar: \"+corpo.name+\" (appid \"+corpo.appid+\") → \"+rotuloStatus(corpo.status)+(corpo.fan_link?\" · \"+corpo.fan_link:\"\");\n  $(\"aplicar-msg\").innerHTML='<p class=\"bad\">Não apliquei: '+esc(e.message)+'.</p><p class=\"hint\">Se o ajudante novo ainda não subiu, copia este texto e manda pro Chiclete aplicar contigo:</p><pre>'+esc(texto)+'</pre>';\n }\n};\n\nvar rankingPublico=null,simulacao={};\nfunction desenharPublico(){\n var r=rankingPublico;\n var cc=contagens();\n $(\"visao-publica\").innerHTML=\"<p>Catálogo: <strong>\"+cc.total+\" jogos</strong> (\"+cc.oficial+\" oficial · \"+cc.fan+\" fã · \"+cc.sem+\" sem PT-BR)</p>\"+\n  (r?\"<p>Ranking público: <strong>\"+esc(r.total_votes)+\" voto(s)</strong> no total, só top 10.</p>\"+\n   (r.top10.length?\"<ul>\"+r.top10.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> — \"+esc(g.votes)+\" voto(s) (\"+esc(g.percent)+\"%)</li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Top 10 vazio.</p>')\n  :'<p class=\"warn\">Não consegui ler o ranking ao vivo daqui agora. Tenta recarregar; nenhum número velho é mostrado como se fosse atual.</p>');\n var bp=r?r.top10.find(function(g){return String(g.appid)===\"1569580\"}):null;\n $(\"limpeza-estado\").innerHTML=!r?\"Não consegui ler o ranking ao vivo agora — recarrega antes de limpar qualquer voto.\"\n  :bp?(\"Hoje o ranking público tem <strong>\"+esc(r.total_votes)+\" voto(s) no total</strong>, e o Blue Prince tem <strong>\"+esc(bp.votes)+\" voto(s)</strong>. Se foi teu voto de teste, a limpeza abaixo só apaga se continuar sendo o único voto do jogo.\")\n  :(\"Ranking público ao vivo: <strong>\"+esc(r.total_votes)+\" voto(s) no total</strong> e <strong>nenhum voto no Blue Prince</strong> — não há voto de teste pra limpar agora.\");\n $(\"limpar-voto\").disabled=!bp||bp.votes!==1;\n var sel=$(\"sim-jogo\");\n sel.innerHTML=DADOS.catalogo.filter(function(g){return tipoCatalogo(g)===\"sem\"})\n  .map(function(g){return '<option value=\"'+esc(g.appid)+'\">'+esc(g.nome)+\"</option>\"}).join(\"\");\n}\nasync function carregarPublico(){\n try{var r=await fetch(API+\"/ranking\");if(!r.ok)throw new Error(r.status);rankingPublico=await r.json()}catch(e){rankingPublico=null}\n desenharPublico();\n}\n$(\"sim-votar\").onclick=function(){\n var appid=$(\"sim-jogo\").value;\n var jogo=DADOS.catalogo.find(function(g){return String(g.appid)===String(appid)});\n simulacao[appid]=(simulacao[appid]||0)+1;\n var base=rankingPublico?rankingPublico.top10:[];\n var linhas=base.map(function(g){return{name:g.name,votes:g.votes+(simulacao[g.appid]||0),teste:!!simulacao[g.appid]}});\n Object.keys(simulacao).forEach(function(id){\n  if(!base.some(function(g){return String(g.appid)===String(id)})){\n   var j=DADOS.catalogo.find(function(g){return String(g.appid)===String(id)});\n   linhas.push({name:j?j.nome:id,votes:simulacao[id],teste:true});\n  }});\n linhas.sort(function(a,b){return b.votes-a.votes});\n $(\"sim-resultado\").innerHTML='<p><span class=\"badge b-poss\">TESTE — não contou</span></p><ul>'+\n  linhas.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> — \"+esc(g.votes)+\" voto(s)\"+(g.teste?' <span class=\"badge b-poss\">com teu teste</span>':\"\")+\"</li>\"}).join(\"\")+\n  '</ul><p class=\"ok\">Isso é só simulação nesta tela. O ranking público continua igual.</p>';\n};\n$(\"sim-limpar\").onclick=function(){simulacao={};$(\"sim-resultado\").innerHTML='<p class=\"hint\">Simulação limpa. Nada tinha sido enviado.</p>'};\n$(\"limpar-voto\").onclick=async function(){\n if(!senha){$(\"limpar-msg\").innerHTML='<p class=\"bad\">Entra com a senha primeiro.</p>';return}\n if(!$(\"limpar-confirma\").checked){$(\"limpar-msg\").innerHTML='<p class=\"bad\">Marca a confirmação primeiro.</p>';return}\n if($(\"limpar-voto\").dataset.armado!==\"1\"){$(\"limpar-voto\").dataset.armado=\"1\";$(\"limpar-voto\").textContent=\"Sim, apagar o voto de teste\";$(\"limpar-msg\").innerHTML='<p class=\"warn\">Confirma na tela: apagar o voto de teste do Blue Prince? Só apaga se continuar sendo o único voto do jogo. Toca no botão de novo pra apagar.</p>';return}\n $(\"limpar-voto\").dataset.armado=\"\";$(\"limpar-voto\").textContent=\"Apagar voto de teste do Blue Prince\";\n $(\"limpar-msg\").innerHTML=\"<p>Limpando…</p>\";\n try{\n  var dados=await api(\"/admin/clear-test-vote\",{method:\"POST\",body:JSON.stringify({appid:1569580,confirm:true})});\n  $(\"limpar-msg\").innerHTML='<p class=\"ok\">Voto de teste apagado. Ranking agora: '+esc(dados.total_votes)+' voto(s).</p>';\n  $(\"limpar-confirma\").checked=false;carregarPublico();carregarTudo();\n }catch(e){\n  $(\"limpar-msg\").innerHTML='<p class=\"bad\">Não apaguei nada: '+esc(e.message)+'.</p><p class=\"hint\">Se o ajudante novo ainda não subiu, a limpeza fica preparada aqui e a gente faz junto depois de subir. O voto continua visível até lá.</p>';\n }\n};\ncarregarPublico();\ncards();desenharCatalogo();carregarTudo();\n</script>\n</body>\n</html>\n";


// Registros antigos (antes da auditoria 21/12) marcavam Nexus como "ok"
// mesmo com a consulta cega, e nem tinham a fonte Guias. Na leitura,
// fonte sem achado que nao da pra provar conferida vira "checking".
function normalizarEvidencia(ev) {
  const e = ev && typeof ev === "object" ? ev : {};
  e.sources = e.sources || {};
  e.findings = Array.isArray(e.findings) ? e.findings : [];
  if (e.sources.nexus === "ok" && !e.findings.some((f) => f.source === "nexus")) e.sources.nexus = "checking";
  if (!e.sources.guides) e.sources.guides = "checking";
  return e;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(request) });

    try {
      // Escrita com cookie de sessão só vinda do próprio painel (anti-CSRF).
      if (request.method === "POST" && url.pathname.startsWith("/admin/") &&
          (request.headers.get("Cookie") || "").includes("painel_sess=") &&
          !timingSafeEqual(request.headers.get("X-Admin-Key"), env.ADMIN_KEY || "")) {
        const origin = request.headers.get("Origin") || "";
        if (origin && origin !== url.origin) return json(request, { error: "origem inválida" }, 403);
      }
      // Todas as correções guardadas de uma vez (só leitura, não varre
      // nada): a página pública carrega isso na abertura e os contadores
      // nascem iguais aos do painel, sem depender de rolar os cartões.
      if (url.pathname === "/statuses" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT appid,name,status,fan_link,fan_source,fan_title,evidence,checked_at
           FROM games ORDER BY appid`
        ).all();
        return json(request, {
          games: results.map((r) => ({ ...r, evidence: normalizarEvidencia(JSON.parse(r.evidence || "{}")) })),
        });
      }

      // Status de um jogo: devolve o guardado se fresco; senão varre e atualiza.
      if (url.pathname === "/status" && request.method === "GET") {
        const appid = Number(url.searchParams.get("appid"));
        const name = url.searchParams.get("name") || "";
        if (!appid || !name) return json(request, { error: "appid e name são obrigatórios" }, 400);
        const row = await env.DB.prepare("SELECT * FROM games WHERE appid=?1").bind(appid).first();
        const fresh = row && Date.now() - Date.parse(row.checked_at) < freshMs(row);
        const record = fresh ? row : await scanGame(env, appid, name);
        return json(request, { ...record, evidence: normalizarEvidencia(JSON.parse(record.evidence || "{}")), cached: Boolean(fresh) });
      }

      // Voto: um por jogo por aparelho (device_id vira hash, nada pessoal guardado).
      if (url.pathname === "/vote" && request.method === "POST") {
        const { appid, name, device_id } = await request.json();
        if (!appid || !name || !device_id) return json(request, { error: "appid, name e device_id são obrigatórios" }, 400);
        const game = await env.DB.prepare("SELECT status FROM games WHERE appid=?1").bind(Number(appid)).first();
        if (game && ["official", "fan_found"].includes(game.status)) {
          return json(request, { ok: false, reason: "jogo já tem PT-BR, fora da enquete", status: game.status });
        }
        await env.DB.prepare("INSERT OR IGNORE INTO games (appid,name,status,checked_at) VALUES (?1,?2,'not_found_in_scan',?3)")
          .bind(Number(appid), name, new Date().toISOString()).run();
        const hash = await sha256(String(device_id));
        const res = await env.DB.prepare("INSERT OR IGNORE INTO votes (appid,device_hash,created_at) VALUES (?1,?2,?3)")
          .bind(Number(appid), hash, new Date().toISOString()).run();
        return json(request, { ok: true, counted: res.meta.changes > 0 });
      }

      // Ranking público: só top 10, com porcentagem do total de votos.
      if (url.pathname === "/ranking" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT g.appid,g.name,COUNT(v.device_hash) AS votes FROM games g
           JOIN votes v ON v.appid=g.appid
           WHERE g.status NOT IN ('official','fan_found')
           GROUP BY g.appid ORDER BY votes DESC LIMIT 10`
        ).all();
        const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM votes").first();
        return json(request, {
          total_votes: total.n,
          top10: results.map((r) => ({ ...r, percent: total.n ? Math.round((r.votes / total.n) * 100) : 0 })),
        });
      }

      // Listinha completa: só com a senha do Douglas.
      if (url.pathname === "/admin/list" && request.method === "GET") {
        if (!env.ADMIN_KEY || request.headers.get("X-Admin-Key") !== env.ADMIN_KEY) {
          return json(request, { error: "senha inválida" }, 401);
        }
        const { results } = await env.DB.prepare(
          `SELECT g.appid,g.name,g.status,g.fan_link,COUNT(v.device_hash) AS votes
           FROM games g LEFT JOIN votes v ON v.appid=g.appid
           GROUP BY g.appid ORDER BY votes DESC`
        ).all();
        return json(request, { games: results });
      }


      // Painel privado: sem senha só aparece a tela de entrar.
      // O HTML completo, os dados e as funções só saem depois do login.
      if (url.pathname === "/painel" && request.method === "GET") {
        if (!(await isAdmin(request, env))) return new Response(LOGIN_HTML, { status: 401, headers: htmlHeaders });
        return new Response(PAINEL_HTML, { headers: htmlHeaders });
      }
      if (url.pathname === "/painel/login" && request.method === "POST") {
        const form = await request.formData().catch(() => null);
        const senha = form ? String(form.get("senha") || "") : "";
        if (!env.ADMIN_KEY || !timingSafeEqual(senha, env.ADMIN_KEY)) {
          return new Response(null, { status: 303, headers: { Location: "/painel?erro=1", "Cache-Control": "no-store" } });
        }
        const expiry = String(Date.now() + 12 * 60 * 60 * 1000);
        const cookie = `painel_sess=${expiry}.${await sessionSignature(env, expiry)}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`;
        return new Response(null, { status: 303, headers: { Location: "/painel", "Set-Cookie": cookie, "Cache-Control": "no-store" } });
      }
      if (url.pathname === "/painel/logout" && request.method === "POST") {
        return new Response(null, { status: 303, headers: { Location: "/painel",
          "Set-Cookie": "painel_sess=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict", "Cache-Control": "no-store" } });
      }

      // Resumo privado: lista completa + total de votos.
      if (url.pathname === "/admin/overview" && request.method === "GET") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const { results } = await env.DB.prepare(
          `SELECT g.appid,g.name,g.status,g.fan_link,g.fan_source,g.fan_title,g.evidence,g.checked_at,COUNT(v.device_hash) AS votes
           FROM games g LEFT JOIN votes v ON v.appid=g.appid
           GROUP BY g.appid ORDER BY votes DESC, g.name`
        ).all();
        const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM votes").first();
        return json(request, { games: results, total_votes: total.n });
      }

      // Teste de varredura SEM publicar: não grava nada no banco.
      if (url.pathname === "/admin/test-scan" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const { appid, name } = await request.json();
        if (!appid || !name) return json(request, { error: "appid e name são obrigatórios" }, 400);
        const record = await scanGame(env, Number(appid), name, false);
        return json(request, { ...record, evidence: JSON.parse(record.evidence || "{}"), published: false });
      }

      // Aplicar correção na ferramenta pública: só com confirmação explícita.
      if (url.pathname === "/admin/apply" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const body = await request.json();
        const allowed = ["official", "fan_found", "possible", "not_found_in_scan"];
        if (!body.confirm) return json(request, { error: "confirmação obrigatória" }, 400);
        if (!body.appid || !body.name || !allowed.includes(body.status)) {
          return json(request, { error: "appid, name e status válido são obrigatórios" }, 400);
        }
        if (body.fan_link && !/^https:\/\//.test(body.fan_link)) {
          return json(request, { error: "link da tradução precisa começar com https://" }, 400);
        }
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO games (appid,name,status,fan_link,fan_source,fan_title,evidence,checked_at)
           VALUES (?1,?2,?3,?4,'painel',?2,'{"manual":true}',?5)
           ON CONFLICT(appid) DO UPDATE SET name=?2,status=?3,fan_link=?4,fan_source='painel',fan_title=?2,evidence='{"manual":true}',checked_at=?5`
        ).bind(Number(body.appid), body.name, body.status, body.fan_link || null, now).run();
        return json(request, { ok: true, appid: Number(body.appid), name: body.name, status: body.status, fan_link: body.fan_link || null });
      }

      // Revarredura forçada pelo painel: ignora o cache e publica o
      // resultado novo (sobrescreve até correção manual — por isso pede
      // confirmação explícita). É o caminho pra desfazer registro errado:
      // revarrer o Fear & Hunger devolve ele pra "possível" sozinho.
      if (url.pathname === "/admin/rescan" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const body = await request.json();
        if (!body.confirm) return json(request, { error: "confirmação obrigatória" }, 400);
        if (!body.appid || !body.name) return json(request, { error: "appid e name são obrigatórios" }, 400);
        const record = await scanGame(env, Number(body.appid), body.name, true);
        return json(request, { ...record, evidence: JSON.parse(record.evidence || "{}"), published: true });
      }

      // Limpeza do voto de teste: só apaga se for o ÚNICO voto do jogo.
      if (url.pathname === "/admin/clear-test-vote" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const body = await request.json();
        if (!body.confirm || !body.appid) return json(request, { error: "confirmação e appid são obrigatórios" }, 400);
        const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM votes WHERE appid=?1").bind(Number(body.appid)).first();
        if (count.n !== 1) {
          return json(request, { error: `não apaguei: o jogo tem ${count.n} voto(s), não é um teste isolado` }, 409);
        }
        await env.DB.prepare("DELETE FROM votes WHERE appid=?1").bind(Number(body.appid)).run();
        const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM votes").first();
        return json(request, { ok: true, deleted: 1, total_votes: total.n });
      }

      return json(request, { ok: true, service: "tem-pt-br ajudante" });
    } catch (err) {
      return json(request, { error: "falha interna", detail: String(err?.message || err) }, 500);
    }
  },
};
