# Comprovante de Entrega — Veranum Indústria (produção)

Site para fotografar o canhoto assinado pelo cliente no recebimento dos
produtos e guardar como comprovante de entrega. Versão de produção
(Railway + GitHub), publicada em **entregas.veranumsorvetes.com.br**.
O site já existia como artefato da Muse (desenvolvimento/teste); este
repositório é a versão de produção, com o mesmo fluxo e visual.

## Fluxo

1. **PIN** (4–6 dígitos, numérico, discreto). O David cria o PIN na
   primeira abertura; a Muse nunca vê o PIN. Guardado só como hash
   PBKDF2-SHA256 (100 mil iterações), mesmo padrão do PDV. O navegador
   fica com um token de 30 dias.
2. A pessoa digita o **número da venda** e fotografa o canhoto — a
   câmera do celular abre direto, sem salvar no celular. Até **4 fotos**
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

### Conta de serviço (produção)

Na Railway não existe o conector google_drive da Muse. O backend usa
a API do Drive com uma **conta de serviço**:

1. No Google Cloud Console, crie uma conta de serviço no projeto da
   Veranum e baixe a chave JSON.
2. No Drive do David, compartilhe a pasta **"Comprovantes de Entrega"**
   com o e-mail da conta de serviço, com acesso de **editor**.
3. Na Railway, configure as variáveis de ambiente:
   - `GOOGLE_SERVICE_ACCOUNT_JSON` — o conteúdo inteiro da chave JSON.
   - `DRIVE_ROOT_FOLDER_ID` — (opcional, recomendado) o id da pasta
     "Comprovantes de Entrega". Sem ele, o backend procura a pasta
     pelo nome entre as compartilhadas com a conta de serviço.

Sem a chave configurada, o site funciona, mas o upload fica com erro
**"Drive não configurado"** (o servidor nunca quebra por falta de
credencial). **Nunca coloque a chave em código, arquivo ou GitHub.**

## Variáveis de ambiente

| Variável | Obrigatória | Padrão | Descrição |
| --- | --- | --- | --- |
| `PORT` | não | 3000 | Porta do servidor (a Railway injeta a dela) |
| `DATA_DIR` | não | raiz do projeto | Onde vivem `app.db` e as fotos aguardando upload — na Railway, aponte para o volume `/data` |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | sim (p/ upload) | — | Chave JSON da conta de serviço do Drive |
| `DRIVE_ROOT_FOLDER_ID` | não | — | Id da pasta "Comprovantes de Entrega" |
| `RETENTION_DAYS` | não | 180 | Dias de guarda das fotos no Drive |

## Desenvolvimento local

```sh
npm install
npm test        # testes automatizados (node:test)
node server/src/server.js   # http://localhost:3000
```

Os testes usam um Drive falso (mock) — **não tocam no Drive real do
David**. O upload real só acontece com a chave da conta de serviço
configurada.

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
