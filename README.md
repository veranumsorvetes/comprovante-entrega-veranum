# Comprovante de Entrega — Veranum Indústria (produção)

Site para fotografar o canhoto assinado pelo cliente no recebimento dos
produtos e guardar como comprovante de entrega. Versão de produção
(Railway + GitHub), publicada em **entregas.veranumsorvetes.com.br**.
O site já existia como artefato da Muse (desenvolvimento/teste); este
repositório é a versão de produção, com o mesmo fluxo e visual.

## Fluxo

1. **PIN** (4–6 dígitos, numérico, discreto), pedido a cada abertura.
   O David cria o PIN na primeira abertura; a Muse nunca vê o PIN.
   Guardado só como hash PBKDF2-SHA256 (100 mil iterações), mesmo
   padrão do PDV. O token de sessão (30 dias) fica no aparelho só
   criptografado com o PIN (ver "Modo offline").
2. A pessoa digita o **número da venda** e fotografa o canhoto — a
   câmera do celular abre direto, sem passar pela galeria. Até **4 fotos**
   por pedido (Foto A, B, C, D).
3. Depois de fotografar, a foto abre em tamanho grande para confirmar
   a legibilidade, com **zoom** (pinça de dois dedos, toque duplo,
   arrastar, botões +/− até 5x) e opção de tirar novamente. Aviso
   automático quando a foto parece tremida/embaçada (o aviso nunca
   bloqueia o envio — quem decide é a pessoa na entrega).
4. Botão **"Enviar comprovante" verde** (cor de finalizar). Botão de
   fotografar **azul oficial Veranum #3FC2F0**. Não há seção de
   Ajustes em lugar nenhum. Só o "CREATED BY MUSE" embaixo.
5. Ao concluir, o site volta sozinho para a tela de novo lançamento.
   O upload ao Drive roda em segundo plano; o status aparece em
   "Últimos comprovantes" (só o número de cada venda).

## Modo offline (celular do caminhão)

O site é um **PWA instalável** e funciona sem internet depois da
primeira abertura online — pensado para o celular exclusivo que sai
com o caminhão, recolhe os comprovantes durante o dia e sincroniza
ao chegar na empresa (decisão do David, 11/12/2026).

- **Instalação:** abrir `entregas.veranumsorvetes.com.br` com internet
  no celular, tocar em "Instalar no celular" (ou "Adicionar à tela
  inicial" no menu do navegador) e digitar o PIN uma vez online.
- **PIN a cada abertura:** online ele é conferido no servidor;
  offline, o PIN certo abre o cofre onde o token de sessão fica
  criptografado no aparelho (PBKDF2 + AES-GCM, WebCrypto). O token em
  texto puro nunca é gravado. Bloquear volta à tela de PIN sem apagar
  fila nem cofre.
- **Fila no aparelho:** ao tocar "Enviar comprovante", o registro
  entra primeiro numa fila local (IndexedDB — nunca na galeria) e
  sincroniza em seguida; sem sinal, fica guardado com aviso visível
  da quantidade pendente e sobe sozinho quando a internet voltar
  (evento online, abertura/desbloqueio, volta à aba e a cada 30s).
  Após o servidor confirmar, a cópia do aparelho é apagada.
- **Idempotência:** cada comprovante leva um `clientReceiptId` gerado
  no aparelho (índice único no banco) — sincronização repetida não
  duplica foto nem upload. O `capturedAt` do aparelho vira o
  `created_at`, então a foto cai na pasta do mês da entrega mesmo
  sincronizando dias depois.
- **Service worker** (`client/sw.js`): casca do app em cache
  versionado, navegação rede-primeiro com reserva em cache;
  `/api/*` e `/oauth/*` nunca são cacheados. Atualizar o service
  worker não toca na fila (IndexedDB).
- **Limites honestos:** a primeira abertura num aparelho novo exige
  internet; limpar os dados do navegador/desinstalar apaga a fila
  pendente; a sincronização acontece com o site aberto/desbloqueado
  quando o sinal volta; o token de sessão vale 30 dias — se vencer,
  o site pede o PIN de novo (online) e a fila espera.

## Google Drive

As fotos vão para o Drive do David (`davidapsiilva@gmail.com`), na
pasta **"Comprovantes de Entrega"**, organizadas por ano e mês:

```
Comprovantes de Entrega / 2026 / 12 - dezembro / 12345 - foto A.jpg
```

As fotos vão **direto dentro da pasta do mês, sem pasta por venda**.
O nome começa com o número da venda (crescente), então dentro do mês
elas ficam em ordem e fáceis de localizar.

**Retenção: 180 dias.** A limpeza roda todo dia e move os arquivos de
foto para a lixeira, um por um — **nunca a pasta do mês** (que é
compartilhada com outros comprovantes).

### Drive via OAuth do David (produção)

Conta de serviço **não** serve para upload em Drive pessoal: o Google
recusa criar arquivo sem cota ("Service Accounts do not have storage
quota") — verificado no primeiro envio real, 11/12/2026. O upload é
como o próprio David, via OAuth:

1. No Google Cloud Console (projeto "Veranum Comprovante Entrega"),
   tela de consentimento OAuth externa, publicada; cliente OAuth
   "Web application" com a redirect URI
   `<PUBLIC_BASE_URL>/oauth/callback`.
2. Na Railway: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`
   e `PUBLIC_BASE_URL` (URL pública do site). Opcional:
   `DRIVE_ROOT_FOLDER_ID` (id da pasta "Comprovantes de Entrega").
3. O David abre `/oauth/start`, digita o PIN do site e confirma na
   tela do Google. O refresh token fica só no banco do volume
   (`settings.google_refresh_token`) — nunca em variável, log ou
   GitHub. Ao conectar, comprovantes com erro são reenviados.

Sem a autorização, o site funciona, mas o upload fica com erro
**"Drive não conectado"**.

## Variáveis de ambiente

| Variável | Obrigatória | Padrão | Descrição |
| --- | --- | --- | --- |
| `PORT` | não | 3000 | Porta do servidor (a Railway injeta a dela) |
| `DATA_DIR` | sim (Railway) | `/data` se existir | Onde vivem `app.db` e as fotos aguardando upload — na Railway, o volume `/data` |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` | sim (p/ upload) | — | Cliente OAuth web do Google |
| `PUBLIC_BASE_URL` | sim (p/ OAuth) | — | URL pública do site (monta a redirect URI) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | não | — | Reserva; não serve para upload em Drive pessoal |
| `DRIVE_ROOT_FOLDER_ID` | não | — | Id da pasta "Comprovantes de Entrega" |
| `RETENTION_DAYS` | não | 180 | Dias de guarda das fotos no Drive |

## Desenvolvimento local

```sh
npm install
npm test        # testes automatizados (node:test)
node server/src/server.js   # http://localhost:3000
```

Os testes usam um Drive falso (mock) — **não tocam no Drive real do
David**. O upload real só acontece depois da autorização OAuth do David
(`/oauth/start`).

## PIN esquecido

Não existe troca de PIN na tela (decisão do David). Para resetar:

```sh
DATA_DIR=/data node scripts/reset-pin.js
```

O David cria um PIN novo na primeira abertura depois do reset.

## Deploy (Railway)

- Repositório: `veranumsorvetes/comprovante-entrega-veranum`
- Deploy automático via GitHub → Railway (Dockerfile).
- Volume `/data` montado em `DATA_DIR`.
- Domínio personalizado: `entregas.veranumsorvetes.com.br`
  (CNAME no Registro.br apontando para o domínio da Railway).
- Healthcheck: `GET /healthz` → `{"ok":true}`.

Dados de produção ficam SÓ na Railway (volume `/data`); a cópia local
usa só dados de teste.
