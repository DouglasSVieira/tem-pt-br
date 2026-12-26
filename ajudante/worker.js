// Tem PT-BR? — ajudante (Cloudflare Worker + D1, plano grátis)
// Faz o que a página sozinha não faz:
//  1) Varre tradução de fã em várias fontes, pelo servidor (sem bloqueio de CORS):
//     Steam oficial (PT-BR oficial?), Central de Traduções (autorizada em
//     24/12 pelo admin ARROW: direcionar pro site deles, com crédito),
//     GameVicio e Tribo Gamer (link de busca manual, sem leitura
//     automática não autorizada), GitHub, guias da Steam, Steam Workshop
//     e Nexus Mods. Guia da Steam só entra como "possível" (conferência manual).
//  2) Achou tradução de alguém: guarda link individual + crédito da fonte
//     como "possível" aguardando o Douglas aprovar no painel. Só depois da
//     aprovação vira "fan_found" público. Nunca link direto de download,
//     nunca hospeda arquivo: só a página oficial de quem traduziu.
//  3) Não achou: guarda "não encontrada na varredura de <data>" — nunca afirma
//     que não existe. Achado duvidoso vira "possível", sem trocar o selo sozinho.
//  4) Bônus do mesmo ajudante: voto contando de verdade entre pessoas,
//     ranking público só top 10 e listinha completa atrás de senha (ADMIN_KEY).
//
// Segredos (só no painel da Cloudflare, nunca no chat nem no código):
//  - ADMIN_KEY: senha inventada pelo Douglas pra ver a listinha completa.
//  - STEAM_API_KEY (opcional): chave gratuita da Steam dele; sem ela, o
//    Workshop fica "não conferido (falta a chave)" com link de busca pronto.

const ALLOWED_ORIGINS = [
  "https://douglassvieira.github.io",
  "http://localhost:8787",
  "http://127.0.0.1:8787",
];
const DIA_MS = 24 * 60 * 60 * 1000;
// Cache (ajuste 25/12, fila completa): "não encontrada" revarre em 7 dias e
// "possível" em 4 dias. Com 2 dias, os ~212 sem PT-BR oficial venceriam de
// novo antes de a fila andar (demanda de 106/dia contra ~20/dia do cron
// antigo): a varredura completa nunca fechava. Achado aguardando aprovação
// continua "possible" — nada publica sozinho. Correção manual do painel
// NUNCA é sobrescrita sozinha — só o Douglas muda, no painel.
function freshMs(row) {
  if (!row) return 0;
  if (row.fan_source === "painel") return Infinity;
  if (row.status === "not_found_in_scan" || row.status === "possible") {
    // Falha transitória (Steam/GitHub não respondeu) revarre em 6h pra se
    // recuperar sozinho. Fonte estruturalmente não conferida (Workshop sem
    // chave, Nexus sem confirmação, link manual) NÃO encurta o prazo:
    // revarrer não muda nada e só queimaria as outras fontes.
    try {
      const src = (JSON.parse(row.evidence || "{}").sources) || {};
      if (src.steam === "error" || src.github === "error") return 6 * 60 * 60 * 1000;
    } catch {}
    if (row.status === "possible") return 4 * DIA_MS;
  }
  return 7 * DIA_MS;
}
// Estados de fonte (25/12, fim do "sempre conferindo"):
//  ok               = conferido de verdade nessa varredura
//  error            = não respondeu (transitório, revarre em 6h)
//  checking         = respondeu só em parte (GitHub parcial)
//  sem_chave        = Workshop sem STEAM_API_KEY: NÃO conferido, e não é
//                     "procurando" — só sai disso com a chave do Douglas
//  sem_confirmacao  = Nexus: consulta vazia/quebrada não prova ausência
//  link_manual      = sem leitura automática autorizada; link de busca pronto
//  nao_conferido    = não rodou nessa varredura (ex.: Steam não respondeu)
export const MOTIVO_FONTE = {
  sem_chave: "falta a chave da Steam no ajudante",
  sem_confirmacao: "a consulta não prova que não exista",
  link_manual: "sem leitura automática autorizada — confere no link de busca",
  nao_conferido: "não rodou nessa varredura",
  error: "não respondeu nessa varredura",
  checking: "respondeu só em parte",
};
export function resumoFontes(sources) {
  const conferidas = [], naoConferidas = [], falharam = [];
  for (const [f, estado] of Object.entries(sources || {})) {
    if (estado === "ok") conferidas.push(f);
    else if (estado === "error") falharam.push({ source: f, estado, motivo: MOTIVO_FONTE.error });
    else naoConferidas.push({ source: f, estado, motivo: MOTIVO_FONTE[estado] || estado });
  }
  return { conferidas, nao_conferidas: naoConferidas, falharam,
    completa: naoConferidas.length === 0 && falharam.length === 0 };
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
  // Nenhum achado automático aparece sozinho: forte ou possível, tudo
  // espera o Douglas aprovar no painel (botão confirmar -> fan_found).
  const ordem = { central: 0, gamevicio: 1, tribogamer: 2, guides: 3, workshop: 4, nexus: 5, github: 6 };
  const best = findings.filter((f) => f.strength === "strong" || f.strength === "possible")
    .sort((a, b) =>
      (a.strength === b.strength ? 0 : a.strength === "strong" ? -1 : 1) ||
      (ordem[a.source] ?? 9) - (ordem[b.source] ?? 9))[0];
  if (best) return { status: "possible", best };
  return { status: "not_found_in_scan", best: null };
}

// Link de divulgação válido: página oficial da fonte, nunca download
// direto/redirect/arquivo. Vale pra todo achado guardado.
export function linkDivulgacaoValido(link) {
  try {
    const u = new URL(String(link || ""));
    if (u.protocol !== "https:") return false;
    if (/\.(zip|rar|7z|exe|msi|apk|iso)$/i.test(u.pathname)) return false;
    if (/redirect|download/i.test(u.hostname + u.pathname)) return false;
    return true;
  } catch { return false; }
}

export function hasOfficialPtBr(supportedLanguages) {
  const s = normalize(String(supportedLanguages || "").replace(/<[^>]+>/g, " "));
  return s.includes("portuguese brazil") || s.includes("portugues brasil");
}

// ---------- fontes ----------
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
// Auto-recuperação (pedido do Douglas 22/12): nenhuma fonte pode travar a
// varredura. Timeout sempre (padrão 8s) e 1 nova tentativa com espera curta
// em falha de rede, limite (429) ou erro do servidor (5xx). Fonte que mesmo
// assim não responde vira "error"/"checking" no cartão — nunca derruba o resto.
async function fetchJson(url, opts = {}) {
  const { timeoutMs = 8000, ...rest } = opts;
  let ultimoErro;
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      const r = await fetch(url, {
        ...rest,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": "tem-pt-br (Douglas S. Vieira)", ...(opts.headers || {}) },
      });
      if (r.ok) return r.json();
      ultimoErro = new Error(`HTTP ${r.status}`);
      if (r.status !== 429 && r.status < 500) throw ultimoErro;
    } catch (e) {
      ultimoErro = e;
      if (e && /^HTTP (?!429|5)/.test(String(e.message))) throw e;
    }
    if (tentativa === 0) await dormir(700);
  }
  throw ultimoErro;
}

async function scanSteamOfficial(appid) {
  const data = await fetchJson(`https://store.steampowered.com/api/appdetails?appids=${appid}&l=brazilian`, { timeoutMs: 6000 });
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
        { headers: { Accept: "application/vnd.github+json" }, timeoutMs: 6000 }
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
    return { state: "sem_chave", findings: [], searchLink: `https://steamcommunity.com/workshop/browse/?appid=${appid}&searchtext=${encodeURIComponent("português tradução pt-br")}` };
  }
  const params = new URLSearchParams({
    key: env.STEAM_API_KEY, query_type: "1", page: "1", cursor: "*",
    numperpage: "20", appid: String(appid),
    search_text: "português tradução pt-br", filetype: "0",
    return_short_description: "true",
  });
  const data = await fetchJson(`https://api.steampowered.com/IPublishedFileService/QueryFiles/v1/?${params}`, { timeoutMs: 6000 });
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
      timeoutMs: 6000,
    });
    const nodes = data?.data?.mods?.nodes || [];
    // Auditoria 21/12: a consulta do Nexus responde lista vazia mesmo
    // existindo o mod (ex.: Blue Prince). Vazio aqui NÃO é "conferido":
    // fica "checking" com link de busca, nunca marca como conferido.
    if (!nodes.length) return { state: "sem_confirmacao", findings: [], searchLink };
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
    return { state: "sem_confirmacao", findings: [], searchLink };
  }
}

// Central de Traduções / GameVicio / Tribo Gamer: busca pública do
// próprio site, um jogo por vez (link individual). Só guarda a página
// oficial da tradução, com crédito da fonte; redirect/download nunca
// entra. Achado aqui entra como "possível" aguardando aprovação no
// painel, igual às outras. Central autorizada em 24/12 (admin ARROW):
// direcionar a pessoa pro site deles, onde ela baixa — nunca hospedar
// arquivo nem link direto de download aqui.
export function extrairAchadosSite(html, name, source, dominio) {
  const findings = [];
  const seen = new Set();
  for (const m of String(html || "").matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let link;
    try { link = new URL(m[1], `https://${dominio}/`).href; } catch { continue; }
    const host = new URL(link).hostname;
    if (host !== dominio && !host.endsWith("." + dominio)) continue;
    if (!linkDivulgacaoValido(link) || seen.has(link)) continue;
    const texto = m[2].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    if (!texto || texto.length > 200) continue;
    // Dublagem sozinha não é tradução de texto: não entra.
    const textoNorm = normalize(texto);
    if (textoNorm.includes("dublagem") && !textoNorm.includes("traducao")) continue;
    const forca = scoreMatch(name, texto, "tradução português");
    if (forca === "no") continue;
    seen.add(link);
    findings.push({
      source,
      title: texto.slice(0, 160),
      description: `Página oficial na ${{ central: "Central de Traduções", gamevicio: "GameVicio", tribogamer: "Tribo Gamer" }[source] || source} — conferir no painel antes de divulgar.`,
      link,
      updatedAt: null,
      strength: "possible",
      _forte: forca === "strong",
    });
  }
  // Jogo base antes de DLC/edição: título exato primeiro, resto na ordem do site.
  findings.sort((a, b) => (b._forte ? 1 : 0) - (a._forte ? 1 : 0));
  return findings.slice(0, 5).map(({ _forte, ...f }) => f);
}

export async function scanSiteTraducao(name, source, dominio) {
  // Central de Traduções é Blogger: busca é /search?q= (o ?s= devolve
  // posts recentes, não resultado). GameVicio/Tribo usam ?s=.
  const searchLink = source === "central"
    ? `https://www.${dominio}/search?q=${encodeURIComponent(name)}`
    : `https://${dominio}/?s=${encodeURIComponent(name + " tradução")}`;
  // GameVicio/Tribo Gamer não deram autorização de leitura em massa
  // (só a Central autorizou, 24/12): nada de buscar a página deles a
  // cada varredura. Fica "link_manual" com a busca pronta; achado
  // nesses sites entra pelo pedido/painel, com aprovação do Douglas.
  // Pra reativar a leitura automática: autorização deles primeiro.
  if (source === "gamevicio" || source === "tribogamer") {
    return { state: "link_manual", findings: [], searchLink };
  }
  try {
    const r = await fetch(searchLink, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; tem-pt-br)" },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return { state: "ok", findings: extrairAchadosSite(await r.text(), name, source, dominio), searchLink };
  } catch {
    return { state: "error", findings: [], searchLink };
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

  // Regra do Douglas (24/12): jogo com PT-BR oficial NUNCA recebe link
  // de fã — nem busca. Steam sem responder também não busca: sem saber
  // se é oficial, não se divulga tradução de fã.
  const findings = [];
  let guides = { state: "checking", findings: [] };
  let workshop = { state: "checking", findings: [] };
  let nexus = { state: "checking", findings: [] };
  let central = { state: "checking", findings: [] };
  let gamevicio = { state: "checking", findings: [] };
  let tribogamer = { state: "checking", findings: [] };
  if (officialPtBr === false) {
    const [ghR, guidesR, workshopR, nexusR, ctR, gvR, tgR] = await Promise.allSettled([
      scanGitHub(realName), scanSteamGuides(appid, realName),
      scanWorkshop(env, appid, realName), scanNexus(realName),
      scanSiteTraducao(realName, "central", "centraldetraducoes.net.br"),
      scanSiteTraducao(realName, "gamevicio", "gamevicio.com"),
      scanSiteTraducao(realName, "tribogamer", "tribogamer.com"),
    ]);
    if (ghR.status === "fulfilled") {
      findings.push(...ghR.value.findings);
      sources.github = ghR.value.complete ? "ok" : "checking";
    } else sources.github = "error";
    guides = guidesR.status === "fulfilled" ? guidesR.value : guides;
    sources.guides = guides.state;
    findings.push(...guides.findings);
    workshop = workshopR.status === "fulfilled" ? workshopR.value : { state: "error", findings: [] };
    sources.workshop = workshop.state;
    findings.push(...(workshop.findings || []));
    nexus = nexusR.status === "fulfilled" ? nexusR.value : nexus;
    sources.nexus = nexus.state;
    findings.push(...nexus.findings);
    central = ctR.status === "fulfilled" ? ctR.value : central;
    sources.central = central.state;
    findings.push(...central.findings);
    gamevicio = gvR.status === "fulfilled" ? gvR.value : gamevicio;
    sources.gamevicio = gamevicio.state;
    findings.push(...gamevicio.findings);
    tribogamer = tgR.status === "fulfilled" ? tgR.value : tribogamer;
    sources.tribogamer = tribogamer.state;
    findings.push(...tribogamer.findings);
  }
  // Só link de divulgação válido pode ser guardado/divulgado.
  const validos = findings.filter((f) => linkDivulgacaoValido(f.link));

  const decided = officialPtBr
    ? { status: "official", best: null }
    : officialPtBr === null
      ? { status: "not_found_in_scan", best: null }
      : decideStatus(validos);

  if (officialPtBr === null) {
    for (const f of ["central", "gamevicio", "tribogamer", "github", "guides", "workshop", "nexus"])
      if (!sources[f]) sources[f] = "nao_conferido";
  }
  const record = {
    appid: Number(appid),
    name: realName,
    status: decided.status,
    fan_link: decided.best?.link || null,
    fan_source: decided.best?.source || null,
    fan_title: decided.best?.title || null,
    evidence: JSON.stringify({ sources, resumo: resumoFontes(sources), findings: validos, guidesSearch: guides.searchLink || null, workshopSearch: workshop.searchLink || null, nexusSearch: nexus.searchLink || null, centralSearch: central.searchLink || null, gamevicioSearch: gamevicio.searchLink || null, tribogamerSearch: tribogamer.searchLink || null }),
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
    "Access-Control-Allow-Headers": "Content-Type,X-Admin-Key,Authorization",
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


// ---------- reforco de seguranca 24/12: trava leve + anti-spam ----------
// IP nunca guardado puro: so o hash. Limites folgados pro usuario comum.
async function ensureRateTable(env){
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0)").run();
}
async function rateKey(request, escopo){
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "sem-ip";
  return escopo + ":" + (await sha256(String(ip).split(",")[0].trim())).slice(0,32);
}
// Retorna true se pode seguir; false se estourou (e ja registra a tentativa).
async function rateAllow(env, key, limite, janelaMs){
  await ensureRateTable(env);
  const now = Date.now();
  const row = await env.DB.prepare("SELECT n, window_start, blocked_until FROM rate_limits WHERE k=?1").bind(key).first();
  if (row && row.blocked_until > now) return false;
  if (!row || now - row.window_start > janelaMs) {
    await env.DB.prepare("INSERT INTO rate_limits(k,n,window_start,blocked_until) VALUES(?1,1,?2,0) ON CONFLICT(k) DO UPDATE SET n=1, window_start=?2, blocked_until=0").bind(key, now).run();
    return true;
  }
  const n = row.n + 1;
  const blocked = n > limite ? now + janelaMs : 0;
  await env.DB.prepare("UPDATE rate_limits SET n=?2, blocked_until=?3 WHERE k=?1").bind(key, n, blocked).run();
  return n <= limite;
}
async function rateClear(env, key){
  await ensureRateTable(env);
  await env.DB.prepare("DELETE FROM rate_limits WHERE k=?1").bind(key).run();
}

async function ensureUserTables(env){
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, salt TEXT NOT NULL, emoji TEXT DEFAULT '🎮', photo TEXT DEFAULT '', created_at TEXT, last_seen TEXT)").run();
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS user_items (user_id INTEGER, kind TEXT, appid INTEGER, name TEXT, PRIMARY KEY(user_id,kind,appid))").run();
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, username TEXT, text TEXT, created_at TEXT)").run();
}
async function passHash(password,salt){let h=salt+":"+password;for(let i=0;i<5000;i++)h=await sha256(h);return h}
async function userToken(env,id){const exp=Date.now()+1000*60*60*24*30;const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(env.ADMIN_KEY||"tem-pt-br"),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode("user:"+id+":"+exp));return id+"."+exp+"."+[...new Uint8Array(sig)].map(b=>b.toString(16).padStart(2,"0")).join("")}
async function authUser(request,env){const m=(request.headers.get("Authorization")||"").match(/^Bearer (\d+)\.(\d+)\.([0-9a-f]+)$/);if(!m||Number(m[2])<Date.now())return null;const exp=m[2];const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(env.ADMIN_KEY||"tem-pt-br"),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode("user:"+m[1]+":"+exp));const hex=[...new Uint8Array(sig)].map(b=>b.toString(16).padStart(2,"0")).join("");if(!timingSafeEqual(m[3],hex))return null;return await env.DB.prepare("SELECT id,username,emoji,photo,created_at,last_seen FROM users WHERE id=?1").bind(Number(m[1])).first()}
async function userPayload(env,u){const {results}=await env.DB.prepare("SELECT kind,appid,name FROM user_items WHERE user_id=?1 ORDER BY kind,name").bind(u.id).all();return {id:u.id,username:u.username,emoji:u.emoji,photo:u.photo,favorites:results.filter(r=>r.kind==="favorite"),votes:results.filter(r=>r.kind==="vote")}}

// ---------- feedback da Karine (22/12): sugestoes na busca + resumo ----------
// Douglas controla pelo painel, so com botoes: sugestoes ao digitar,
// completar com a Steam e modo resumo+"saiba mais". Padrao: tudo ligado.
const SETTINGS_DEFAULT = { sugestoes: true, steam: true, resumo: true, top100: true, minhaLista: true, lancamentos: true, catalogoAmpliado: true };
async function ensureSettings(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
}
async function getSettings(env) {
  await ensureSettings(env);
  const { results } = await env.DB.prepare("SELECT key,value FROM settings").all();
  const out = { ...SETTINGS_DEFAULT };
  for (const r of results) if (r.key in out) out[r.key] = r.value !== "0";
  return out;
}
async function setSetting(env, key, value) {
  if (!(key in SETTINGS_DEFAULT)) throw new Error("configuração desconhecida");
  await ensureSettings(env);
  await env.DB.prepare(
    "INSERT INTO settings (key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=?2"
  ).bind(key, value ? "1" : "0").run();
  return getSettings(env);
}
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
// Palavras de franquias/jogos conhecidos: corrige erro de escrita palavra
// a palavra ("cau of dute 2" -> "call of duty 2") antes de buscar na Steam.
const VOCAB_BUSCA = ["call","duty","counter","strike","grand","theft","auto","resident","evil",
  "silent","hill","final","fantasy","dragon","quest","monster","hunter","dark","souls","elden",
  "ring","witcher","cyberpunk","hollow","knight","stardew","valley","terraria","portal","persona",
  "royal","blue","prince","fear","hunger","undertale","deltarune","omori","signalis","crosscode",
  "brothers","arms","universe","sale","dead","cells","hades","celeste","balatro","factorio",
  "rimworld","valheim","palworld","terraria","mortal","kombat","street","fighter","tekken",
  "assassin","creed","far","cry","tomb","raider","god","war","spider","batman","arkham",
  "fallout","skyrim","elder","scrolls","diablo","warcraft","starcraft","age","empires",
  "civilization","cities","skylines","planet","zoo","coaster","euro","truck","simulator",
  "farming","fishing","hunting","racing","football","manager","sniper","elite","squad",
  "helldivers","deep","rock","galactic","lethal","company","phasmophobia","dead","by","daylight",
  "rainbow","six","siege","apex","legends","overwatch","valorant","fortnite","pubg","rust",
  "ark","survival","evolved","dayz","project","zomboid","dwarfs","dwarf","fortress"];
const APELIDOS_BUSCA = { cod: "call of duty", gta: "grand theft auto", cs: "counter strike",
  cs2: "counter strike 2", rdr2: "red dead redemption 2", fh: "fear hunger" };
// So appids conferidos na Steam entram aqui (reserva se a Steam nao responder).
const CONHECIDOS_BUSCA = {
  "call of duty": { appid: 2620, name: "Call of Duty®" },
  "call of duty 2": { appid: 2630, name: "Call of Duty® 2" },
};
export function corrigirTermoBusca(bruto) {
  const termo = normalize(bruto);
  if (APELIDOS_BUSCA[termo]) return APELIDOS_BUSCA[termo];
  const tokens = termo.split(" ").filter(Boolean);
  let mudou = false;
  const corrigidos = tokens.map((t) => {
    if (t.length < 3 || /^\d+$/.test(t) || VOCAB_BUSCA.includes(t)) return t;
    let melhor = null, dist = 99;
    for (const v of VOCAB_BUSCA) {
      if (v[0] !== t[0]) continue;
      const d = editDistance(t, v);
      if (d < dist) { dist = d; melhor = v; }
    }
    if (melhor && dist <= 2) { mudou = true; return melhor; }
    return t;
  });
  return mudou ? corrigidos.join(" ") : termo;
}
async function steamSuggestions(term) {
  const data = await fetchJson(
    `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=brazilian&cc=BR`,
    { timeoutMs: 5000 }
  );
  return (data.items || [])
    .filter((i) => i && i.id && i.name && (i.type === "app" || !i.type))
    .slice(0, 10)
    .map((i) => ({ appid: Number(i.id), name: String(i.name) }));
}
export async function sugestoesBusca(env, bruto) {
  const settings = await getSettings(env);
  const termo = normalize(bruto).slice(0, 60);
  if (!settings.sugestoes || termo.length < 2) return { settings, suggestions: [] };
  const corrigido = corrigirTermoBusca(termo);
  const termos = [...new Set([termo, corrigido])];
  let itens = [];
  if (settings.steam) {
    const lotes = await Promise.all(termos.map((t) =>
      steamSuggestions(t).then((r) => r.map((x) => ({ ...x, corrected: t !== termo })))
        .catch(() => [])));
    itens = lotes.flat();
  }
  // Reserva conhecida: mesmo se a Steam nao responder, a correcao aparece.
  for (const t of termos) {
    const k = CONHECIDOS_BUSCA[t];
    if (k) itens.push({ ...k, corrected: t !== termo });
  }
  const vistos = new Set();
  const pontuar = (x) => {
    const nome = normalize(x.name);
    if (nome === corrigido) return 0;
    if (nome.startsWith(corrigido)) return 1;
    if (nome.split(" ").some((w) => w.startsWith(termo))) return 2;
    if (nome.includes(corrigido)) return 3;
    return 4 + editDistance(corrigido, nome);
  };
  const suggestions = itens
    .filter((x) => { if (vistos.has(x.appid)) return false; vistos.add(x.appid); return true; })
    .sort((a, b) => pontuar(a) - pontuar(b) || a.name.localeCompare(b.name))
    .slice(0, 8);
  return { settings, query: termo, corrected: corrigido !== termo ? corrigido : null, suggestions };
}

// ---------- top 100 Steam (pedido do Douglas 22/12) ----------
// Catalogo deixa de ser so biblioteca/desejos: entra tambem o top 100
// por jogadores simultaneos da Steam, atualizado pelo ajudante com
// cache no D1. Idiomas sao conferidos em lotes (limite de subrequests
// do Cloudflare): jogo ainda sem idioma conferido vai com ptbr:null e
// a pagina mostra "conferindo", nunca "sem PT-BR" sem conferir.
export function nomeProvisorioSteam(jogo = {}, posicao = null) {
  if (jogo.top100?.rank) {
    return `Aguardando nome e idioma — Top 100 Steam #${jogo.top100.rank}`;
  }
  if (jogo.lancamento) {
    return posicao
      ? `Aguardando nome e idioma — lançamento Steam #${posicao}`
      : `Aguardando nome e idioma — lançamento Steam (appid ${jogo.appid || "?"})`;
  }
  if (jogo.catalogoAmpliado) {
    return `Aguardando nome e idioma — catálogo ampliado Steam (appid ${jogo.appid || "?"})`;
  }
  return `Aguardando nome e idioma — Steam (appid ${jogo.appid || "?"})`;
}
function nomeSteamReal(nome) {
  const limpo = String(nome || "").trim();
  return Boolean(limpo) &&
    !limpo.startsWith("Aguardando nome e idioma —") && !limpo.startsWith("Conferindo nome e idioma —") &&
    !/^(Buscando nome|Nome ainda|A Steam não devolveu)/.test(limpo);
}
export function normalizarJogoSteam(jogo = {}, posicao = null) {
  const g = { ...jogo, appid: Number(jogo.appid) || jogo.appid };
  if (nomeSteamReal(g.nome) && !g.nome_pendente) {
    g.nome = String(g.nome).trim();
    delete g.nome_pendente;
  } else {
    g.nome = nomeProvisorioSteam(g, posicao);
    g.nome_pendente = true;
  }
  if (g.ptbr === undefined) g.ptbr = null;
  return g;
}
export function jogoSteamConferido(jogo) {
  return Boolean(jogo) && nomeSteamReal(jogo.nome) && !jogo.nome_pendente &&
    jogo.ptbr !== null && jogo.ptbr !== undefined;
}
function resumoListaSteam(games) {
  const conferidos = games.filter(jogoSteamConferido).length;
  return { total: games.length, conferidos,
    pendentes: Math.max(0, games.length - conferidos),
    completo: games.length > 0 && conferidos === games.length };
}
async function enriquecerLoteSteam(games, lote = 24) {
  // Quem já falhou vai pro fim da fila: um jogo que a Steam não
  // detalha (removido, por exemplo) não trava o lote dos seguintes;
  // ele fica "conferindo" e é tentado de novo nos ciclos seguintes.
  const faltam = games.filter((g) => !jogoSteamConferido(g))
    .sort((a, b) => (a.tentativas || 0) - (b.tentativas || 0))
    .slice(0, lote || 24);
  for (let i = 0; i < faltam.length; i += 8) {
    await Promise.all(faltam.slice(i, i + 8).map(async (g) => {
      try {
        const data = await fetchJson(
          `https://store.steampowered.com/api/appdetails?appids=${g.appid}&l=brazilian&filters=basic,supported_languages`,
          { timeoutMs: 6000 });
        const entry = data?.[String(g.appid)];
        if (entry?.success && entry.data) {
          if (nomeSteamReal(entry.data.name)) {
            g.nome = String(entry.data.name).trim();
            delete g.nome_pendente;
          }
          Object.assign(g, idiomasInfo(entry.data.supported_languages));
          if (g.nome_pendente) g.nome = nomeProvisorioSteam(g);
        } else {
          g.tentativas = (g.tentativas || 0) + 1;
        }
      } catch {
        g.tentativas = (g.tentativas || 0) + 1;
        /* fica conferindo; o próximo lote tenta de novo */
      }
    }));
  }
}
export function parseTop100Ranks(data) {
  const ranks = data?.response?.ranks || data?.ranks || [];
  return ranks.slice(0, 100).map((r, i) => ({
    appid: Number(r.appid),
    top100: { rank: Number(r.rank) || i + 1,
      current: Number(r.concurrent_in_game) || 0,
      peak: Number(r.peak_in_game) || 0 },
  })).filter((x) => x.appid > 0);
}
export function mergeTop100(base, top) {
  const porId = new Map((base || []).map((g) => [Number(g.appid), normalizarJogoSteam(g)]));
  for (const bruto of top || []) {
    const g = normalizarJogoSteam(bruto);
    const atual = porId.get(Number(g.appid));
    if (!atual) {
      porId.set(Number(g.appid), g);
    } else {
      atual.top100 = g.top100;
      if (atual.nome_pendente && !g.nome_pendente) {
        atual.nome = g.nome;
        delete atual.nome_pendente;
      }
      if ((atual.ptbr === null || atual.ptbr === undefined) &&
          g.ptbr !== null && g.ptbr !== undefined) {
        atual.ptbr = g.ptbr;
        atual.ptpt = g.ptpt;
        atual.idiomas = g.idiomas;
      }
      if (atual.nome_pendente) atual.nome = nomeProvisorioSteam(atual);
    }
  }
  return [...porId.values()];
}
function idiomasInfo(supported) {
  const s = normalize(String(supported || "").replace(/<[^>]+>/g, " "));
  return {
    ptbr: hasOfficialPtBr(supported),
    ptpt: s.includes("portuguese portugal") || s.includes("portugues portugal") ||
      (s.includes("portuguese") && !s.includes("portuguese brazil")),
    idiomas: String(supported || "").replace(/<[^>]+>/g, ",").split(",").map((x) => x.trim()).filter(Boolean).length,
  };
}
async function ensureTop100(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS top100_cache (id INTEGER PRIMARY KEY, payload TEXT, updated_at TEXT)").run();
}
async function lerTop100Cache(env) {
  await ensureTop100(env);
  const row = await env.DB.prepare("SELECT payload,updated_at FROM top100_cache WHERE id=1").first();
  if (!row?.payload) return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}
export async function getTop100(env, opts = {}) {
  const settings = await getSettings(env);
  if (!settings.top100 && !opts.admin) {
    return { enabled: false, settings, games: [], total: 0, conferidos: 0,
      pendentes: 0, completo: true, updated_at: null,
      source: "Steam — top 100 por jogadores simultâneos" };
  }
  const cacheBruto = await lerTop100Cache(env);
  const cache = cacheBruto ? {
    ...cacheBruto,
    games: (cacheBruto.games || []).map((g) => normalizarJogoSteam(g)),
  } : null;
  if (cache) Object.assign(cache, resumoListaSteam(cache.games));
  const rankingEm = cache?.ranking_at || cache?.updated_at;
  const idadeRanking = rankingEm ? Date.now() - Date.parse(rankingEm) : Infinity;
  const incompleto = !cache || !cache.completo;
  if (cache && idadeRanking < 6 * 60 * 60 * 1000 && !incompleto && !opts.force) {
    return { enabled: true, ...cache };
  }

  let games;
  let ranking_at = cache?.ranking_at || null;
  // Lotes seguintes usam o ranking já guardado: só enriquecem nome/idioma.
  // Isso permite à página e ao painel chamarem de novo até 100/100 sem
  // martelar a Steam nem trocar a lista no meio do caminho.
  if (cache && incompleto && !opts.force && idadeRanking < 6 * 60 * 60 * 1000) {
    games = cache.games;
  } else {
    let ranks;
    try {
      const data = await fetchJson(
        "https://api.steampowered.com/ISteamChartsService/GetGamesByConcurrentPlayers/v1/",
        { timeoutMs: 8000 });
      ranks = parseTop100Ranks(data);
      if (!ranks.length) throw new Error("ranking vazio");
      ranking_at = new Date().toISOString();
    } catch (e) {
      if (cache) return { enabled: true, ...cache, stale: true };
      throw e;
    }
    const antigos = new Map((cache?.games || []).map((g) => [Number(g.appid), g]));
    games = ranks.map((r) => {
      const antigo = antigos.get(r.appid);
      return normalizarJogoSteam({
        ...(antigo || {}),
        appid: r.appid,
        nome: antigo?.nome || "",
        nome_pendente: antigo?.nome_pendente,
        ptbr: antigo?.ptbr ?? null,
        ptpt: antigo?.ptpt || false,
        idiomas: antigo?.idiomas || 0,
        top100: r.top100,
      });
    });
  }

  await enriquecerLoteSteam(games, opts.lote || 24);
  const payload = { games, ranking_at, updated_at: new Date().toISOString(),
    ...resumoListaSteam(games),
    source: "Steam — top 100 por jogadores simultâneos" };
  await ensureTop100(env);
  await env.DB.prepare(
    "INSERT INTO top100_cache (id,payload,updated_at) VALUES (1,?1,?2) ON CONFLICT(id) DO UPDATE SET payload=?1,updated_at=?2"
  ).bind(JSON.stringify(payload), payload.updated_at).run();
  return { enabled: true, ...payload };
}

// ---------- lançamentos Steam + lista do usuário (pedido 22/12) ----------
// Lançamentos recentes da loja Steam (featuredcategories/new_releases),
// cache de 7 dias no D1: o cron de 6h só busca de novo quando passa uma
// semana (ou completa lote de idiomas). Jogo lançado hoje aparece na
// busca/catálogo, com voto/favorito normais; idioma não conferido vai
// ptbr:null = "conferindo", nunca "sem PT-BR" sem conferir.
export function parseLancamentos(data) {
  const itens = data?.new_releases?.items || [];
  const vistos = new Set(); const out = [];
  for (const i of itens) {
    const appid = Number(i?.id);
    if (!appid || vistos.has(appid)) continue;
    vistos.add(appid);
    out.push(normalizarJogoSteam({ appid, nome: String(i.name || ""),
      ptbr: null, ptpt: false, idiomas: 0, lancamento: true }, out.length + 1));
  }
  return out;
}
// Desejos + biblioteca do usuário numa lista só, sem repetir: jogo nas
// duas aparece uma vez, com as duas origens marcadas.
export function mesclarListasUsuario(desejos, biblioteca) {
  const porId = new Map(); let repetidos = 0;
  const juntar = (lista, origem) => {
    for (const g of lista || []) {
      const appid = Number(g.appid); if (!appid) continue;
      const atual = porId.get(appid);
      if (atual) { repetidos++; if (!atual.origens.includes(origem)) atual.origens.push(origem); }
      else porId.set(appid, { ...g, appid, origens: [origem] });
    }
  };
  juntar(desejos, "desejos"); juntar(biblioteca, "biblioteca");
  const games = [...porId.values()];
  return { games, desejos: (desejos || []).length,
    biblioteca: (biblioteca || []).length, repetidos, total: games.length };
}
async function ensureLancamentos(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS lancamentos_cache (id INTEGER PRIMARY KEY, payload TEXT, updated_at TEXT)").run();
}
async function lerLancamentosCache(env) {
  await ensureLancamentos(env);
  const row = await env.DB.prepare("SELECT payload,updated_at FROM lancamentos_cache WHERE id=1").first();
  if (!row?.payload) return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}
export async function getLancamentos(env, opts = {}) {
  const settings = await getSettings(env);
  if (!settings.lancamentos && !opts.admin) {
    return { enabled: false, settings, games: [], total: 0, conferidos: 0,
      pendentes: 0, completo: true, updated_at: null,
      source: "Steam — lançamentos recentes da loja" };
  }
  const cacheBruto = await lerLancamentosCache(env);
  const cache = cacheBruto ? {
    ...cacheBruto,
    games: (cacheBruto.games || []).map((g, i) => normalizarJogoSteam(g, i + 1)),
  } : null;
  if (cache) Object.assign(cache, resumoListaSteam(cache.games));
  const buscadoEm = cache?.fetched_at ? Date.parse(cache.fetched_at) : 0;
  const semanaPassou = Date.now() - buscadoEm >= 7 * DIA_MS;
  const incompleto = !cache || !cache.completo;
  if (cache && !semanaPassou && !incompleto && !opts.force) {
    return { enabled: true, ...cache };
  }
  let games = cache?.games || [];
  let fetched_at = cache?.fetched_at || null;
  if (!cache || semanaPassou || opts.force) {
    try {
      const data = await fetchJson(
        "https://store.steampowered.com/api/featuredcategories/?cc=BR&l=brazilian",
        { timeoutMs: 8000 });
      const novos = parseLancamentos(data);
      if (!novos.length) throw new Error("lançamentos vazios");
      const antigos = new Map(games.map((g) => [Number(g.appid), g]));
      games = novos.map((g, i) => {
        const antigo = antigos.get(g.appid);
        if (!antigo) return g;
        return normalizarJogoSteam({
          ...antigo,
          ...g,
          nome: nomeSteamReal(antigo.nome) && !antigo.nome_pendente
            ? antigo.nome : g.nome,
          nome_pendente: nomeSteamReal(antigo.nome) && !antigo.nome_pendente
            ? false : g.nome_pendente,
          ptbr: antigo.ptbr ?? g.ptbr,
          ptpt: antigo.ptpt || g.ptpt,
          idiomas: antigo.idiomas || g.idiomas,
          lancamento: true,
        }, i + 1);
      });
      fetched_at = new Date().toISOString();
    } catch (e) {
      if (!cache) throw e;
      games = cache.games; // Steam falhou: fica o cache da semana, sem inventar
    }
  }
  // Chamadas seguintes (página ou painel) só completam nome/idioma dos
  // próximos lotes; a lista da loja continua sendo buscada 1x/semana,
  // salvo o clique inicial do painel pedir atualização forçada.
  await enriquecerLoteSteam(games, opts.lote || 24);
  const payload = { games, fetched_at, updated_at: new Date().toISOString(),
    ...resumoListaSteam(games),
    source: "Steam — lançamentos recentes da loja (atualiza 1x por semana)" };
  await ensureLancamentos(env);
  await env.DB.prepare(
    "INSERT INTO lancamentos_cache (id,payload,updated_at) VALUES (1,?1,?2) ON CONFLICT(id) DO UPDATE SET payload=?1,updated_at=?2"
  ).bind(JSON.stringify(payload), payload.updated_at).run();
  return { enabled: true, ...payload };
}

// ---------- catálogo ampliado Steam em lotes (pedido 23/12) ----------
// Listas maiores da loja Steam, públicas e sem chave, importadas em
// páginas de 25 (janela fixa da busca da loja) e conferidas em lotes
// de 24 nome/idioma por chamada — mesmo cuidado de subrequests do
// Top 100. Cada chamada avança no máximo 2 páginas de lista + 1 lote
// de conferência; página pública, painel e cron chamam de novo até
// completar, sem duplicar (merge por appid) e sem apagar nome/idioma
// já conferidos. Jogo novo entra ptbr:null = "conferindo", nunca
// "sem PT-BR" antes de a Steam responder; sem PT-BR oficial depois
// de conferido, a varredura de fã existente roda no cartão dele.
// Meta honesta: caminho para 500+ jogos conferidos no catálogo total
// (base + top 100 + lançamentos + ampliado, sem repetir). O número
// real só aparece depois da importação ao vivo — nada é prometido
// aqui dentro; contadores nascem dos dados importados.
export const FONTES_CATALOGO_AMPLIADO = [
  { id: "mais-vendidos", rotulo: "Mais vendidos da Steam",
    params: "filter=globaltopsellers", paginas: 10 },
  { id: "mais-avaliados", rotulo: "Mais avaliados da Steam",
    params: "sort_by=Reviews_DESC", paginas: 10 },
  { id: "novos-populares", rotulo: "Novos populares da Steam",
    params: "filter=popularnew", paginas: 4 },
];
export const META_CATALOGO_AMPLIADO = 500;
function decodificarHtmlSteam(texto) {
  return String(texto || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}
// A busca da loja devolve JSON com results_html: cada linha de jogo
// traz data-ds-appid e <span class="title">Nome</span>. Só appid de
// jogo entra (category1=998 na URL); repetido na página fica um só.
export function parseBuscaSteam(data, fonte, pagina = 0) {
  const html = String(data?.results_html || "");
  const vistos = new Set(); const out = [];
  const re = /data-ds-appid="(\d+)"[\s\S]*?<span class="title">([\s\S]*?)<\/span>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const appid = Number(m[1]);
    if (!appid || vistos.has(appid)) continue;
    vistos.add(appid);
    out.push(normalizarJogoSteam({
      appid, nome: decodificarHtmlSteam(m[2]),
      ptbr: null, ptpt: false, idiomas: 0,
      catalogoAmpliado: { fonte: fonte.id, rotulo: fonte.rotulo,
        rank: pagina * 25 + out.length + 1 },
      fontesAmpliado: [fonte.id],
    }));
  }
  return out;
}
export function mesclarCatalogoAmpliado(atualLista, novos) {
  const porId = new Map((atualLista || []).map((g) =>
    [Number(g.appid), normalizarJogoSteam(g)]));
  for (const bruto of novos || []) {
    const g = normalizarJogoSteam(bruto);
    const atual = porId.get(Number(g.appid));
    if (!atual) { porId.set(Number(g.appid), g); continue; }
    if (!atual.catalogoAmpliado && g.catalogoAmpliado) {
      atual.catalogoAmpliado = g.catalogoAmpliado;
    }
    atual.fontesAmpliado = [...new Set([
      ...(atual.fontesAmpliado || []), ...(g.fontesAmpliado || [])])];
    if (atual.nome_pendente && !g.nome_pendente) {
      atual.nome = g.nome;
      delete atual.nome_pendente;
    }
    if ((atual.ptbr === null || atual.ptbr === undefined) &&
        g.ptbr !== null && g.ptbr !== undefined) {
      atual.ptbr = g.ptbr;
      atual.ptpt = g.ptpt;
      atual.idiomas = g.idiomas;
    }
    if (atual.nome_pendente) atual.nome = nomeProvisorioSteam(atual);
  }
  return [...porId.values()];
}
async function ensureCatalogoAmpliado(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS catalogo_ampliado_cache (id INTEGER PRIMARY KEY, payload TEXT, updated_at TEXT)").run();
}
async function lerCatalogoAmpliadoCache(env) {
  await ensureCatalogoAmpliado(env);
  const row = await env.DB.prepare("SELECT payload,updated_at FROM catalogo_ampliado_cache WHERE id=1").first();
  if (!row?.payload) return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}
function estadoFontesAmpliado(ciclo) {
  return FONTES_CATALOGO_AMPLIADO.map((f) => ({
    id: f.id, rotulo: f.rotulo, paginas_total: f.paginas,
    paginas_feitas: Math.min(f.paginas, Number(ciclo?.paginas?.[f.id]) || 0),
  }));
}
export async function getCatalogoAmpliado(env, opts = {}) {
  const settings = await getSettings(env);
  const paginasTotal = FONTES_CATALOGO_AMPLIADO
    .reduce((n, f) => n + f.paginas, 0);
  if (!settings.catalogoAmpliado && !opts.admin) {
    return { enabled: false, settings, games: [], total: 0, conferidos: 0,
      pendentes: 0, completo: true, updated_at: null,
      meta: META_CATALOGO_AMPLIADO,
      importacao: { paginas_feitas: 0, paginas_total: paginasTotal, completo: true },
      fontes: estadoFontesAmpliado(null),
      source: "Steam — mais vendidos, mais avaliados e novos populares (em lotes)" };
  }
  const cacheBruto = await lerCatalogoAmpliadoCache(env);
  let games = (cacheBruto?.games || []).map((g) => normalizarJogoSteam(g));
  let ciclo = cacheBruto?.ciclo || null;
  const paginasFeitas = () => estadoFontesAmpliado(ciclo)
    .reduce((n, f) => n + f.paginas_feitas, 0);
  const importacaoCompleta = () => ciclo && paginasFeitas() >= paginasTotal;
  const resumo = () => resumoListaSteam(games);
  const idadeCiclo = ciclo?.iniciado_em
    ? Date.now() - Date.parse(ciclo.iniciado_em) : Infinity;
  if (cacheBruto && importacaoCompleta() && resumo().completo &&
      idadeCiclo < 7 * DIA_MS && !opts.force) {
    return { enabled: true, ...cacheBruto, games, ...resumo(),
      completo: true,
      importacao: { paginas_feitas: paginasFeitas(),
        paginas_total: paginasTotal, completo: true },
      fontes: estadoFontesAmpliado(ciclo), meta: META_CATALOGO_AMPLIADO };
  }
  // Ciclo novo (primeira importação, clique do painel ou semana que
  // passou): relê as listas em lotes, mas mantém todo jogo já
  // conferido — catálogo só cresce, nada some nem volta a conferir.
  if (!ciclo || opts.force || (importacaoCompleta() && idadeCiclo >= 7 * DIA_MS)) {
    ciclo = { iniciado_em: new Date().toISOString(), paginas: {} };
  }
  let erros = 0, paginasNesteLote = 0;
  const fontesFalharam = new Set();
  const limitePaginas = Math.max(1, Math.min(4, opts.paginasPorLote || 2));
  while (paginasNesteLote < limitePaginas && !importacaoCompleta()) {
    const fonte = FONTES_CATALOGO_AMPLIADO.find((f) =>
      !fontesFalharam.has(f.id) &&
      (Number(ciclo.paginas[f.id]) || 0) < f.paginas);
    if (!fonte) break;
    const pagina = Number(ciclo.paginas[fonte.id]) || 0;
    try {
      const data = await fetchJson(
        "https://store.steampowered.com/search/results/?query=&start=" +
        (pagina * 25) + "&count=25&dynamic_data=&" + fonte.params +
        "&category1=998&infinite=1&cc=BR&l=brazilian",
        { timeoutMs: 8000 });
      if (!data || data.success !== 1 || typeof data.results_html !== "string") {
        throw new Error("busca da loja sem resultados");
      }
      const novos = parseBuscaSteam(data, fonte, pagina);
      games = mesclarCatalogoAmpliado(games, novos);
      // Página vazia = lista acabou antes do teto: marca fonte feita
      // pra não ficar chamando a Steam à toa em loop.
      ciclo.paginas[fonte.id] = novos.length ? pagina + 1 : fonte.paginas;
      paginasNesteLote++;
    } catch {
      erros++;
      fontesFalharam.add(fonte.id); // tenta a próxima fonte neste lote
    }
  }
  if (!games.length && erros) {
    throw new Error("Steam não respondeu às listas do catálogo ampliado");
  }
  await enriquecerLoteSteam(games, opts.lote || 24);
  const r = resumo();
  const impCompleta = importacaoCompleta();
  const payload = { games, ciclo,
    fetched_at: impCompleta ? (cacheBruto?.fetched_at || new Date().toISOString()) : null,
    updated_at: new Date().toISOString(),
    total: r.total, conferidos: r.conferidos, pendentes: r.pendentes,
    completo: impCompleta && r.completo,
    importacao: { paginas_feitas: paginasFeitas(),
      paginas_total: paginasTotal, completo: impCompleta },
    fontes: estadoFontesAmpliado(ciclo), meta: META_CATALOGO_AMPLIADO,
    source: "Steam — mais vendidos, mais avaliados e novos populares (em lotes)" };
  await ensureCatalogoAmpliado(env);
  await env.DB.prepare(
    "INSERT INTO catalogo_ampliado_cache (id,payload,updated_at) VALUES (1,?1,?2) ON CONFLICT(id) DO UPDATE SET payload=?1,updated_at=?2"
  ).bind(JSON.stringify(payload), payload.updated_at).run();
  return { enabled: true, ...payload };
}

const PANEL_KARINE_SCRIPT = `<section class="card" id="karine-card"><h2>🔎 Busca, resumo e catálogo — controle</h2>
<p class="hint">Feedback da Karine: sugestões enquanto digita (começo do nome e erro de escrita, ex. “call” e “Cau of dute 2”) e textos em <strong>resumo + “Saiba mais”</strong>. Só botões: liga/desliga e a ferramenta pública obedece na hora.</p>
<p id="karine-status" role="status">Carregando…</p>
<div class="row">
<button data-setting="sugestoes">Sugestões na busca: …</button>
<button data-setting="steam">Completar com a Steam: …</button>
<button data-setting="resumo">Resumo + Saiba mais: …</button>
<button data-setting="top100">Top 100 Steam no catálogo: …</button>
<button data-setting="minhaLista">Desejos + biblioteca do usuário: …</button>
<button data-setting="lancamentos">Lançamentos Steam (semanal): …</button>
<button data-setting="catalogoAmpliado">Catálogo ampliado Steam (lotes): …</button>
</div>
<div class="row">
<button data-teste-busca="call">🧪 Testar “call”</button>
<button data-teste-busca="Cau of dute 2">🧪 Testar “Cau of dute 2”</button>
<button id="top100-atualizar">🔄 Atualizar top 100 agora</button>
<button id="lancamentos-atualizar">🆕 Atualizar lançamentos agora</button>
<button id="catalogo-ampliado-atualizar">📚 Atualizar catálogo ampliado agora</button>
</div>
<pre id="karine-saida">Nenhum teste rodado ainda.</pre></section>
<script>
(function(){
var cfg={};
function desenhar(){
  var rot={sugestoes:"Sugestões na busca",steam:"Completar com a Steam",resumo:"Resumo + Saiba mais",top100:"Top 100 Steam no catálogo",minhaLista:"Desejos + biblioteca do usuário",lancamentos:"Lançamentos Steam (semanal)",catalogoAmpliado:"Catálogo ampliado Steam (lotes)"};
  document.querySelectorAll("[data-setting]").forEach(function(b){
    var k=b.dataset.setting;
    b.textContent=(cfg[k]?"✅ ":"⛔ ")+rot[k]+": "+(cfg[k]?"ligado":"desligado");
  });
  document.getElementById("karine-status").textContent="Vale pra ferramenta pública assim que a página recarrega.";
}
function cabecalhosKarine(){var h={"Content-Type":"application/json"};if(window.senha)h["X-Admin-Key"]=window.senha;return h}
async function carregar(){
  try{var r=await fetch("/admin/settings",{headers:cabecalhosKarine()});var d=await r.json().catch(function(){return{}});
    if(!r.ok)throw new Error(d.error||("HTTP "+r.status));
    cfg=d.settings||{};desenhar()}
  catch(e){document.getElementById("karine-status").textContent="Erro ao carregar: "+e.message+". Se a sessao expirou, recarrega a pagina e entra de novo."}
}
document.querySelectorAll("[data-setting]").forEach(function(b){
  b.onclick=async function(){
    var k=b.dataset.setting;
    // Confirmacao na tela em 2 toques (confirm()/alert() nativos podem
    // ser suprimidos e o clique some sem retorno).
    if(b.dataset.armado!=="1"){
      document.querySelectorAll("[data-setting]").forEach(function(x){
        if(x!==b&&x.dataset.armado==="1"){x.dataset.armado="";desenhar()}});
      b.dataset.armado="1";
      document.getElementById("karine-status").textContent="Confirma na tela: "+b.textContent+
        " — trocar para "+(cfg[k]?"desligado":"ligado")+"? Toca no mesmo botão de novo pra confirmar.";
      b.textContent="⚠ Sim, trocar — toca de novo pra confirmar";
      setTimeout(function(){if(b.dataset.armado==="1"){b.dataset.armado="";desenhar()}},20000);
      return;
    }
    b.dataset.armado="";
    b.disabled=true;
    try{
      var r=await fetch("/admin/settings",{method:"POST",headers:cabecalhosKarine(),
        body:JSON.stringify({key:k,value:!cfg[k]})});
      var d=await r.json().catch(function(){return{}});if(!r.ok)throw new Error(d.error||("HTTP "+r.status));
      cfg=d.settings;desenhar();
    }catch(e){document.getElementById("karine-status").textContent="Não foi: "+e.message;desenhar()}
    b.disabled=false;
  };
});
document.querySelectorAll("[data-teste-busca]").forEach(function(b){
  b.onclick=async function(){
    var q=b.dataset.testeBusca,saida=document.getElementById("karine-saida");
    saida.textContent="Testando “"+q+"” (só leitura)…";
    try{
      var r=await fetch("/suggest?q="+encodeURIComponent(q));var d=await r.json();
      saida.textContent="“"+q+"”"+(d.corrected?" → corrigido pra “"+d.corrected+"”":"")+"\\n"+
        ((d.suggestions||[]).map(function(x){return "• "+x.name+" (appid "+x.appid+")"}).join("\\n")||"Nenhuma sugestão.");
    }catch(e){saida.textContent="Não respondeu: "+e.message}
  };
});
carregar();
})();
</script>
<script>
(function(){
function nomePainel(g){
  if(g&&g.nome&&!g.nome_pendente)return g.nome;
  if(g&&g.top100&&g.top100.rank)return "Aguardando nome e idioma — Top 100 Steam #"+g.top100.rank;
  if(g&&g.lancamento)return "Aguardando nome e idioma — lançamento Steam (appid "+g.appid+")";
  if(g&&g.catalogoAmpliado)return "Aguardando nome e idioma — catálogo ampliado Steam (appid "+g.appid+")";
  return "Aguardando nome e idioma — Steam (appid "+(g&&g.appid||"?")+")";
}
function mesclarNoPainel(games,origem){
  if(!window.DADOS||!Array.isArray(window.DADOS.catalogo))return;
  var vistos={};window.DADOS.catalogo.forEach(function(g){vistos[g.appid]=g});
  (games||[]).forEach(function(g){
    var atual=vistos[g.appid];
    if(!atual){window.DADOS.catalogo.push(g);vistos[g.appid]=g;return}
    if(origem==="top100")atual.top100=g.top100;
    if(origem==="lancamentos")atual.lancamento=true;
    if(origem==="catalogoAmpliado"&&g.catalogoAmpliado)atual.catalogoAmpliado=g.catalogoAmpliado;
    if((!atual.nome||atual.nome_pendente)&&g.nome&&!g.nome_pendente){
      atual.nome=g.nome;delete atual.nome_pendente;
    }
    if((atual.ptbr===null||atual.ptbr===undefined)&&g.ptbr!==null&&g.ptbr!==undefined){
      atual.ptbr=g.ptbr;atual.ptpt=g.ptpt;atual.idiomas=g.idiomas;
    }
    if(!atual.nome||atual.nome_pendente)atual.nome=nomePainel(atual);
  });
  if(window.__cardsPainel)window.__cardsPainel();
  if(window.__desenharCatalogoPainel)window.__desenharCatalogoPainel();
}
async function atualizarEmLotes(btn,endpoint,rotulo,origem){
  var saida=document.getElementById("karine-saida");
  btn.disabled=true;
  var anterior=-1,ultimo=null;
  try{
    for(var tentativa=1;tentativa<=30;tentativa++){
      saida.textContent=rotulo+": buscando lote "+tentativa+"…"+
        (ultimo?" Já conferidos "+ultimo.conferidos+"/"+ultimo.total+".":"");
      var cab={"Content-Type":"application/json"};if(window.senha)cab["X-Admin-Key"]=window.senha;
      var r=await fetch(endpoint,{method:"POST",headers:cab,
        body:JSON.stringify({force:tentativa===1})});
      var d=await r.json();if(!r.ok)throw new Error(d.error||("HTTP "+r.status));
      ultimo=d;
      var total=Number(d.total||(d.games||[]).length);
      var conferidos=Number(d.conferidos||0);
      d.total=total;d.conferidos=conferidos;
      mesclarNoPainel(d.games,origem);
      saida.textContent=rotulo+": "+conferidos+"/"+total+" com nome e idioma conferidos"+
        (d.pendentes?" ("+d.pendentes+" ainda aguardando nome/idioma)":"")+".";
      if(total===0){
        saida.textContent="⚠ "+rotulo+": a Steam devolveu lista vazia; nada foi alterado.";
        break;
      }
      var impCompleta=!(d.importacao&&!d.importacao.completo);
      if(d.completo===true||(total>0&&conferidos>=total&&impCompleta)){
        saida.textContent="✅ "+rotulo+": "+conferidos+"/"+total+" conferidos. Lista completa, sem nome em branco. Recarrega a ferramenta pública pra ver.";
        break;
      }
      var avanco=conferidos+(d.importacao?Number(d.importacao.paginas_feitas)||0:0);
      if(avanco<=anterior){
        saida.textContent="⚠ "+rotulo+": parou em "+conferidos+"/"+total+" porque a Steam não avançou neste lote. Os restantes ficam como “Aguardando nome e idioma”, sem afirmar PT-BR; tenta de novo mais tarde.";
        break;
      }
      anterior=avanco;
      if(tentativa===30){
        saida.textContent="⚠ "+rotulo+": limite de segurança atingido em "+conferidos+"/"+total+". Os restantes ficam aguardando nome/idioma; um novo clique continua de onde parou.";
      }
    }
  }catch(e){
    saida.textContent="Não atualizou "+rotulo+": "+e.message+
      (ultimo?" Último progresso guardado: "+ultimo.conferidos+"/"+ultimo.total+".":"");
  }
  btn.disabled=false;
}
// Painel abre ja com o catalogo completo (cache publico, sem forcar):
// sem isso o contador mostrava so a base embutida (128) em vez dos 610.
[["/top100","top100"],["/lancamentos","lancamentos"],["/catalogo-ampliado","catalogoAmpliado"]].forEach(function(par){
  fetch(par[0]).then(function(r){return r.json()}).then(function(d){
    if(d&&d.games)mesclarNoPainel(d.games,par[1]);
  }).catch(function(){});
});
var btnTop=document.getElementById("top100-atualizar");
if(btnTop)btnTop.onclick=function(){
  atualizarEmLotes(btnTop,"/admin/top100/refresh","Top 100 Steam","top100");
};
var btnLanc=document.getElementById("lancamentos-atualizar");
if(btnLanc)btnLanc.onclick=function(){
  atualizarEmLotes(btnLanc,"/admin/lancamentos/refresh","Lançamentos Steam","lancamentos");
};
var btnAmpliado=document.getElementById("catalogo-ampliado-atualizar");
if(btnAmpliado)btnAmpliado.onclick=function(){
  atualizarEmLotes(btnAmpliado,"/admin/catalogo-ampliado/refresh","Catálogo ampliado Steam","catalogoAmpliado");
};
})();
</script>
`;
const PANEL_USERS_SCRIPT=`<section class="card" id="usuarios-card"><h2>👥 Usuários e sugestões</h2><p class="hint" id="usuarios-resumo">Carregando…</p><ul id="usuarios-lista"></ul><h3>Sugestões</h3><ul id="sugestoes-lista"></ul></section><script>
function esc(x){return String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}async function carregarUsuarios(){try{let r=await fetch('/admin/users');let d=await r.json();document.getElementById('usuarios-resumo').textContent=d.total+' usuário(s) com conta';window._usuarios=d.users;document.getElementById('usuarios-lista').innerHTML=d.users.map(u=>'<li><b>'+esc(u.emoji)+' '+esc(u.username)+'</b> — ⭐ '+u.favorites+' favoritos, 🗳️ '+u.votes+' votos <button onclick="editarUsuario('+u.id+')">Editar perfil</button> <button class="danger" onclick="apagarUsuario(this,'+u.id+')">Apagar</button></li>').join('')||'<li>Nenhum ainda</li>';let s=await (await fetch('/admin/suggestions')).json();document.getElementById('sugestoes-lista').innerHTML=s.suggestions.map(x=>'<li><b>'+esc(x.username)+':</b> '+esc(x.text)+'</li>').join('')||'<li>Nenhuma ainda</li>'}catch(e){document.getElementById('usuarios-resumo').textContent='Erro ao carregar usuários'}}
async function editarUsuario(id){let u=(window._usuarios||[]).find(x=>x.id===id)||{};let n=prompt('Nome do usuário',u.username||'');if(!n)return;let e=prompt('Emoji',u.emoji||'🎮');await fetch('/admin/user-update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,username:n,emoji:e})});carregarUsuarios()}
async function apagarUsuario(btn,id){if(btn.dataset.armado!=="1"){btn.dataset.armado="1";btn.textContent="⚠ Sim, apagar — toca de novo";setTimeout(function(){if(btn.dataset.armado==="1"){btn.dataset.armado="";btn.textContent="Apagar"}},20000);return}btn.dataset.armado="";let h={'Content-Type':'application/json'};if(window.senha)h['X-Admin-Key']=window.senha;let r=await fetch('/admin/user-delete',{method:'POST',headers:h,body:JSON.stringify({id,confirm:true})});if(!r.ok){btn.textContent="Não foi (HTTP "+r.status+")";return}carregarUsuarios()}
carregarUsuarios();</script>`;


const PANEL_BUTTONS_SCRIPT = `<section class="card" id="botoes-card"><h2>🎛️ Traduções — só botões</h2>
<p class="hint">Sem digitar nada: toca no botão do jogo e a ferramenta pública atualiza sincronizada na hora. <strong>Atualizar</strong> = pesquisador revarre e publica. <strong>Tirar</strong> = remove a tradução e o jogo volta pra enquete.</p>
<div class="row" id="botoes-filtros">
<button data-bf="todos">Todos</button><button data-bf="fan_found">Tradução de fã</button><button data-bf="possible">Possíveis</button><button data-bf="not_found_in_scan">Sem tradução</button><button data-bf="official">PT-BR oficial</button>
</div><p id="botoes-msg" role="status"></p><ul id="botoes-lista"><li>Carregando…</li></ul></section>
<script>
(function(){
var filtro="todos",jogos=[];
function esc2(x){return String(x==null?"":x).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
var rot={official:"PT-BR oficial",fan_found:"Tradução de fã",possible:"Possível — conferir",not_found_in_scan:"Sem tradução encontrada"};
function desenhar(){
 var lista=jogos.filter(function(g){return filtro==="todos"||g.status===filtro});
 document.getElementById("botoes-lista").innerHTML=lista.map(function(g){
  return "<li><strong>"+esc2(g.name||("Aguardando nome/idioma — appid "+g.appid))+"</strong> <span class='badge'>"+esc2(rot[g.status]||g.status)+"</span>"+
  (g.fan_link?'<br><a href="'+esc2(g.fan_link)+'" target="_blank" rel="noopener">Abrir tradução</a>':"")+
  '<div class="row">'+
  '<button data-acao="update" data-appid="'+g.appid+'" data-nome="'+esc2(g.name||("Aguardando nome/idioma — appid "+g.appid))+'">🔄 Atualizar</button>'+
  '<button data-acao="confirm" data-appid="'+g.appid+'" data-nome="'+esc2(g.name||("Aguardando nome/idioma — appid "+g.appid))+'">✅ Confirmar tradução</button>'+
  '<button data-acao="possible" data-appid="'+g.appid+'" data-nome="'+esc2(g.name||("Aguardando nome/idioma — appid "+g.appid))+'">⚠ Possível</button>'+
  '<button class="danger" data-acao="remove" data-appid="'+g.appid+'" data-nome="'+esc2(g.name||("Aguardando nome/idioma — appid "+g.appid))+'">🗑 Tirar tradução</button>'+
  '<button data-acao="official" data-appid="'+g.appid+'" data-nome="'+esc2(g.name||("Aguardando nome/idioma — appid "+g.appid))+'">🇧🇷 PT-BR oficial</button>'+
  "</div></li>"}).join("")||"<li>Nenhum jogo neste filtro.</li>";
 document.querySelectorAll("#botoes-lista [data-acao]").forEach(function(b){b.onclick=function(){agir(b)}});
}
function cabecalhosBotoes(){var h={"Content-Type":"application/json"};if(window.senha)h["X-Admin-Key"]=window.senha;return h}
async function carregar(){
 try{var r=await fetch("/admin/overview",{headers:cabecalhosBotoes()});var d=await r.json().catch(function(){return{}});
  if(!r.ok)throw new Error(d.error||("HTTP "+r.status));
  jogos=d.games||[];desenhar()}
 catch(e){document.getElementById("botoes-lista").innerHTML="<li>Erro ao carregar: "+esc2(e.message)+". Se a sessao expirou, recarrega a pagina e entra de novo.</li>"}
}
async function agir(b){
 var acao=b.dataset.acao,nome=b.dataset.nome;
 var texto={update:"revarrer e publicar",confirm:"confirmar a tradução",possible:"marcar como possível",remove:"TIRAR a tradução (volta pra enquete)",official:"marcar PT-BR oficial"}[acao];
 // Confirmacao NA TELA, sem confirm() do navegador: dialogo nativo pode
 // ser suprimido ("impedir dialogos", automacao) e o clique some sem
 // retorno nenhum -- mesmo problema do revarrer em 21/12. 1o toque arma
 // o botao e mostra o aviso; 2o toque no mesmo botao aplica.
 if(b.dataset.armado!=="1"){
  document.querySelectorAll("#botoes-lista [data-acao]").forEach(function(x){
   if(x!==b&&x.dataset.armado==="1"){x.dataset.armado="";if(x._rotulo)x.textContent=x._rotulo}});
  b.dataset.armado="1";b._rotulo=b._rotulo||b.textContent;
  b.textContent="⚠ Sim, "+texto+" — toca de novo pra confirmar";
  document.getElementById("botoes-msg").textContent="Confirma na tela: "+nome+": "+texto+
   "? Vale pra ferramenta pública na hora. Toca no mesmo botão de novo pra confirmar, ou em outro botão pra cancelar.";
  setTimeout(function(){if(b.dataset.armado==="1"){b.dataset.armado="";b.textContent=b._rotulo}},20000);
  return;
 }
 b.dataset.armado="";b.textContent=b._rotulo||b.textContent;
 b.disabled=true;document.getElementById("botoes-msg").textContent="Aplicando em "+nome+"…";
 try{
  var r=await fetch("/admin/translation-action",{method:"POST",headers:cabecalhosBotoes(),
   body:JSON.stringify({appid:Number(b.dataset.appid),name:nome,action:acao,confirm:true})});
  var d=await r.json().catch(function(){return{}});if(!r.ok)throw new Error(d.error||("HTTP "+r.status));
  document.getElementById("botoes-msg").innerHTML="✅ <strong>"+esc2(d.name||nome)+"</strong> → "+esc2(rot[d.status]||d.status)+
   " — já sincronizado na ferramenta pública."+(d.fan_link?' <a href="'+esc2(d.fan_link)+'" target="_blank" rel="noopener">Abrir tradução</a>':"");
  await carregar();if(window.carregarTudo)carregarTudo();
 }catch(e){document.getElementById("botoes-msg").textContent="Não foi: "+e.message;b.disabled=false}
}
document.querySelectorAll("#botoes-filtros [data-bf]").forEach(function(b){b.onclick=function(){filtro=b.dataset.bf;desenhar()}});
// Douglas só botões: esconde o formulário de digitar correção/teste.
["aplicar","testar"].forEach(function(id){var el=document.getElementById(id);if(el)el.style.display="none";
 document.querySelectorAll('[data-ir="'+id+'"]').forEach(function(b){b.style.display="none"})});
carregar();
})();
</script>`;


const PANEL_TEST_SCRIPT = `<section class="card" id="testes-card"><h2>🧪 Área de testes (isolada)</h2>
<p class="hint">Testa aqui sem mexer na ferramenta dos usuários: nada é gravado, nenhum voto/perfil/tradução real muda. <strong>Desfazer tudo</strong> volta ao zero.</p>
<div class="row">
<button data-teste="voto">🗳️ Testar votação</button>
<button data-teste="perfil">👤 Testar perfil</button>
<button data-teste="busca">🔎 Testar busca/pesquisador</button>
<button data-teste="traducao">🎛️ Testar tirar/atualizar</button>
</div>
<div class="row"><button id="teste-desfazer" class="danger">↩️ Desfazer tudo / zerar testes</button></div>
<pre id="teste-saida">Nenhum teste rodado ainda.</pre></section>
<script>
(function(){
var estado={votos:0,favoritos:[],perfil:null,traducao:"fan_found"};
var saida=document.getElementById("teste-saida");
function mostrar(t){saida.textContent=t}
var testes={
 voto:function(){estado.votos++;mostrar("✅ Votação (simulada): Fear & Hunger iria para "+estado.votos+" voto(s) no ranking de teste. Ranking real NÃO mudou.")},
 perfil:function(){estado.perfil={nome:"jogador_teste",emoji:"🎮"};estado.favoritos=["Portal 2","Blue Prince"];mostrar("✅ Perfil (simulado): 🎮 jogador_teste, favoritos "+estado.favoritos.join(", ")+", voto salvo no perfil. Nenhuma conta real criada.")},
 busca:async function(){mostrar("🔎 Conferindo pesquisador (só leitura)…");try{var r=await fetch("/health");var d=await r.json();mostrar("✅ Pesquisador respondeu: "+JSON.stringify(d).slice(0,300)+" — leitura apenas, nada gravado.")}catch(e){mostrar("⚠ Pesquisador não respondeu agora ("+e.message+"). Nenhum dado real foi tocado.")}},
 traducao:function(){estado.traducao=estado.traducao==="fan_found"?"not_found_in_scan":"fan_found";mostrar("✅ Botões (simulado): tradução de teste agora está '"+estado.traducao+"'. Na ferramenta real, só muda quando tu usa os botões acima e confirma.")}
};
document.querySelectorAll("[data-teste]").forEach(function(b){b.onclick=function(){testes[b.dataset.teste]()}});
document.getElementById("teste-desfazer").onclick=function(){estado={votos:0,favoritos:[],perfil:null,traducao:"fan_found"};mostrar("↩️ Tudo desfeito: testes zerados, ferramenta dos usuários intacta.")};
})();
</script>`;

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
const PAINEL_HTML = "<!DOCTYPE html>\n<html lang=\"pt-BR\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex,nofollow\">\n<title>Painel do Douglas — Tem PT-BR?</title>\n<style>\n:root{color-scheme:dark;--bg:#0b0f14;--card:#151d27;--card2:#1c2836;--txt:#f4f7fb;--mut:#b9c6d6;--acc:#ffb020;--ok:#35d07f;--bad:#ff6b6b;--info:#4cc3ff;--line:#33465e}\n*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:19px/1.5 system-ui,Arial,sans-serif}\nheader{position:sticky;top:0;background:#0b0f14f2;padding:14px 16px;border-bottom:2px solid var(--line);z-index:5}\nh1{font-size:28px;margin:0}h2{font-size:24px;margin:0 0 10px}h3{font-size:21px;margin:14px 0 6px}\n.sub{color:var(--mut);margin:4px 0 0}main{max-width:900px;margin:auto;padding:16px}\nnav{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}\nbutton,a.btn{min-height:58px;border:2px solid var(--line);border-radius:14px;background:var(--card2);color:var(--txt);font:700 19px system-ui,Arial;padding:12px 16px;cursor:pointer;text-align:center;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}\nbutton:active,a.btn:active{transform:scale(.98)}button.primary{background:var(--acc);color:#161006;border-color:var(--acc)}\nbutton.danger{background:#5a1d1d;border-color:var(--bad)}button:disabled{opacity:.45}\n.card{background:var(--card);border:2px solid var(--line);border-radius:18px;padding:18px;margin:16px 0}\n.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}\n.num{font-size:38px;font-weight:900}.lab{color:var(--mut)}\ninput,select,textarea{width:100%;min-height:58px;border-radius:14px;border:2px solid var(--line);background:#0e141d;color:var(--txt);font:19px system-ui,Arial;padding:12px;margin:6px 0 12px}\nlabel{font-weight:700}.hint{color:var(--mut)}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--acc)}\n.row{display:flex;gap:10px;flex-wrap:wrap}.row>*{flex:1}\nul{list-style:none;padding:0;margin:0}li{border-top:1px solid var(--line);padding:13px 2px}\n.badge{display:inline-block;border:2px solid var(--line);border-radius:999px;padding:2px 11px;font-weight:800;font-size:16px;margin:3px 4px 3px 0}\n.b-ok{color:var(--ok)}.b-fan{color:var(--info)}.b-sem{color:var(--acc)}.b-poss{color:#d7a6ff}\na{color:var(--info)}small{color:var(--mut)}pre{white-space:pre-wrap;word-break:break-word;background:#0e141d;border:1px solid var(--line);border-radius:12px;padding:12px;font-size:16px}\n.hidden{display:none}.check{display:flex;gap:12px;align-items:flex-start;font-weight:700;margin:12px 0}\n.check input{width:30px;height:30px;flex:0 0 auto;margin:2px 0}\n</style>\n</head>\n<body>\n<header><h1>🔒 Painel do Douglas</h1><p class=\"sub\">Tem PT-BR? — só teu. Testar aqui <strong>não mexe</strong> na ferramenta das pessoas.</p></header>\n<main>\n<section class=\"card\" id=\"login\">\n<h2>Entrar</h2>\n<p class=\"hint\">Tu já entrou com tua senha. A sessão dura 12 horas neste aparelho; pra sair, fecha e usa /painel/logout. Se a lista não carregar, digita a senha aqui de novo.</p>\n<label for=\"senha\">Senha do painel</label>\n<input id=\"senha\" type=\"password\" autocomplete=\"current-password\" placeholder=\"Tua senha\">\n<button class=\"primary\" id=\"entrar\" style=\"width:100%\">Entrar e carregar</button>\n<p id=\"login-msg\" role=\"status\"></p>\n</section>\n\n<nav id=\"menu\" class=\"hidden\">\n<button data-ir=\"comparar\">Público x só eu</button><button data-ir=\"resumo\">Resumo</button><button data-ir=\"lista\">Lista completa</button>\n<button data-ir=\"testar\">Testar jogo</button><button data-ir=\"conferir\">Sem PT-BR / fã</button>\n<button data-ir=\"possiveis\">⚠ Possíveis pra conferir (<span id=\"n-possiveis\">0</span>)</button><button data-ir=\"pedidos\">Pedidos</button><button data-ir=\"aplicar\">Aplicar correção</button>\n</nav>\n\n<section class=\"card\" id=\"comparar\">\n<h2>O que o público vê x o que só eu vejo</h2>\n<p class=\"hint\">Conferido como visitante, sem senha, em 21/12/2026: o público vê o mesmo catálogo de <span class=\"n-total\">101</span> jogos (<span class=\"n-oficial\">83</span> oficial, <span class=\"n-fan\">11</span> fã, <span class=\"n-sem\">7</span> sem PT-BR; números calculados do catálogo + correções do ajudante) e só o top 10 do ranking. A lista completa sem senha responde “senha inválida”.</p>\n<div class=\"grid\">\n<div class=\"card\" style=\"margin:0\"><h3>👀 Público vê</h3><div id=\"visao-publica\"><p class=\"hint\">Carregando ranking público…</p></div></div>\n<div class=\"card\" style=\"margin:0\"><h3>🔒 Só eu vejo</h3><div id=\"visao-privada\"><p class=\"hint\">Entra com a senha: aqui aparece a lista completa, todos os votos e status.</p></div></div>\n</div>\n<h3>Modo teste de voto (não conta)</h3>\n<p class=\"hint\">Simula o voto só nesta tela, com selo de teste. <strong>Nada é enviado e o ranking de verdade não muda.</strong></p>\n<label for=\"sim-jogo\">Jogo pra simular</label><select id=\"sim-jogo\"></select>\n<div class=\"row\"><button id=\"sim-votar\">Simular voto de teste</button><button id=\"sim-limpar\">Limpar simulação</button></div>\n<div id=\"sim-resultado\"></div>\n<h3>Limpeza do voto de teste</h3>\n<p class=\"warn\" id=\"limpeza-estado\">Conferindo o ranking público ao vivo… A limpeza abaixo só apaga o voto de teste do Blue Prince se ele continuar sendo o único voto do jogo, e só com tua confirmação na tela.</p>\n<label class=\"check\"><input type=\"checkbox\" id=\"limpar-confirma\"><span>Esse voto foi meu teste e quero apagar ele do ranking público.</span></label>\n<button class=\"danger\" id=\"limpar-voto\" style=\"width:100%\">Apagar voto de teste do Blue Prince</button>\n<div id=\"limpar-msg\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"resumo\">\n<h2>Resumo</h2><div class=\"grid\" id=\"cards\"></div>\n<h3>Votos e ranking ao vivo</h3><div id=\"ranking\"><p class=\"hint\">Entra com a senha pra carregar.</p></div>\n<div class=\"row\"><button id=\"recarregar\">↻ Recarregar tudo</button>\n<a class=\"btn\" href=\"https://douglassvieira.github.io/tem-pt-br/\" target=\"_blank\" rel=\"noopener\">Abrir ferramenta pública</a></div>\n</section>\n\n<section class=\"card hidden\" id=\"lista\">\n<h2>Lista completa privada</h2>\n<p class=\"hint\">Todos os jogos que o ajudante conhece, com votos e status. O público só vê o top 10.</p>\n<input id=\"busca-lista\" type=\"search\" placeholder=\"Buscar jogo na lista completa\">\n<div id=\"lista-completa\"><p class=\"hint\">Nada carregado ainda.</p></div>\n</section>\n\n<section class=\"card hidden\" id=\"testar\">\n<h2>Testar busca de tradução</h2>\n<p class=\"hint\"><strong>Teste não publica nada.</strong> Ele só mostra o que a varredura acharia. Pra valer pra todo mundo, usa “Aplicar correção” depois e confirma.</p>\n<label for=\"teste-nome\">Nome do jogo</label><input id=\"teste-nome\" placeholder=\"Ex.: DELTARUNE\">\n<label for=\"teste-appid\">Appid da Steam</label><input id=\"teste-appid\" inputmode=\"numeric\" placeholder=\"Ex.: 1671210\">\n<button class=\"primary\" id=\"rodar-teste\" style=\"width:100%\">Testar sem publicar</button>\n<div id=\"teste-resultado\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"conferir\">\n<h2>Conferir catálogo</h2>\n<p class=\"hint\">Catálogo público (números calculados do catálogo + correções do ajudante, atualizam sozinhos): <span class=\"n-total\">101</span> jogos — <span class=\"n-oficial\">83</span> com PT-BR oficial, <span class=\"n-fan\">10</span> com tradução de fã, <span class=\"n-sem\">8</span> sem PT-BR oficial e <span class=\"n-conferindo\">0</span> ainda conferindo nome/idioma.</p>\n<div class=\"row\"><button data-filtro=\"sem\">Sem PT-BR (<span class=\"n-sem\">7</span>)</button><button data-filtro=\"fan\">Tradução de fã (<span class=\"n-fan\">11</span>)</button><button data-filtro=\"oficial\">Oficial (<span class=\"n-oficial\">83</span>)</button><button data-filtro=\"conferindo\">Conferindo (<span class=\"n-conferindo\">0</span>)</button></div>\n<input id=\"busca-catalogo\" type=\"search\" placeholder=\"Buscar no catálogo\">\n<div id=\"catalogo\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"possiveis\">\n<h2>⚠ Fila de possíveis pra conferir</h2>\n<p class=\"hint\">Achado que a varredura <strong>não confirmou sozinha</strong> (pode ser outra edição/continuação) e correção manual tua que vale conferir se é do jogo certo. Nada aqui trocou selo sozinho: abre o link, confere se é <strong>deste jogo mesmo</strong> e aí confirma em “Aplicar correção” — ou clica em <strong>Revarrer agora</strong> pra varredura nova decidir e publicar (isso desfaz registro manual errado).</p>\n<div id=\"fila-possiveis\"><p class=\"hint\">Entra com a senha pra carregar.</p></div>\n<div id=\"fila-msg\"></div>\n</section>\n\n<section class=\"card hidden\" id=\"pedidos\">\n<h2>Fila de pedidos</h2>\n<p class=\"hint\">Pedidos que as pessoas fizeram pelo botão “Pedir um jogo” (GitHub Issues).</p>\n<button id=\"carregar-pedidos\" style=\"width:100%\">Carregar pedidos</button>\n<div id=\"pedidos-lista\"></div>\n<p><a href=\"https://github.com/DouglasSVieira/tem-pt-br/issues\" target=\"_blank\" rel=\"noopener\">Abrir pedidos no GitHub</a></p>\n</section>\n\n<section class=\"card hidden\" id=\"aplicar\">\n<h2>Aplicar correção na ferramenta pública</h2>\n<p class=\"warn\"><strong>Esta é a única parte que mexe pra todo mundo.</strong> Só aplica depois de tu marcar a confirmação e confirmar de novo.</p>\n<label for=\"ap-nome\">Nome do jogo</label><input id=\"ap-nome\">\n<label for=\"ap-appid\">Appid</label><input id=\"ap-appid\" inputmode=\"numeric\">\n<label for=\"ap-status\">Status novo</label>\n<select id=\"ap-status\">\n<option value=\"fan_found\">Tradução de fã encontrada</option>\n<option value=\"official\">PT-BR oficial</option>\n<option value=\"possible\">Possível tradução (conferir)</option>\n<option value=\"not_found_in_scan\">Sem PT-BR / não encontrada na varredura</option>\n</select>\n<label for=\"ap-link\">Link da tradução (se houver)</label><input id=\"ap-link\" inputmode=\"url\" placeholder=\"https://…\">\n<label class=\"check\"><input type=\"checkbox\" id=\"ap-confirma\"><span>Eu conferi e quero aplicar isso na ferramenta pública.</span></label>\n<button class=\"danger\" id=\"aplicar-btn\" style=\"width:100%\">Aplicar correção</button>\n<div id=\"aplicar-msg\"></div>\n</section>\n<p class=\"hint\">Painel separado da ferramenta pública. Se algo aqui der erro, o site das pessoas continua no ar do mesmo jeito.</p>\n</main>\n<script>\nvar DADOS={\"catalogo\":[{\"appid\":251570,\"nome\":\"7 Days to Die\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":3709690,\"nome\":\"ACCIDENTALLY\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":7},{\"appid\":813230,\"nome\":\"ANIMAL WELL\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2487060,\"nome\":\"Anonymous Hacker Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":1874880,\"nome\":\"Arma Reforger\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":3751950,\"nome\":\"Assassin's Creed Black Flag Resynced\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2840770,\"nome\":\"Avatar: Frontiers of Pandora™\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2379780,\"nome\":\"Balatro\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1086940,\"nome\":\"Baldur's Gate 3\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":2375780,\"nome\":\"Beam Eye Tracker\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":13},{\"appid\":284160,\"nome\":\"BeamNG.drive\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":13},{\"appid\":2155320,\"nome\":\"BlackThorne Keep\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":2},{\"appid\":1774880,\"nome\":\"Blight: Survival\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":16},{\"appid\":1569580,\"nome\":\"Blue Prince\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":1942280,\"nome\":\"Brotato\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":15190,\"nome\":\"Brothers in Arms: Road to Hill 30™\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1588550,\"nome\":\"Cairn\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":504230,\"nome\":\"Celeste\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":2231020,\"nome\":\"Chronicles: Medieval\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":1479730,\"nome\":\"Commandos: Origins\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1677280,\"nome\":\"Company of Heroes 3\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":1621690,\"nome\":\"Core Keeper\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":3321460,\"nome\":\"Crimson Desert Enhanced\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":368340,\"nome\":\"CrossCode\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1313140,\"nome\":\"Cult of the Lamb\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1091500,\"nome\":\"Cyberpunk 2077\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":19},{\"appid\":1868140,\"nome\":\"DAVE THE DIVER\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":588650,\"nome\":\"Dead Cells\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":548430,\"nome\":\"Deep Rock Galactic\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":5246700,\"nome\":\"Defilade\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":2010030,\"nome\":\"Denizen\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":2152500,\"nome\":\"Dig In\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":7},{\"appid\":632470,\"nome\":\"Disco Elysium - The Final Cut\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":322330,\"nome\":\"Don't Starve Together\",\"ptbr\":false,\"ptpt\":true,\"idiomas\":12},{\"appid\":1239080,\"nome\":\"Door Kickers 2: Task Force North\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":742120,\"nome\":\"DRAGON QUEST® XI: Echoes of an Elusive Age™ - Digital Edition of Light\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":5},{\"appid\":1708850,\"nome\":\"Drug Dealer Simulator 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":534380,\"nome\":\"Dying Light 2 Stay Human: Reloaded Edition\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":17},{\"appid\":3008130,\"nome\":\"Dying Light: The Beast\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":17},{\"appid\":1245620,\"nome\":\"ELDEN RING\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":427520,\"nome\":\"Factorio\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":30},{\"appid\":1002300,\"nome\":\"Fear & Hunger\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":2884190,\"nome\":\"Fight School Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":2909400,\"nome\":\"FINAL FANTASY VII REBIRTH\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1462040,\"nome\":\"FINAL FANTASY VII REMAKE INTERGRADE\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":505460,\"nome\":\"Foxhole\",\"ptbr\":false,\"ptpt\":true,\"idiomas\":6},{\"appid\":4434550,\"nome\":\"GAME CHAT TRANSLATOR\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":10},{\"appid\":271590,\"nome\":\"Grand Theft Auto V Legacy\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":4557160,\"nome\":\"Guilty or Not\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":2980270,\"nome\":\"HackHub - Ultimate Hacker Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":30},{\"appid\":1145360,\"nome\":\"Hades\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1145350,\"nome\":\"Hades II\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":15},{\"appid\":553850,\"nome\":\"HELLDIVERS™ 2\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":14},{\"appid\":990080,\"nome\":\"Hogwarts Legacy\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":367520,\"nome\":\"Hollow Knight\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2677660,\"nome\":\"Indiana Jones and the Great Circle\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1092790,\"nome\":\"Inscryption\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1426210,\"nome\":\"It Takes Two\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":3585800,\"nome\":\"Keep Digging\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":6},{\"appid\":2109770,\"nome\":\"Kingmakers\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":10},{\"appid\":1122690,\"nome\":\"Last Stop\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1966720,\"nome\":\"Lethal Company\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":2072450,\"nome\":\"Like a Dragon: Infinite Wealth\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2417610,\"nome\":\"METAL GEAR SOLID Δ: SNAKE EATER\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":2475490,\"nome\":\"Mouthwashing\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":16},{\"appid\":921570,\"nome\":\"OCTOPATH TRAVELER™\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":9},{\"appid\":1150690,\"nome\":\"OMORI\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":4},{\"appid\":753640,\"nome\":\"Outer Wilds\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1623730,\"nome\":\"Palworld\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":1205520,\"nome\":\"Pentiment\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1687950,\"nome\":\"Persona 5 Royal\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":9},{\"appid\":2938460,\"nome\":\"Police Chief Simulator\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":18},{\"appid\":3768320,\"nome\":\"Police Simulator: Patrol Officers: Contraband Expansion\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":620,\"nome\":\"Portal 2\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":27},{\"appid\":108600,\"nome\":\"Project Zomboid\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":24},{\"appid\":3241660,\"nome\":\"R.E.P.O.\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":21},{\"appid\":1174180,\"nome\":\"Red Dead Redemption 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":653530,\"nome\":\"Return of the Obra Dinn\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":294100,\"nome\":\"RimWorld\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":24},{\"appid\":632360,\"nome\":\"Risk of Rain 2\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":526870,\"nome\":\"Satisfactory\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":13},{\"appid\":1244090,\"nome\":\"Sea of Stars: Sunset Edition\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11},{\"appid\":1262350,\"nome\":\"SIGNALIS\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":8},{\"appid\":1548850,\"nome\":\"Six Days in Fallujah\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":11},{\"appid\":646570,\"nome\":\"Slay the Spire\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":17},{\"appid\":1326470,\"nome\":\"Sons Of The Forest\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":16},{\"appid\":1774580,\"nome\":\"STAR WARS Jedi: Survivor™\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":413150,\"nome\":\"Stardew Valley\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":1716740,\"nome\":\"Starfield\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":3160880,\"nome\":\"Tavern Legends\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":5},{\"appid\":105600,\"nome\":\"Terraria\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":12},{\"appid\":2623190,\"nome\":\"The Elder Scrolls IV: Oblivion Remastered\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":9},{\"appid\":2531310,\"nome\":\"The Last of Us™ Part II Remastered\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":25},{\"appid\":292030,\"nome\":\"The Witcher 3: Wild Hunt — Remastered\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":18},{\"appid\":1493440,\"nome\":\"TORMENTOR\",\"ptbr\":true,\"ptpt\":true,\"idiomas\":15},{\"appid\":391540,\"nome\":\"Undertale\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":2},{\"appid\":1627840,\"nome\":\"Universe For Sale\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":8},{\"appid\":892970,\"nome\":\"Valheim\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":1794680,\"nome\":\"Vampire Survivors\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":14},{\"appid\":424030,\"nome\":\"War of Rights\",\"ptbr\":false,\"ptpt\":false,\"idiomas\":1},{\"appid\":1235140,\"nome\":\"Yakuza: Like a Dragon\",\"ptbr\":true,\"ptpt\":false,\"idiomas\":11}],\"fa\":{\"1569580\":{\"selo\":\"Tradução de fã em andamento\",\"autor\":\"DreamerBoyl (Nexus Mods, beta, atualizada em 06/12/2026)\",\"link\":\"https://www.nexusmods.com/blueprince/mods/34\",\"nota\":\"Em beta: F8 alterna entre português e inglês; nomes dos cômodos em inglês de propósito. Conferida em 21/12/2026.\"},\"15190\":{\"selo\":\"Tradução de fã lançada\",\"autor\":\"GameVicio (v1.05, 17/06/2010)\",\"link\":\"https://www.centraldetraducoes.net.br/2009/03/traducao-do-brothers-in-arms-road-to-hill-30-pc.html\",\"nota\":\"Tradução antiga, de 2010: a compatibilidade com a versão atual da Steam não foi confirmada.\"},\"322330\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"mod de cliente no Workshop da Steam (atualizado em 18/12/2026)\",\"link\":\"https://steamcommunity.com/sharedfiles/filedetails/?id=2785731953\",\"nota\":\"Oficialmente só tem português de Portugal; a tradução de fã brasileira é completa e está atualizada.\"},\"368340\":{\"selo\":\"Tradução de fã lançada\",\"autor\":\"CrossCode Brasil (RookieBr-2, v1.4.0)\",\"link\":\"https://github.com/RookieBr-2/CrossCode-Brasil-CCloader/releases/download/1.4.0/CrossCode-Brasil.ccmod\",\"nota\":\"Completude (jogo base + DLC) não confirmada na varredura.\"},\"391540\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"tradução 100% (~2016)\",\"link\":\"https://steamcommunity.com/app/391540/discussions/0/364041776196486345/\",\"nota\":\"Completa, mas antiga: comentários relatam que pode não funcionar na versão recente sem downgrade — compatibilidade atual não verificada.\"},\"1150690\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"OMORI Brasil (GitHub)\",\"link\":\"https://github.com/GabrielZarpellon/omoriptbr\",\"nota\":\"Completa/lançada, com ressalva de possíveis bugs.\"},\"1262350\":{\"selo\":\"Tradução de fã — ver guia\",\"autor\":\"guia de instalação PT-BR na Steam\",\"link\":\"https://steamcommunity.com/app/1262350/\",\"nota\":\"Existe guia de instalação da tradução PT-BR na Steam; a completude não foi confirmada na varredura.\"},\"1627840\":{\"selo\":\"Tradução de fã completa\",\"autor\":\"Douglas S. Vieira (v1.0.2, 15/12/2026)\",\"link\":\"https://github.com/DouglasSVieira/Universe-for-Sale-PTBR-Translation\",\"nota\":\"Completa e testada.\"},\"1687950\":{\"selo\":\"Tradução de fã em andamento\",\"autor\":\"projetos no Nexus Mods (FB Traduções refazendo do zero)\",\"link\":\"https://www.nexusmods.com/games/persona5royal/mods?categoryName=Miscellaneous\",\"nota\":\"Em andamento: existem projetos publicados, mas a completude não foi confirmada.\"},\"5246700\":{\"selo\":\"Tradução de fã em andamento\",\"autor\":\"ZenkayMods (v2.2.1, atualizada em 17/12/2026)\",\"link\":\"https://www.nexusmods.com/defilade/mods/64\",\"nota\":\"Em andamento/beta: menus, rádio, balões, relatórios e mais de 12.000 textos; a dublagem continua em inglês. Requer o DefiladeSE.\"}},\"counts\":{\"total\":101,\"oficial\":83,\"fan\":10,\"sem\":8}};\nvar API=location.hostname.endsWith(\"workers.dev\")?location.origin:\"https://tem-pt-br-ajudante.cavalhero608.workers.dev\";\nvar senha=\"\",listaPrivada=[],ultimoTeste=null,filtroCatalogo=\"sem\";\nfunction $(id){return document.getElementById(id)}\nfunction esc(s){return String(s==null?\"\":s).replace(/[&<>\"']/g,function(c){return{\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]})}\nfunction rotuloStatus(s){return{official:\"PT-BR oficial\",fan_found:\"Tradução de fã\",possible:\"Possível — conferir\",not_found_in_scan:\"Não encontrada na varredura\"}[s]||s}\nfunction classeStatus(s){return s===\"official\"?\"b-ok\":s===\"fan_found\"?\"b-fan\":s===\"possible\"?\"b-poss\":\"b-sem\"}\nasync function api(caminho,opts){\n opts=opts||{};opts.headers=Object.assign({},opts.headers||{});\n if(senha)opts.headers[\"X-Admin-Key\"]=senha;\n if(opts.body)opts.headers[\"Content-Type\"]=\"application/json\";\n opts.cache=\"no-store\";\n var r=await fetch(API+caminho,opts);\n var dados=null;try{dados=await r.json()}catch(e){}\n if(!r.ok){var err=new Error((dados&&dados.error)||(\"HTTP \"+r.status));err.status=r.status;throw err}\n return dados;\n}\nfunction mostrarTudo(){\n [\"menu\",\"resumo\",\"lista\",\"testar\",\"conferir\",\"possiveis\",\"pedidos\",\"aplicar\"].forEach(function(id){$(id).classList.remove(\"hidden\")});\n}\nfunction tipoCatalogo(g){\n var corr=listaPrivada.find(function(x){return String(x.appid)===String(g.appid)});\n /* Mesma regra da pagina publica, pra as duas telas concordarem sempre:\n    correção manual tua (fan_source painel) decide o selo; varredura\n    automatica so sobe (official/fan_found), nunca derruba o catalogo. */\n if(corr&&corr.fan_source===\"painel\"){\n  if(corr.status===\"official\")return \"oficial\";\n  if(corr.status===\"fan_found\")return \"fan\";\n  return \"sem\";\n }\n if(corr&&corr.status===\"official\")return \"oficial\";\n if(g.ptbr)return \"oficial\";\n if(DADOS.fa[g.appid])return \"fan\";\n if(corr&&corr.status===\"fan_found\")return \"fan\";\n if(g.nome_pendente||g.ptbr===null||g.ptbr===undefined)return \"conferindo\";\n return \"sem\";\n}\nfunction contagens(){\n var c={total:DADOS.catalogo.length,oficial:0,fan:0,sem:0,conferindo:0};\n DADOS.catalogo.forEach(function(g){c[tipoCatalogo(g)]++});\n return c;\n}\nwindow.__cardsPainel=cards;function cards(extra){\n var c=contagens();\n var html=[[\"Catálogo\",c.total],[\"PT-BR oficial\",c.oficial],[\"Tradução de fã\",c.fan],[\"Sem PT-BR\",c.sem],[\"Conferindo\",c.conferindo]]\n  .map(function(x){return '<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+x[1]+'</div><div class=\"lab\">'+x[0]+'</div></div>'}).join(\"\");\n if(extra)html+=extra;\n $(\"cards\").innerHTML=html;\n document.querySelectorAll(\".n-total\").forEach(function(el){el.textContent=c.total});\n document.querySelectorAll(\".n-oficial\").forEach(function(el){el.textContent=c.oficial});\n document.querySelectorAll(\".n-fan\").forEach(function(el){el.textContent=c.fan});\n document.querySelectorAll(\".n-sem\").forEach(function(el){el.textContent=c.sem});\n document.querySelectorAll(\".n-conferindo\").forEach(function(el){el.textContent=c.conferindo});\n}\nfunction desenharRanking(r){\n if(!r||!r.top10){$(\"ranking\").innerHTML='<p class=\"bad\">Ranking não carregou.</p>';return}\n $(\"ranking\").innerHTML=\"<p>Total de votos: <strong>\"+esc(r.total_votes)+\"</strong></p>\"+\n  (r.top10.length?\"<ul>\"+r.top10.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> — \"+esc(g.votes)+\" voto(s) (\"+esc(g.percent)+\"%)<br><small>appid \"+esc(g.appid)+\"</small></li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum voto ainda.</p>');\n}\nfunction desenharLista(){\n var q=$(\"busca-lista\").value.toLowerCase();\n var jogos=listaPrivada.filter(function(g){return !q||String(g.name).toLowerCase().includes(q)});\n $(\"lista-completa\").innerHTML=jogos.length?\"<ul>\"+jogos.map(function(g){\n  return \"<li><strong>\"+esc(g.name)+\"</strong> <span class='badge \"+classeStatus(g.status)+\"'>\"+esc(rotuloStatus(g.status))+\"</span><br>\"+\n  esc(g.votes||0)+\" voto(s) · appid \"+esc(g.appid)+\n  (g.fan_link?'<br><a href=\"'+esc(g.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradução</a>':\"\")+\n  (g.checked_at?\"<br><small>Conferido em \"+esc(g.checked_at)+\"</small>\":\"\")+\n  '<br><button data-revarrer=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.name)+'\">↻ Revarrer agora</button></li>'}).join(\"\")+\"</ul>\"\n  :'<p class=\"hint\">Nenhum jogo nessa busca.</p>';\n document.querySelectorAll(\"[data-revarrer]\").forEach(function(b){b.onclick=function(){revarrer(b.dataset.revarrer,b.dataset.nome)}});\n}\nfunction desenharFila(){\n var fila=listaPrivada.filter(function(g){return g.status===\"possible\"||(g.status===\"fan_found\"&&g.fan_source===\"painel\")});\n $(\"n-possiveis\").textContent=fila.length;\n if(!fila.length){$(\"fila-possiveis\").innerHTML='<p class=\"ok\">Nenhum possível esperando conferência. 🎉</p>';return}\n $(\"fila-possiveis\").innerHTML=\"<ul>\"+fila.map(function(g){\n  var manual=g.status===\"fan_found\";\n  var busca=\"https://www.google.com/search?q=\"+encodeURIComponent('\"'+g.name+'\" tradução pt-br (site:tribogamer.com OR site:centraldetraducoes.net.br OR site:pkgtraducoes.com.br OR site:gamevicio.com)');\n  return \"<li><strong>\"+esc(g.name)+\"</strong> <span class='badge \"+classeStatus(g.status)+\"'>\"+esc(manual?\"Correção manual tua — confere se é deste jogo\":\"Possível — conferir\")+\"</span><br>\"+\n  \"<small>appid \"+esc(g.appid)+(g.fan_title?\" · achado: \"+esc(g.fan_title):\"\")+\"</small>\"+\n  (g.fan_link?'<br><a href=\"'+esc(g.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir o achado pra conferir</a>':\"\")+\n  '<br><a href=\"'+esc(busca)+'\" target=\"_blank\" rel=\"noopener\">Procurar nos sites de tradução</a>'+\n  '<div class=\"row\"><button data-fila-revarrer=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.name)+'\">↻ Revarrer agora e publicar</button>'+\n  '<button data-fila-preparar=\"'+esc(g.appid)+'\" data-nome=\"'+esc(g.name)+'\" data-link=\"'+esc(g.fan_link||\"\")+'\">Preparar correção</button></div></li>'}).join(\"\")+\"</ul>\";\n document.querySelectorAll(\"[data-fila-revarrer]\").forEach(function(b){b.onclick=function(){revarrer(b.dataset.filaRevarrer,b.dataset.nome)}});\n document.querySelectorAll(\"[data-fila-preparar]\").forEach(function(b){b.onclick=function(){\n  $(\"ap-nome\").value=b.dataset.nome;$(\"ap-appid\").value=b.dataset.filaPreparar;\n  $(\"ap-status\").value=\"possible\";$(\"ap-link\").value=b.dataset.link||\"\";\n  $(\"aplicar\").style.display=\"\";$(\"aplicar\").scrollIntoView({behavior:\"smooth\"});\n }});\n}\nfunction revarrer(appid,nome){\n /* Confirmação NA TELA, sem confirm() do navegador: diálogo nativo pode\n    ser suprimido (automação, \"impedir diálogos\") e o clique some sem\n    nenhum retorno — foi o que aconteceu em 21/12 com o Fear & Hunger. */\n $(\"fila-msg\").innerHTML='<p class=\"warn\"><strong>Revarrer '+esc(nome)+' agora e publicar o resultado novo?</strong><br>'+\n  'Isso substitui o registro atual (inclusive correção manual) pelo que a varredura achar. Pra desfazer registro errado, é isso mesmo.</p>'+\n  '<div class=\"row\"><button class=\"primary\" id=\"fila-confirmar\">Sim, revarrer e publicar</button>'+\n  '<button id=\"fila-cancelar\">Cancelar</button></div>';\n $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n $(\"fila-cancelar\").onclick=function(){$(\"fila-msg\").innerHTML='<p class=\"hint\">Revarredura cancelada. Nada foi mudado.</p>'};\n $(\"fila-confirmar\").onclick=function(){revarrerConfirmado(appid,nome)};\n}\nasync function revarrerConfirmado(appid,nome){\n $(\"fila-msg\").innerHTML=\"<p>Revarrendo \"+esc(nome)+\"… pode levar alguns segundos.</p>\";\n $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n try{\n  var d=await api(\"/admin/rescan\",{method:\"POST\",body:JSON.stringify({appid:Number(appid),name:nome,confirm:true})});\n  await carregarTudo();\n  $(\"fila-msg\").innerHTML='<p class=\"ok\"><strong>Pronto: revarredura publicada.</strong> '+esc(d.name||nome)+' → '+esc(rotuloStatus(d.status))+\n   (d.fan_link?' · <a href=\"'+esc(d.fan_link)+'\" target=\"_blank\" rel=\"noopener\">abrir achado</a>':\"\")+\n   '. Lista, fila e contadores acima já estão com o resultado novo, igual à página pública.</p>';\n  $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n }catch(e){\n  $(\"fila-msg\").innerHTML='<p class=\"bad\"><strong>Não revarri: '+esc(e.message)+'.</strong></p><p class=\"hint\">Se o ajudante novo ainda não subiu na Cloudflare, faz o Deploy primeiro e tenta de novo. Nada foi mudado.</p>';\n  $(\"fila-msg\").scrollIntoView({behavior:\"smooth\",block:\"center\"});\n }\n}\nasync function carregarTudo(){\n $(\"login-msg\").innerHTML=\"Carregando…\";\n var ranking=null;try{ranking=await api(\"/ranking\")}catch(e){}\n desenharRanking(ranking);\n try{\n  var ov;\n  try{ov=await api(\"/admin/overview\")}\n  catch(e){ if(e.status!==404)throw e; ov=await api(\"/admin/list\"); }\n  listaPrivada=ov.games||[];\n  var votos=ov.total_votes!=null?ov.total_votes:listaPrivada.reduce(function(a,g){return a+(Number(g.votes)||0)},0);\n  cards('<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+esc(votos)+'</div><div class=\"lab\">Votos no ajudante</div></div>'+\n        '<div class=\"card\" style=\"margin:0\"><div class=\"num\">'+listaPrivada.length+'</div><div class=\"lab\">Jogos no ajudante</div></div>');\n  desenharLista();desenharCatalogo();desenharPublico();desenharFila();mostrarTudo();\n  $(\"visao-privada\").innerHTML=\"<p><strong>\"+listaPrivada.length+\" jogo(s)</strong> no ajudante, <strong>\"+esc(votos)+\" voto(s)</strong> no total.</p>\"+\n   (listaPrivada.length?\"<ul>\"+listaPrivada.map(function(g){return \"<li><strong>\"+esc(g.name)+\"</strong> — \"+esc(g.votes||0)+\" voto(s) · \"+esc(rotuloStatus(g.status))+\"</li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum jogo no ajudante ainda.</p>');\n  $(\"login-msg\").innerHTML='<span class=\"ok\">Entrou. Lista completa carregada.</span>';\n }catch(e){\n  mostrarTudo();cards();desenharLista();\n  $(\"login-msg\").innerHTML='<span class=\"bad\">Não consegui carregar a lista completa: '+esc(e.message)+'.</span><br><span class=\"hint\">Se abriu o painel pelo arquivo, o navegador pode bloquear a leitura fora do endereço do ajudante. O catálogo e o teste parcial continuam funcionando aqui, e a ferramenta pública não foi mexida.</span>';\n }\n}\n$(\"entrar\").onclick=function(){senha=$(\"senha\").value.trim();if(!senha){$(\"login-msg\").textContent=\"Digita a senha primeiro.\";return}carregarTudo()};\n$(\"recarregar\").onclick=carregarTudo;\n$(\"busca-lista\").oninput=desenharLista;\ndocument.querySelectorAll(\"[data-ir]\").forEach(function(b){b.onclick=function(){$(b.dataset.ir).scrollIntoView({behavior:\"smooth\"})}});\n\nwindow.__desenharCatalogoPainel=desenharCatalogo;function desenharCatalogo(){\n var q=$(\"busca-catalogo\").value.toLowerCase();\n var jogos=DADOS.catalogo.filter(function(g){\n  var tipo=tipoCatalogo(g);\n  var nomeBusca=(g.nome&&!g.nome_pendente?g.nome:(g.top100?\"Aguardando nome e idioma — Top 100 Steam #\"+g.top100.rank:g.lancamento?\"Aguardando nome e idioma — lançamento Steam (appid \"+g.appid+\")\":\"Aguardando nome e idioma — Steam (appid \"+g.appid+\")\"));\n  return tipo===filtroCatalogo&&(!q||nomeBusca.toLowerCase().includes(q));\n });\n $(\"catalogo\").innerHTML=\"<ul>\"+jogos.map(function(g){\n  var fa=DADOS.fa[g.appid];\n  var corr=listaPrivada.find(function(x){return String(x.appid)===String(g.appid)});\n  var tipo=tipoCatalogo(g);\n  var nome=(g.nome&&!g.nome_pendente?g.nome:(g.top100?\"Aguardando nome e idioma — Top 100 Steam #\"+g.top100.rank:g.lancamento?\"Aguardando nome e idioma — lançamento Steam (appid \"+g.appid+\")\":\"Aguardando nome e idioma — Steam (appid \"+g.appid+\")\"));\n  return \"<li><strong>\"+esc(nome)+\"</strong> <span class='badge \"+(tipo===\"oficial\"?\"b-ok\":tipo===\"fan\"?\"b-fan\":tipo===\"conferindo\"?\"b-poss\":\"b-sem\")+\"'>\"+esc(tipo===\"oficial\"?\"PT-BR oficial\":tipo===\"conferindo\"?\"Conferindo nome/idioma\":fa?fa.selo:(corr&&corr.status===\"fan_found\"?\"Tradução de fã (correção do ajudante)\":\"Sem PT-BR oficial\"))+\"</span><br><small>appid \"+esc(g.appid)+\"</small>\"+\n  (fa&&fa.link?'<br><a href=\"'+esc(fa.link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradução de fã</a>':(corr&&corr.fan_link?'<br><a href=\"'+esc(corr.fan_link)+'\" target=\"_blank\" rel=\"noopener\">Abrir tradução de fã</a>':\"\"))+\n  (fa&&fa.nota?\"<br><small>\"+esc(fa.nota)+\"</small>\":\"\")+\n  '<br><button data-testar=\"'+esc(g.appid)+'\" data-nome=\"'+esc(nome)+'\"'+(tipo===\"conferindo\"?\" disabled\":\"\")+'>'+(tipo===\"conferindo\"?\"Conferindo nome/idioma…\":\"Testar este jogo\")+'</button></li>'}).join(\"\")+\"</ul>\";\n document.querySelectorAll(\"[data-testar]\").forEach(function(b){b.onclick=function(){\n  $(\"teste-nome\").value=b.dataset.nome;$(\"teste-appid\").value=b.dataset.testar;\n  $(\"testar\").style.display=\"\";$(\"testar\").scrollIntoView({behavior:\"smooth\"});rodarTeste();\n }});\n}\ndocument.querySelectorAll(\"[data-filtro]\").forEach(function(b){b.onclick=function(){filtroCatalogo=b.dataset.filtro;desenharCatalogo()}});\n$(\"busca-catalogo\").oninput=desenharCatalogo;\n\nasync function testeParcial(nome,appid){\n var q=encodeURIComponent('\"'+nome+'\" (pt-br OR portugues OR traducao) in:name,description');\n var r=await fetch(\"https://api.github.com/search/repositories?q=\"+q+\"&per_page=10\");\n if(!r.ok)throw new Error(\"GitHub respondeu HTTP \"+r.status);\n var dados=await r.json();\n return{status:\"teste_parcial\",name:nome,appid:Number(appid),evidence:{sources:{github:\"ok\",steam:\"conferindo\",workshop:\"conferindo\",nexus:\"conferindo\"},\n  findings:(dados.items||[]).map(function(x){return{source:\"github\",title:x.full_name,link:x.html_url,strength:\"conferir\"}}),\n  workshopSearch:\"https://steamcommunity.com/workshop/browse/?appid=\"+appid+\"&searchtext=\"+encodeURIComponent(\"português tradução pt-br\"),\n  nexusSearch:\"https://www.nexusmods.com/games?keyword=\"+encodeURIComponent(nome)}};\n}\nasync function rodarTeste(){\n var nome=$(\"teste-nome\").value.trim(),appid=$(\"teste-appid\").value.trim();\n if(!nome||!appid){$(\"teste-resultado\").innerHTML='<p class=\"bad\">Preenche nome e appid.</p>';return}\n $(\"teste-resultado\").innerHTML=\"<p>Testando… nada será publicado.</p>\";\n try{\n  var dados;\n  try{dados=await api(\"/admin/test-scan\",{method:\"POST\",body:JSON.stringify({appid:Number(appid),name:nome})})}\n  catch(e){ if(e.status&&e.status!==404)throw e; dados=await testeParcial(nome,appid); }\n  ultimoTeste=dados;\n  var ev=dados.evidence||{},achados=ev.findings||[];\n  $(\"teste-resultado\").innerHTML='<h3>Resultado do teste</h3><p><strong>'+esc(dados.name||nome)+'</strong> '+\n   '<span class=\"badge '+classeStatus(dados.status)+'\">'+esc(dados.status===\"teste_parcial\"?\"Teste parcial — conferir\":rotuloStatus(dados.status))+'</span></p>'+\n   '<p class=\"ok\">Nada foi publicado na ferramenta.</p>'+\n   (dados.fan_link?'<p>Melhor achado: <a href=\"'+esc(dados.fan_link)+'\" target=\"_blank\" rel=\"noopener\">'+esc(dados.fan_title||dados.fan_link)+'</a></p>':\"\")+\n   (achados.length?\"<ul>\"+achados.map(function(f){return \"<li><strong>\"+esc(f.title)+\"</strong> <span class='badge'>\"+esc(f.source)+\" · \"+esc(f.strength)+\"</span><br><a href='\"+esc(f.link)+\"' target='_blank' rel='noopener'>Abrir</a></li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Nenhum achado forte neste teste. Isso não prova que não existe tradução.</p>')+\n   (ev.workshopSearch?'<p><a href=\"'+esc(ev.workshopSearch)+'\" target=\"_blank\" rel=\"noopener\">Conferir no Workshop</a> · <a href=\"'+esc(ev.nexusSearch)+'\" target=\"_blank\" rel=\"noopener\">Conferir no Nexus</a></p>':\"\")+\n   '<button id=\"preparar-correcao\" style=\"width:100%\">Preparar correção com este resultado</button>';\n  $(\"preparar-correcao\").onclick=function(){\n   $(\"ap-nome\").value=dados.name||nome;$(\"ap-appid\").value=dados.appid||appid;\n   if([\"fan_found\",\"official\",\"possible\",\"not_found_in_scan\"].includes(dados.status))$(\"ap-status\").value=dados.status;\n   $(\"ap-link\").value=dados.fan_link||\"\";$(\"ap-confirma\").checked=false;\n   $(\"aplicar\").scrollIntoView({behavior:\"smooth\"});\n  };\n }catch(e){$(\"teste-resultado\").innerHTML='<p class=\"bad\">Teste falhou: '+esc(e.message)+'. Nada foi publicado.</p>'}\n}\n$(\"rodar-teste\").onclick=rodarTeste;\n\n$(\"carregar-pedidos\").onclick=async function(){\n $(\"pedidos-lista\").innerHTML=\"<p>Carregando pedidos…</p>\";\n try{\n  var r=await fetch(\"https://api.github.com/repos/DouglasSVieira/tem-pt-br/issues?state=open&per_page=50\");\n  if(!r.ok)throw new Error(\"GitHub respondeu HTTP \"+r.status);\n  var issues=(await r.json()).filter(function(i){return !i.pull_request});\n  $(\"pedidos-lista\").innerHTML=issues.length?\"<ul>\"+issues.map(function(i){\n   return \"<li><strong>\"+esc(i.title)+\"</strong><br><small>\"+esc(new Date(i.created_at).toLocaleString(\"pt-BR\"))+\"</small><br><a href='\"+esc(i.html_url)+\"' target='_blank' rel='noopener'>Abrir pedido</a></li>\"}).join(\"\")+\"</ul>\"\n   :'<p class=\"ok\">Nenhum pedido aberto agora.</p>';\n }catch(e){$(\"pedidos-lista\").innerHTML='<p class=\"bad\">Não consegui ler os pedidos aqui: '+esc(e.message)+'.</p><p class=\"hint\">Usa o link do GitHub abaixo; a fila continua lá.</p>'}\n};\n\n$(\"aplicar-btn\").onclick=async function(){\n var corpo={appid:Number($(\"ap-appid\").value),name:$(\"ap-nome\").value.trim(),status:$(\"ap-status\").value,\n  fan_link:$(\"ap-link\").value.trim()||null,confirm:true};\n if(!corpo.appid||!corpo.name){$(\"aplicar-msg\").innerHTML='<p class=\"bad\">Preenche nome e appid.</p>';return}\n if(!$(\"ap-confirma\").checked){$(\"aplicar-msg\").innerHTML='<p class=\"bad\">Marca a confirmação primeiro.</p>';return}\n if($(\"aplicar-btn\").dataset.armado!==\"1\"){$(\"aplicar-btn\").dataset.armado=\"1\";$(\"aplicar-btn\").textContent=\"Sim, aplicar pra todo mundo\";$(\"aplicar-msg\").innerHTML='<p class=\"warn\">Confirma na tela: aplicar <strong>'+esc(corpo.name)+\" → \"+esc(rotuloStatus(corpo.status))+'</strong> na ferramenta pública? Isso vale pra todo mundo. Toca no botão de novo pra aplicar, ou desmarca a confirmação pra cancelar.</p>';return}\n $(\"aplicar-btn\").dataset.armado=\"\";$(\"aplicar-btn\").textContent=\"Aplicar correção\";\n $(\"aplicar-msg\").innerHTML=\"<p>Aplicando…</p>\";\n try{\n  var dados=await api(\"/admin/apply\",{method:\"POST\",body:JSON.stringify(corpo)});\n  $(\"aplicar-msg\").innerHTML='<p class=\"ok\">Correção aplicada: '+esc(dados.name||corpo.name)+' → '+esc(rotuloStatus(dados.status||corpo.status))+'.</p>';\n  $(\"ap-confirma\").checked=false;carregarTudo();\n }catch(e){\n  var texto=\"Correção Tem PT-BR? pra aplicar: \"+corpo.name+\" (appid \"+corpo.appid+\") → \"+rotuloStatus(corpo.status)+(corpo.fan_link?\" · \"+corpo.fan_link:\"\");\n  $(\"aplicar-msg\").innerHTML='<p class=\"bad\">Não apliquei: '+esc(e.message)+'.</p><p class=\"hint\">Se o ajudante novo ainda não subiu, copia este texto e manda pro Chiclete aplicar contigo:</p><pre>'+esc(texto)+'</pre>';\n }\n};\n\nvar rankingPublico=null,simulacao={};\nfunction desenharPublico(){\n var r=rankingPublico;\n var cc=contagens();\n $(\"visao-publica\").innerHTML=\"<p>Catálogo: <strong>\"+cc.total+\" jogos</strong> (\"+cc.oficial+\" oficial · \"+cc.fan+\" fã · \"+cc.sem+\" sem PT-BR)</p>\"+\n  (r?\"<p>Ranking público: <strong>\"+esc(r.total_votes)+\" voto(s)</strong> no total, só top 10.</p>\"+\n   (r.top10.length?\"<ul>\"+r.top10.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> — \"+esc(g.votes)+\" voto(s) (\"+esc(g.percent)+\"%)</li>\"}).join(\"\")+\"</ul>\":'<p class=\"hint\">Top 10 vazio.</p>')\n  :'<p class=\"warn\">Não consegui ler o ranking ao vivo daqui agora. Tenta recarregar; nenhum número velho é mostrado como se fosse atual.</p>');\n var bp=r?r.top10.find(function(g){return String(g.appid)===\"1569580\"}):null;\n $(\"limpeza-estado\").innerHTML=!r?\"Não consegui ler o ranking ao vivo agora — recarrega antes de limpar qualquer voto.\"\n  :bp?(\"Hoje o ranking público tem <strong>\"+esc(r.total_votes)+\" voto(s) no total</strong>, e o Blue Prince tem <strong>\"+esc(bp.votes)+\" voto(s)</strong>. Se foi teu voto de teste, a limpeza abaixo só apaga se continuar sendo o único voto do jogo.\")\n  :(\"Ranking público ao vivo: <strong>\"+esc(r.total_votes)+\" voto(s) no total</strong> e <strong>nenhum voto no Blue Prince</strong> — não há voto de teste pra limpar agora.\");\n $(\"limpar-voto\").disabled=!bp||bp.votes!==1;\n var sel=$(\"sim-jogo\");\n sel.innerHTML=DADOS.catalogo.filter(function(g){return tipoCatalogo(g)===\"sem\"})\n  .map(function(g){return '<option value=\"'+esc(g.appid)+'\">'+esc(g.nome)+\"</option>\"}).join(\"\");\n}\nasync function carregarPublico(){\n try{var r=await fetch(API+\"/ranking\");if(!r.ok)throw new Error(r.status);rankingPublico=await r.json()}catch(e){rankingPublico=null}\n desenharPublico();\n}\n$(\"sim-votar\").onclick=function(){\n var appid=$(\"sim-jogo\").value;\n var jogo=DADOS.catalogo.find(function(g){return String(g.appid)===String(appid)});\n simulacao[appid]=(simulacao[appid]||0)+1;\n var base=rankingPublico?rankingPublico.top10:[];\n var linhas=base.map(function(g){return{name:g.name,votes:g.votes+(simulacao[g.appid]||0),teste:!!simulacao[g.appid]}});\n Object.keys(simulacao).forEach(function(id){\n  if(!base.some(function(g){return String(g.appid)===String(id)})){\n   var j=DADOS.catalogo.find(function(g){return String(g.appid)===String(id)});\n   linhas.push({name:j?j.nome:id,votes:simulacao[id],teste:true});\n  }});\n linhas.sort(function(a,b){return b.votes-a.votes});\n $(\"sim-resultado\").innerHTML='<p><span class=\"badge b-poss\">TESTE — não contou</span></p><ul>'+\n  linhas.map(function(g,i){return \"<li><strong>\"+(i+1)+\". \"+esc(g.name)+\"</strong> — \"+esc(g.votes)+\" voto(s)\"+(g.teste?' <span class=\"badge b-poss\">com teu teste</span>':\"\")+\"</li>\"}).join(\"\")+\n  '</ul><p class=\"ok\">Isso é só simulação nesta tela. O ranking público continua igual.</p>';\n};\n$(\"sim-limpar\").onclick=function(){simulacao={};$(\"sim-resultado\").innerHTML='<p class=\"hint\">Simulação limpa. Nada tinha sido enviado.</p>'};\n$(\"limpar-voto\").onclick=async function(){\n if(!senha){$(\"limpar-msg\").innerHTML='<p class=\"bad\">Entra com a senha primeiro.</p>';return}\n if(!$(\"limpar-confirma\").checked){$(\"limpar-msg\").innerHTML='<p class=\"bad\">Marca a confirmação primeiro.</p>';return}\n if($(\"limpar-voto\").dataset.armado!==\"1\"){$(\"limpar-voto\").dataset.armado=\"1\";$(\"limpar-voto\").textContent=\"Sim, apagar o voto de teste\";$(\"limpar-msg\").innerHTML='<p class=\"warn\">Confirma na tela: apagar o voto de teste do Blue Prince? Só apaga se continuar sendo o único voto do jogo. Toca no botão de novo pra apagar.</p>';return}\n $(\"limpar-voto\").dataset.armado=\"\";$(\"limpar-voto\").textContent=\"Apagar voto de teste do Blue Prince\";\n $(\"limpar-msg\").innerHTML=\"<p>Limpando…</p>\";\n try{\n  var dados=await api(\"/admin/clear-test-vote\",{method:\"POST\",body:JSON.stringify({appid:1569580,confirm:true})});\n  $(\"limpar-msg\").innerHTML='<p class=\"ok\">Voto de teste apagado. Ranking agora: '+esc(dados.total_votes)+' voto(s).</p>';\n  $(\"limpar-confirma\").checked=false;carregarPublico();carregarTudo();\n }catch(e){\n  $(\"limpar-msg\").innerHTML='<p class=\"bad\">Não apaguei nada: '+esc(e.message)+'.</p><p class=\"hint\">Se o ajudante novo ainda não subiu, a limpeza fica preparada aqui e a gente faz junto depois de subir. O voto continua visível até lá.</p>';\n }\n};\ncarregarPublico();\ncards();desenharCatalogo();carregarTudo();\n</script>\n</body>\n</html>\n";


// Registros antigos (antes da auditoria 21/12) marcavam Nexus como "ok"
// mesmo com a consulta cega, e nem tinham a fonte Guias. Na leitura,
// fonte sem achado que nao da pra provar conferida vira "checking".
// Achado aguardando aprovação no painel não aparece pro público:
// sem link, sem título, sem findings. Só fan_found (aprovado) divulga.
export function registroPublico(r, env) {
  const evidence = normalizarEvidencia(JSON.parse(r.evidence || "{}"), env);
  if (r.status === "fan_found") return { ...r, evidence };
  return { ...r, fan_link: null, fan_source: null, fan_title: null,
    evidence: { ...evidence, findings: [] } };
}

function normalizarEvidencia(ev, env) {
  const e = ev && typeof ev === "object" ? ev : {};
  e.sources = e.sources || {};
  e.findings = Array.isArray(e.findings) ? e.findings : [];
  // Registro antigo: "checking" eterno vira o motivo de verdade, sem
  // precisar revarrer o banco inteiro pra página parar de dizer
  // "procurando ainda" pra sempre.
  if (e.sources.nexus === "ok" && !e.findings.some((f) => f.source === "nexus")) e.sources.nexus = "sem_confirmacao";
  if (e.sources.nexus === "checking") e.sources.nexus = "sem_confirmacao";
  if (e.sources.workshop === "checking" && !(env && env.STEAM_API_KEY)) e.sources.workshop = "sem_chave";
  if (!e.sources.guides && e.sources.steam) e.sources.guides = "nao_conferido";
  e.resumo = resumoFontes(e.sources);
  return e;
}

// ---------- fila de varredura completa (25/12) ----------
// Causa dos "só 73 jogos": a tabela games só recebia jogo quando alguém
// abria o cartão na página (/status), votava (/vote) ou o Douglas aplicava
// correção. O catálogo de 610 vive em outro lugar (base embutida na página
// + top100_cache/lancamentos_cache/catalogo_ampliado_cache no D1) e NUNCA
// alimentava games. O cron antigo só revarria quem já estava em games.
// Correção: semear uma fila (scan_queue) a partir dos caches do catálogo —
// só ptbr===false já conferido, nome real — e varrer em ritmo educado.
// Não entra: PT-BR oficial, tradução de fã já conhecida/confirmada,
// correção manual do painel e quem já está em games (vencido é revarrido
// pelo caminho de baixo). Achado novo continua "possible" aguardando o
// Douglas aprovar no painel (decideStatus não mudou).
const FA_JA_CONHECIDA = new Set([15190, 322330, 368340, 391540, 1150690,
  1262350, 1569580, 1627840, 1687950, 5246700]); // TRADUCOES_FA da página
async function ensureScanQueue(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS scan_queue (
    appid INTEGER PRIMARY KEY, name TEXT NOT NULL, origem TEXT,
    queued_at TEXT NOT NULL, tentativas INTEGER NOT NULL DEFAULT 0)`).run();
}
export async function semearFilaCatalogo(env) {
  await ensureScanQueue(env);
  const [top, lanc, ampl] = await Promise.all([
    lerTop100Cache(env), lerLancamentosCache(env), lerCatalogoAmpliadoCache(env)]);
  const candidatos = new Map();
  for (const [origem, cache] of [["top100", top], ["lancamentos", lanc], ["ampliado", ampl]]) {
    for (const g of cache?.games || []) {
      const appid = Number(g.appid);
      if (!appid || g.ptbr !== false || FA_JA_CONHECIDA.has(appid)) continue;
      if (!nomeSteamReal(g.nome) || g.nome_pendente) continue;
      if (!candidatos.has(appid)) candidatos.set(appid, { appid, name: g.nome, origem });
    }
  }
  const { results: conhecidos } = await env.DB.prepare(
    "SELECT appid FROM games").all();
  const jaEmGames = new Set(conhecidos.map((r) => Number(r.appid)));
  let semeados = 0;
  const agora = new Date().toISOString();
  for (const c of candidatos.values()) {
    if (jaEmGames.has(c.appid)) continue;
    const res = await env.DB.prepare(
      "INSERT OR IGNORE INTO scan_queue (appid,name,origem,queued_at) VALUES (?1,?2,?3,?4)")
      .bind(c.appid, c.name, c.origem, agora).run();
    if (res.meta?.changes) semeados++;
  }
  const fila = await env.DB.prepare("SELECT COUNT(*) AS n FROM scan_queue").first();
  return { candidatos: candidatos.size, semeados, fila: fila.n };
}

// Um ciclo do cron: semeia (idempotente — jogo novo do catálogo entra
// sozinho) e varre poucos jogos, um por vez, com pausa entre eles.
// Ritmo: cron de hora em hora x 3 jogos = 72/dia. Cada varredura gasta
// ~8 subrequests (Steam + 2-4 GitHub + guias/Nexus/Central; GameVicio/
// Tribo viraram link manual e Workshop sem chave não gasta) => ~24/ciclo,
// dentro das 50 do
// plano grátis da Cloudflare. GitHub sem chave: 10 buscas/min — 3 jogos
// sequenciais com pausa de 7s ficam abaixo disso. Prioridade: 2 nunca
// varridos + 1 vencido por ciclo até a fila esvaziar; depois só vencidos.
export async function cicloVarredura(env, limite = 3) {
  const semeadura = await semearFilaCatalogo(env);
  const { results: daFila } = await env.DB.prepare(
    "SELECT appid,name FROM scan_queue ORDER BY tentativas ASC, queued_at ASC LIMIT ?1")
    .bind(Math.max(0, limite - 1)).all();
  const { results: todos } = await env.DB.prepare(
    `SELECT appid,name,status,fan_source,checked_at,evidence FROM games
     WHERE COALESCE(fan_source,'') <> 'painel'
       AND status NOT IN ('official','fan_found')
     ORDER BY checked_at ASC LIMIT 500`).all();
  const vencidos = todos.filter(
    (r) => Date.now() - Date.parse(r.checked_at) >= freshMs(r));
  const vagasVencidos = Math.max(0, limite - daFila.length);
  const lote = [
    ...daFila.map((g) => ({ ...g, daFila: true })),
    ...vencidos.slice(0, vagasVencidos).map((g) => ({ ...g, daFila: false })),
  ];
  let feitos = 0;
  for (let i = 0; i < lote.length; i++) {
    const jogo = lote[i];
    try {
      await scanGame(env, jogo.appid, jogo.name, true);
      if (jogo.daFila) {
        await env.DB.prepare("DELETE FROM scan_queue WHERE appid=?1")
          .bind(jogo.appid).run();
      }
      feitos++;
    } catch {
      if (jogo.daFila) {
        await env.DB.prepare(
          "UPDATE scan_queue SET tentativas=tentativas+1 WHERE appid=?1")
          .bind(jogo.appid).run();
      }
    }
    if (i < lote.length - 1) await dormir(7000); // educação com GitHub/sites
  }
  const fila = await env.DB.prepare("SELECT COUNT(*) AS n FROM scan_queue").first();
  return { ...semeadura, fila: fila.n, vencidos: vencidos.length, varridos: feitos };
}

// Compatibilidade: nome antigo continua existindo, agora com a fila junto.
export async function autoRescanStale(env, limite = 3) {
  return cicloVarredura(env, limite);
}

export default {
  async scheduled(event, env, ctx) {
    // Cron Trigger: trocar na Cloudflare de 6h para de hora em hora
    // ("0 * * * *"). Manutenção do catálogo (top100/lançamentos/ampliado)
    // só a cada 6h e com lote de varredura menor, pra soma de subrequests
    // do ciclo ficar abaixo das 50 do plano grátis.
    const horaUtc = new Date(event.scheduledTime || Date.now()).getUTCHours();
    const manutencao = horaUtc % 6 === 0;
    const tarefas = [cicloVarredura(env, manutencao ? 2 : 3)];
    if (manutencao) tarefas.push(getTop100(env), getLancamentos(env), getCatalogoAmpliado(env));
    ctx.waitUntil(Promise.allSettled(tarefas));
  },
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
      // Saúde do pesquisador: monitoramento externo confere aqui. Se o
      // banco responder, está de pé; mostra última varredura e quantos
      // jogos estão vencidos esperando revarredura automática.

      if (url.pathname === "/settings" && request.method === "GET") {
        return json(request, { settings: await getSettings(env) });
      }
      if (url.pathname === "/top100" && request.method === "GET") {
        return json(request, await getTop100(env));
      }
      if (url.pathname === "/admin/top100/refresh" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const b = await request.json().catch(() => ({}));
        return json(request, await getTop100(env, { force: b.force !== false, admin: true }));
      }
      if (url.pathname === "/lancamentos" && request.method === "GET") {
        return json(request, await getLancamentos(env));
      }
      if (url.pathname === "/admin/lancamentos/refresh" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const b = await request.json().catch(() => ({}));
        return json(request, await getLancamentos(env, { force: b.force !== false, admin: true }));
      }
      if (url.pathname === "/catalogo-ampliado" && request.method === "GET") {
        return json(request, await getCatalogoAmpliado(env));
      }
      if (url.pathname === "/admin/catalogo-ampliado/refresh" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const b = await request.json().catch(() => ({}));
        return json(request, await getCatalogoAmpliado(env, { force: b.force !== false, admin: true }));
      }
      if (url.pathname === "/suggest" && request.method === "GET") {
        const q = url.searchParams.get("q") || "";
        if (normalize(q).length < 2) return json(request, { suggestions: [] });
        return json(request, await sugestoesBusca(env, q));
      }
      if (url.pathname === "/admin/settings" && request.method === "GET") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        return json(request, { settings: await getSettings(env) });
      }
      if (url.pathname === "/admin/settings" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const b = await request.json();
        try {
          return json(request, { ok: true, settings: await setSetting(env, String(b.key || ""), Boolean(b.value)) });
        } catch (e) { return json(request, { error: e.message }, 400); }
      }
      if (url.pathname === "/health" && request.method === "GET") {
        const total = await env.DB.prepare("SELECT COUNT(*) AS n, MAX(checked_at) AS ultima FROM games").first();
        const { results: varreduras } = await env.DB.prepare(
          `SELECT status,fan_source,checked_at,evidence FROM games
           WHERE COALESCE(fan_source,'') <> 'painel'
             AND status NOT IN ('official','fan_found')`).all();
        const vencidos = { n: varreduras.filter(
          (r) => Date.now() - Date.parse(r.checked_at) >= freshMs(r)).length };
        await ensureScanQueue(env);
        const fila = await env.DB.prepare("SELECT COUNT(*) AS n FROM scan_queue").first();
        return json(request, { ok: true, service: "tem-pt-br ajudante", versao: "2026-12-25-painel-fila-fontes",
          agora: new Date().toISOString(), jogos: total.n, ultima_varredura: total.ultima,
          vencidos: vencidos.n, fila_varredura: fila.n,
          workshop_com_chave: Boolean(env.STEAM_API_KEY) });
      }

      // Todas as correções guardadas de uma vez (só leitura, não varre
      // nada): a página pública carrega isso na abertura e os contadores
      // nascem iguais aos do painel, sem depender de rolar os cartões.
      if (url.pathname === "/admin/fila/semear" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        return json(request, { ok: true, ...(await semearFilaCatalogo(env)) });
      }
      if (url.pathname === "/statuses" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT appid,name,status,fan_link,fan_source,fan_title,evidence,checked_at
           FROM games ORDER BY appid`
        ).all();
        return json(request, {
          games: results.map((r) => registroPublico(r, env)),
        });
      }

      // Status de um jogo: devolve o guardado se fresco; senão varre e atualiza.
      if (url.pathname === "/status" && request.method === "GET") {
        const appid = Number(url.searchParams.get("appid"));
        const name = url.searchParams.get("name") || "";
        if (!appid || !name) return json(request, { error: "appid e name são obrigatórios" }, 400);
        const row = await env.DB.prepare("SELECT * FROM games WHERE appid=?1").bind(appid).first();
        const fresh = row && Date.now() - Date.parse(row.checked_at) < freshMs(row);
        // Botão "Conferir de novo" (force=1): revarre na hora, mas com
        // trava pra não martelar as fontes — no máximo 1x a cada 6h por
        // jogo (1h se alguma fonte falhou). Correção manual do painel
        // nunca é sobrescrita por clique público.
        const force = url.searchParams.get("force") === "1";
        let reconferirEm = null;
        if (force && fresh && row.fan_source !== "painel") {
          let src = {};
          try { src = JSON.parse(row.evidence || "{}").sources || {}; } catch {}
          const esperaMs = (src.steam === "error" || src.github === "error")
            ? 60 * 60 * 1000 : 6 * 60 * 60 * 1000;
          const idade = Date.now() - Date.parse(row.checked_at);
          if (idade >= esperaMs) {
            const record = await scanGame(env, appid, name);
            return json(request, { ...registroPublico(record, env), cached: false, forcado: true });
          }
          reconferirEm = new Date(Date.parse(row.checked_at) + esperaMs).toISOString();
        }
        const record = fresh ? row : await scanGame(env, appid, name);
        return json(request, { ...registroPublico(record, env), cached: Boolean(fresh),
          ...(reconferirEm ? { reconferir_em: reconferirEm } : {}) });
      }

      // Voto: um por jogo por aparelho (device_id vira hash, nada pessoal guardado).
      if (url.pathname === "/vote" && request.method === "POST") {
        const { appid, name, device_id } = await request.json();
        if (!appid || !name || !device_id) return json(request, { error: "appid, name e device_id são obrigatórios" }, 400);
        if (String(name).length > 120 || String(device_id).length > 128) return json(request, { error: "texto muito longo" }, 400);
        if (!(await rateAllow(env, await rateKey(request, "vote"), 30, 60*60*1000)))
          return json(request, { error: "muitos votos seguidos, espera um pouco e tenta de novo" }, 429);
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
        return new Response(PAINEL_HTML.replace("</main>",PANEL_KARINE_SCRIPT+PANEL_BUTTONS_SCRIPT+PANEL_TEST_SCRIPT+PANEL_USERS_SCRIPT+"</main>"), { headers: htmlHeaders });
      }
      if (url.pathname === "/painel/login" && request.method === "POST") {
        const form = await request.formData().catch(() => null);
        const senha = form ? String(form.get("senha") || "") : "";
        const loginKey = await rateKey(request, "painel-login");
        if (!env.ADMIN_KEY || !timingSafeEqual(senha, env.ADMIN_KEY)) {
          // 5 erros seguidos = espera 15 min (so neste IP; usuario comum nao chega nisso)
          await rateAllow(env, loginKey, 4, 15*60*1000); // 5o erro trava
          return new Response(null, { status: 303, headers: { Location: "/painel?erro=1", "Cache-Control": "no-store" } });
        }
        // acertou a senha: se estava travado por erros anteriores, nao entra ate passar o tempo
        await ensureRateTable(env);
        const travado = await env.DB.prepare("SELECT blocked_until FROM rate_limits WHERE k=?1").bind(loginKey).first();
        if (travado && travado.blocked_until > Date.now()) {
          return new Response(null, { status: 303, headers: { Location: "/painel?erro=1", "Cache-Control": "no-store" } });
        }
        await rateClear(env, loginKey);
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


      // Só botões no painel: tirar/atualizar/confirmar tradução sem
      // digitar nome, appid nem link — usa o registro guardado e
      // sincroniza na ferramenta pública na hora (mesmo banco).
      if (url.pathname === "/admin/translation-action" && request.method === "POST") {
        if (!(await isAdmin(request, env))) return json(request, { error: "senha inválida" }, 401);
        const body = await request.json();
        if (!body.confirm || !body.appid) return json(request, { error: "confirmação e appid são obrigatórios" }, 400);
        const appid = Number(body.appid);
        const row = await env.DB.prepare("SELECT * FROM games WHERE appid=?1").bind(appid).first();
        const name = (row && row.name) || body.name || "";
        if (!name) return json(request, { error: "jogo ainda não conhecido pelo ajudante" }, 404);
        if (body.action === "update") { // atualizar = revarrer e publicar
          const record = await scanGame(env, appid, name, true);
          return json(request, { ok: true, action: "update", ...record,
            evidence: JSON.parse(record.evidence || "{}"), published: true });
        }
        const mapa = { remove: "not_found_in_scan", confirm: "fan_found",
          possible: "possible", official: "official" };
        const status = mapa[body.action];
        if (!status) return json(request, { error: "ação inválida" }, 400);
        const fanLink = body.action === "remove" || body.action === "official"
          ? null : ((row && row.fan_link) || body.fan_link || null);
        if (status === "fan_found" && !fanLink) {
          return json(request, { error: "sem link guardado pra confirmar — usa Atualizar primeiro" }, 409);
        }
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO games (appid,name,status,fan_link,fan_source,fan_title,evidence,checked_at)
           VALUES (?1,?2,?3,?4,?7,?5,?8,?6)
           ON CONFLICT(appid) DO UPDATE SET name=?2,status=?3,fan_link=?4,fan_source=?7,fan_title=?5,evidence=?8,checked_at=?6`
        ).bind(appid, name, status, fanLink, (row && row.fan_title) || name, now,
          // confirmar preserva o crédito da fonte (Central/GameVicio/Tribo/etc.);
          // tirar/oficial volta a ser correção manual do painel.
          (body.action === "confirm" && row && row.fan_source) || "painel",
          (body.action === "confirm" && row && row.evidence) || '{"manual":true,"botoes":true}').run();
        return json(request, { ok: true, action: body.action, appid, name, status, fan_link: fanLink, published: true });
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


      await ensureUserTables(env);
      if (url.pathname === "/stats" && request.method === "GET") {
        const u=await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
        const v=await env.DB.prepare("SELECT COUNT(*) AS n FROM votes").first();
        return json(request,{users:u.n,total_votes:v.n});
      }
      if ((url.pathname==="/auth/register"||url.pathname==="/auth/login")&&request.method==="POST"){
        const b=await request.json();const username=String(b.username||"").trim().slice(0,40);const password=String(b.password||"");
        if(!/^[A-Za-z0-9_.-]{3,40}$/.test(username)||password.length<4)return json(request,{error:"nome só com letras, números, _ . - (3+) e senha com 4+ caracteres"},400);
        if(url.pathname.endsWith("register")){
          const salt=[...crypto.getRandomValues(new Uint8Array(8))].map(x=>x.toString(16).padStart(2,"0")).join("");
          try{await env.DB.prepare("INSERT INTO users(username,pass_hash,salt,emoji,photo,created_at,last_seen) VALUES(?1,?2,?3,?4,?5,?6,?6)").bind(username,await passHash(password,salt),salt,String(b.emoji||"🎮").replace(/[<>&"']/g,"").slice(0,8),(/^https:\/\//.test(String(b.photo||""))?String(b.photo).slice(0,500):""),new Date().toISOString()).run()}catch(e){return json(request,{error:"esse nome já existe, tenta entrar"},409)}
        }
        const u=await env.DB.prepare("SELECT * FROM users WHERE username=?1").bind(username).first();
        if(!u||!timingSafeEqual(u.pass_hash,await passHash(password,u.salt)))return json(request,{error:"nome ou senha não conferem"},401);
        await env.DB.prepare("UPDATE users SET last_seen=?1 WHERE id=?2").bind(new Date().toISOString(),u.id).run();
        return json(request,{ok:true,token:await userToken(env,u.id),user:await userPayload(env,u)});
      }
      if(url.pathname==="/auth/me"&&request.method==="GET"){const u=await authUser(request,env);if(!u)return json(request,{error:"não logado"},401);return json(request,{user:await userPayload(env,u)})}
      if(url.pathname==="/auth/profile"&&request.method==="POST"){const u=await authUser(request,env);if(!u)return json(request,{error:"não logado"},401);const b=await request.json();await env.DB.prepare("UPDATE users SET emoji=?1,photo=?2 WHERE id=?3").bind(String(b.emoji||u.emoji).replace(/[<>&"']/g,"").slice(0,8),(/^https:\/\//.test(String(b.photo??u.photo))?String(b.photo??u.photo).slice(0,500):""),u.id).run();const nu=await env.DB.prepare("SELECT * FROM users WHERE id=?1").bind(u.id).first();return json(request,{ok:true,user:await userPayload(env,nu)})}
      if(url.pathname==="/auth/sync"&&request.method==="POST"){const u=await authUser(request,env);if(!u)return json(request,{error:"não logado"},401);const b=await request.json();await env.DB.prepare("DELETE FROM user_items WHERE user_id=?1").bind(u.id).run();for(const [kind,list] of [["favorite",b.favorites||[]],["vote",b.votes||[]]])for(const it of list.slice(0,500))await env.DB.prepare("INSERT OR IGNORE INTO user_items(user_id,kind,appid,name) VALUES(?1,?2,?3,?4)").bind(u.id,kind,Number(it.appid||it),String(it.name||it.appid||it).slice(0,120)).run();return json(request,{ok:true,user:await userPayload(env,u)})}
      if(url.pathname==="/suggestions"&&request.method==="POST"){const b=await request.json();if(String(b.text||"").length>1000)return json(request,{error:"sugestão muito longa (máx. 1000 letras)"},400);const text=String(b.text||"").trim();if(text.length<3)return json(request,{error:"escreve a sugestão"},400);if(!(await rateAllow(env,await rateKey(request,"sugestao"),5,60*60*1000)))return json(request,{error:"muitas sugestões seguidas, espera um pouco"},429);const u=await authUser(request,env);await env.DB.prepare("INSERT INTO suggestions(user_id,username,text,created_at) VALUES(?1,?2,?3,?4)").bind(u?u.id:null,u?u.username:"convidado",text,new Date().toISOString()).run();return json(request,{ok:true})}
      if(url.pathname==="/admin/users"&&request.method==="GET"){if(!(await isAdmin(request,env)))return json(request,{error:"senha inválida"},401);const {results}=await env.DB.prepare("SELECT u.id,u.username,u.emoji,u.photo,u.created_at,u.last_seen,SUM(CASE WHEN i.kind='favorite' THEN 1 ELSE 0 END) favorites,SUM(CASE WHEN i.kind='vote' THEN 1 ELSE 0 END) votes FROM users u LEFT JOIN user_items i ON i.user_id=u.id GROUP BY u.id ORDER BY u.id DESC").all();return json(request,{total:results.length,users:results})}
      if(url.pathname==="/admin/suggestions"&&request.method==="GET"){if(!(await isAdmin(request,env)))return json(request,{error:"senha inválida"},401);const {results}=await env.DB.prepare("SELECT * FROM suggestions ORDER BY id DESC LIMIT 100").all();return json(request,{suggestions:results})}
      if(url.pathname==="/admin/user-update"&&request.method==="POST"){if(!(await isAdmin(request,env)))return json(request,{error:"senha inválida"},401);const b=await request.json();await env.DB.prepare("UPDATE users SET username=?1,emoji=?2 WHERE id=?3").bind(String(b.username).slice(0,40),String(b.emoji||"🎮").slice(0,8),Number(b.id)).run();return json(request,{ok:true})}
      if(url.pathname==="/admin/user-delete"&&request.method==="POST"){if(!(await isAdmin(request,env)))return json(request,{error:"senha inválida"},401);const b=await request.json();if(!b.confirm)return json(request,{error:"confirmação obrigatória"},400);await env.DB.prepare("DELETE FROM user_items WHERE user_id=?1").bind(Number(b.id)).run();await env.DB.prepare("DELETE FROM users WHERE id=?1").bind(Number(b.id)).run();return json(request,{ok:true})}
      if (url.pathname.startsWith("/admin/"))
        return json(request, { error: "rota não encontrada: " + request.method + " " + url.pathname }, 404);
      return json(request, { ok: true, service: "tem-pt-br ajudante" });
    } catch (err) {
      return json(request, { error: "falha interna", detail: String(err?.message || err) }, 500);
    }
  },
};
