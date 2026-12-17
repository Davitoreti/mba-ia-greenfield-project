# Follow-up: diagnosticar publicação da outbox de desenvolvimento

Aviso preexistente, novamente observado em 2026-12-16 após a correção da chave
do original e o ensaio SI-03.8:

`Outbox publication deferred; pending intent retained`

A API responde HTTP 200, PostgreSQL/Redis/MinIO/worker estão prontos, mas
esses sinais não comprovam a publicação das intenções históricas do banco
de desenvolvimento. O ensaio isolado de 10 GB passou pelo relay real,
publicou uma intenção e completou exatamente um job com o código atual.

Diagnosticar em tarefa própria as intenções e a configuração desse banco/fila,
preservando dados e sem reset/migration destrutiva. A causa ainda não foi
determinada. Não inferir que todos os uploads históricos se recuperaram
somente pela correção da chave ou pelo sucesso do ambiente isolado.
