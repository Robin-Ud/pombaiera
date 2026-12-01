-- Ranking e Chefão do Jogo do Pombo.
-- Cole este arquivo inteiro no SQL Editor do Supabase e clique em "Run". Pode rodar de novo sem perder dados.
--
-- O que isto cria:
--   public.jogadores           → o cadastro (nome + senha) de quem quer aparecer no ranking
--   public.chefoes_derrotados  → o mural de quem derrubou o Gavião (folclore da turma)
--   public.jogo_contador       → uma única linha com os contadores do sorteio do chefão
--   public.limite              → freio de mão por IP (anti-robô), guardando só o resumo do IP
--
-- A PROMESSA DO PROJETO CONTINUA DE PÉ: ninguém lê o banco de fora.
-- A chave publishable que está no `web/metrics.js` é pública (qualquer um lê o arquivo).
-- Por isso o papel `anon` NUNCA recebe privilégio em tabela nenhuma: ele só tem permissão de
-- EXECUTAR algumas funções, e essas funções rodam como o dono do banco (`security definer`).
-- Resultado: o hash da senha e o token nunca saem numa consulta, e a tabela `public.events`
-- (as métricas do trabalho) segue intocada, exatamente como o `schema.sql` deixou.

-- =====================================================================
-- ||                    PROIBIÇÃO PERMANENTE                         ||
-- ||                                                                 ||
-- || `public.jogadores` NÃO PODE ter nenhuma coluna que também       ||
-- || exista em `public.events` — em especial `player_id` (e também   ||
-- || `session_id` e `uid`).                                          ||
-- ||                                                                 ||
-- || É exatamente essa falta de coluna em comum que impede que       ||
-- || alguém com a chave secreta ligue um NOME a um evento anônimo    ||
-- || de métrica. O ranking é identificado; a métrica é anônima; e os ||
-- || dois não se cruzam por construção, não por boa vontade.         ||
-- ||                                                                 ||
-- || Ninguém pode "facilitar" isso depois: um join entre as duas     ||
-- || tabelas tem que continuar impossível.                           ||
-- =====================================================================

-- ---------------- pgcrypto (o hash da senha) ----------------
-- No Supabase o pgcrypto mora no schema `extensions`, NÃO em `public`.
-- Como todas as funções abaixo fixam o `search_path` (senão um atacante poderia plantar uma
-- função `crypt` falsa num schema que viesse antes), as chamadas têm que ser sempre
-- qualificadas: `extensions.crypt(...)` e `extensions.gen_salt(...)`.
create extension if not exists pgcrypto with schema extensions;

-- Atenção: o `if not exists` acima IGNORA o `with schema` se a extensão já estiver instalada
-- em outro lugar (em `public`, por exemplo). Então conferimos e falhamos alto, em vez de
-- descobrir isso só quando alguém tentar entrar no ranking.
do $$ begin
  if to_regprocedure('extensions.gen_salt(text,integer)') is null then
    raise exception 'pgcrypto não está no schema extensions — ajuste as chamadas de crypt/gen_salt neste arquivo';
  end if;
end $$;

-- ---------------- limpeza (idempotência) ----------------
-- `create or replace function` FALHA se o tipo de retorno mudar, e trocar o tipo de um
-- argumento não substitui nada: cria uma SOBRECARGA nova, e a versão velha continua lá
-- carregando o grant velho junto (ou seja, continua chamável por quem não deveria).
-- Por isso cada função é derrubada aqui com a assinatura exata antes de ser recriada.
drop function if exists public.normaliza_nome(text);
drop function if exists public.nome_bloqueado(text);
drop function if exists public.checa_limite(text, int, interval);
drop function if exists public.entrar(text, text);
drop function if exists public.iniciar_partida(uuid);
drop function if exists public.salvar_partida(uuid, int, text, boolean, boolean);
drop function if exists public.ranking(int);
drop function if exists public.ranking_chefoes();
drop function if exists public.chefao_lenda();
drop function if exists public.limpar_inativos();
drop function if exists public.moderar(text, boolean);

-- =====================================================================
-- TABELAS
-- =====================================================================
-- Em todas: revoke de public/anon/authenticated (ninguém de fora toca na tabela),
-- RLS ligada SEM nenhuma política (o dono roda o `security definer` e ignora RLS;
-- o `anon` não tem privilégio nenhum, então nem chega a esbarrar na RLS — ligar a RLS
-- de todo jeito também cala o alerta do linter do Supabase), e `select` pro
-- `service_role`, que é a chave secreta que fica só no computador do dono.

create table if not exists public.jogadores (
  id                uuid primary key default gen_random_uuid(),
  nome              text not null check (char_length(nome) between 2 and 16),
  nome_norm         text not null,          -- nome achatado (ver public.normaliza_nome)
  senha_hash        text not null,          -- bcrypt; nunca sai de dentro das funções
  token             uuid not null default gen_random_uuid(),  -- o "crachá" que o jogo guarda no aparelho
  criado_em         timestamptz not null default now(),
  visto_em          timestamptz not null default now(),       -- última vez que apareceu (base da limpeza)
  melhor_pop        int not null default 0 check (melhor_pop between 0 and 1000),
  melhor_faixa      text,                   -- faixa em que fez o recorde (ninho/bando/colônia/metrópole)
  partidas          int not null default 0,
  chefoes           int not null default 0,
  oculto            boolean not null default false,  -- moderação: sai do ranking sem perder o cadastro
  suspeito          boolean not null default false,  -- pontuação implausível: fica de fora até alguém olhar
  erros             int not null default 0,          -- trava de senha
  erro_em           timestamptz,
  partida_em        timestamptz,                     -- partida pendente (começou e ainda não salvou)
  partida_chefao    boolean not null default false,  -- essa partida pendente é de chefão?
  ultimo_chefao_em  timestamptz                      -- pra não dar dois chefões seguidos pra mesma pessoa
);

-- Colunas via `add column if not exists`: assim o arquivo também conserta um banco que
-- rodou uma versão anterior dele, em vez de só não dar erro.
alter table public.jogadores add column if not exists melhor_faixa text;
alter table public.jogadores add column if not exists oculto boolean not null default false;
alter table public.jogadores add column if not exists suspeito boolean not null default false;
alter table public.jogadores add column if not exists erros int not null default 0;
alter table public.jogadores add column if not exists erro_em timestamptz;
alter table public.jogadores add column if not exists partida_em timestamptz;
alter table public.jogadores add column if not exists partida_chefao boolean not null default false;
alter table public.jogadores add column if not exists ultimo_chefao_em timestamptz;

-- Índice único fora do `create table` pra poder ser idempotente de verdade.
-- É ele que impede dois "Fulano" (ver normaliza_nome: o anti-impersonação vem de brinde).
-- O `create table if not exists` acima NÃO altera o check de uma tabela que já existe, então o
-- limite de `melhor_pop` é refeito aqui — foi preciso quando a medição mostrou que jogo perfeito
-- com chefão chega a 658 pombos e o limite antigo (500) RECUSAVA a pontuação de quem jogou melhor.
alter table public.jogadores drop constraint if exists jogadores_melhor_pop_check;
alter table public.jogadores add constraint jogadores_melhor_pop_check
  check (melhor_pop between 0 and 1000);

create unique index if not exists jogadores_nome_norm_idx on public.jogadores (nome_norm);
create index if not exists jogadores_ranking_idx on public.jogadores (melhor_pop desc, chefoes desc, criado_em);

alter table public.jogadores enable row level security;
revoke all on public.jogadores from public, anon, authenticated;
grant select on public.jogadores to service_role;

-- O mural do chefão.
-- `on delete set null` + `nome_na_epoca` é PROPOSITAL: quando o cadastro de alguém é apagado
-- por inatividade (3 meses sem aparecer), o recorde do chefão continua existindo como
-- folclore — "em 21/11, Fulano derrubou o Gavião" —, mesmo que o Fulano não jogue mais.
-- A façanha é da turma, não da linha do cadastro.
create table if not exists public.chefoes_derrotados (
  id             bigint generated always as identity primary key,
  jogador_id     uuid references public.jogadores(id) on delete set null,
  nome_na_epoca  text not null,
  chefao         text not null check (char_length(chefao) <= 32),
  pombos         int not null,
  rodada         int not null,
  criado_em      timestamptz not null default now()
);
create index if not exists chefoes_derrotados_criado_idx on public.chefoes_derrotados (criado_em desc);

alter table public.chefoes_derrotados enable row level security;
revoke all on public.chefoes_derrotados from public, anon, authenticated;
grant select on public.chefoes_derrotados to service_role;

-- Uma linha só, com os contadores do sorteio do chefão. Dá pra ajustar o jogo no SQL Editor
-- (um `update` em `chefao_a_cada`) sem mexer em código nem publicar nada.
create table if not exists public.jogo_contador (
  id                 int primary key default 1 check (id = 1),
  total              int not null default 0,   -- partidas iniciadas desde sempre
  desde_chefao       int not null default 0,   -- partidas desde a última aparição do Gavião
  chefao_a_cada      int not null default 25,  -- a cada ~25 partidas ele aparece
  pity_horas         int not null default 72,  -- se ninguém o vê há 72h, a próxima partida é dele
  ultimo_chefao_em   timestamptz,
  ranking_aberto     boolean not null default true,  -- desliga o ranking sem apagar nada
  chefoes_sorteados  int not null default 0    -- quantas vezes ele apareceu (a lenda precisa disso)
);
alter table public.jogo_contador add column if not exists chefoes_sorteados int not null default 0;
alter table public.jogo_contador add column if not exists ranking_aberto boolean not null default true;

insert into public.jogo_contador (id) values (1) on conflict (id) do nothing;

alter table public.jogo_contador enable row level security;
revoke all on public.jogo_contador from public, anon, authenticated;
grant select on public.jogo_contador to service_role;

-- Freio de mão por IP. Guarda só `md5(ip)`: o README promete "nada pessoal" e isso não muda.
-- Com o md5 dá pra contar quantas vezes o mesmo visitante chamou a função, e não dá pra
-- descobrir de qual endereço ele veio.
create table if not exists public.limite (
  chave  text primary key,
  n      int not null default 0,
  em     timestamptz not null default now()
);

alter table public.limite enable row level security;
revoke all on public.limite from public, anon, authenticated;
grant select on public.limite to service_role;

-- =====================================================================
-- FUNÇÕES
-- =====================================================================
-- Regras que valem pra TODAS as funções deste arquivo:
--
-- 1. `security definer` + `set search_path = pg_catalog, public, pg_temp`.
--    Sem o search_path fixo, quem pudesse criar um schema poderia plantar uma função
--    com o nome de uma das usadas aqui e ela rodaria com poder de dono.
--
-- 2. ZERO SQL DINÂMICO. `execute format(...)` é PROIBIDO aqui dentro.
--    Essas funções rodam como `postgres`, que enxerga `public.events` — os dados do
--    trabalho de faculdade. Concatenar um nome digitado pelo visitante dentro de um
--    `execute` seria entregar o banco inteiro, relatório incluso, pra quem soubesse
--    digitar uma aspa simples no campo "nome". Todo parâmetro entra como parâmetro.
--
-- 3. NUNCA `returns setof public.jogadores` e nunca `select *`: isso vazaria `senha_hash`
--    e `token`. Toda função devolve `returns table(...)` com as colunas escolhidas à mão,
--    ou um `jsonb` montado campo por campo.
--
-- 4. `stable` nas de leitura, `volatile` nas que escrevem.

-- ---------------- helpers internos (sem grant pro anon) ----------------

-- Achata o nome: minúsculo, sem acento, só letra e número.
-- Não usamos a extensão `unaccent` de propósito (seria mais um schema pra acertar e mais
-- uma coisa pra quebrar na hora errada): `translate()` resolve pro português.
-- De brinde isso dá o anti-impersonação: "Fulano", "fulan o" e "FULANO!" achatam todos
-- pra `fulano` e colidem no índice único, então não existem dois quase-iguais no ranking.
create function public.normaliza_nome(p_nome text) returns text
language sql immutable security definer set search_path = pg_catalog, public, pg_temp as $$
  select regexp_replace(
           translate(lower(trim(coalesce(p_nome, ''))),
                     'áàâãäéèêëíìîïóòôõöúùûüçñ',
                     'aaaaaeeeeiiiiooooouuuucn'),
           '[^a-z0-9]', '', 'g');
$$;

-- Lista de palavras que não entram no ranking.
-- Comentário honesto: isto é burlável em 5 segundos (troca uma letra por número e passa),
-- e está tudo bem. Ela não existe pra ser um muro, existe pra barrar o caso preguiçoso —
-- que é a esmagadora maioria. Como o ranking pode ser PROJETADO numa sala de aula, barrar
-- o preguiçoso já é a diferença entre um susto e nenhum susto.
-- Palavras curtas são comparadas por igualdade (senão "cuca" e "cucurbita" cairiam junto);
-- as de 4 letras ou mais são procuradas dentro do nome achatado.
create function public.nome_bloqueado(p_nome text) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v text := public.normaliza_nome(p_nome);
  v_exatas text[] := array[
    -- "rola" e "pinto" só por igualdade: "Carolaine" contém "rola" e "Pinto" é sobrenome.
    'cu', 'fdp', 'pqp', 'cv', 'puta', 'puto', 'gay', 'fag', 'rola', 'pinto'
  ];
  v_dentro text[] := array[
    'buceta', 'boceta', 'caralho', 'karalho', 'porra', 'foder', 'fuder', 'fodase',
    'merda', 'bosta', 'cacete', 'piroca', 'punheta', 'pentelho',
    'viado', 'viadinho', 'bicha', 'baitola', 'traveco', 'sapatao', 'arrombado',
    'vagabunda', 'vadia', 'prostituta', 'piranha', 'corno', 'cornudo',
    'macaco', 'preto', 'crioulo', 'negrao', 'judeu', 'nazi', 'hitler',
    'estupro', 'estuprador', 'pedofilo', 'nigger', 'nigga', 'faggot', 'retard',
    'fuck', 'shit', 'bitch', 'cunt', 'whore', 'dick', 'pussy', 'rape'
  ];
  w text;
begin
  if v = '' then
    return true;
  end if;
  if v = any (v_exatas) then
    return true;
  end if;
  foreach w in array v_dentro loop
    if strpos(v, w) > 0 then
      return true;
    end if;
  end loop;
  return false;
end $$;

-- Freio de mão: "esta ação, deste IP, no máximo `teto` vezes por `janela`".
-- Se não houver IP no cabeçalho (chamada de dentro do banco, por exemplo), não bloqueia nada.
create function public.checa_limite(acao text, teto int, janela interval) returns void
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_ip      text;
  v_seg     numeric;
  v_balde   bigint;
  v_chave   text;
  v_n       int;
begin
  v_ip := nullif(split_part(current_setting('request.headers', true)::json ->> 'x-forwarded-for', ',', 1), '');
  if v_ip is null then
    return;
  end if;

  -- Janela "truncada": todas as chamadas do mesmo pedaço de tempo caem na mesma chave.
  v_seg := greatest(1, extract(epoch from janela));
  v_balde := floor(extract(epoch from clock_timestamp()) / v_seg);

  -- Só o md5 entra na tabela. O IP cru não é guardado em lugar nenhum.
  v_chave := md5(v_ip || ':' || acao || ':' || v_balde::text);

  insert into public.limite (chave, n, em) values (v_chave, 1, now())
  on conflict (chave) do update set n = limite.n + 1, em = now()
  returning n into v_n;

  if v_n > teto then
    raise exception 'devagar: no máximo % por % nesta ação (%)', teto, janela, acao;
  end if;
end $$;

-- ---------------- funções públicas (chamáveis pelo jogo) ----------------

-- Entrar no ranking: cria o nome na primeira vez, confere a senha nas outras.
-- Devolve sempre um jsonb com `ok`; erro de validação volta como `{"ok": false, "erro": ...}`
-- em vez de estourar uma constraint e virar um 500 feio na tela de quem está jogando.
create function public.entrar(p_nome text, p_senha text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_nome  text := trim(coalesce(p_nome, ''));
  v_norm  text;
  j       record;
begin
  perform public.checa_limite('entrar', 10, interval '1 minute');
  perform public.checa_limite('entrar-hora', 60, interval '1 hour');

  if char_length(v_nome) < 2 or char_length(v_nome) > 16 then
    return jsonb_build_object('ok', false, 'erro', 'o nome precisa ter de 2 a 16 letras');
  end if;

  -- 4 a 72 bytes: o bcrypt trunca em 72 de qualquer jeito, e aceitar um campo gigante é
  -- CPU de graça pro atacante (ele manda 1 MB e o banco hasheia 1 MB).
  if p_senha is null or octet_length(p_senha) < 4 or octet_length(p_senha) > 72 then
    return jsonb_build_object('ok', false, 'erro', 'a senha precisa ter de 4 a 72 caracteres');
  end if;

  v_norm := public.normaliza_nome(v_nome);
  if char_length(v_norm) < 2 then
    return jsonb_build_object('ok', false, 'erro', 'use pelo menos duas letras ou números no nome');
  end if;

  if public.nome_bloqueado(v_nome) then
    return jsonb_build_object('ok', false, 'erro', 'escolhe outro nome');
  end if;

  -- Traz o `nome` guardado, não o que a pessoa acabou de digitar: quem se cadastrou como
  -- "Matheus" e entra digitando "matheus" tem que ver no jogo o mesmo nome que aparece no
  -- placar, senão parece que entrou na conta errada.
  select id, nome, senha_hash, token, melhor_pop, chefoes, erros, erro_em
    into j
  from public.jogadores
  where nome_norm = v_norm
  for update;

  -- Nome novo: cadastra.
  -- Custo do bcrypt é 8, nunca 10 nem 12: `entrar` é chamável pelo `anon`, e no plano grátis
  -- do Supabase a CPU é o recurso escasso. Com cost 12, um script de 200 requisições
  -- estrangula o projeto inteiro (inclusive a coleta de métricas do trabalho). 8 já custa
  -- caro o suficiente pra quem tenta adivinhar senha, e cabe no orçamento.
  if not found then
    perform public.checa_limite('entrar-novo', 3, interval '1 hour');
    insert into public.jogadores (nome, nome_norm, senha_hash)
    values (v_nome, v_norm, extensions.crypt(p_senha, extensions.gen_salt('bf', 8)))
    returning id, token into j;
    return jsonb_build_object(
      'ok', true, 'novo', true, 'token', j.token, 'nome', v_nome,
      'melhor_pop', 0, 'chefoes', 0
    );
  end if;

  -- Trava: 5 erros deixam o nome quieto por 15 minutos.
  if j.erros >= 5 and j.erro_em > now() - interval '15 minutes' then
    return jsonb_build_object('ok', false, 'erro', 'muitas tentativas');
  end if;

  if extensions.crypt(p_senha, j.senha_hash) = j.senha_hash then
    update public.jogadores
       set erros = 0, erro_em = null, visto_em = now()
     where id = j.id;
    return jsonb_build_object(
      'ok', true, 'novo', false, 'token', j.token, 'nome', j.nome,
      'melhor_pop', j.melhor_pop, 'chefoes', j.chefoes
    );
  end if;

  update public.jogadores
     set erros = erros + 1, erro_em = now()
   where id = j.id;
  return jsonb_build_object('ok', false, 'erro', 'senha');
end $$;

-- Começar uma partida: diz se o Gavião vem nesta.
create function public.iniciar_partida(p_token uuid) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  j        record;
  c        record;
  p        numeric;
  v_chefao boolean;
begin
  if p_token is null then
    return jsonb_build_object('ok', false);
  end if;

  select id, partida_em, partida_chefao, ultimo_chefao_em
    into j
  from public.jogadores
  where token = p_token
  for update;

  if not found then
    return jsonb_build_object('ok', false);
  end if;

  -- IDEMPOTÊNCIA — a parte mais importante deste arquivo.
  -- Se já existe partida pendente (começou e ainda não salvou; `salvar_partida` zera o
  -- `partida_em`) e ela tem menos de 15 minutos, devolvemos A MESMA RESPOSTA e não
  -- incrementamos NADA. Sem isso, qualquer um chama esta função em laço até cair no slot
  -- do chefão e só então joga de verdade — o Gavião viraria escolha do cliente, não sorteio.
  -- Também cobre o caso honesto: F5 no meio da partida devolve a mesma partida.
  if j.partida_em is not null and j.partida_em > now() - interval '15 minutes' then
    return jsonb_build_object('ok', true, 'chefao', j.partida_chefao,
                              'chefao_nome', 'O Gavião Fantasma', 'repetida', true);
  end if;

  -- ATENÇÃO: este incremento é UM ÚNICO STATEMENT, e nunca pode ser trocado por um
  -- `select` seguido de um `update`. Em read committed (o padrão), um único `update`
  -- é atômico: a segunda transação bloqueia no lock da linha e relê o valor JÁ NOVO
  -- antes de somar. Com `select` + `update`, duas partidas simultâneas leriam o mesmo
  -- `desde_chefao` e uma das somas se perderia (lost update) — o contador andaria
  -- devagar e o chefão apareceria menos do que o configurado.
  update public.jogo_contador
     set total = total + 1,
         desde_chefao = desde_chefao + 1
   where id = 1
  returning desde_chefao, chefao_a_cada, pity_horas, ultimo_chefao_em into c;

  if not found then
    raise exception 'public.jogo_contador está vazia — rode o insert de semeadura deste arquivo';
  end if;

  p := c.desde_chefao::numeric / greatest(1, c.chefao_a_cada);

  -- Pena (pity): se ninguém vê o Gavião há muito tempo, a próxima partida é dele na certa.
  if c.ultimo_chefao_em is null or now() - c.ultimo_chefao_em > c.pity_horas * interval '1 hour' then
    p := 1;
  end if;

  -- Elegibilidade: a mesma pessoa não pega dois chefões seguidos em dois dias.
  -- Note que aqui NÃO zeramos `desde_chefao`: o gatilho fica armado e o próximo jogador
  -- pega o chefão. Zerar puniria a turma por causa da sorte de uma pessoa.
  if j.ultimo_chefao_em is not null and j.ultimo_chefao_em > now() - interval '2 days' then
    p := 0;
  end if;

  v_chefao := random() < p;

  if v_chefao then
    update public.jogo_contador
       set desde_chefao = 0, ultimo_chefao_em = now(), chefoes_sorteados = chefoes_sorteados + 1
     where id = 1;
  end if;

  update public.jogadores
     set partida_em = now(),
         partida_chefao = v_chefao,
         visto_em = now(),
         ultimo_chefao_em = case when v_chefao then now() else ultimo_chefao_em end
   where id = j.id;

  return jsonb_build_object('ok', true, 'chefao', v_chefao, 'chefao_nome', 'O Gavião Fantasma');
end $$;

-- Terminar a partida: guarda o recorde e, se for o caso, a façanha do chefão.
create function public.salvar_partida(
  p_token uuid, p_pop int, p_faixa text, p_sobreviveu boolean, p_chefao_derrotado boolean
) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  j         record;
  v_faixa   text;
  v_chefao  boolean;
  v_pos     int;
  d         record;
begin
  perform public.checa_limite('salvar', 20, interval '1 hour');

  if p_token is null then
    return jsonb_build_object('ok', false);
  end if;

  select id, nome, nome_norm, melhor_pop, chefoes, oculto, suspeito, criado_em,
         partida_em, partida_chefao
    into j
  from public.jogadores
  where token = p_token
  for update;

  if not found then
    return jsonb_build_object('ok', false);
  end if;

  if p_pop is null or p_pop < 0 or p_pop > 1000 then
    return jsonb_build_object('ok', false, 'erro', 'pontuação inválida');
  end if;

  -- Só as quatro faixas do jogo entram; qualquer outro texto vira nulo em vez de sujeira.
  v_faixa := case when p_faixa in ('ninho', 'bando', 'colônia', 'metrópole') then p_faixa end;

  -- O `p_chefao_derrotado` só vale se ESTA partida pendente era de chefão.
  -- Esta é a única parte do placar que é à prova de cliente: o jogo roda no navegador de
  -- quem joga, então pombos e faixa são, no fundo, o que o cliente disser. Mas quem
  -- SORTEIA o chefão é o banco, e o banco lembra. Então "derrotei o Gavião" não pode ser
  -- inventado no console: a partida tinha que ter sido marcada como de chefão aqui dentro.
  v_chefao := coalesce(p_chefao_derrotado, false)
              and j.partida_chefao
              and j.partida_em is not null;

  -- `melhor_pop` só SOBE — nunca é setado direto pelo que o cliente mandou. Assim um
  -- pedido com pop baixo (ou um replay de pedido antigo) não apaga o recorde de ninguém.
  -- A faixa acompanha só quando o recorde subiu de verdade.
  -- Acima de 300 pombos é implausível (a faixa metrópole tem K = 220): aceitamos o número,
  -- mas marcamos `suspeito` pra sair do ranking até alguém olhar. Assim ninguém estraga a
  -- projeção na sala de aula e também ninguém é apagado por engano.
  update public.jogadores
     set melhor_pop     = greatest(melhor_pop, p_pop),
         melhor_faixa   = case when p_pop > melhor_pop then v_faixa else melhor_faixa end,
         partidas       = partidas + 1,
         chefoes        = chefoes + case when v_chefao then 1 else 0 end,
         suspeito       = suspeito or p_pop > 700,
         visto_em       = now(),
         partida_em     = null,
         partida_chefao = false
   where id = j.id
  returning melhor_pop, chefoes, oculto, suspeito, criado_em into d;

  if v_chefao then
    -- `rodada` é fixa em 15 e não vem do cliente de propósito: número que vem do navegador
    -- e não dá pra conferir é número que não entra no mural. A luta é sempre apensada às
    -- 12 rodadas normais (ROUNDS do `web/game.js`), em três estágios, então derrotar o
    -- Gavião acontece sempre na rodada 15 — quem não chega lá não derrotou e não insere aqui.
    insert into public.chefoes_derrotados (jogador_id, nome_na_epoca, chefao, pombos, rodada)
    values (j.id, j.nome, 'O Gavião Fantasma', p_pop, 15);
  end if;

  -- Posição no ranking: conta quanta gente visível está na frente.
  -- Quem está oculto ou suspeito não tem posição (não aparece na lista).
  if d.oculto or d.suspeito or j.nome_norm like 'zzteste%' then
    v_pos := null;
  else
    select count(*) + 1 into v_pos
    from public.jogadores o
    where not o.oculto and not o.suspeito and o.nome_norm not like 'zzteste%'
      and (o.melhor_pop > d.melhor_pop
           or (o.melhor_pop = d.melhor_pop and o.chefoes > d.chefoes)
           or (o.melhor_pop = d.melhor_pop and o.chefoes = d.chefoes and o.criado_em < d.criado_em));
  end if;

  return jsonb_build_object(
    'ok', true,
    'melhor_pop', d.melhor_pop,
    'chefoes', d.chefoes,
    'posicao', v_pos,
    'chefao_derrotado', v_chefao
  );
end $$;

-- A lista. Nomes achatados que começam com `zzteste` ficam de fora: é o prefixo reservado
-- pro script de teste automatizado, do mesmo jeito que o `schema.sql` já usa
-- `data.test = true` pra tirar o aparelho de teste dos relatórios. O "zz" na frente também
-- joga esses nomes pro fim de qualquer ordenação alfabética, o que ajuda a reconhecê-los.
-- (O nome digitado pode ser "zz-teste-bot"; a normalização tira o hífen e sobra "zztestebot".)
create function public.ranking(p_limite int default 20)
returns table (posicao int, nome text, melhor_pop int, melhor_faixa text, chefoes int)
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select
    row_number() over (order by j.melhor_pop desc, j.chefoes desc, j.criado_em asc)::int as posicao,
    j.nome,
    j.melhor_pop,
    j.melhor_faixa,
    j.chefoes
  from public.jogadores j
  where not j.oculto
    and not j.suspeito
    and j.nome_norm not like 'zzteste%'
    and j.melhor_pop > 0
    and exists (select 1 from public.jogo_contador c where c.id = 1 and c.ranking_aberto)
  order by j.melhor_pop desc, j.chefoes desc, j.criado_em asc
  limit least(100, greatest(1, coalesce(p_limite, 20)));
$$;

-- O mural: quem derrubou o Gavião, mais recentes primeiro.
-- Usa `nome_na_epoca` porque o cadastro pode ter sido apagado por inatividade e a façanha
-- continua valendo (ver o comentário da tabela).
create function public.ranking_chefoes()
returns table (nome text, chefao text, pombos int, rodada int, quando timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select d.nome_na_epoca, d.chefao, d.pombos, d.rodada, d.criado_em
  from public.chefoes_derrotados d
  left join public.jogadores j on j.id = d.jogador_id
  where coalesce(not j.oculto, true)
    and public.normaliza_nome(d.nome_na_epoca) not like 'zzteste%'
  order by d.criado_em desc
  limit 50;
$$;

-- Os números da lenda, pra tela inicial: quantas vezes o Gavião apareceu, quantos o
-- derrotaram e há quantos dias ninguém o vê. É isto que faz a lenda existir — sem o
-- "ninguém o vê há 3 dias" ele é só mais um inimigo.
create function public.chefao_lenda() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select jsonb_build_object(
    'chefao', 'O Gavião Fantasma',
    'aparicoes', c.chefoes_sorteados,
    'derrotas', (select count(*) from public.chefoes_derrotados),
    'dias_sem_ver', case
                      when c.ultimo_chefao_em is null then null
                      else round(extract(epoch from now() - c.ultimo_chefao_em) / 86400.0, 1)
                    end,
    'partidas', c.total,
    'ranking_aberto', c.ranking_aberto
  )
  from public.jogo_contador c
  where c.id = 1;
$$;

-- ---------------- funções SEM grant pro anon ----------------

-- Apaga quem não aparece há 3 meses (o `on delete set null` preserva as façanhas no mural).
-- Também varre as linhas velhas do freio de mão, que senão crescem pra sempre.
-- Roda pelo pg_cron, lá embaixo.
create function public.limpar_inativos() returns int
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_n int;
begin
  delete from public.jogadores where visto_em < now() - interval '3 months';
  get diagnostics v_n = row_count;
  delete from public.limite where em < now() - interval '1 day';
  return v_n;
end $$;

-- Moderação na mão: esconde (ou devolve) alguém do ranking pelo nome, sem apagar o cadastro.
-- Só o `service_role`, ou seja, só quem tem a chave secreta no próprio computador.
create function public.moderar(p_nome text, p_oculto boolean) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_n int;
begin
  update public.jogadores
     set oculto = coalesce(p_oculto, true)
   where nome_norm = public.normaliza_nome(p_nome);
  get diagnostics v_n = row_count;
  return v_n > 0;
end $$;

-- =====================================================================
-- GRANTS — leia isto antes de mexer
-- =====================================================================
-- CUIDADO: em Postgres TODA função nasce executável pelo papel `public`, ou seja, por
-- todo mundo, inclusive pelo `anon` da chave pública. O `grant execute to anon` abaixo é
-- quase decorativo; o que realmente importa é o `revoke ... from public` ANTES dele.
--
-- Sem esse revoke, `public.limpar_inativos()` e `public.moderar()` ficariam chamáveis por
-- qualquer visitante MESMO VOCÊ NUNCA TENDO DADO GRANT — e aí um curioso com a chave
-- pública apaga o ranking inteiro, ou se tira do castigo. É por isso que cada função
-- aparece aqui num PAR revoke/grant, sem exceção. Função nova neste arquivo = par novo aqui.

revoke all on function public.normaliza_nome(text) from public;
revoke all on function public.nome_bloqueado(text) from public;
revoke all on function public.checa_limite(text, int, interval) from public;

revoke all on function public.entrar(text, text) from public;
grant execute on function public.entrar(text, text) to anon;

revoke all on function public.iniciar_partida(uuid) from public;
grant execute on function public.iniciar_partida(uuid) to anon;

revoke all on function public.salvar_partida(uuid, int, text, boolean, boolean) from public;
grant execute on function public.salvar_partida(uuid, int, text, boolean, boolean) to anon;

revoke all on function public.ranking(int) from public;
grant execute on function public.ranking(int) to anon;

revoke all on function public.ranking_chefoes() from public;
grant execute on function public.ranking_chefoes() to anon;

revoke all on function public.chefao_lenda() from public;
grant execute on function public.chefao_lenda() to anon;

-- Estas duas NÃO têm grant pro anon. O revoke é o que garante isso.
revoke all on function public.limpar_inativos() from public;
grant execute on function public.limpar_inativos() to service_role;

revoke all on function public.moderar(text, boolean) from public;
grant execute on function public.moderar(text, boolean) to service_role;

-- =====================================================================
-- pg_cron — a faxina automática
-- =====================================================================
-- Se o pg_cron não estiver disponível no projeto, este arquivo NÃO quebra: avisa e segue.
-- PLANO B, se o aviso aparecer: chamar `public.limpar_inativos()` de vez em quando dentro
-- do `entrar` (por exemplo, uma chance pequena por chamada, ou só quando a última limpeza
-- for antiga), ou simplesmente rodar `select public.limpar_inativos();` no SQL Editor de
-- tempo em tempo — são 3 meses de folga, não é urgente.
do $$
begin
  create extension if not exists pg_cron with schema extensions;
exception when others then
  raise notice 'pg_cron não disponível (%). A limpeza não será agendada; veja o plano B no comentário.', sqlerrm;
end $$;

do $$
begin
  -- Tem que ser `to_regprocedure` com a assinatura inteira, NÃO `to_regproc('cron.schedule')`:
  -- `cron.schedule` tem mais de uma sobrecarga, e `to_regproc` devolve NULL quando o nome é
  -- ambíguo. Com `to_regproc` este bloco achava que o pg_cron não existia e pulava a faxina
  -- em silêncio, mesmo com a extensão instalada.
  if to_regprocedure('cron.schedule(text,text,text)') is null then
    raise notice 'pg_cron não instalado: `public.limpar_inativos()` não foi agendada.';
    return;
  end if;

  -- Desagenda antes de agendar pra o arquivo poder rodar de novo sem duplicar o job.
  -- Na primeira vez não existe nada pra desagendar, e o erro é engolido de propósito.
  begin
    perform cron.unschedule('pombo-limpar-inativos');
  exception when others then
    null;
  end;

  perform cron.schedule('pombo-limpar-inativos', '17 4 * * *', 'select public.limpar_inativos()');
  raise notice 'limpeza agendada: pombo-limpar-inativos, todo dia às 04:17 (UTC).';
end $$;
