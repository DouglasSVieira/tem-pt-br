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
