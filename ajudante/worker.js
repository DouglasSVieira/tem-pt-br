// Tem PT-BR? — ajudante (Cloudflare Worker + D1, plano grátis)
// Faz o que a página sozinha não faz:
//  1) Varre tradução de fã em várias fontes, pelo servidor (sem bloqueio de CORS):
//     Steam oficial (PT-BR oficial?), GitHub, Steam Workshop e Nexus Mods.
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
const FRESH_MS = 7 * 24 * 60 * 60 * 1000; // revarre depois de 7 dias
const PT_TERMS = ["pt-br", "ptbr", "português", "portugues", "tradução", "traducao", "brazilian portuguese"];
const SEQUEL_WORDS = ["2", "3", "4", "ii", "iii", "iv", "remake", "remaster", "definitive", "s"];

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
  if (nameRatio === 1 && !extraSequel) return "strong";
  return "possible";
}

export function decideStatus(findings) {
  const strong = findings.find((f) => f.strength === "strong");
  if (strong) return { status: "fan_found", best: strong };
  const possible = findings.find((f) => f.strength === "possible");
  if (possible) return { status: "possible", best: possible };
  return { status: "not_found_in_scan", best: null };
}

export function hasOfficialPtBr(supportedLanguages) {
  const s = normalize(String(supportedLanguages || "").replace(/<[^>]+>/g, " "));
  return s.includes("portuguese brazil") || s.includes("portugues brasil");
}

// ---------- fontes ----------
async function fetchJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { "User-Agent": "tem-pt-br (Douglas S. Vieira)", ...(opts.headers || {}) } });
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

async function scanGitHub(name) {
  const q = encodeURIComponent(`"${name}" (pt-br OR portugues OR traducao) in:name,description`);
  const data = await fetchJson(`https://api.github.com/search/repositories?q=${q}&per_page=10`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  return (data.items || []).map((repo) => ({
    source: "github",
    title: repo.full_name,
    description: repo.description || "",
    link: repo.html_url,
    updatedAt: repo.pushed_at,
    strength: scoreMatch(name, repo.full_name.replace(/[-_/]/g, " "), repo.description),
  })).filter((f) => f.strength !== "no");
}

async function scanWorkshop(env, appid, name) {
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

async function scanNexus(name) {
  // GraphQL público do Nexus (sem chave). Se a fonte recusar/mudar, o estado
  // fica "checking" com busca pronta — nunca "não tem".
  const searchLink = `https://www.nexusmods.com/games?keyword=${encodeURIComponent(name)}`;
  try {
    const query = `query($term:String!){ mods(filter:{name:{value:$term,op:WILDCARD}},count:10){ nodes{ name summary modId game{ domainName name } } } }`;
    const data = await fetchJson("https://api.nexusmods.com/v2/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { term: `*${name}*` } }),
    });
    const nodes = data?.data?.mods?.nodes || [];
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
  try { findings.push(...await scanGitHub(realName)); sources.github = "ok"; }
  catch { sources.github = "error"; }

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
    evidence: JSON.stringify({ sources, findings, workshopSearch: workshop.searchLink || null, nexusSearch: nexus.searchLink || null }),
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
  new Response(JSON.stringify(obj), { status, headers: cors(request) });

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
const PAINEL_HTML = "<!DOCTYPE html>\n<html lang=\"pt-BR\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex,nofollow\">\n<title>Painel do Douglas \u2014 Tem PT-BR?</title>\n<style>\n:root{color-scheme:dark;--bg:#0b0f14;--card:#151d27;--card2:#1c2836;--txt:#f4f7fb;--mut:#b9c6d6;--acc:#ffb020;--ok:#35d07f;--bad:#ff6b6b;--info:#4cc3ff;--line:#33465e}\n*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:19px/1.5 system-ui,Arial,sans-serif}\nheader{position:sticky;top:0;background:#0b0f14f2;padding:14px 16px;border-bottom:2px solid var(--line);z-index:5}\nh1{font-size:28px;margin:0}h2{font-size:24px;margin:0 0 10px}h3{font-size:21px;margin:14px 0 6px}\n.sub{color:var(--mut);margin:4px 0 0}main{max-width:900px;margin:auto;padding:16px}\nnav{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}\nbutton,a.btn{min-height:58px;border:2px solid var(--line);border-radius:14px;background:var(--card2);color:var(--txt);font:700 19px system-ui,Arial;padding:12px 16px;cursor:pointer;text-align:center;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}\nbutton:active,a.btn:active{transform:scale(.98)}button.primary{background:var(--acc);color:#161006;border-color:var(--acc)}\nbutton.danger{background:#5a1d1d;border-color:var(--bad)}button:disabled{opacity:.45}\n.card{background:var(--card);border:2px solid var(--line);border-radius:18px;padding:18px;margin:16px 0}\n.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}\n.num{font-size:38px;font-weight:900}.lab{color:var(--mut)}\ninput,select,textarea{width:100%;min-height:58px;border-radius:14px;border:2px solid var(--line);background:#0e141d;color:var(--txt);font:19px system-ui,Arial;padding:12px;margin:6px 0 12px}\nlabel{font-weight:700}.hint{color:var(--mut)}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--acc)}\n.row{display:flex;gap:10px;flex-wrap:wrap}.row>*{flex:1}\nul{list-style:none;padding:0;margin:0}li{border-top:1px solid var(--line);padding:13px 2px}\n.badge{display:inline-block;border:2px solid var(--line);border-radius:999px;padding:2px 11px;font-weight:800;font-size:16px;margin:3px 4px 3px 0}\n.b-ok{color:var(--ok)}.b-fan{color:var(--info)}.b-sem{color:var(--acc)}.b-poss{color:#d7a6ff}\na{color:var(--info)}small{color:var(--mut)}pre{white-space:pre-wrap;word-break:break-word;background:#0e141d;border:1px solid var(--line);border-radius:12px;padding:12px;font-size:16px}\n.hidden{display:none}.check{display:flex;gap:12px;align-items:flex-start;font-weight:700;margin:12px 0}\n.check input{width:30px;height:30px;flex:0 0 auto;margin:2px 0}\n</style>\n</head>\n<body>\n<header><h1>\ud83d\udd12 Painel do Douglas</h1><p class=\"sub\">Tem PT-BR? \u2014 s\u00f3 teu. Testar aqui <strong>n\u00e3o mexe</strong> na ferramenta das pessoas.</p></header>\n<main>\n<section class=\"card\" id=\"login\">\n<h2>Entrar</h2>\n<p class=\"hint\">Tu j\u00e1 entrou com tua senha. A sess\u00e3o dura 12 horas neste aparelho; pra sair, fecha e usa /painel/logout. Se a lista n\u00e3o carregar, digita a senha aqui de novo.</p>\n<label for=\"senha\">Senha do painel</label>\n<input id=\"senha\" type=\"password\" autocomplete=\"current-password\" placeholder=\"Tua senha\">\n<button class=\"primary\" id=\"entrar\" style=\"width:100%\">Entrar e carregar</button>\n<p id=\"login-msg\" role=\"status\"></p>\n</section>\n\n<nav id=\"menu\" class=\"hidden\">\n<button data-ir=\"comparar\">P\u00fablico x s\u00f3 eu</button><button data-ir=\"resumo\">Resumo</button><button data-ir=\"lista\">Lista completa</button>\n<button data-ir=\"testar\">Testar jogo</button><button data-ir=\"conferir\">Sem PT-BR / f\u00e3</button>\n<button data-ir=\"pedidos\">Pedidos</button><button data-ir=\"aplicar\">Aplicar corre\u00e7\u00e3o</button>\n</nav>\n\n<section class=\"card\" id=\"comparar\">\n<h2>O que o p\u00fablico v\u00ea x o que s\u00f3 eu vejo</h2>\n<p class=\"hint\">Conferido como visitante, sem senha, em 21/12/2026: o p\u00fablico v\u00ea o mesmo cat\u00e1logo de 101 jogos (83 oficial, 10 f\u00e3, 8 sem PT-BR) e s\u00f3 o top 10 do ranking. A lista completa sem senha responde \u201csenha inv\u00e1lida\u201d.</p>\n<div class=\"grid\">\n<div class=\"card\" style=\"margin:0\"><h3>\ud83d\udc40 P\u00fablico v\u00ea</h3><div id=\"visao-publica\"><p class=\"hint\">Carregando ranking p\u00fablico\u2026</p></div></div>\n<div class=\"card\" style=\"margin:0\"><h3>\ud83d\udd12 S\u00f3 eu vejo</h3><div id=\"visao-privada\"><p class=\"hint\">Entra com a senha: aqui aparece a lista completa, todos os votos e status.</p></div></div>\n</div>\n<h3>Modo teste de voto (n\u00e3o conta)</h3>\n<p class=\"hint\">Simula o voto s\u00f3 nesta tela, com selo de teste. <strong>Nada \u00e9 enviado e o ranking de verdade n\u00e3o muda.</strong></p>\n<label for=\"sim-jogo\">Jogo pra simular</label><select id=\"sim-jogo\"></select>\n<div class=\"row\"><button id=\"sim-votar\">Simular voto de teste</button><button id=\"sim-limpar\">Limpar simula\u00e7\u00e3o</button></div>\n<div id=\"sim-resultado\"></div>\n<h3>Limpeza do voto de teste</h3>\n<p class=\"warn\">Hoje o ranking p\u00fablico tem <strong>1 voto total: Blue Prince, 1 voto (100%)</strong>. Se esse foi teu voto de teste, ele est\u00e1 aparecendo pra todo mundo. A limpeza abaixo s\u00f3 apaga se continuar sendo o \u00fanico voto do jogo, e s\u00f3 com tua confirma\u00e7\u00e3o.</p>\n<label class=\"check\"><input type=\"checkbox\" id=\"limpar-confirma\"><span>Esse voto foi meu teste e quero apagar ele do ranking p\u00fablico.</span></label>\n<button class=\"danger\" id=\"limpar-voto\" style=\"width:100%\">Apagar voto de teste do Blue Prince</button>\n<div id=\"limpar-msg\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"resumo\">\n<h2>Resumo</h2><div class=\"grid\" id=\"cards\"></div>\n<h3>Votos e ranking ao vivo</h3><div id=\"ranking\"><p class=\"hint\">Entra com a senha pra carregar.</p></div>\n<div class=\"row\"><button id=\"recarregar\">\u21bb Recarregar tudo</button>\n<a class=\"btn\" href=\"https://douglassvieira.github.io/tem-pt-br/\" target=\"_blank\" rel=\"noopener\">Abrir ferramenta p\u00fablica</a></div>\n</section>\n\n<section class=\"card hidden\" id=\"lista\">\n<h2>Lista completa privada</h2>\n<p class=\"hint\">Todos os jogos que o ajudante conhece, com votos e status. O p\u00fablico s\u00f3 v\u00ea o top 10.</p>\n<input id=\"busca-lista\" type=\"search\" placeholder=\"Buscar jogo na lista completa\">\n<div id=\"lista-completa\"><p class=\"hint\">Nada carregado ainda.</p></div>\n</section>\n\n<section class=\"card hidden\" id=\"testar\">\n<h2>Testar busca de tradu\u00e7\u00e3o</h2>\n<p class=\"hint\"><strong>Teste n\u00e3o publica nada.</strong> Ele s\u00f3 mostra o que a varredura acharia. Pra valer pra todo mundo, usa \u201cAplicar corre\u00e7\u00e3o\u201d depois e confirma.</p>\n<label for=\"teste-nome\">Nome do jogo</label><input id=\"teste-nome\" placeholder=\"Ex.: DELTARUNE\">\n<label for=\"teste-appid\">Appid da Steam</label><input id=\"teste-appid\" inputmode=\"numeric\" placeholder=\"Ex.: 1671210\">\n<button class=\"primary\" id=\"rodar-teste\" style=\"width:100%\">Testar sem publicar</button>\n<div id=\"teste-resultado\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"conferir\">\n<h2>Conferir cat\u00e1logo</h2>\n<p class=\"hint\">Foto do cat\u00e1logo p\u00fablico de 20/12/2026: 101 jogos \u2014 83 com PT-BR oficial, 10 com tradu\u00e7\u00e3o de f\u00e3, 8 sem PT-BR oficial e sem f\u00e3 encontrada na varredura.</p>\n<div class=\"row\"><button data-filtro=\"sem\">Sem PT-BR (8)</button><button data-filtro=\"fan\">Tradu\u00e7\u00e3o de f\u00e3 (10)</button><button data-filtro=\"oficial\">Oficial (83)</button></div>\n<input id=\"busca-catalogo\" type=\"search\" placeholder=\"Buscar no cat\u00e1logo\">\n<div id=\"catalogo\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"pedidos\">\n<h2>Fila de pedidos</h2>\n<p class=\"hint\">Pedidos que as pessoas fizeram pelo bot\u00e3o \u201cPedir um jogo\u201d (GitHub Issues).</p>\n<button id=\"carregar-pedidos\" style=\"width:100%\">Carregar pedidos</button>\n<div id=\"pedidos-lista\"></div>\n<p><a href=\"https://github.com/DouglasSVieira/tem-pt-br/issues\" target=\"_blank\" rel=\"noopener\">Abrir pedidos no GitHub</a></p>\n</section>\n\n<section class=\"card hidden\" id=\"aplicar\">\n<h2>Aplicar corre\u00e7\u00e3o na ferramenta p\u00fablica</h2>\n<p class=\"warn\"><strong>Esta \u00e9 a \u00fanica parte que mexe pra todo mundo.</strong> S\u00f3 aplica depois de tu marcar a confirma\u00e7\u00e3o e confirmar de novo.</p>\n<label for=\"ap-nome\">Nome do jogo</label><input id=\"ap-nome\">\n<label for=\"ap-appid\">Appid</label><input id=\"ap-appid\" inputmode=\"numeric\">\n<label for=\"ap-status\">Status novo</label>\n<select id=\"ap-status\">\n<option value=\"fan_found\">Tradu\u00e7\u00e3o de f\u00e3 encontrada</option>\n<option value=\"official\">PT-BR oficial</option>\n<option value=\"possible\">Poss\u00edvel tradu\u00e7\u00e3o (conferir)</option>\n<option value=\"not_found_in_scan\">Sem PT-BR / n\u00e3o encontrada na varredura</option>\n</select>\n<label for=\"ap-link\">Link da tradu\u00e7\u00e3o (se houver)</label><input id=\"ap-link\" inputmode=\"url\" placeholder=\"https://\u2026\">\n<label class=\"check\"><input type=\"checkbox\" id=\"ap-confirma\"><span>Eu conferi e quero aplicar isso na ferramenta p\u00fablica.</span></label>\n<button class=\"danger\" id=\"aplicar-btn\" style=\"width:100%\">Aplicar corre\u00e7\u00e3o</button>\n<div id=\"aplicar-msg\"></div>\n</section>\n<p class=\"hint\">Painel separado da ferramenta p\u00fablica. Se algo aqui der erro, o site das pessoas continua no ar do mesmo jeito.</p>\n</main>\n<script>\nvar DADOS={\"catalogo\":[{\"appid\":251570,\"nome\":\"7 Days to Die\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":3709690,\"nome\":\"ACCIDENTALLY\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":7},{\"appid\":813230,\"nome\":\"ANIMAL WELL\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2487060,\"nome\":\"Anonymous Hacker Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":1874880,\"nome\":\"Arma Reforger\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":3751950,\"nome\":\"Assassin's Creed Black Flag Resynced\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2840770,\"nome\":\"Avatar: Frontiers of Pandora\u2122\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2379780,\"nome\":\"Balatro\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1086940,\"nome\":\"Baldur's Gate 3\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":2375780,\"nome\":\"Beam Eye Tracker\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":13},{\"appid\":284160,\"nome\":\"BeamNG.drive\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":13},{\"appid\":2155320,\"nome\":\"BlackThorne Keep\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":2},{\"appid\":1774880,\"nome\":\"Blight: Survival\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":16},{\"appid\":1569580,\"nome\":\"Blue Prince\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":1942280,\"nome\":\"Brotato\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":15190,\"nome\":\"Brothers in Arms: Road to Hill 30\u2122\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1588550,\"nome\":\"Cairn\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":504230,\"nome\":\"Celeste\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":2231020,\"nome\":\"Chronicles: Medieval\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":1479730,\"nome\":\"Commandos: Origins\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1677280,\"nome\":\"Company of Heroes 3\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":1621690,\"nome\":\"Core Keeper\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":3321460,\"nome\":\"Crimson Desert Enhanced\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":368340,\"nome\":\"CrossCode\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1313140,\"nome\":\"Cult of the Lamb\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1091500,\"nome\":\"Cyberpunk 2077\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":19},{\"appid\":1868140,\"nome\":\"DAVE THE DIVER\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":588650,\"nome\":\"Dead Cells\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":548430,\"nome\":\"Deep Rock Galactic\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":5246700,\"nome\":\"Defilade\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":2010030,\"nome\":\"Denizen\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2152500,\"nome\":\"Dig In\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":7},{\"appid\":632470,\"nome\":\"Disco Elysium - The Final Cut\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":322330,\"nome\":\"Don't Starve Together\",\"ptbr\":false,\"ptpt\":true,\"idiomas\":12},{\"appid\":1239080,\"nome\":\"Door Kickers 2: Task Force North\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":742120,\"nome\":\"DRAGON QUEST\u00ae XI: Echoes of an Elusive Age\u2122 - Digital Edition of Light\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1708850,\"nome\":\"Drug Dealer Simulator 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":534380,\"nome\":\"Dying Light 2 Stay Human: Reloaded Edition\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":17},{\"appid\":3008130,\"nome\":\"Dying Light: The Beast\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":17},{\"appid\":1245620,\"nome\":\"ELDEN RING\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":427520,\"nome\":\"Factorio\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":30},{\"appid\":1002300,\"nome\":\"Fear & Hunger\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":2884190,\"nome\":\"Fight School Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":2909400,\"nome\":\"FINAL FANTASY VII REBIRTH\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1462040,\"nome\":\"FINAL FANTASY VII REMAKE INTERGRADE\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":505460,\"nome\":\"Foxhole\",\"ptbr\":false,\"ptpt\":true,\"idiomas\":6},{\"appid\":4434550,\"nome\":\"GAME CHAT TRANSLATOR\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":10},{\"appid\":271590,\"nome\":\"Grand Theft Auto V Legacy\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":4557160,\"nome\":\"Guilty or Not\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":2980270,\"nome\":\"HackHub - Ultimate Hacker Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":30},{\"appid\":1145360,\"nome\":\"Hades\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1145350,\"nome\":\"Hades II\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":553850,\"nome\":\"HELLDIVERS\u2122 2\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":990080,\"nome\":\"Hogwarts Legacy\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":367520,\"nome\":\"Hollow Knight\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2677660,\"nome\":\"Indiana Jones and the Great Circle\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1092790,\"nome\":\"Inscryption\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1426210,\"nome\":\"It Takes Two\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":3585800,\"nome\":\"Keep Digging\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":6},{\"appid\":2109770,\"nome\":\"Kingmakers\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":10},{\"appid\":1122690,\"nome\":\"Last Stop\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1966720,\"nome\":\"Lethal Company\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":2072450,\"nome\":\"Like a Dragon: Infinite Wealth\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2417610,\"nome\":\"METAL GEAR SOLID \u0394: SNAKE EATER\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2475490,\"nome\":\"Mouthwashing\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":16},{\"appid\":921570,\"nome\":\"OCTOPATH TRAVELER\u2122\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":9},{\"appid\":1150690,\"nome\":\"OMORI\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":4},{\"appid\":753640,\"nome\":\"Outer Wilds\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1623730,\"nome\":\"Palworld\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":1205520,\"nome\":\"Pentiment\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1687950,\"nome\":\"Persona 5 Royal\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":9},{\"appid\":2938460,\"nome\":\"Police Chief Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":18},{\"appid\":3768320,\"nome\":\"Police Simulator: Patrol Officers: Contraband Expansion\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":620,\"nome\":\"Portal 2\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":27},{\"appid\":108600,\"nome\":\"Project Zomboid\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":24},{\"appid\":3241660,\"nome\":\"R.E.P.O.\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":21},{\"appid\":1174180,\"nome\":\"Red Dead Redemption 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":653530,\"nome\":\"Return of the Obra Dinn\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":294100,\"nome\":\"RimWorld\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":24},{\"appid\":632360,\"nome\":\"Risk of Rain 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":526870,\"nome\":\"Satisfactory\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1244090,\"nome\":\"Sea of Stars: Sunset Edition\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1262350,\"nome\":\"SIGNALIS\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":8},{\"appid\":1548850,\"nome\":\"Six Days in Fallujah\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":11},{\"appid\":646570,\"nome\":\"Slay the Spire\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":1326470,\"nome\":\"Sons Of The Forest\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":1774580,\"nome\":\"STAR WARS Jedi: Survivor\u2122\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":413150,\"nome\":\"Stardew Valley\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1716740,\"nome\":\"Starfield\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":3160880,\"nome\":\"Tavern Legends\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":5},{\"appid\":105600,\"nome\":\"Terraria\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":2623190,\"nome\":\"The Elder Scrolls IV: Oblivion Remastered\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":2531310,\"nome\":\"The Last of Us\u2122 Part II Remastered\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":25},{\"appid\":292030,\"nome\":\"The Witcher 3: Wild Hunt \u2014 Remastered\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":18},{\"appid\":1493440,\"nome\":\"TORMENTOR\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":391540,\"nome\":\"Undertale\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":1627840,\"nome\":\"Universe For Sale\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":8},{\"appid\":892970,\"nome\":\"Valheim\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1794680,\"nome\":\"Vampire Survivors\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":424030,\"nome\":\"War of Rights\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":1235140,\"nome\":\"Yakuza: Like a Dragon\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11}],\"fa\":{\"15190\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 lan\u00e7ada\",\"autor\":\"GameVicio (v1.05, 17/06/2010)\",\"link\":\"https://www.centraldetraducoes.net.br/2009/03/traducao-do-brothers-in-arms-road-to-hill-30-pc.html\",\"nota\":\"Tradu\u00e7\u00e3o antiga, de 2010: a compatibilidade com a vers\u00e3o atual da Steam n\u00e3o foi confirmada.\"},\"322330\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 completa\",\"autor\":\"mod de cliente no Workshop da Steam (atualizado em 18/12/2026)\",\"link\":\"https://steamcommunity.com/sharedfiles/filedetails/?id=2785731953\",\"nota\":\"Oficialmente s\u00f3 tem portugu\u00eas de Portugal; a tradu\u00e7\u00e3o de f\u00e3 brasileira \u00e9 completa e est\u00e1 atualizada.\"},\"368340\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 lan\u00e7ada\",\"autor\":\"CrossCode Brasil (RookieBr-2, v1.4.0)\",\"link\":\"https://github.com/RookieBr-2/CrossCode-Brasil-CCloader/releases/download/1.4.0/CrossCode-Brasil.ccmod\",\"nota\":\"Completude (jogo base + DLC) n\u00e3o confirmada na varredura.\"},\"391540\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 completa\",\"autor\":\"tradu\u00e7\u00e3o 100% (~2016)\",\"link\":\"https://steamcommunity.com/app/391540/discussions/0/364041776196486345/\",\"nota\":\"Completa, mas antiga: coment\u00e1rios relatam que pode n\u00e3o funcionar na vers\u00e3o recente sem downgrade \u2014 compatibilidade atual n\u00e3o verificada.\"},\"1150690\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 completa\",\"autor\":\"OMORI Brasil (GitHub)\",\"link\":\"https://github.com/GabrielZarpellon/omoriptbr\",\"nota\":\"Completa/lan\u00e7ada, com ressalva de poss\u00edveis bugs.\"},\"1262350\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 \u2014 ver guia\",\"autor\":\"guia de instala\u00e7\u00e3o PT-BR na Steam\",\"link\":\"https://steamcommunity.com/app/1262350/\",\"nota\":\"Existe guia de instala\u00e7\u00e3o da tradu\u00e7\u00e3o PT-BR na Steam; a completude n\u00e3o foi confirmada na varredura.\"},\"1627840\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 completa\",\"autor\":\"Douglas S. Vieira (v1.0.2, 15/12/2026)\",\"link\":\"https://github.com/DouglasSVieira/Universe-for-Sale-PTBR-Translation\",\"nota\":\"Completa e testada.\"},\"1687950\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 em andamento\",\"autor\":\"projetos no Nexus Mods (FB Tradu\u00e7\u00f5es refazendo do zero)\",\"link\":\"https://www.nexusmods.com/games/persona5royal/mods?categoryName=Miscellaneous\",\"nota\":\"Em andamento: existem projetos publicados, mas a completude n\u00e3o foi confirmada.\"},\"5246700\":{\"selo\":\"Tradu\u00e7\u00e3o de f\u00e3 em andamento\",\"autor\":\"ZenkayMods (v2.2.1, atualizada em 17/12/2026)\",\"link\":\"https://www.nexusmods.com/defilade/mods/64\",\"nota\":\"Em andamento/beta: menus, r\u00e1dio, bal\u00f5es, relat\u00f3rios e mais de 12.000 textos; a dublagem continua em ingl\u00eas. Requer o DefiladeSE.\"}},\"counts\":{\"total\":101,\"oficial\":83,\"fan\":9,\"sem\":9}};\nvar API=location.hostname.endsWith(\"workers.dev\")?location.origin:\"https://tem-pt-br-ajudante.cavalhero608.workers.dev\";\nvar senha=\"\",listaPrivada=[],ultimoTeste=null,filtroCatalogo=\"sem\";\nfunction $(id){return document.getElementById(id)}\nfunction esc(s){return String(s==null?\"\":s).replace(/[&<>\"']/g,function(c){return{\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]})}\nfunction rotuloStatus(s){return{official:\"PT-BR oficial\",fan_found:\"Tradu\u00e7\u00e3o de f\u00e3\",possible:\"Poss\u00edvel \u2014 conferir\",not_found_in_scan:\"N\u00e3o encontrada na varredura\"}[s]||s}\nfunction classeStatus(s){return s===\"official\"?\"b-ok\":s===\"fan_found\"?\"b-fan\":s===\"possible\"?\"b-poss\":\"b-sem\"}\nasync function api(caminho,opts){\n opts=opts||{};opts.headers=Object.assign({},opts.headers||{});\n if(senha)opts.headers[\"X-Admin-Key\"]=senha;\n if(opts.body)opts.headers[\"Content-Type\"]=\"application/json\";\n var r=await fetch(API+caminho,opts);\n var dados=null;try{dados=await r.json()}catch(e){}\n if(!r.ok){var err=new Error((dados&&dados.error)||(\"HTTP \"+r.status));err.status=r.status;throw err}\n return dados;\n}\nfunction mostrarTudo(){\n [\"menu\",\"resumo\",\"lista\",\"testar\",\"conferir\",\"pedidos\",\"aplicar\"].forEach(function(id){$(id).classList.remove(\"hidden\")});\n}\nfunction cards(extra){\n var c=DADOS.counts;\n var html=[[\"Cat\u00e1logo\",c.total],[\"PT-BR oficial\",c.oficial],[\"Tradu\u00e7\u00e3o de f\u00e3\",c.fan],[\"Sem PT-BR\",c.sem]]\n  .map(function(x){return '<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+x[1]+'</div><div class=\"lab\">'+x[0]+'</div></div>'}).join(\"\");\n if(extra)html+=extra;\n $(\"cards\").innerHTML=html;\n}\nfunction desenharRanking(r){\n if(!r||!r.top10){$(\"ranking\").innerHTML='<p class=\"bad\">Ranking n\u00e3o carregou.</p>';return}\n $(\"ranking\").innerHTML=\"<p>Total de votos: <strong>\"+esc(r.total_votes)+\"</strong></p>\"+\n  (r.top10.length?\"<ul>\"+r.top10.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> \u2014 \"+esc(g.votes)+\" voto(s) (\"+esc(g.percent)+\"%)<br><small>appid \"+esc(g.appid)+\"</small></li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum voto ainda.</p>');\n}\nfunction desenharLista(){\n var q=$(\"busca-lista\").value.toLowerCase();\n var jogos=listaPrivada.filter(function(g){return !q||String(g.name).toLowerCase().includes(q)});\n $(\"lista-completa\").innerHTML=jogos.length?\"<ul>\"+jogos.map(function(g){\n  return \"<li><strong>\"+esc(g.name)+\"</strong> <span class='badge \"+classeStatus(g.status)+\"'>\"+esc(rotuloStatus(g.status))+\"</span><br>\"+\n  esc(g.votes||0)+\" voto(s) \u00b7 appid \"+esc(g.appid)+\n  (g.fan_link?'<br><a href=\"'+esc(g.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradu\u00e7\u00e3o</a>':\"\")+\n  (g.checked_at?\"<br><small>Conferido em \"+esc(g.checked_at)+\"</small>\":\"\")+\"</li>\"}).join(\"\")+\"</ul>\"\n  :'<p class=\"hint\">Nenhum jogo nessa busca.</p>';\n}\nasync function carregarTudo(){\n $(\"login-msg\").innerHTML=\"Carregando\u2026\";\n var ranking=null;try{ranking=await api(\"/ranking\")}catch(e){}\n desenharRanking(ranking);\n try{\n  var ov;\n  try{ov=await api(\"/admin/overview\")}\n  catch(e){ if(e.status!==404)throw e; ov=await api(\"/admin/list\"); }\n  listaPrivada=ov.games||[];\n  var votos=ov.total_votes!=null?ov.total_votes:listaPrivada.reduce(function(a,g){return a+(Number(g.votes)||0)},0);\n  cards('<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+esc(votos)+'</div><div class=\"lab\">Votos no ajudante</div></div>'+\n        '<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+listaPrivada.length+'</div><div class=\"lab\">Jogos no ajudante</div></div>');\n  desenharLista();mostrarTudo();\n  $(\"visao-privada\").innerHTML=\"<p><strong>\"+listaPrivada.length+\" jogo(s)</strong> no ajudante, <strong>\"+esc(votos)+\" voto(s)</strong> no total.</p>\"+\n   (listaPrivada.length?\"<ul>\"+listaPrivada.map(function(g){return \"<li><strong>\"+esc(g.name)+\"</strong> \u2014 \"+esc(g.votes||0)+\" voto(s) \u00b7 \"+esc(rotuloStatus(g.status))+\"</li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum jogo no ajudante ainda.</p>');\n  $(\"login-msg\").innerHTML='<span class=\"ok\">Entrou. Lista completa carregada.</span>';\n }catch(e){\n  mostrarTudo();cards();desenharLista();\n  $(\"login-msg\").innerHTML='<span class=\"bad\">N\u00e3o consegui carregar a lista completa: '+esc(e.message)+'.</span><br><span class=\"hint\">Se abriu o painel pelo arquivo, o navegador pode bloquear a leitura fora do endere\u00e7o do ajudante. O cat\u00e1logo e o teste parcial continuam funcionando aqui, e a ferramenta p\u00fablica n\u00e3o foi mexida.</span>';\n }\n}\n$(\"entrar\").onclick=function(){senha=$(\"senha\").value.trim();if(!senha){$(\"login-msg\").textContent=\"Digita a senha primeiro.\";return}carregarTudo()};\n$(\"recarregar\").onclick=carregarTudo;\n$(\"busca-lista\").oninput=desenharLista;\ndocument.querySelectorAll(\"[data-ir]\").forEach(function(b){b.onclick=function(){$(b.dataset.ir).scrollIntoView({behavior:\"smooth\"})}});\n\nfunction desenharCatalogo(){\n var q=$(\"busca-catalogo\").value.toLowerCase();\n var jogos=DADOS.catalogo.filter(function(g){\n  var tipo=g.ptbr?\"oficial\":(DADOS.fa[g.appid]?\"fan\":\"sem\");\n  return tipo===filtroCatalogo&&(!q||g.nome.toLowerCase().includes(q));\n });\n $(\"catalogo\").innerHTML=\"<ul>\"+jogos.map(function(g){\n  var fa=DADOS.fa[g.appid];\n  return \"<li><strong>\"+esc(g.nome)+\"</strong> <span class='badge \"+(g.ptbr?\"b-ok\":fa?\"b-fan\":\"b-sem\")+\"'>\"+esc(g.ptbr?\"PT-BR oficial\":fa?fa.selo:\"Sem PT-BR oficial\")+\"</span><br><small>appid \"+esc(g.appid)+\"</small>\"+\n  (fa&&fa.link?'<br><a href=\"'+esc(fa.link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradu\u00e7\u00e3o de f\u00e3</a>':\"\")+\n  (fa&&fa.nota?\"<br><small>\"+esc(fa.nota)+\"</small>\":\"\")+\n  '<br><button data-testar=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.nome)+'\">Testar este jogo</button></li>'}).join(\"\")+\"</ul>\";\n document.querySelectorAll(\"[data-testar]\").forEach(function(b){b.onclick=function(){\n  $(\"teste-nome\").value=b.dataset.nome;$(\"teste-appid\").value=b.dataset.testar;\n  $(\"testar\").scrollIntoView({behavior:\"smooth\"});rodarTeste();\n }});\n}\ndocument.querySelectorAll(\"[data-filtro]\").forEach(function(b){b.onclick=function(){filtroCatalogo=b.dataset.filtro;desenharCatalogo()}});\n$(\"busca-catalogo\").oninput=desenharCatalogo;\n\nasync function testeParcial(nome,appid){\n var q=encodeURIComponent('\"'+nome+'\" (pt-br OR portugues OR traducao) in:name,description');\n var r=await fetch(\"https://api.github.com/search/repositories?q=\"+q+\"&per_page=10\");\n if(!r.ok)throw new Error(\"GitHub respondeu HTTP \"+r.status);\n var dados=await r.json();\n return{status:\"teste_parcial\",name:nome,appid:Number(appid),evidence:{sources:{github:\"ok\",steam:\"conferindo\",workshop:\"conferindo\",nexus:\"conferindo\"},\n  findings:(dados.items||[]).map(function(x){return{source:\"github\",title:x.full_name,link:x.html_url,strength:\"conferir\"}}),\n  workshopSearch:\"https://steamcommunity.com/workshop/browse/?appid=\"+appid+\"&searchtext=\"+encodeURIComponent(\"portugu\u00eas tradu\u00e7\u00e3o pt-br\"),\n  nexusSearch:\"https://www.nexusmods.com/games?keyword=\"+encodeURIComponent(nome)}};\n}\nasync function rodarTeste(){\n var nome=$(\"teste-nome\").value.trim(),appid=$(\"teste-appid\").value.trim();\n if(!nome||!appid){$(\"teste-resultado\").innerHTML='<p class=\"bad\">Preenche nome e appid.</p>';return}\n $(\"teste-resultado\").innerHTML=\"<p>Testando\u2026 nada ser\u00e1 publicado.</p>\";\n try{\n  var dados;\n  try{dados=await api(\"/admin/test-scan\",{method:\"POST\",body:JSON.stringify({appid:Number(appid),name:nome})})}\n  catch(e){ if(e.status&&e.status!==404)throw e; dados=await testeParcial(nome,appid); }\n  ultimoTeste=dados;\n  var ev=dados.evidence||{},achados=ev.findings||[];\n  $(\"teste-resultado\").innerHTML='<h3>Resultado do teste</h3><p><strong>'+esc(dados.name||nome)+'</strong> '+\n   '<span class=\"badge '+classeStatus(dados.status)+'\">'+esc(dados.status===\"teste_parcial\"?\"Teste parcial \u2014 conferir\":rotuloStatus(dados.status))+'</span></p>'+\n   '<p class=\"ok\">Nada foi publicado na ferramenta.</p>'+\n   (dados.fan_link?'<p>Melhor achado: <a href=\"'+esc(dados.fan_link)+'\" target=\"_blank\" rel=\"noopener\">'+esc(dados.fan_title||dados.fan_link)+'</a></p>':\"\")+\n   (achados.length?\"<ul>\"+achados.map(function(f){return \"<li><strong>\"+esc(f.title)+\"</strong> <span class='badge'>\"+esc(f.source)+\" \u00b7 \"+esc(f.strength)+\"</span><br><a href='\"+esc(f.link)+\"' target='_blank' rel='noopener'>Abrir</a></li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum achado forte neste teste. Isso n\u00e3o prova que n\u00e3o existe tradu\u00e7\u00e3o.</p>')+\n   (ev.workshopSearch?'<p><a href=\"'+esc(ev.workshopSearch)+'\" target=\"_blank\" rel=\"noopener\">Conferir no Workshop</a> \u00b7 <a href=\"'+esc(ev.nexusSearch)+'\" target=\"_blank\" rel=\"noopener\">Conferir no Nexus</a></p>':\"\")+\n   '<button id=\"preparar-correcao\" style=\"width:100%\">Preparar corre\u00e7\u00e3o com este resultado</button>';\n  $(\"preparar-correcao\").onclick=function(){\n   $(\"ap-nome\").value=dados.name||nome;$(\"ap-appid\").value=dados.appid||appid;\n   if([\"fan_found\",\"official\",\"possible\",\"not_found_in_scan\"].includes(dados.status))$(\"ap-status\").value=dados.status;\n   $(\"ap-link\").value=dados.fan_link||\"\";$(\"ap-confirma\").checked=false;\n   $(\"aplicar\").scrollIntoView({behavior:\"smooth\"});\n  };\n }catch(e){$(\"teste-resultado\").innerHTML='<p class=\"bad\">Teste falhou: '+esc(e.message)+'. Nada foi publicado.</p>'}\n}\n$(\"rodar-teste\").onclick=rodarTeste;\n\n$(\"carregar-pedidos\").onclick=async function(){\n $(\"pedidos-lista\").innerHTML=\"<p>Carregando pedidos\u2026</p>\";\n try{\n  var r=await fetch(\"https://api.github.com/repos/DouglasSVieira/tem-pt-br/issues?state=open&per_page=50\");\n  if(!r.ok)throw new Error(\"GitHub respondeu HTTP \"+r.status);\n  var issues=(await r.json()).filter(function(i){return !i.pull_request});\n  $(\"pedidos-lista\").innerHTML=issues.length?\"<ul>\"+issues.map(function(i){\n   return \"<li><strong>\"+esc(i.title)+\"</strong><br><small>\"+esc(new Date(i.created_at).toLocaleString(\"pt-BR\"))+\"</small><br><a href='\"+esc(i.html_url)+\"' target='_blank' rel='noopener'>Abrir pedido</a></li>\"}).join(\"\")+\"</ul>\"\n   :'<p class=\"ok\">Nenhum pedido aberto agora.</p>';\n }catch(e){$(\"pedidos-lista\").innerHTML='<p class=\"bad\">N\u00e3o consegui ler os pedidos aqui: '+esc(e.message)+'.</p><p class=\"hint\">Usa o link do GitHub abaixo; a fila continua l\u00e1.</p>'}\n};\n\n$(\"aplicar-btn\").onclick=async function(){\n var corpo={appid:Number($(\"ap-appid\").value),name:$(\"ap-nome\").value.trim(),status:$(\"ap-status\").value,\n  fan_link:$(\"ap-link\").value.trim()||null,confirm:true};\n if(!corpo.appid||!corpo.name){$(\"aplicar-msg\").innerHTML='<p class=\"bad\">Preenche nome e appid.</p>';return}\n if(!$(\"ap-confirma\").checked){$(\"aplicar-msg\").innerHTML='<p class=\"bad\">Marca a confirma\u00e7\u00e3o primeiro.</p>';return}\n if(!confirm(\"Aplicar na ferramenta p\u00fablica?\\n\\n\"+corpo.name+\" \u2192 \"+rotuloStatus(corpo.status)+\"\\n\\nIsso vale pra todo mundo.\"))return;\n $(\"aplicar-msg\").innerHTML=\"<p>Aplicando\u2026</p>\";\n try{\n  var dados=await api(\"/admin/apply\",{method:\"POST\",body:JSON.stringify(corpo)});\n  $(\"aplicar-msg\").innerHTML='<p class=\"ok\">Corre\u00e7\u00e3o aplicada: '+esc(dados.name||corpo.name)+' \u2192 '+esc(rotuloStatus(dados.status||corpo.status))+'.</p>';\n  $(\"ap-confirma\").checked=false;carregarTudo();\n }catch(e){\n  var texto=\"Corre\u00e7\u00e3o Tem PT-BR? pra aplicar: \"+corpo.name+\" (appid \"+corpo.appid+\") \u2192 \"+rotuloStatus(corpo.status)+(corpo.fan_link?\" \u00b7 \"+corpo.fan_link:\"\");\n  $(\"aplicar-msg\").innerHTML='<p class=\"bad\">N\u00e3o apliquei: '+esc(e.message)+'.</p><p class=\"hint\">Se o ajudante novo ainda n\u00e3o subiu, copia este texto e manda pro Chiclete aplicar contigo:</p><pre>'+esc(texto)+'</pre>';\n }\n};\n\nvar rankingPublico=null,simulacao={};\nfunction desenharPublico(){\n var r=rankingPublico;\n $(\"visao-publica\").innerHTML=\"<p>Cat\u00e1logo: <strong>101 jogos</strong> (83 oficial \u00b7 10 f\u00e3 \u00b7 8 sem PT-BR)</p>\"+\n  (r?\"<p>Ranking p\u00fablico: <strong>\"+esc(r.total_votes)+\" voto(s)</strong> no total, s\u00f3 top 10.</p>\"+\n   (r.top10.length?\"<ul>\"+r.top10.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> \u2014 \"+esc(g.votes)+\" voto(s) (\"+esc(g.percent)+\"%)</li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Top 10 vazio.</p>')\n  :'<p class=\"warn\">N\u00e3o consegui ler o ranking ao vivo daqui. Na confer\u00eancia de visitante em 21/12/2026 era: 1 voto total, Blue Prince com 1 (100%).</p>');\n var sel=$(\"sim-jogo\");\n sel.innerHTML=DADOS.catalogo.filter(function(g){return !g.ptbr&&!DADOS.fa[g.appid]})\n  .map(function(g){return '<option value=\"'+esc(g.appid)+'\">'+esc(g.nome)+\"</option>\"}).join(\"\");\n}\nasync function carregarPublico(){\n try{var r=await fetch(API+\"/ranking\");if(!r.ok)throw new Error(r.status);rankingPublico=await r.json()}catch(e){rankingPublico=null}\n desenharPublico();\n}\n$(\"sim-votar\").onclick=function(){\n var appid=$(\"sim-jogo\").value;\n var jogo=DADOS.catalogo.find(function(g){return String(g.appid)===String(appid)});\n simulacao[appid]=(simulacao[appid]||0)+1;\n var base=rankingPublico?rankingPublico.top10:[];\n var linhas=base.map(function(g){return{name:g.name,votes:g.votes+(simulacao[g.appid]||0),teste:!!simulacao[g.appid]}});\n Object.keys(simulacao).forEach(function(id){\n  if(!base.some(function(g){return String(g.appid)===String(id)})){\n   var j=DADOS.catalogo.find(function(g){return String(g.appid)===String(id)});\n   linhas.push({name:j?j.nome:id,votes:simulacao[id],teste:true});\n  }});\n linhas.sort(function(a,b){return b.votes-a.votes});\n $(\"sim-resultado\").innerHTML='<p><span class=\"badge b-poss\">TESTE \u2014 n\u00e3o contou</span></p><ul>'+\n  linhas.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> \u2014 \"+esc(g.votes)+\" voto(s)\"+(g.teste?' <span class=\"badge b-poss\">com teu teste</span>':\"\")+\"</li>\"}).join(\"\")+\n  '</ul><p class=\"ok\">Isso \u00e9 s\u00f3 simula\u00e7\u00e3o nesta tela. O ranking p\u00fablico continua igual.</p>';\n};\n$(\"sim-limpar\").onclick=function(){simulacao={};$(\"sim-resultado\").innerHTML='<p class=\"hint\">Simula\u00e7\u00e3o limpa. Nada tinha sido enviado.</p>'};\n$(\"limpar-voto\").onclick=async function(){\n if(!senha){$(\"limpar-msg\").innerHTML='<p class=\"bad\">Entra com a senha primeiro.</p>';return}\n if(!$(\"limpar-confirma\").checked){$(\"limpar-msg\").innerHTML='<p class=\"bad\">Marca a confirma\u00e7\u00e3o primeiro.</p>';return}\n if(!confirm(\"Apagar o voto de teste do Blue Prince do ranking p\u00fablico?\\n\\nS\u00f3 apaga se ele continuar sendo o \u00fanico voto do jogo.\"))return;\n $(\"limpar-msg\").innerHTML=\"<p>Limpando\u2026</p>\";\n try{\n  var dados=await api(\"/admin/clear-test-vote\",{method:\"POST\",body:JSON.stringify({appid:1569580,confirm:true})});\n  $(\"limpar-msg\").innerHTML='<p class=\"ok\">Voto de teste apagado. Ranking agora: '+esc(dados.total_votes)+' voto(s).</p>';\n  $(\"limpar-confirma\").checked=false;carregarPublico();carregarTudo();\n }catch(e){\n  $(\"limpar-msg\").innerHTML='<p class=\"bad\">N\u00e3o apaguei nada: '+esc(e.message)+'.</p><p class=\"hint\">Se o ajudante novo ainda n\u00e3o subiu, a limpeza fica preparada aqui e a gente faz junto depois de subir. O voto continua vis\u00edvel at\u00e9 l\u00e1.</p>';\n }\n};\ncarregarPublico();\ncards();desenharCatalogo();carregarTudo();\n</script>\n</body>\n</html>\n";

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
      // Status de um jogo: devolve o guardado se fresco; senão varre e atualiza.
      if (url.pathname === "/status" && request.method === "GET") {
        const appid = Number(url.searchParams.get("appid"));
        const name = url.searchParams.get("name") || "";
        if (!appid || !name) return json(request, { error: "appid e name são obrigatórios" }, 400);
        const row = await env.DB.prepare("SELECT * FROM games WHERE appid=?1").bind(appid).first();
        const fresh = row && Date.now() - Date.parse(row.checked_at) < FRESH_MS;
        const record = fresh ? row : await scanGame(env, appid, name);
        return json(request, { ...record, evidence: JSON.parse(record.evidence || "{}"), cached: Boolean(fresh) });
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
          `SELECT g.appid,g.name,g.status,g.fan_link,g.fan_source,g.checked_at,COUNT(v.device_hash) AS votes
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
           ON CONFLICT(appid) DO UPDATE SET name=?2,status=?3,fan_link=?4,fan_source='painel',checked_at=?5`
        ).bind(Number(body.appid), body.name, body.status, body.fan_link || null, now).run();
        return json(request, { ok: true, appid: Number(body.appid), name: body.name, status: body.status, fan_link: body.fan_link || null });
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
