"use strict";

// Ranking e chefão: o jogo guarda um nome (com palavra-chave) e um token no aparelho e conversa com
// as funções do banco (metricas/ranking.sql). O banco nunca é lido direto: só as funções, que rodam
// como dono e devolvem apenas as colunas escolhidas à mão.
// Qualquer falha aqui é silenciosa — sem internet, com o Supabase pausado ou com erro 500 o jogo roda
// igual, só sem placar e sem chefão. Toda chamada tem prazo, porque nenhuma tela pode ficar esperando.
const Ranking = (() => {
  // ATENÇÃO: estas duas constantes são uma CÓPIA das que estão no começo do web/metrics.js (aquele
  // arquivo não as exporta). Trocou o projeto do Supabase? Troque NOS DOIS arquivos, juntos.
  const SUPABASE_URL = "https://mrikgmovjiboencrwqci.supabase.co";
  const SUPABASE_KEY = "sb_publishable_kv1bo9f3hcfjLCF3_Vs0_g_zEvHpOTP";

  const STORE_KEY = "jogo-do-pombo-ranking";
  // Prazo curto no começo da partida: a pessoa está olhando o botão "Começar" e nada justifica
  // segurar ela mais que isso para saber se o Gavião vem. O resto (telas de placar) pode esperar mais.
  const TIMEOUT = 6000;
  const TIMEOUT_PARTIDA = 2500;

  const params = new URLSearchParams(location.search);
  // Partidas de teste (?auto, ?seed, ?debug, ?chefao) não entram no placar, igual às métricas.
  // Entrar e ler as listas continua valendo: só o que grava pontuação é que fica de fora.
  const teste = ["auto", "seed", "debug", "chefao"].some((p) => params.has(p));
  const ligado = !!(SUPABASE_URL && SUPABASE_KEY);

  function get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* sem armazenamento */ }
  }

  function carregar() {
    try {
      const d = JSON.parse(get(STORE_KEY));
      if (d && typeof d.token === "string" && typeof d.nome === "string") {
        return { nome: d.nome, token: d.token, melhor_pop: d.melhor_pop | 0, chefoes: d.chefoes | 0 };
      }
    } catch { /* armazenamento bloqueado ou lixo guardado */ }
    return null;
  }
  function salvar() {
    if (!dados) {
      try { localStorage.removeItem(STORE_KEY); } catch { /* ok */ }
      return;
    }
    set(STORE_KEY, JSON.stringify(dados));
  }

  let dados = carregar();

  // Uma chamada de função do banco. Devolve o JSON (objeto, ou array quando a função é `returns
  // table`) ou null se qualquer coisa der errado — quem chama trata null como "não deu".
  async function rpc(funcao, corpo, prazo = TIMEOUT) {
    if (!ligado) return null;
    if (navigator.onLine === false) return null;
    const freio = new AbortController();
    const relogio = setTimeout(() => freio.abort(), prazo);
    try {
      const res = await fetch(`${SUPABASE_URL.replace(/\/$/, "")}/rest/v1/rpc/${funcao}`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(corpo || {}),
        signal: freio.signal,
      });
      if (!res.ok) {
        console.warn("Placar recusou:", funcao, res.status, await res.text().catch(() => ""));
        return null;
      }
      return await res.json();
    } catch {
      return null; // sem internet, prazo estourado, servidor fora do ar: o jogo segue
    } finally {
      clearTimeout(relogio);
    }
  }

  // Os erros de `entrar` já vêm escritos para a pessoa ler, menos "senha", que é só um código.
  function humaniza(erro) {
    if (erro === "senha") {
      return "Essa não é a palavra-chave desse nome. Se esqueceu, escolhe outro nome e segue o jogo.";
    }
    return erro || "Não deu para entrar agora.";
  }

  async function entrar(nome, senha) {
    const r = await rpc("entrar", { p_nome: String(nome || "").trim(), p_senha: String(senha || "") });
    if (!r) return { ok: false, erro: "Não consegui falar com o placar agora. Dá para jogar sem nome." };
    if (!r.ok) return { ok: false, erro: humaniza(r.erro) };
    dados = {
      nome: String(r.nome || "").slice(0, 16),
      token: r.token,
      melhor_pop: r.melhor_pop | 0,
      chefoes: r.chefoes | 0,
    };
    salvar();
    return { ok: true, novo: !!r.novo };
  }

  function jogador() {
    return dados ? { ...dados } : null;
  }

  function sair() {
    dados = null;
    salvar();
  }

  // Quem decide se o Gavião aparece é o servidor, nunca o cliente (veja o comentário de
  // `iniciar_partida` no metricas/ranking.sql). Sem token não há partida registrada: jogo normal.
  async function iniciarPartida() {
    if (!dados) return { ok: false };
    const r = await rpc("iniciar_partida", { p_token: dados.token }, TIMEOUT_PARTIDA);
    if (!r || !r.ok) return { ok: false };
    return { ok: true, chefao: !!r.chefao, chefao_nome: r.chefao_nome || "" };
  }

  async function salvarPartida({ pop, faixa, sobreviveu, chefaoDerrotado } = {}) {
    if (teste || !dados) return { ok: false };
    const r = await rpc("salvar_partida", {
      p_token: dados.token,
      p_pop: Math.max(0, Math.round(pop || 0)),
      p_faixa: String(faixa || ""),
      p_sobreviveu: !!sobreviveu,
      p_chefao_derrotado: !!chefaoDerrotado,
    });
    if (!r || !r.ok) return { ok: false };
    dados.melhor_pop = r.melhor_pop | 0;
    dados.chefoes = r.chefoes | 0;
    salvar();
    return {
      ok: true,
      melhor_pop: dados.melhor_pop,
      chefoes: dados.chefoes,
      posicao: r.posicao ?? null,
      chefao_derrotado: !!r.chefao_derrotado,
    };
  }

  // As leituras devolvem array de linhas (`returns table`); null virou lista vazia seria mentira,
  // então devolvem null e a tela mostra "não consegui falar com o placar".
  async function ranking(limite = 20) {
    const r = await rpc("ranking", { p_limite: limite });
    return Array.isArray(r) ? r : null;
  }

  async function rankingChefoes() {
    const r = await rpc("ranking_chefoes", {});
    return Array.isArray(r) ? r : null;
  }

  async function lenda() {
    const r = await rpc("chefao_lenda", {});
    return r && typeof r === "object" && !Array.isArray(r) ? r : null;
  }

  return {
    entrar, jogador, sair, iniciarPartida, salvarPartida, ranking, rankingChefoes, lenda,
    get ativo() { return ligado && !!dados; },
  };
})();

// =====================================================================
// As telas do placar (entrada, ranking, "Jogando como…" e a lenda do Gavião).
// Mora aqui, e não no game.js, porque o game.js cuida da partida e não conhece o placar.
// =====================================================================
(() => {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  // Mesma troca de tela do game.js (lá a função é interna): só uma `.screen` fica ativa, e o
  // cenário de fundo aparece na tela de entrada e na inicial.
  function mostrar(id) {
    $$(".screen").forEach((s) => s.classList.toggle("active", s.id === id));
    document.body.classList.remove("em-jogo");
    document.body.classList.toggle("no-inicio", id === "screen-start" || id === "screen-login");
    scrollTo(0, 0);
  }

  // Palavra-chave sorteada: três palavras do jogo juntas por hífen (pombo-telhado-milho).
  // Não é segurança nenhuma — é só para a pessoa não ter que inventar nada e, principalmente,
  // não repetir aqui uma senha de verdade dela.
  const BICHOS = ["pombo", "pardal", "gavião", "quero-quero", "coruja", "bem-te-vi",
    "sabiá", "urubu", "andorinha", "tico-tico", "garça", "joão-de-barro"];
  const LUGARES = ["telhado", "praça", "lago", "banco", "viaduto", "feira",
    "campanário", "beiral", "calçada", "poste", "quintal", "estação"];
  const COMIDAS = ["milho", "pipoca", "pão", "farelo", "semente", "arroz",
    "amendoim", "biscoito", "grão", "miolo", "trigo", "cuscuz"];
  const sorteia = (lista) => lista[Math.floor(Math.random() * lista.length)];

  function faixaCurta(faixa) {
    const f = String(faixa || "").trim();
    return f ? f.charAt(0).toUpperCase() + f.slice(1) : "—";
  }

  function dataCurta(quando) {
    try {
      const d = new Date(quando);
      if (isNaN(d)) return "";
      return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
    } catch { return ""; }
  }

  // ---------- tela de entrada ----------
  function erroLogin(texto) {
    const el = $("#login-erro");
    el.textContent = texto || "";
    el.classList.toggle("hidden", !texto);
  }

  async function fazerLogin() {
    const btn = $("#btn-login");
    const nome = $("#login-nome").value.trim();
    const senha = $("#login-senha").value;
    if (!nome || !senha) {
      erroLogin("Preencha o nome e a palavra-chave.");
      return;
    }
    const rotulo = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "pru-pru…";
    erroLogin("");
    const res = await Ranking.entrar(nome, senha);
    btn.innerHTML = rotulo;
    btn.disabled = false;
    // Deu erro: os campos ficam como estavam, para só corrigir o que precisa.
    if (!res.ok) {
      erroLogin(res.erro);
      return;
    }
    $("#login-senha").value = "";
    irParaInicio();
  }

  function irParaInicio() {
    const j = Ranking.jogador();
    const el = $("#quem-sou");
    if (j) {
      $("#quem-sou-nome").textContent = j.nome;
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
    mostrar("screen-start");
  }

  // ---------- tela do ranking ----------
  function aba(qual) {
    $("#aba-bandos").classList.toggle("on", qual === "bandos");
    $("#aba-chefoes").classList.toggle("on", qual === "chefoes");
    $("#aba-bandos").setAttribute("aria-selected", qual === "bandos");
    $("#aba-chefoes").setAttribute("aria-selected", qual === "chefoes");
    $("#lista-bandos").classList.toggle("hidden", qual !== "bandos");
    $("#lista-chefoes").classList.toggle("hidden", qual !== "chefoes");
  }

  const CARREGANDO = '<p class="placar-aviso">pru-pru… buscando o placar</p>';
  const FALHOU = '<p class="placar-aviso">Não consegui falar com o placar agora. O jogo funciona do mesmo jeito.</p>';

  async function carregarBandos() {
    const alvo = $("#lista-bandos");
    alvo.innerHTML = CARREGANDO;
    const linhas = await Ranking.ranking(20);
    if (!linhas) { alvo.innerHTML = FALHOU; return; }
    if (!linhas.length) {
      alvo.innerHTML = '<p class="placar-aviso">Ninguém no placar ainda — seja o primeiro.</p>';
      return;
    }
    const eu = Ranking.jogador();
    alvo.innerHTML = "";
    for (const l of linhas) {
      const li = document.createElement("div");
      li.className = "placar-linha" + (eu && l.nome === eu.nome ? " eu" : "");
      const pos = document.createElement("span");
      pos.className = "placar-pos";
      pos.textContent = l.posicao;
      const nome = document.createElement("span");
      nome.className = "placar-nome";
      nome.textContent = l.nome;
      const faixa = document.createElement("span");
      faixa.className = "placar-faixa";
      faixa.textContent = faixaCurta(l.melhor_faixa);
      const pop = document.createElement("span");
      pop.className = "placar-pop";
      pop.textContent = `🕊️ ${l.melhor_pop}`;
      li.append(pos, nome, faixa, pop);
      if ((l.chefoes | 0) > 0) {
        const olho = document.createElement("span");
        olho.className = "placar-olho";
        olho.textContent = `👁 ×${l.chefoes}`;
        olho.title = `Derrubou o Gavião ${l.chefoes}×`;
        li.append(olho);
      }
      alvo.append(li);
    }
  }

  async function carregarChefoes() {
    const alvo = $("#lista-chefoes");
    alvo.innerHTML = CARREGANDO;
    const linhas = await Ranking.rankingChefoes();
    if (!linhas) { alvo.innerHTML = FALHOU; return; }
    if (!linhas.length) {
      alvo.innerHTML = '<p class="placar-aviso">Ninguém derrubou o Gavião ainda — seja o primeiro.</p>';
      return;
    }
    alvo.innerHTML = "";
    for (const l of linhas) {
      const li = document.createElement("div");
      li.className = "placar-linha";
      const olho = document.createElement("span");
      olho.className = "placar-pos";
      olho.textContent = "👁";
      const nome = document.createElement("span");
      nome.className = "placar-nome";
      nome.textContent = l.nome;
      const pop = document.createElement("span");
      pop.className = "placar-pop";
      pop.textContent = `🕊️ ${l.pombos}`;
      const quando = document.createElement("span");
      quando.className = "placar-quando";
      quando.textContent = dataCurta(l.quando);
      li.append(olho, nome, pop, quando);
      alvo.append(li);
    }
  }

  function abrirRanking() {
    mostrar("screen-ranking");
    aba("bandos");
    carregarBandos();
    carregarChefoes();
  }

  // ---------- a lenda do Gavião, na tela inicial ----------
  // É esta frase que faz a lenda existir: sem o "ninguém o vê há 3 dias" ele é só mais um inimigo.
  function fraseDaLenda(l) {
    const chefao = l.chefao || "O Gavião Fantasma";
    const aparicoes = l.aparicoes | 0;
    if (!aparicoes) {
      return "Dizem que existe um gavião que só aparece de vez em quando. Ninguém o viu ainda.";
    }
    const vezes = aparicoes === 1 ? "apareceu 1 vez" : `apareceu ${aparicoes} vezes`;
    const derrotas = l.derrotas | 0;
    const quem = derrotas === 0
      ? "Nenhum pombo o derrotou."
      : derrotas === 1
        ? "Só 1 pombo o derrotou."
        : `Só ${derrotas} pombos o derrotaram.`;
    let visto = "";
    const dias = l.dias_sem_ver == null ? null : Number(l.dias_sem_ver);
    if (dias != null && !isNaN(dias)) {
      if (dias < 1) visto = " Ele foi visto hoje.";
      else {
        const d = Math.floor(dias);
        visto = d === 1 ? " Ninguém o vê há 1 dia." : ` Ninguém o vê há ${d} dias.`;
      }
    }
    return `${chefao} ${vezes}. ${quem}${visto}`;
  }

  async function carregarLenda() {
    const el = $("#lenda-chefao");
    const l = await Ranking.lenda();
    if (!l) { el.classList.add("hidden"); return; } // falhou: o bloco simplesmente não existe
    $("#lenda-texto").textContent = fraseDaLenda(l);
    el.classList.remove("hidden");
  }

  // ---------- ligações ----------
  $("#btn-login").onclick = fazerLogin;
  // Mostrar/esconder a palavra-chave. Existe por causa do sorteio: de nada adianta sortear uma
  // palavra que a pessoa não consegue ler para anotar, ainda mais sem jeito de recuperar depois.
  function verSenha(mostrar) {
    const campo = $("#login-senha");
    const btn = $("#btn-ver-senha");
    campo.type = mostrar ? "text" : "password";
    btn.textContent = mostrar ? "🙈" : "👁";
    btn.setAttribute("aria-pressed", mostrar ? "true" : "false");
    btn.title = mostrar ? "Esconder a palavra-chave" : "Mostrar a palavra-chave";
  }

  $("#btn-ver-senha").onclick = () => verSenha($("#login-senha").type === "password");

  $("#btn-sortear-senha").onclick = () => {
    $("#login-senha").value = [sorteia(BICHOS), sorteia(LUGARES), sorteia(COMIDAS)].join("-");
    verSenha(true); // já nasce à mostra: é para ser anotada
    const dica = $("#login-dica");
    // A palavra vai repetida aqui porque o campo é estreito no celular e corta o texto.
    // `textContent` nos pedaços e `<code>` montado no DOM: nada de HTML vindo de string.
    dica.textContent = "";
    dica.append("Anote antes de entrar, não dá para recuperar: ");
    const palavra = document.createElement("code");
    palavra.textContent = $("#login-senha").value;
    dica.append(palavra);
    dica.classList.remove("hidden");
    erroLogin("");
  };
  $("#btn-pular-login").onclick = irParaInicio;
  $$("#screen-login input").forEach((inp) => {
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); fazerLogin(); }
    });
  });

  $("#btn-sair").onclick = () => {
    Ranking.sair();
    $("#quem-sou").classList.add("hidden");
    $("#login-nome").value = "";
    $("#login-senha").value = "";
    erroLogin("");
    mostrar("screen-login");
  };

  $("#btn-ver-ranking").onclick = abrirRanking;
  $("#btn-ver-ranking-fim").onclick = abrirRanking;
  $("#btn-ranking-voltar").onclick = () => mostrar("screen-start");
  $("#aba-bandos").onclick = () => aba("bandos");
  $("#aba-chefoes").onclick = () => aba("chefoes");

  // O game.js mostra a tela inicial assim que carrega as perguntas (num microtask, antes do
  // DOMContentLoaded). Então a decisão "entrada ou inicial" fica aqui, depois dele.
  addEventListener("DOMContentLoaded", () => {
    const auto = new URLSearchParams(location.search).has("auto");
    if (!auto) {
      if (Ranking.jogador()) irParaInicio();
      else mostrar("screen-login");
    }
    carregarLenda();
  });
})();
