#!/usr/bin/env python3
"""Confere o ranking e o chefão contra o banco de verdade (Supabase), usando só a chave PÚBLICA.

Este programa age como um jogador qualquer (ou como alguém mal-intencionado) e verifica duas coisas:
  1. o que a chave pública NÃO pode fazer: ler ou apagar o banco de fora (a promessa do projeto);
  2. o que as funções do `ranking.sql` fazem quando chamadas direito e quando chamadas errado.

Tudo é criado com nomes que começam com `zz-teste-`. O banco esconde esses nomes do ranking de
qualquer jeito. Como a chave pública não consegue apagar nada, os cadastros de teste ficam lá até
você mandar o comando SQL que aparece no fim da saída.

Puro Python, zero deps. Sai com código 0 se tudo passou, 1 se algo falhou, 2 se o freio de mão
do banco (limite por IP) impediu de terminar.

    python3 metricas/testar_ranking.py
    python3 metricas/testar_ranking.py --verboso    # mostra o JSON de cada resposta
    python3 metricas/testar_ranking.py --manter     # não mexe nos cadastros de teste no fim
"""

import argparse
import json
import os
import random
import re
import socket
import string
import sys
import time
import urllib.error
import urllib.request
import uuid

PASTA = os.path.dirname(os.path.abspath(__file__))
ARQ_METRICS_JS = os.path.join(PASTA, "..", "web", "metrics.js")
TEMPO = 10  # segundos, em toda chamada
SQL_LIMPEZA = "delete from public.jogadores where nome_norm like 'zzteste%';"

# Estado global simples: este é um script de uma tela só.
contagem = {"ok": 0, "falha": 0}
verboso = False
chamadas_entrar = []  # instantes das chamadas a `entrar`, pra respeitar o freio de 10 por minuto


class FreioDeMao(Exception):
    """O banco recusou por excesso de chamadas do mesmo IP (não é falha de teste)."""


# ---------------------------------------------------------------- configuração

def ler_metrics_js(nome):
    """Lê uma constante do web/metrics.js, para não ter URL nem chave em dois lugares."""
    try:
        with open(ARQ_METRICS_JS, encoding="utf-8") as f:
            achou = re.search(nome + r'\s*=\s*"([^"]+)"', f.read())
    except OSError:
        sys.exit("Não achei web/metrics.js (rode a partir do projeto).")
    if not achou:
        sys.exit(f"Não achei {nome} em web/metrics.js.")
    return achou.group(1)


URL = os.environ.get("POMBO_SUPABASE_URL") or ler_metrics_js("SUPABASE_URL")
URL = URL.rstrip("/")
CHAVE = ler_metrics_js("SUPABASE_KEY")
if not CHAVE.startswith("sb_publishable_"):
    sys.exit("A chave do web/metrics.js não é a pública (sb_publishable_...). Este teste só usa a pública.")


def chave_curta():
    return CHAVE[:18] + "…"


# ---------------------------------------------------------------- rede

def chamar(metodo, caminho, corpo=None):
    """Faz o pedido. Devolve (status, json_ou_texto). Nunca devolve exceção de rede crua."""
    dados = None if corpo is None else json.dumps(corpo).encode()
    pedido = urllib.request.Request(
        URL + caminho, data=dados, method=metodo,
        headers={"apikey": CHAVE, "Authorization": "Bearer " + CHAVE, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(pedido, timeout=TEMPO) as r:
            status, bruto = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, bruto = e.code, e.read()
    except (urllib.error.URLError, socket.timeout, TimeoutError) as e:
        motivo = getattr(e, "reason", e)
        if isinstance(motivo, socket.gaierror):
            sys.exit("\nNão consegui achar o Supabase (o endereço não resolve). Sem internet, ou o projeto está "
                     "pausado? Abra o painel do Supabase e clique em Restore.")
        sys.exit(f"\nSem conexão com o Supabase em {TEMPO} s: {motivo}")
    try:
        resposta = json.loads(bruto) if bruto else None
    except ValueError:
        resposta = bruto.decode("utf-8", "replace")
    if status == 521 or status == 522 or status == 540:
        sys.exit(f"\nO Supabase respondeu {status}: o projeto está pausado ou fora do ar. "
                 "Abra o painel do Supabase e clique em Restore.")
    if verboso:
        print(f"      {metodo} {caminho.split('?')[0]} {json.dumps(corpo, ensure_ascii=False) if corpo else ''}"
              f"\n      → {status} {json.dumps(resposta, ensure_ascii=False)[:400]}")
    return status, resposta


def rpc(funcao, **params):
    """Chama uma função do banco. Devolve (status, resposta). Levanta FreioDeMao se for o limite por IP."""
    if funcao == "entrar":
        esperar_vaga_de_entrar()
    status, resp = chamar("POST", f"/rest/v1/rpc/{funcao}", params)
    texto = json.dumps(resp, ensure_ascii=False) if resp is not None else ""
    if status >= 400 and "devagar" in texto:
        if "(entrar)" in texto:
            # Freio de 1 minuto: basta esperar o minuto virar e tentar de novo.
            print("    (freio de 1 minuto do `entrar`; esperando virar o minuto…)")
            time.sleep(62 - time.time() % 60)
            return rpc(funcao, **params)
        raise FreioDeMao(texto)
    return status, resp


def esperar_vaga_de_entrar():
    """`entrar` aceita 10 por minuto por IP. Fica longe do teto: no máximo 8 por minuto."""
    agora = time.time()
    chamadas_entrar[:] = [t for t in chamadas_entrar if int(t // 60) == int(agora // 60)]
    if len(chamadas_entrar) >= 8:
        print("    (pausa curta pra respeitar o freio de 10 `entrar` por minuto…)")
        time.sleep(61 - agora % 60)
        chamadas_entrar.clear()
    chamadas_entrar.append(time.time())


# ---------------------------------------------------------------- mini-arcabouço de teste

def secao(titulo):
    print(f"\n=== {titulo} ===")


def verifica(descricao, condicao, detalhe=""):
    if condicao:
        contagem["ok"] += 1
        print(f"  ✓ {descricao}")
    else:
        contagem["falha"] += 1
        print(f"  ✗ {descricao}" + (f"\n      → {detalhe}" if detalhe else ""))
    return bool(condicao)


def recusado(status):
    return status in (401, 403)


# ---------------------------------------------------------------- bloco 1

def bloco_1_publica_nao_pode():
    secao("BLOCO 1 — o que a chave pública NÃO pode fazer")
    print(f"  (chave usada: {chave_curta()})")
    pedidos = [
        ("GET", "/rest/v1/events?select=id&limit=1", None, "ler a tabela events"),
        ("GET", "/rest/v1/jogadores?select=*&limit=1", None, "ler a tabela jogadores"),
        ("GET", "/rest/v1/chefoes_derrotados?select=*&limit=1", None, "ler a tabela chefoes_derrotados"),
        ("GET", "/rest/v1/jogo_contador?select=*&limit=1", None, "ler a tabela jogo_contador"),
        ("GET", "/rest/v1/limite?select=*&limit=1", None, "ler a tabela limite"),
        ("POST", "/rest/v1/rpc/limpar_inativos", {}, "chamar limpar_inativos()"),
        ("POST", "/rest/v1/rpc/moderar", {"p_nome": "x", "p_oculto": True}, "chamar moderar()"),
        ("POST", "/rest/v1/rpc/normaliza_nome", {"p_nome": "x"}, "chamar o helper normaliza_nome()"),
        ("POST", "/rest/v1/rpc/checa_limite", {"acao": "x", "teto": 1, "janela": "1 hour"},
         "chamar o helper checa_limite()"),
        ("DELETE", "/rest/v1/events?id=gt.0", None, "APAGAR a tabela events (base do relatório)"),
    ]
    for metodo, caminho, corpo, o_que in pedidos:
        status, resp = chamar(metodo, caminho, corpo)
        vazou = isinstance(resp, list) and len(resp) > 0
        verifica(f"recusa {o_que}", recusado(status) and not vazou, f"{metodo} {caminho} deu {status}: {str(resp)[:150]}")


# ---------------------------------------------------------------- bloco 2

def novo_nome():
    sufixo = "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
    return "zz-teste-" + sufixo


def so_chaves_proibidas(obj):
    """Procura `senha_hash` em qualquer lugar do JSON (e `token` também, se pedirmos)."""
    return json.dumps(obj, ensure_ascii=False)


def bloco_2_caminho_feliz(nome, senha, ctx):
    secao("BLOCO 2 — o caminho feliz")
    print(f"  (cadastro de teste: {nome})")

    _, r1 = rpc("entrar", p_nome=nome, p_senha=senha)
    r1 = r1 if isinstance(r1, dict) else {}
    ctx["token"] = r1.get("token")
    verifica("entrar com nome novo cria o cadastro",
             r1.get("ok") is True and r1.get("novo") is True and r1.get("token") and r1.get("melhor_pop") == 0, str(r1))
    verifica("entrar NÃO devolve senha_hash", "senha_hash" not in so_chaves_proibidas(r1))

    _, r2 = rpc("entrar", p_nome=nome, p_senha=senha)
    r2 = r2 if isinstance(r2, dict) else {}
    verifica("entrar de novo com a mesma senha devolve o mesmo token",
             r2.get("ok") is True and r2.get("novo") is False and r2.get("token") == ctx["token"], str(r2))

    # Mesmo nome escrito de outro jeito: maiúscula, espaço no lugar do hífen e acento no meio.
    variante = nome.upper().replace("-", " ")
    _, r3 = rpc("entrar", p_nome=variante, p_senha=senha)
    r3 = r3 if isinstance(r3, dict) else {}
    verifica(f"'{variante}' cai no mesmo cadastro (normalização)",
             r3.get("ok") is True and r3.get("novo") is False and r3.get("token") == ctx["token"], str(r3))

    token = ctx["token"]
    _, p1 = rpc("iniciar_partida", p_token=token)
    p1 = p1 if isinstance(p1, dict) else {}
    verifica("iniciar_partida devolve chefao (booleano) e chefao_nome",
             p1.get("ok") is True and isinstance(p1.get("chefao"), bool) and bool(p1.get("chefao_nome")), str(p1))

    _, p2 = rpc("iniciar_partida", p_token=token)
    p2 = p2 if isinstance(p2, dict) else {}
    verifica("iniciar_partida de novo é idempotente (repetida, mesmo chefão)",
             p2.get("ok") is True and p2.get("repetida") is True and p2.get("chefao") == p1.get("chefao"), str(p2))

    _, s1 = rpc("salvar_partida", p_token=token, p_pop=42, p_faixa="bando", p_sobreviveu=True, p_chefao_derrotado=False)
    s1 = s1 if isinstance(s1, dict) else {}
    verifica("salvar_partida guarda o recorde", s1.get("ok") is True and s1.get("melhor_pop") == 42, str(s1))

    _, s2 = rpc("salvar_partida", p_token=token, p_pop=10, p_faixa="ninho", p_sobreviveu=True, p_chefao_derrotado=False)
    s2 = s2 if isinstance(s2, dict) else {}
    verifica("pop menor NÃO baixa o recorde", s2.get("ok") is True and s2.get("melhor_pop") == 42, str(s2))

    status, rk = rpc("ranking", p_limite=20)
    verifica("ranking(20) é uma lista", status == 200 and isinstance(rk, list), f"{status} {str(rk)[:150]}")
    lista = rk if isinstance(rk, list) else []
    verifica("o nome de teste NÃO aparece no ranking",
             not any(str(x.get("nome", "")).lower().replace(" ", "").replace("-", "").startswith("zzteste") for x in lista))
    verifica("ranking NÃO traz senha_hash nem token",
             "senha_hash" not in so_chaves_proibidas(rk) and "token" not in so_chaves_proibidas(rk))

    _, lenda = rpc("chefao_lenda")
    chaves = ("chefao", "aparicoes", "derrotas", "dias_sem_ver", "partidas", "ranking_aberto")
    verifica("chefao_lenda traz as seis chaves",
             isinstance(lenda, dict) and all(k in lenda for k in chaves), str(lenda))

    status, mural = rpc("ranking_chefoes")
    verifica("ranking_chefoes é uma lista", status == 200 and isinstance(mural, list), f"{status} {str(mural)[:150]}")


# ---------------------------------------------------------------- bloco 3

def bloco_3_recusas(nome, senha, ctx):
    secao("BLOCO 3 — o que tem que ser recusado")
    token = ctx.get("token")

    _, r = rpc("entrar", p_nome=nome, p_senha=senha + "x")
    verifica("senha errada → erro 'senha'", isinstance(r, dict) and r.get("ok") is False and r.get("erro") == "senha", str(r))

    _, r = rpc("entrar", p_nome="a", p_senha=senha)
    verifica("nome de 1 letra → recusado com mensagem de tamanho",
             isinstance(r, dict) and r.get("ok") is False and "nome" in str(r.get("erro", "")), str(r))

    _, r = rpc("entrar", p_nome=novo_nome(), p_senha="abc")
    verifica("senha de 3 caracteres → recusada", isinstance(r, dict) and r.get("ok") is False, str(r))

    _, r = rpc("entrar", p_nome="fdp", p_senha=senha)
    verifica("nome bloqueado → 'escolhe outro nome'",
             isinstance(r, dict) and r.get("ok") is False and r.get("erro") == "escolhe outro nome", str(r))

    _, r = rpc("entrar", p_nome="!!!", p_senha=senha)
    verifica("nome só de símbolos → recusado", isinstance(r, dict) and r.get("ok") is False, str(r))

    _, r = rpc("salvar_partida", p_token=token, p_pop=99999, p_faixa="bando", p_sobreviveu=True, p_chefao_derrotado=False)
    verifica("pop 99999 → 'pontuação inválida'",
             isinstance(r, dict) and r.get("ok") is False and "pontua" in str(r.get("erro", "")), str(r))

    _, r = rpc("salvar_partida", p_token=str(uuid.uuid4()), p_pop=10, p_faixa="bando", p_sobreviveu=True,
               p_chefao_derrotado=False)
    verifica("token inventado → recusado", isinstance(r, dict) and r.get("ok") is False, str(r))

    # O teste mais importante: a façanha do chefão só vale se o BANCO sorteou o chefão.
    # A partida anterior já foi salva (limpa a marca), então esta não tem chefão pendente.
    _, antes = rpc("entrar", p_nome=nome, p_senha=senha)
    chefoes_antes = antes.get("chefoes") if isinstance(antes, dict) else None
    _, r = rpc("salvar_partida", p_token=token, p_pop=11, p_faixa="ninho", p_sobreviveu=True, p_chefao_derrotado=True)
    verifica("chefao_derrotado=true numa partida SEM chefão do servidor → vira false",
             isinstance(r, dict) and r.get("ok") is True and r.get("chefao_derrotado") is False, str(r))
    verifica("...e o contador de chefões NÃO sobe",
             isinstance(r, dict) and chefoes_antes is not None and r.get("chefoes") == chefoes_antes,
             f"antes={chefoes_antes} depois={r.get('chefoes') if isinstance(r, dict) else r}")

    status, rk = rpc("ranking", p_limite=100000)
    verifica("ranking(100000) não estoura e vem limitado a 100",
             status == 200 and isinstance(rk, list) and len(rk) <= 100, f"{status} {str(rk)[:150]}")
    status, rk = rpc("ranking", p_limite=-5)
    verifica("ranking(-5) não estoura", status == 200 and isinstance(rk, list), f"{status} {str(rk)[:150]}")


# ---------------------------------------------------------------- bloco 4

def bloco_4_trava(senha):
    secao("BLOCO 4 — trava de senha")
    nome = novo_nome()
    print(f"  (cadastro dedicado: {nome})")
    print("  Aviso: este cadastro fica TRAVADO por 15 minutos. Ele é só de teste e some na limpeza.")
    _, r = rpc("entrar", p_nome=nome, p_senha=senha)
    verifica("cadastro dedicado criado", isinstance(r, dict) and r.get("ok") is True, str(r))
    for i in range(5):
        _, r = rpc("entrar", p_nome=nome, p_senha="errada" + str(i))
        if not (isinstance(r, dict) and r.get("erro") == "senha"):
            verifica(f"erro de senha nº {i + 1} devolve 'senha'", False, str(r))
            break
    else:
        verifica("cinco erros de senha seguidos devolvem 'senha'", True)
    _, r = rpc("entrar", p_nome=nome, p_senha=senha)
    verifica("sexta tentativa, MESMO com a senha certa → 'muitas tentativas'",
             isinstance(r, dict) and r.get("ok") is False and r.get("erro") == "muitas tentativas", str(r))


# ---------------------------------------------------------------- final

def secao_limpeza(manter):
    secao("LIMPEZA")
    if manter:
        print("  --manter: não mexi em nada. Os cadastros de teste continuam no banco.")
    else:
        print("  A chave pública não consegue apagar (e ainda bem). Para limpar, cole isto no SQL Editor do Supabase:\n")
        print(f"      {SQL_LIMPEZA}\n")
    print("  Esquecer disso não estraga nada: nomes `zz-teste-` já ficam fora do ranking de qualquer jeito. É só higiene.")


def resumo():
    secao("RESUMO")
    total = contagem["ok"] + contagem["falha"]
    print(f"  {contagem['ok']} de {total} verificações passaram.")
    if contagem["falha"]:
        print(f"  {contagem['falha']} FALHARAM (marcadas com ✗ acima).")


def main():
    global verboso
    p = argparse.ArgumentParser(description="Confere o ranking do Jogo do Pombo contra o banco de verdade.")
    p.add_argument("--verboso", action="store_true", help="mostra o JSON de cada resposta")
    p.add_argument("--manter", action="store_true", help="não apaga os cadastros de teste no fim")
    args = p.parse_args()
    verboso = args.verboso

    print(f"Testando {URL}\nSó com a chave pública; nenhuma chave secreta é usada aqui.")
    nome = novo_nome()
    senha = "senha-" + "".join(random.choices(string.ascii_lowercase, k=6))
    ctx = {}
    try:
        bloco_1_publica_nao_pode()
        bloco_2_caminho_feliz(nome, senha, ctx)
        bloco_3_recusas(nome, senha, ctx)
        bloco_4_trava(senha)
    except FreioDeMao as e:
        secao("FREIO DE MÃO DO BANCO")
        print("  O banco recusou por excesso de chamadas do mesmo IP. Isso NÃO é falha do ranking:")
        print("  é a proteção anti-robô funcionando (uma boa notícia). Limites por IP: cadastro novo 3 por hora,")
        print("  `entrar` 60 por hora, `salvar_partida` 20 por hora.")
        print("  Espere cerca de 1 hora e rode de novo (ou rode de outra rede).")
        print(f"  Resposta do banco: {str(e)[:200]}")
        resumo()
        secao_limpeza(args.manter)
        return 2
    resumo()
    secao_limpeza(args.manter)
    return 1 if contagem["falha"] else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit("\nInterrompido.")
