# Phase 03 — Verificação de recursos e fluxo de 10 GB

## Critérios registrados antes do ensaio (2026-12-16)

Os critérios abaixo foram fixados antes da execução; os resultados medidos
estão na seção de resultados, sem ajuste posterior dos limites.
Medir baseline com os serviços de ensaio ociosos e comparar com geração,
upload, processamento e download. Não modificar limites após conhecer resultados.

| Medida | Critério |
| --- | --- |
| Original aceito | Exatamente 10.000.000.000 bytes; SHA256 completo igual após download |
| Mídia | MOV decodificável, 2.400 frames rawvideo uyvy422 1920×1080 a 24 fps; completar tamanho com átomo `free` válido |
| Retomada | Consultar partes persistidas após interrupção e renovar autorização; não retransmitir partes já aceitas |
| Processamento | Relay e consumidor reais, metadados/thumbnail/MP4 privados, identidade pública estável, status ready |
| Range | Storage retorna 206 e exatamente os bytes solicitados do derivado |
| Excedente | Declaração e objeto real de 10.000.000.001 bytes rejeitados com 413; sem nova intenção/job de processamento |
| API: memória anônima cgroup | Pico sob carga menos baseline ≤256 MiB; arquivo nunca enviado à API |
| API: rede | RX+TX acumulados durante ensaio <128 MiB, incluindo controle e sondas HTTP |
| API: HTTP | Zero falhas nas sondas GET /; p95 sob carga ≤max(1.000 ms, 3×p95 baseline); pelo menos 20 amostras baseline |
| Worker: limites | 2 CPUs, 2 GiB, concorrência 1, duas threads FFmpeg; zero OOM |
| Worker: CPU | CPU acumulada / tempo decorrido ≤2,10 CPUs, incluindo sondas de observação |
| Worker: disco | Pico observado de temporários ≤25.769.803.776 bytes (24 GiB); informar frequência de amostragem |
| Worker: tempo | ready em até 3.600 s após conclusão do upload |
| Isolamento | API e worker de ensaio em containers separados; banco migrado, bucket, fila e volume temporário exclusivos |

## Ambiente e reprodução

Infraestrutura inicial verificada: PostgreSQL aceita conexões; Redis PONG;
MinIO, Mailpit e worker saudáveis. API de desenvolvimento responde HTTP 200.
O volume Docker tinha 945 GiB livres antes do ensaio. Não usar o banco de
desenvolvimento nem remover volumes da stack para executar esta verificação.

A fixture tem 9.953.280.000 bytes de frames reais (99,53% do arquivo), sem
carregar o arquivo inteiro na memória. A imagem sintética tem baixa complexidade;
o resultado valida este perfil e não representa todo vídeo de 10 GB ou codec.
Um átomo `free` cobre somente a diferença entre mídia/índice e o teto decimal.

Executar no PowerShell 7, a partir de `nestjs-project/`, com a infraestrutura
já pronta e as imagens locais `nestjs-project-nestjs-api` e
`nestjs-project-video-worker` disponíveis:

```powershell
docker compose exec nestjs-api npm run build
docker compose build video-worker
./scripts/verify-large-upload.ps1
```

O script executa exclusivamente no container o teste opt-in
`src/videos/video-large-upload.integration-spec.ts`, com
`RUN_VIDEO_LARGE_UPLOAD=1` e ambos os bancos inicialmente fixados em
`streamtube_test`. O teste cria um banco migrado aleatório; somente os dois
containers temporários recebem seu nome. Eles não publicam portas no host.
O runner cliente usa o DNS do serviço `large-upload-api`; os PUTs, Range e
download usam diretamente as URLs assinadas do serviço `minio`.

As evidências brutas ficam em `nestjs-project/.tmp/large-upload/` (ignorado
pelo Git). `result.json` contém os resultados agregados; `metrics.json`
contém snapshots cgroup/rede/disco aproximadamente a cada 2 s mais o tempo
dos comandos Docker. Logs não devem registrar JWTs ou URLs assinadas.
Depois de preservar uma execução, mover essa pasta antes de repetir; o script
recusa sobrescrever evidências anteriores. A limpeza para API/worker antes
de excluir exclusivamente banco, bucket, prefixo Redis e volume de ensaio.
Interrupção abrupta do próprio orquestrador pode exigir limpeza manual dos
recursos nomeados `st-large-*`; não executar `down -v` na stack.

Os snapshots incluem memória cgroup corrente (com cache) e memória anônima;
o critério da API usa memória anônima para distinguir processo de page cache.
O contador OOM coletado é `memory.events/oom_kill` (mortes por OOM).
CPU é o consumo acumulado do cgroup do worker dividido pelo tempo observado;
disco é pico amostrado de `du -sb`, não uma quota física nem máximo contínuo.
O pico real pode ocorrer entre amostras; o pipeline também monitora seu
orçamento de disco a cada 100 ms. O baseline e as sondas usam GET /,
que possui `SkipThrottle`; operações protegidas mantêm o limite real de
10/minuto e o cliente respeita 429/Retry-After.

Context7 retornou documentação atual para NestJS e FFmpeg porque 11 e
5.1.9 não estavam indexados, e Compose 2.32.4 como versão próxima de
2.31.0-desktop.2 instalada. Tipos locais, amostra FFmpeg/ffprobe e
`docker compose ... config --quiet` foram usados para conferir compatibilidade.

## Resultados do ensaio real — 2026-12-16

**PASS:** runner opt-in 1/1 teste, Jest e orquestrador com exit 0 natural.
O teste levou 177,735 s; a execução Jest, incluindo bootstrap, levou 206,16 s.
Foram coletados 77 snapshots com intervalo médio de 2,241 s e máximo de 3,725 s.

| Evidência | Resultado |
| --- | --- |
| Fixture | 10.000.000.000 bytes; 9.953.299.978 bytes antes do átomo final, incluindo índice e mídia |
| Perfil | MOV rawvideo uyvy422, 1920×1080, 2.400 frames, 100 s, sem áudio |
| Geração | 25,015 s, escrita em disco por FFmpeg; hashing e transferências por streams de 1 MiB |
| Multipart | 150 partes de até 64 MiB, 24,008 s; duas partes confirmadas pela consulta de retomada e preservadas |
| Processamento | 29,625 s da conclusão até consulta ready; relay publicou intenção e fila completou exatamente um job |
| Artefatos | Metadados e thumbnail disponíveis, derivado MP4 privado; vídeo permanece draft |
| Range | HTTP 206, Content-Range bytes 0-1023 e corpo de 1.024 bytes do derivado |
| Download | 10.000.000.000 bytes em 10,764 s; SHA256 idêntico à fixture, attachment e acesso sem assinatura negado |
| Excedente declarado | 10.000.000.001 bytes rejeitados com 413 VIDEO_TOO_LARGE |
| Excedente real | Novo multipart transferiu 10.000.000.001 bytes; conclusão 413, sessão rejected, sem nova outbox/job |
| API: baseline anônimo | 146.305.024 bytes (139,53 MiB) |
| API: crescimento máximo | 8.724.480 bytes (8,32 MiB), abaixo de 256 MiB |
| API: rede acumulada | 869.136 bytes (0,829 MiB), abaixo de 128 MiB; inclui sondas/controle/DB/Redis |
| API: latência p95 | Baseline 3,560 ms; sob carga 4,510 ms; limite 1.000 ms |
| Sondas HTTP | 30 baseline e 129 sob carga; zero falhas |
| Worker: CPU média | 0,301 CPU no intervalo total; 1,431 CPUs entre snapshots da fase processing |
| Worker: memória corrente amostrada | Pico 2.147.409.920 bytes, incluindo page cache, sob limite de 2 GiB |
| Worker: memória anônima amostrada | Pico 363.200.512 bytes (346,38 MiB); OOM zero |
| Worker: disco temporário observado | Pico 10.000.209.037 bytes, abaixo de 24 GiB |
| Limpeza | Containers st-large-* e volume st-large-temp-* removidos; banco de ensaio ausente; bucket e fila limpos pelo teste |

SHA256 do conteúdo (base64):
`W4eOZKrWTuorSK6Cj+JRd0PmI6YY9v7CmqWC6pucn/k=`.

Integridade das evidências locais preservadas (SHA256 hexadecimal):

- `.tmp/large-upload/result.json`: `3C1B8E784446962ED1EAC3DEF06862AC13CA0207C8CC1309D60568B8B4F84018`.
- `.tmp/large-upload/metrics.json`: `664F912DB79EA0B4F57E45FEE8D3ABC73882C135908BFF7357833EDB173BFD0B`.

Ambiente: Docker Desktop/WSL2, kernel
`6.18.58.1-microsoft-standard-WSL2`, 24 CPUs lógicas e 16.677.552.128 bytes
de memória atribuídos à VM. Node 25.6.0, FFmpeg/ffprobe Debian
5.1.9-0+deb12u1. Worker com NanoCpus=2.000.000.000 e memória=2.147.483.648,
imagem `sha256:10ae19b2eadd68a3cb0178b2605a983dd5342bec433874a648779e3fb8f044b5`.
Storage AIStor fixado pelo digest do Compose, Redis 7.4.7-alpine e PostgreSQL 17.

O crescimento anônimo e a contagem de rede do container API ficaram várias
ordens de grandeza abaixo dos 20 GB enviados nos dois multiparts. Junto às
requisições PUT/GET diretas ao MinIO, essas medidas comprovam que neste ensaio
o arquivo não atravessou nem foi bufferizado no processo HTTP. A memória
cgroup do worker quase atingiu 2 GiB devido ao cache de arquivo; a memória
anônima e OOM estão discriminados para não confundir cache com heap/processo.
Os resultados não são um SLA, não comprovam AWS S3 e não substituem ensaios
com outros codecs, áudio, entropia ou concorrência.

No ambiente de desenvolvimento, a API foi confirmada pelo host em
`http://localhost:3000` com HTTP 200 / Hello World, mas permanece o aviso
preexistente `Outbox publication deferred; pending intent retained`.
Isso não ocorreu como bloqueio no ensaio isolado, que publicou e processou
uma intenção real. Diagnóstico dos dados/configuração históricos registrado
em `nestjs-project/docs/tasks/development-outbox-publication-follow-up.md`;
nenhum reset ou migration do banco de desenvolvimento foi executado.

## Contrato e documentação

Exportação compilada com metadados Swagger concluiu com exit 0: 17 paths e
23 schemas. Os sete paths de vídeos (oito operações) e seus schemas coincidem com `nestjs-project/openapi.json`
após desconsiderar ordem de propriedades/parâmetros/required. Não houve mudança
funcional de endpoint nesta correção. Preservado o arquivo versionado para
evitar diferenças de autenticação fora do SI; follow-up em
`nestjs-project/docs/tasks/openapi-export-metadata-follow-up.md`.
AGENTS.md raiz/subprojeto agora descrevem somente o backend de vídeos entregue,
multipart direto, armazenamento privado, fila, worker e ensaio opt-in.

## DoD do SI

Todos os comandos abaixo concluíram com exit 0. Testes executados em série
no container `nestjs-api`, com DB_NAME=streamtube_test e
DB_DATABASE=streamtube_test; os helpers de vídeos criam bancos migrados
descartáveis. A suíte opt-in já aprovada não foi repetida nas suítes comuns.

| Comando/check do SI | Resultado |
| --- | --- |
| `./scripts/verify-large-upload.ps1` | 1 teste opt-in aprovado; recursos isolados removidos |
| `npm test -- --runInBand` | 379 testes/57 suítes aprovados; 1 teste/suíte opt-in desativado |
| `npm run test:integration` | 170 testes/30 suítes aprovados; 1 teste/suíte opt-in desativado |
| `npm run test:e2e -- --runInBand --testTimeout=30000` | 98 testes/11 suítes aprovados |
| `npx tsc --noEmit` | Sem erros |
| `npm run lint` | Aprovado |
| `npm run build` | Aprovado |
| `docker compose build video-worker` | Imagem corrigida aprovada e utilizada no ensaio |
| Compose config, parser PowerShell e git diff --check | Aprovados |
| API/infraestrutura após build/limpeza | HTTP 200 no host, PostgreSQL pronto, Redis PONG, MinIO/Mailpit/worker saudáveis |

O teste opt-in passou na primeira execução real, sem alterar os critérios
registrados antes do ensaio. Logs de regressão contêm avisos preexistentes
pg/localstorage e a falha controlada esperada no E2E de conclusão, sem testes
falhando. Não houve commit, push ou alterações no frontend.

SI-03.8 e verificação final da fase concluídos após confirmação do usuário.
Os resultados completos recém-obtidos foram reutilizados sem repetição, pois
não houve mudança de código; prontidão, hashes das evidências, limpeza e
ancestralidade de dev foram conferidos novamente. progress.md está completed
com 16/16 SIs; o fechamento e as observações originais estão em completion-report.md.
