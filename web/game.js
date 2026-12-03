"use strict";

// ================= Regras (portadas de jogo_pombo.py) =================

const BANDS = [
  { name: "ninho", min_pop: 0, K: 15, good_mult: 1.30, bad_mult: 1.60, tier_center: 1.5 },
  { name: "bando", min_pop: 20, K: 45, good_mult: 1.15, bad_mult: 1.10, tier_center: 4.0 },
  { name: "colônia", min_pop: 60, K: 110, good_mult: 1.00, bad_mult: 1.40, tier_center: 6.5 },
  { name: "metrópole", min_pop: 150, K: 220, good_mult: 0.90, bad_mult: 1.80, tier_center: 8.5 },
];

const MIN_GAP = 3;
// Cada partida sorteia estas rodadas do banco de perguntas; o resto fica para a próxima.
const ROUNDS = 12;
const START_POP = 4;
// Todo erro custa pelo menos isso: com bando pequeno, chutar pode extinguir.
const LOSS_MIN = 2;

const BAND_FINAL_MESSAGE = {
  "ninho": "Seu bando mal saiu do ninho, mas sobreviveu — um começo frágil e valioso.",
  "bando": "Seu bando cresceu e se firmou como uma presença de peso na praça.",
  "colônia": "Sua colônia domina os telhados do bairro inteiro!",
  "metrópole": "Seu bando virou uma verdadeira metrópole de pombos, espalhada pela cidade!",
};

// Chance de a escolha dar certo: a melhor resposta costuma funcionar, a pior costuma falhar.
const P_SUCCESS = { gain: 0.75, loss: 0.25 };
const WISE_BONUS = 0.15;
// Escolha certa que dá errado perde menos; escolha errada que dá certo ganha menos.
const SOFTEN = 0.5;
const EGG_CHANCE = 0.35;

// round() do Python arredonda .5 para o par mais próximo
function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d === 0.5) return f % 2 === 0 ? f : f + 1;
  return d > 0.5 ? f + 1 : f;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function getBand(pop) {
  let current = BANDS[0];
  for (const band of BANDS) if (pop >= band.min_pop) current = band;
  return current;
}

function computeWvar(pop) {
  return Math.max(1, pyRound(pop * 0.25));
}

// Bando grande: ganho amortecido pela densidade e perda aumentada pela pressão (e vice-versa).
function computeEffect(pop, effect, band) {
  const w = computeWvar(pop);
  const densityRatio = pop / band.K;
  if (effect === "gain") {
    const dampening = clamp(1 - densityRatio * 0.5, 0.4, 1.0);
    return Math.max(1, pyRound(w * band.good_mult * dampening));
  }
  const pressure = clamp(0.5 + densityRatio * 0.7, 0.5, 2.0);
  return -Math.max(LOSS_MIN, pyRound(w * band.bad_mult * pressure));
}

function selectNext(questions, pool, roundIdx, lastRound, band, rng) {
  const last = (i) => lastRound[questions[i].category] ?? -999;
  let eligible = pool.filter((i) => last(i) <= roundIdx - MIN_GAP);
  if (!eligible.length) {
    const oldest = Math.min(...pool.map(last));
    eligible = pool.filter((i) => last(i) === oldest);
  }
  const weights = eligible.map((i) => Math.max(0.05, 1 - Math.abs(questions[i].tier - band.tier_center) / 4));
  const chosen = eligible[weightedIndex(weights, rng)];
  pool.splice(pool.indexOf(chosen), 1);
  lastRound[questions[chosen].category] = roundIdx;
  return chosen;
}

function weightedIndex(weights, rng) {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r < 0) return i;
  }
  return weights.length - 1;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ================= Sequência, sorte e ovo surpresa =================

function comboMult(streak) {
  if (streak >= 3) return 2;
  if (streak >= 2) return 1.5;
  return 1;
}

// Perguntas de conceito têm resultado certo; só as que têm "risco" dependem do acaso.
// A população define o tamanho do resultado.
// `mods` (só na luta contra o chefão) troca as chances e faz a perda ser uma fração do bando;
// sem `mods` o resultado é exatamente o de sempre — é o que o teste golden congela.
function resolveRound(state, question, option, rng, mods) {
  const band = getBand(state.pop);
  const P = mods?.pSuccess ?? P_SUCCESS;
  const chosenBest = option.effect === "gain";
  // Na luta tudo depende da sorte, mesmo pergunta de conceito.
  const risky = !!question.risco || !!mods;
  let success = chosenBest;
  if (risky) {
    let p = P[option.effect];
    if (state.buffs.wise) p = Math.min(0.95, p + WISE_BONUS);
    success = rng() < p;
  }

  const streak = chosenBest ? state.streak + 1 : 0;
  let delta;
  if (success) {
    const base = computeEffect(state.pop, "gain", band);
    const mult = comboMult(streak) * (state.buffs.double ? 2 : 1) * (chosenBest ? 1 : SOFTEN);
    delta = Math.max(1, pyRound(base * mult));
  } else {
    // O gavião não arranca um punhado de pombos: leva um pedaço do bando.
    const base = mods?.lossFrac
      ? Math.max(LOSS_MIN, pyRound(state.pop * mods.lossFrac))
      : -computeEffect(state.pop, "loss", band);
    const mult = (state.buffs.shield ? 0.5 : 1) * (chosenBest ? SOFTEN : 1);
    delta = -Math.max(1, pyRound(base * mult));
  }

  const used = { wise: risky && state.buffs.wise, double: success && state.buffs.double, shield: !success && state.buffs.shield };
  return { success, chosenBest, risky, delta, streak, used };
}

// ================= O Gavião Fantasma (chefão) =================
// A luta é apensada: acontece nas rodadas 13, 14 e 15, depois do fim normal da partida.
// As 12 rodadas normais não mudam nada — é o que mantém as métricas comparáveis.

const BOSS_VIDA = 3;
// Calibrado por varredura de 10 000 partidas: jogando sempre a melhor escolha, derrota o
// gavião em ~19% delas. `lossFrac` é a fração do bando que o golpe leva ANTES do amortecimento
// de SOFTEN, que ainda vale: boa escolha que dá azar perde metade do bando (um quarto com
// abrigo) e chute perde o bando inteiro.
const BOSS_MODS = { pSuccess: { gain: 0.57, loss: 0.10 }, lossFrac: 1.0 };
// Banda usada para pesar o sorteio das perguntas da luta: as mais difíceis do banco.
const BOSS_BAND = { tier_center: 9 };
const BOSS_NOME = "O Gavião Fantasma";
const BOSS_TEXTO =
  "Dizem que ele existe, mas quase ninguém viu. Três golpes, pru-pru — e nenhum deles perdoa chute.";

// Só pergunta com bloco `risco` pode entrar na luta (o texto de azar/sorte é obrigatório lá),
// e só as marcadas à mão com `chefao_ok`. Prefere as que a pessoa ainda não viu nesta partida;
// se já viu todas, repete — melhor repetir que ficar sem pergunta.
function bossPool(questions, pool) {
  const serve = (i) => !!questions[i].chefao_ok && !!questions[i].risco;
  const restante = (pool || []).filter(serve);
  if (restante.length) return restante;
  return questions.map((_, i) => i).filter(serve);
}

// `lastRound` vai vazio de propósito: na rodada 13 todas as categorias já foram vistas, e com o
// histórico real o filtro de MIN_GAP esvaziaria e cairia no fallback, que ignora o peso por tier.
function bossSelect(questions, pool, rng) {
  const candidatos = bossPool(questions, pool);
  const i = selectNext(questions, candidatos, 13, {}, BOSS_BAND, rng);
  if (pool) {
    const k = pool.indexOf(i);
    if (k >= 0) pool.splice(k, 1);
  }
  return i;
}

// O golpe final é sempre a pergunta marcada com `chefao` (ela fica fora do sorteio normal).
function bossFinal(questions) {
  const i = questions.findIndex((q) => q.chefao && q.risco);
  return i;
}

const PRIZES = [
  { id: "brood", weight: 40 },
  { id: "shield", weight: 25 },
  { id: "double", weight: 20 },
  { id: "wise", weight: 15 },
];

function prizeText(prize, amount) {
  switch (prize.id) {
    case "brood": return `🐣 Ninhada extra! +${amount} pombos`;
    case "shield": return "🛡️ Abrigo reforçado: o próximo tropeço dói pela metade";
    case "double": return "🌽 Despensa cheia: o próximo crescimento vale o dobro";
    case "wise": return "🦉 Conselho do pombo velho: a próxima decisão tem mais chance de dar certo";
  }
}

if (typeof module !== "undefined") {
  module.exports = {
    BANDS, ROUNDS, START_POP, LOSS_MIN, P_SUCCESS, WISE_BONUS, SOFTEN, EGG_CHANCE, PRIZES,
    getBand, computeEffect, pyRound, selectNext, weightedIndex, mulberry32, resolveRound, comboMult,
    BOSS_VIDA, BOSS_MODS, BOSS_BAND, BOSS_NOME, bossPool, bossSelect, bossFinal,
  };
}

// ================= Interface =================

if (typeof document !== "undefined") {
  const params = new URLSearchParams(location.search);
  const AUTO = params.get("auto");
  const DEBUG = params.has("debug");
  const SEED = params.get("seed");
  // ?chefao força a luta sem falar com servidor nenhum (serve para testar a luta à mão).
  const FORCE_BOSS = params.has("chefao");
  const FAST = !!AUTO;
  const rng = SEED !== null ? mulberry32(Number(SEED)) : Math.random;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const wait = (ms) => new Promise((r) => setTimeout(r, FAST ? 0 : ms));
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  let QUESTIONS = [];
  let state;
  let current = null;
  // O servidor pode batizar o chefão da vez; sem resposta vale o nome de sempre.
  let bossNome = BOSS_NOME;
  // Resposta da rodada atual: só vai para as métricas ao sair do feedback, já com o tempo de leitura.
  let pendingAnswer = null;

  // ---------- armazenamento ----------
  const STORE_KEY = "jogo-do-pombo";
  function loadRecord() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
  }
  function saveRecord(rec) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(rec)); } catch { /* sem armazenamento */ }
  }

  // ---------- som ----------
  let audio = null;
  let muted = (() => { try { return localStorage.getItem(STORE_KEY + "-mute") === "1"; } catch { return false; } })();
  function tone(freq, dur, vol = 0.06, delay = 0) {
    if (muted || FAST) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const t = audio.currentTime + delay;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(vol, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain).connect(audio.destination);
      osc.start(t);
      osc.stop(t + dur);
    } catch { /* sem áudio */ }
  }
  const sfx = {
    good: () => [523, 659, 784].forEach((f, i) => tone(f, 0.18, 0.07, i * 0.08)),
    bad: () => [392, 330].forEach((f, i) => tone(f, 0.22, 0.06, i * 0.12)),
    level: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.22, 0.08, i * 0.1)),
  };

  // ---------- telas ----------
  function show(id) {
    $$(".screen").forEach((s) => s.classList.toggle("active", s.id === id));
    document.body.classList.toggle("em-jogo", id === "screen-game");
    // A tela inicial também fica sobre o cenário, sempre de manhã (a partida começa de manhã).
    document.body.classList.toggle("no-inicio", id === "screen-start");
    if (id === "screen-start") $$(".cena").forEach((c, i) => c.classList.toggle("on", i === 0));
    scrollTo(0, 0);
  }

  function renderStart() {
    const rec = loadRecord();
    $("#record").textContent = rec.best ? `Recorde: ${rec.best} pombos (${cap(rec.bestBand)})` : "";
    show("screen-start");
  }

  function newGame(temChefao) {
    const comChefao = !!temChefao || FORCE_BOSS;
    state = {
      pop: START_POP, round: 0, rounds: Math.min(ROUNDS, QUESTIONS.length),
      // A pergunta do golpe final fica no banco (os índices dependem disso) mas fora do sorteio.
      pool: QUESTIONS.map((_, i) => i).filter((i) => !QUESTIONS[i].chefao), lastRound: {},
      streak: 0, maxStreak: 0, bestChoices: 0, bandIdx: 0,
      buffs: { shield: false, double: false, wise: false },
      boss: comChefao ? { ativo: false, done: false, stage: 0, vida: BOSS_VIDA, derrotado: false, perguntas: [] } : null,
      startedAt: performance.now(), shownAt: 0, decisionMs: 0,
    };
    Metrics.start({ rounds: state.rounds });
    resetRating();
    show("screen-game");
    $("#pop-count").textContent = state.pop;
    nextRound();
  }

  // ---------- HUD ----------
  function renderHud() {
    const band = getBand(state.pop);
    const next = BANDS[BANDS.indexOf(band) + 1];
    $("#band-name").textContent = cap(band.name);
    if (next) {
      const pct = ((state.pop - band.min_pop) / (next.min_pop - band.min_pop)) * 100;
      $("#band-bar").style.width = clamp(pct, 0, 100) + "%";
      $("#band-next").textContent = `faltam ${next.min_pop - state.pop} p/ ${cap(next.name)}`;
    } else {
      $("#band-bar").style.width = "100%";
      $("#band-next").textContent = "faixa máxima";
    }
    const naLuta = !!state.boss?.ativo;
    $("#round-label").textContent = naLuta
      ? `${bossNome} — golpe ${Math.min(BOSS_VIDA, state.boss.stage)}/${BOSS_VIDA}`
      : `Rodada ${state.round}/${state.rounds}`;
    renderChefaoHud(naLuta);

    $("#combo-pips").innerHTML = [1, 2, 3].map((i) => `<span class="pip${state.streak >= i ? " on" : ""}"></span>`).join("");
    const m = comboMult(state.streak);
    $("#combo-mult").textContent = m > 1 ? `crescimento ×${m}` : "";

    const buffs = [];
    if (state.buffs.shield) buffs.push("🛡️");
    if (state.buffs.double) buffs.push("🌽");
    if (state.buffs.wise) buffs.push("🦉");
    $("#buffs").innerHTML = buffs.map((b) => `<span class="buff">${b}</span>`).join("");
  }

  // O HUD do chefão só existe no HTML depois do lote da interface: tudo aqui é opcional.
  function renderChefaoHud(naLuta) {
    const hud = $("#chefao-hud");
    if (hud) hud.classList.toggle("hidden", !naLuta);
    if (!naLuta) return;
    const vida = state.boss.vida;
    const barra = $("#chefao-vida");
    if (barra) barra.style.width = clamp((vida / BOSS_VIDA) * 100, 0, 100) + "%";
    const texto = $("#chefao-vida-texto");
    if (texto) texto.textContent = `vida ${vida}/${BOSS_VIDA}`;
  }

  function setPop(value) {
    $("#pop-count").textContent = value;
  }

  function flashDelta(delta) {
    const el = $("#pop-delta");
    el.textContent = (delta > 0 ? "+" : "") + delta;
    el.className = "pop-delta " + (delta > 0 ? "win" : "lose");
  }

  // ---------- rodada ----------
  function nextRound() {
    state.round += 1;
    if (state.round > state.rounds) return (state.boss && !state.boss.done) ? lutaChefao() : endGame(true);

    const band = getBand(state.pop);
    current = QUESTIONS[selectNext(QUESTIONS, state.pool, state.round, state.lastRound, band, rng)];
    if (DEBUG) console.log(`[round ${state.round} | pop=${state.pop} | band=${band.name} | categoria=${current.category} | tier=${current.tier}]`);

    // O dia passa durante a partida: primeiro terço de manhã, depois à tarde, no fim o pôr do sol.
    const fase = Math.min(2, Math.floor(((state.round - 1) * 3) / state.rounds));
    $$(".cena").forEach((c, i) => c.classList.toggle("on", i === fase));

    mostrarPergunta();
  }

  // ---------- luta contra o chefão ----------
  // Rodadas 13, 14 e 15: os três golpes acontecem sempre, mesmo errando. Derrotou quem tirou
  // os três pontos de vida. Zerar o bando no meio encerra a partida em derrota, como sempre.
  async function lutaChefao() {
    const boss = state.boss;
    if (!boss.ativo) {
      boss.ativo = true;
      // O cartão da rodada 12 continua na tela atrás do modal: sem travar o "Próxima rodada"
      // um clique nele entraria na luta de novo e pularia um golpe.
      $("#btn-next").disabled = true;
      await abrirModalChefao();
    }
    boss.stage += 1;
    if (boss.stage > BOSS_VIDA) {
      boss.done = true;
      boss.derrotado = boss.vida <= 0;
      return endGame(true);
    }

    const i = boss.stage === BOSS_VIDA ? bossFinal(QUESTIONS) : -1;
    const idx = i >= 0 ? i : bossSelect(QUESTIONS, state.pool, rng);
    current = QUESTIONS[idx];
    boss.perguntas.push(current.id);
    if (DEBUG) console.log(`[chefão golpe ${boss.stage} | pop=${state.pop} | vida=${boss.vida} | ${current.id} | tier=${current.tier}]`);

    $$(".cena").forEach((c, i2) => c.classList.toggle("on", i2 === 2));
    mostrarPergunta();
  }

  function mostrarPergunta() {
    $("#category").textContent = current.category;
    $("#scenario").textContent = current.scenario;
    // Pergunta com "imagem" no perguntas.json mostra a ilustração acima do cenário.
    const img = $("#q-imagem");
    if (current.imagem) img.src = current.imagem;
    img.classList.toggle("hidden", !current.imagem);
    // A ordem das opções é sorteada: sem isso a certa era sempre A no começo e sempre B no fim.
    state.swapped = rng() < 0.5;
    for (const btn of $$(".option")) {
      btn.dataset.opt = (btn.dataset.slot === "b") === state.swapped ? "a" : "b";
      btn.querySelector(".opt-label").textContent = current["option_" + btn.dataset.opt].label;
      btn.disabled = false;
      btn.className = "option";
    }
    $("#suspense").classList.add("hidden");
    $("#result").classList.add("hidden");
    renderHud();
    state.shownAt = performance.now();

    if (AUTO) {
      const target = AUTO === "best" ? "gain" : "loss";
      choose(current.option_a.effect === target ? "a" : "b");
    }
  }

  async function choose(letter) {
    const option = current["option_" + letter];
    state.decisionMs = performance.now() - state.shownAt;
    $$(".option").forEach((b) => { b.disabled = true; if (b.dataset.opt === letter) b.classList.add("picked"); });

    const res = resolveRound(state, current, option, rng, state.boss?.ativo ? BOSS_MODS : undefined);
    $("#suspense").classList.remove("hidden");
    await wait(800);
    $("#suspense").classList.add("hidden");
    await reveal(letter, option, res);
  }

  async function reveal(letter, option, res) {
    state.pop = Math.max(0, state.pop + res.delta);
    state.streak = res.streak;
    state.maxStreak = Math.max(state.maxStreak, state.streak);
    if (res.chosenBest) state.bestChoices += 1;
    for (const k of Object.keys(res.used)) if (res.used[k]) state.buffs[k] = false;
    // Só a boa escolha que dá certo tira um ponto de vida do gavião.
    if (state.boss?.ativo && res.chosenBest && res.success) {
      state.boss.vida = Math.max(0, state.boss.vida - 1);
      state.boss.derrotado = state.boss.vida <= 0;
    }

    for (const btn of $$(".option")) {
      if (current["option_" + btn.dataset.opt].effect !== "gain") continue;
      btn.classList.add("best");
      const tag = res.risky ? "Melhor escolha: costuma dar certo" : "Melhor escolha";
      btn.querySelector(".opt-label").insertAdjacentHTML("beforeend", `<span class="tag">${tag}</span>`);
    }

    // O pombo narrador comemora quando o bando prospera e fica bravo quando sofre.
    $("#avatar").src = res.success ? "img/pombo-joinha.webp" : "img/pombo-bravo.webp";

    const banner = $("#result-banner");
    banner.className = "result-banner " + (res.success ? "win" : "lose");
    banner.textContent = res.success ? `O bando prosperou! +${res.delta}` : `O bando sofreu ${res.delta}`;

    let text;
    if (res.chosenBest && res.success) text = "Boa escolha!";
    else if (res.chosenBest) text = `Boa escolha, mas deu azar. ${current.risco.azar} A sequência continua.`;
    else if (res.success) text = `Deu sorte! ${current.risco.sorte} Mas essa escolha costuma dar errado.`;
    else text = "Essa não foi a melhor escolha. A certa está marcada em verde.";
    $("#result-odds").textContent = text;

    const showNote = option.note && ((option.effect === "gain") === res.success);
    $("#result-note").textContent = showNote ? `(${option.note})` : "";
    $("#result-note").classList.toggle("hidden", !showNote);

    $("#feedback").innerHTML = "";
    current.feedback.forEach((line) => {
      const b = document.createElement("div");
      b.className = "bubble";
      b.textContent = line;
      $("#feedback").appendChild(b);
    });
    // "Próxima rodada" só libera depois do ovo e da subida de faixa
    const nextBtn = $("#btn-next");
    nextBtn.disabled = true;
    $("#result").classList.remove("hidden");

    (res.success ? sfx.good : sfx.bad)();
    flashDelta(res.delta);
    setPop(state.pop);
    renderHud();
    if (DEBUG) console.log(`  escolha=${letter} melhor=${res.chosenBest} sucesso=${res.success} delta=${res.delta} pop=${state.pop}`);

    const answer = {
      round: state.round, category: current.category, scenario: current.scenario.slice(0, 80), choice: letter,
      chosenBest: res.chosenBest, risky: res.risky, success: res.success, delta: res.delta,
      pop: state.pop, band: getBand(state.pop).name, streak: state.streak, swapped: state.swapped,
      decisionMs: Math.round(state.decisionMs), t: Math.round(performance.now() - state.startedAt),
    };
    // Separa no relatório o acerto sob regra de chefão do acerto normal.
    if (state.boss?.ativo) {
      answer.boss = true;
      answer.bossStage = state.boss.stage;
    }
    pendingAnswer = { id: current.id, data: answer, revealedAt: performance.now() };

    // Sem ovo surpresa durante a luta: o que valia ela já foi ganho antes.
    if (state.pop > 0 && !state.boss?.ativo && res.chosenBest && rng() < EGG_CHANCE) {
      await wait(700);
      answer.egg = await openEgg();
    }
    if (await checkLevel()) answer.levelUp = getBand(state.pop).name;
    answer.pop = state.pop;
    pendingAnswer.revealedAt = performance.now();
    nextBtn.disabled = false;
    if (AUTO) onNext();
  }

  function commitAnswer(read) {
    if (!pendingAnswer) return;
    if (read) pendingAnswer.data.readMs = Math.round(performance.now() - pendingAnswer.revealedAt);
    Metrics.track("answer", pendingAnswer.id, pendingAnswer.data);
    pendingAnswer = null;
    Metrics.flush(); // manda na hora: o painel ao vivo mostra cada resposta assim que a pessoa avança
  }

  function onNext() {
    commitAnswer(true);
    if (state.pop <= 0) return endGame(false);
    nextRound();
  }

  // ---------- ovo surpresa ----------
  async function openEgg() {
    const prize = PRIZES[weightedIndex(PRIZES.map((p) => p.weight), rng)];
    const amount = Math.max(2, pyRound(state.pop * 0.15));
    const egg = $("#egg");
    egg.textContent = "🥚";
    egg.classList.remove("hidden");
    $("#egg-filhote").classList.add("hidden");
    $("#prize-text").textContent = "Sua boa escolha trouxe um presente…";
    $("#btn-egg-ok").classList.add("hidden");
    $("#modal-egg").classList.remove("hidden");

    await wait(1200);
    egg.classList.add("hidden");
    $("#egg-filhote").classList.remove("hidden");
    $("#prize-text").textContent = prizeText(prize, amount);
    sfx.good();

    if (!AUTO) {
      await new Promise((resolve) => {
        const btn = $("#btn-egg-ok");
        btn.classList.remove("hidden");
        btn.onclick = resolve;
      });
    }
    $("#modal-egg").classList.add("hidden");

    if (prize.id === "brood") {
      state.pop += amount;
      flashDelta(amount);
      setPop(state.pop);
    } else {
      state.buffs[prize.id] = true;
    }
    renderHud();
    return prize.id;
  }

  // ---------- modal de entrada do chefão ----------
  // Os elementos vêm do lote da interface: sem eles a luta roda igual, só sem o aviso.
  async function abrirModalChefao() {
    const titulo = $("#chefao-titulo");
    if (titulo) titulo.textContent = bossNome;
    const texto = $("#chefao-texto");
    if (texto) texto.textContent = BOSS_TEXTO;

    const modal = $("#modal-chefao");
    if (!modal || AUTO) return;
    modal.classList.remove("hidden");
    sfx.bad();
    const btn = $("#btn-chefao-ok");
    if (btn) await new Promise((resolve) => (btn.onclick = resolve));
    modal.classList.add("hidden");
  }

  // ---------- subida de faixa ----------
  async function checkLevel() {
    const idx = BANDS.indexOf(getBand(state.pop));
    const up = idx > state.bandIdx;
    state.bandIdx = idx;
    if (!up || AUTO) return up;

    const band = BANDS[idx];
    $("#level-name").textContent = band.name;
    $("#level-msg").textContent = BAND_FINAL_MESSAGE[band.name];
    $("#modal-level").classList.remove("hidden");
    sfx.level();
    await new Promise((resolve) => ($("#btn-level-ok").onclick = resolve));
    $("#modal-level").classList.add("hidden");
    return true;
  }

  // ---------- fim ----------
  function endGame(survived) {
    const band = getBand(state.pop);
    const naLuta = !!state.boss?.ativo;
    const venceuChefao = !!state.boss?.derrotado;
    // Com chefão a partida tem 15 rodadas: os três golpes contam nas boas escolhas.
    const played = survived ? state.rounds + (naLuta ? BOSS_VIDA : 0) : state.round;
    const rec = loadRecord();
    const newRecord = survived && state.pop > (rec.best || 0);
    if (newRecord) saveRecord({ best: state.pop, bestBand: band.name });

    $("#end-pombo").src = survived ? "img/pombo-joinha.webp" : "img/pombo-bravo.webp";
    $("#end-title").textContent = survived
      ? (newRecord ? `Novo recorde: ${state.pop} pombos!` : `${state.pop} pombos`)
      : (naLuta ? `${bossNome} levou o bando` : "O bando desapareceu");
    $("#end-msg").textContent = survived
      ? BAND_FINAL_MESSAGE[band.name]
      : (naLuta
        ? `Seu bando não resistiu ao golpe ${Math.min(BOSS_VIDA, state.boss.stage)} do gavião.`
        : `Seu bando não resistiu na rodada ${state.round}.`);

    const elChefao = $("#end-chefao");
    // Sobreviver aos três golpes não é derrotar: só o golpe em que a boa escolha dá certo tira vida.
    // Sem este aviso, quem sobrevive fica achando que venceu e não entende por que o mural não mudou.
    const escapou = survived && naLuta && !venceuChefao;
    if (elChefao) {
      if (venceuChefao) elChefao.textContent = `🪶 Você derrotou ${bossNome}! Pouquíssimos bandos conseguem.`;
      else if (escapou) elChefao.textContent =
        `Seu bando sobreviveu, mas ${bossNome} escapou com vida ${state.boss.vida}/${BOSS_VIDA}. ` +
        `Para derrotá-lo, os três golpes precisam dar certo.`;
      elChefao.classList.toggle("hidden", !venceuChefao && !escapou);
      elChefao.classList.toggle("escapou", escapou);
    }
    $("#stats").innerHTML = `
      <div class="stat"><b>${state.bestChoices}/${played}</b><span>boas escolhas</span></div>
      <div class="stat"><b>${state.maxStreak}</b><span>maior sequência</span></div>`;

    Metrics.track("end", null, {
      survived, round: played, pop: state.pop, band: band.name,
      bestChoices: state.bestChoices, maxStreak: state.maxStreak,
      boss: !!state.boss, bossDefeated: venceuChefao,
      durationMs: Math.round(performance.now() - state.startedAt),
    });
    Metrics.flush();
    state.survived = survived;

    // Manda a partida pro placar. Quem jogou sem nome, sem rede ou em partida de teste
    // (?auto, ?seed, ?debug, ?chefao) nem chega a falar com o servidor: o Ranking cuida
    // disso sozinho e devolve ok: false, que aqui vira "sem posição" em vez de erro.
    const R = typeof Ranking !== "undefined" ? Ranking : (typeof window !== "undefined" ? window.Ranking : null);
    const elPos = $("#end-posicao");
    if (elPos) elPos.classList.add("hidden");
    if (R) {
      R.salvarPartida({ pop: state.pop, faixa: band.name, sobreviveu: survived, chefaoDerrotado: venceuChefao })
        .then((r) => {
          if (!r.ok || !elPos) return;
          // A partida pode ter acabado e a pessoa já ter saído da tela final: só mostra se ainda está nela.
          elPos.textContent = r.posicao
            ? `Você está em ${r.posicao}º no ranking, com ${r.melhor_pop} pombos.`
            : `Seu melhor bando tem ${r.melhor_pop} pombos.`;
          elPos.classList.remove("hidden");
        })
        .catch(() => { /* placar fora do ar: a tela final funciona do mesmo jeito */ });
    }

    show("screen-end");
    if (DEBUG) console.log(`FIM survived=${survived} pop=${state.pop} band=${band.name}`);
  }

  // ---------- avaliação ----------
  // Sem métricas configuradas a avaliação não teria para onde ir, então nem aparece.
  let stars = 0;
  $("#stars").innerHTML = [1, 2, 3, 4, 5]
    .map((n) => `<button class="star" data-stars="${n}" aria-label="${n} de 5">★</button>`).join("");
  $$(".star").forEach((b) => (b.onclick = () => setStars(Number(b.dataset.stars))));

  function setStars(n) {
    stars = n;
    $$(".star").forEach((b) => b.classList.toggle("on", Number(b.dataset.stars) <= n));
    $("#btn-rate").disabled = false;
  }

  function resetRating() {
    stars = 0;
    $$(".star").forEach((b) => b.classList.remove("on"));
    $("#rating-comment").value = "";
    $("#btn-rate").disabled = true;
    $("#rating").classList.toggle("hidden", !Metrics.enabled);
    $("#rating-thanks").classList.add("hidden");
  }

  $("#btn-rate").onclick = () => {
    if (!stars) return;
    Metrics.track("rating", null, { stars, comment: $("#rating-comment").value.trim().slice(0, 500), survived: state.survived });
    Metrics.flush();
    $("#rating").classList.add("hidden");
    $("#rating-thanks").classList.remove("hidden");
  };

  // ---------- eventos ----------
  // ---------- quem decide se o chefão aparece ----------
  // É o servidor (web/ranking.js) que diz se esta partida tem chefão, e a pergunta só vale no
  // clique de "Começar" — no carregamento da página cada visita gastaria uma partida no contador.
  // Tudo que der errado (sem rede, sem Ranking, demora, ok: false) vira partida normal: a tela
  // nunca pode ficar parada esperando rede.
  const CHEFAO_TIMEOUT = 2500;

  async function pedirPartida() {
    if (FORCE_BOSS) return true;
    if (navigator.onLine === false) return false;
    // `const Ranking` em ranking.js não vira propriedade de window (igual ao Metrics),
    // então a checagem é por typeof: assim funciona com o arquivo presente ou ausente.
    const R = typeof Ranking !== "undefined" ? Ranking : (typeof window !== "undefined" ? window.Ranking : null);
    if (!R || typeof R.iniciarPartida !== "function") return false;
    try {
      const res = await Promise.race([
        R.iniciarPartida(),
        new Promise((resolve) => setTimeout(() => resolve(null), CHEFAO_TIMEOUT)),
      ]);
      if (!res || !res.ok) return false;
      if (res.chefao_nome) bossNome = String(res.chefao_nome).slice(0, 60);
      return !!res.chefao;
    } catch {
      return false;
    }
  }

  async function comecar(btn) {
    const rotulo = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "pru-pru…";
    let temChefao = false;
    try { temChefao = await pedirPartida(); } catch { /* partida normal */ }
    btn.innerHTML = rotulo;
    btn.disabled = false;
    newGame(temChefao);
  }

  $("#btn-start").onclick = () => comecar($("#btn-start"));
  $("#btn-again").onclick = () => comecar($("#btn-again"));
  $("#btn-next").onclick = onNext;
  $$(".option").forEach((b) => (b.onclick = () => choose(b.dataset.opt)));
  const muteBtn = $("#btn-mute");
  muteBtn.textContent = muted ? "🔇" : "🔊";
  muteBtn.onclick = () => {
    muted = !muted;
    muteBtn.textContent = muted ? "🔇" : "🔊";
    try { localStorage.setItem(STORE_KEY + "-mute", muted ? "1" : "0"); } catch { /* ok */ }
  };

  // ---------- instalação (PWA) ----------
  // O service worker guarda o jogo para abrir sem internet; aberto direto do disco (file:) ele não roda.
  if ("serviceWorker" in navigator && location.protocol !== "file:" && !AUTO) {
    navigator.serviceWorker.register("sw.js").catch((err) => console.warn("Service worker não registrado:", err));
  }

  const installBtn = $("#btn-install");
  const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  let installPrompt = null;
  addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installPrompt = e;
    installBtn.classList.remove("hidden");
  });
  addEventListener("appinstalled", () => installBtn.classList.add("hidden"));
  installBtn.onclick = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    installBtn.classList.add("hidden");
  };
  // iPhone/iPad não têm o aviso de instalação: mostra o caminho manual.
  const iOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (iOS && !installed) $("#install-hint").classList.remove("hidden");

  // ---------- teclado ----------
  // A/1/← e B/2/→ escolhem; Enter/Espaço apertam o botão principal da tela; M liga/desliga o som.
  // Tolera elemento ausente: o HTML do chefão vem em outro lote.
  const visible = (sel) => { const el = $(sel); return !!el && !el.classList.contains("hidden"); };
  const onScreen = (id) => $("#" + id).classList.contains("active");

  function mainButton() {
    if (visible("#modal-chefao")) return $("#btn-chefao-ok");
    if (visible("#modal-level")) return $("#btn-level-ok");
    if (visible("#modal-egg")) return visible("#btn-egg-ok") ? $("#btn-egg-ok") : null;
    if (onScreen("screen-start")) return $("#btn-start");
    if (onScreen("screen-end")) return visible("#rating") && stars ? $("#btn-rate") : $("#btn-again");
    if (onScreen("screen-game") && visible("#result")) return $("#btn-next");
    return null;
  }

  document.addEventListener("keydown", (e) => {
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target.matches?.("textarea, input")) return; // digitando o comentário
    const key = e.key.toLowerCase();

    if (key === "enter" || key === " ") {
      e.preventDefault();
      if (document.activeElement) document.activeElement.blur();
      const btn = mainButton();
      if (btn && !btn.disabled) btn.click();
      return;
    }
    if (key === "m") return muteBtn.click();
    if (onScreen("screen-end") && visible("#rating") && /^[1-5]$/.test(key)) return setStars(Number(key));

    const modalOpen = visible("#modal-level") || visible("#modal-egg") || visible("#modal-chefao");
    if (!onScreen("screen-game") || modalOpen) return;
    const slot = { a: "a", 1: "a", arrowleft: "a", b: "b", 2: "b", arrowright: "b" }[key];
    const btn = slot && $(`.option[data-slot="${slot}"]`);
    if (btn && !btn.disabled) {
      e.preventDefault();
      btn.click();
    }
  });

  // Saindo do jogo (troca de app, fecha a aba): manda o que já foi anotado, inclusive a rodada em andamento.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    commitAnswer(false);
    Metrics.flush();
  });

  // perguntas.js (gerado por gerar_perguntas_js.py) funciona até abrindo o arquivo direto;
  // o fetch fica de reserva caso ele não exista.
  const startBtn = $("#btn-start");
  startBtn.disabled = true;
  const loadQuestions = window.PERGUNTAS
    ? Promise.resolve(window.PERGUNTAS)
    : fetch("../perguntas.json").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });

  loadQuestions
    .then((data) => {
      const order = data.category_order;
      QUESTIONS = data.questions.map((q) => ({ ...q, tier: q.tier ?? order.indexOf(q.category) }));
      startBtn.disabled = false;
      if (AUTO) newGame(); else renderStart();
    })
    .catch((err) => {
      console.error("Falha ao carregar as perguntas:", err);
      renderStart();
      $("#record").textContent = "Não achei as perguntas. Rode `python3 gerar_perguntas_js.py` na pasta do projeto e abra web/index.html de novo.";
    });
}
