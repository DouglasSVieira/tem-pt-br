# Painel privado do Douglas — Tem PT-BR?

## Endereço do painel (só o Douglas)
https://tem-pt-br-ajudante.cavalhero608.workers.dev/painel

Abre esse endereço e entra com a tua senha. Sem a senha, a pessoa só vê a tela de entrar — não vê lista completa, votos nem funções do painel.

> Aviso sincero: este repositório é público, então quem fuçar o código consegue ver este endereço. Ele não fica no README principal nem no site público, mas o endereço sozinho não abre nada: a proteção de verdade é a senha, que não está escrita aqui nem no código.

## Como funciona (e por que não fica no GitHub Pages)
O site público roda no GitHub Pages, que é público: qualquer arquivo
colocado lá pode ser aberto por qualquer pessoa. Senha só no navegador
não esconde nada de verdade.

Por isso o painel **não** é uma página do Pages. Ele é servido pelo
Worker da Cloudflare (`tem-pt-br-ajudante`), na rota `/painel`, e o
código dele fica versionado aqui no repositório, **sem nenhum segredo**
(a senha `ADMIN_KEY` vive só nas configurações do Worker).

## O que cada um vê
- **Visitante sem senha:** só a tela de entrar (campo de senha).
  Não recebe o HTML do painel, nem lista completa, nem funções.
- **Douglas com a senha:** painel completo por 12 horas neste aparelho
  (sessão em cookie HttpOnly/Secure/SameSite=Strict, assinada no servidor).
- **Público na ferramenta:** catálogo e top 10, como sempre. O site
  público não muda por causa do painel.

## Publicar uma versão nova do painel/ajudante (só o Douglas)
1. Abre a Cloudflare e entra no Worker `tem-pt-br-ajudante`.
2. Edita o código, apaga tudo e cola o conteúdo de `ajudante/worker.js`.
3. Clica em Deploy. Não mexe na `ADMIN_KEY` nem no banco D1.
4. Abre https://tem-pt-br-ajudante.cavalhero608.workers.dev/painel
   e entra com a tua senha.
5. Se algo der errado, cola a versão anterior de volta e Deploy de novo.
   O site público continua no ar durante tudo isso.

## Segurança
- Senha comparada no servidor, nunca escrita no código nem no repositório.
- Rotas `/admin/*` respondem 401 sem senha/sessão válida.
- Testar jogo e simular voto não publicam nada; aplicar correção e
  apagar voto de teste pedem confirmação explícita.
## Fila de possíveis e revarredura (21/12/2026)
- Botão **“⚠ Possíveis pra conferir”** no painel: lista achado que a
  varredura não confirmou sozinha (outra edição/continuação) e correção
  manual tua. Abre o achado, confere se é **deste jogo mesmo** e só então
  confirma em “Aplicar correção”.
- **“↻ Revarrer agora e publicar”**: roda a varredura nova na hora,
  ignora o cache e publica o resultado — substitui até correção manual.
  É o caminho pra desfazer registro errado.
- Cache: “não encontrada”/“possível” revarre sozinho em **2 dias**;
  achado forte/oficial vale 7 dias; correção manual do painel nunca é
  sobrescrita sozinha.
- Fontes da varredura: Steam oficial, GitHub (consultas separadas, 30
  resultados cada), **guias da Steam** (só como “possível”), Workshop e
  Nexus. Nexus respondendo vazio fica “conferindo”, nunca “conferido”.

## Consertar o Fear & Hunger (registro de 21/12/2026)
O registro manual colocou a tradução do **Fear & Hunger 2: Termina**
(appid **2171440**) como se fosse do Fear & Hunger 1 (appid 1002300).
Depois do Deploy do worker novo, no painel:
1. Entra e clica em **“⚠ Possíveis pra conferir”**.
2. No Fear & Hunger, clica em **“↻ Revarrer agora e publicar”** e confirma.
   Ele volta pra **“Possível — conferir”** com o link do Termina rotulado
   como achado de outro jogo — a ferramenta para de prometer o que não tem.
3. Se quiser registrar a tradução no jogo certo: em “Aplicar correção”,
   nome **Fear & Hunger 2: Termina**, appid **2171440**, status
   **“Possível tradução (conferir)”** (está em andamento), link do
   repositório, marca a confirmação e aplica.

## Destravar o Steam Workshop (opcional, só o Douglas)
Sem a chave, o Workshop fica “conferindo” com link de busca. Pra varrer
de verdade: gera a chave gratuita em steamcommunity.com/dev/apikey e
cola **só no painel da Cloudflare**, no Worker `tem-pt-br-ajudante`,
como segredo/variável chamada `STEAM_API_KEY` (Settings → Variables and
Secrets). Nunca manda a chave no chat nem coloca no código. Depois faz
Deploy de novo.
