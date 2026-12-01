"use strict";
// Testes da luta contra o chefão (O Gavião Fantasma). Rodar: node --test testes/
// Nada depende de Math.random: tudo usa mulberry32 com semente fixa.
// O que NÃO está aqui: a interface (modal, HUD, tela final) vive no bloco
// "if (typeof document ...)" de web/game.js e é conferida no Firefox headless.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const {
  BANDS, ROUNDS, START_POP, LOSS_MIN, P_SUCCESS, WISE_BONUS, SOFTEN, EGG_CHANCE, PRIZES,
  getBand, computeEffect, pyRound, selectNext, weightedIndex, mulberry32, resolveRound, comboMult,
  BOSS_VIDA, BOSS_MODS, BOSS_BAND, bossPool, bossSelect, bossFinal,
} = require("../web/game.js");

const RAIZ = path.join(__dirname, "..");
const dados = JSON.parse(fs.readFileSync(path.join(RAIZ, "perguntas.json"), "utf8"));
const QUESTIONS = dados.questions.map((q) => ({ ...q, tier: q.tier ?? dados.category_order.indexOf(q.category) }));
// Pool do jogo normal: a pergunta do golpe final fica no banco, fora do sorteio.
const poolNormal = () => QUESTIONS.map((_, i) => i).filter((i) => !QUESTIONS[i].chefao);

function estado(pop, buffs = {}, streak = 0) {
  return { pop, round: 1, streak, buffs: { shield: false, double: false, wise: false, ...buffs } };
}
const sempre = (v) => () => v; // rng falso: sorte garantida (0) ou azar garantido (0.999)
const melhor = (q) => [q.option_a, q.option_b].find((o) => o.effect === "gain");
const pior = (q) => [q.option_a, q.option_b].find((o) => o.effect === "loss");
const QCONCEITO = QUESTIONS.find((q) => !q.risco);
const QRISCO = QUESTIONS.find((q) => q.risco && !q.chefao);
const QFINAL = QUESTIONS[bossFinal(QUESTIONS)];

// ---------- 1. resolveRound com mods: a perda é uma fração do bando ----------

test("chefão: a perda é fração do bando, não o efeito normal", () => {
  for (const pop of [20, 50, 100, 200]) {
    const res = resolveRound(estado(pop), QFINAL, melhor(QFINAL), sempre(0.999), BOSS_MODS);
    assert.strictEqual(res.success, false, `pop ${pop}: azar garantido deveria falhar`);
    // melhor escolha ainda amortece com SOFTEN (regra antiga, mantida de propósito)
    const esperado = -Math.max(1, pyRound(Math.max(LOSS_MIN, pyRound(pop * BOSS_MODS.lossFrac)) * SOFTEN));
    assert.strictEqual(res.delta, esperado, `pop ${pop}`);
    // e é bem mais do que a perda normal da mesma população
    const normal = resolveRound(estado(pop), QFINAL, melhor(QFINAL), sempre(0.999));
    assert.ok(res.delta < normal.delta, `pop ${pop}: ${res.delta} deveria doer mais que ${normal.delta}`);
  }
});

test("chefão: shield continua cortando a perda pela metade", () => {
  for (const pop of [20, 50, 100, 200]) {
    const sem = resolveRound(estado(pop), QFINAL, melhor(QFINAL), sempre(0.999), BOSS_MODS);
    const com = resolveRound(estado(pop, { shield: true }), QFINAL, melhor(QFINAL), sempre(0.999), BOSS_MODS);
    const esperado = -Math.max(1, pyRound(Math.max(LOSS_MIN, pyRound(pop * BOSS_MODS.lossFrac)) * 0.5 * SOFTEN));
    assert.strictEqual(com.delta, esperado, `pop ${pop}: perda com abrigo`);
    assert.ok(com.delta > sem.delta, `pop ${pop}: com abrigo (${com.delta}) deveria doer menos que ${sem.delta}`);
    assert.ok(Math.abs(com.delta) <= Math.abs(sem.delta) / 2 + 1, `pop ${pop}: abrigo não cortou pela metade`);
    assert.strictEqual(com.used.shield, true, `pop ${pop}: abrigo não foi consumido`);
  }
});

test("chefão: wise continua somando WISE_BONUS na chance", () => {
  const p = BOSS_MODS.pSuccess.gain;
  const limite = Math.min(0.95, p + WISE_BONUS);
  // rng entre p e p+bônus: falha sem o conselho do pombo velho, dá certo com ele.
  const meio = (p + limite) / 2;
  assert.strictEqual(resolveRound(estado(60), QFINAL, melhor(QFINAL), sempre(meio), BOSS_MODS).success, false);
  const com = resolveRound(estado(60, { wise: true }), QFINAL, melhor(QFINAL), sempre(meio), BOSS_MODS);
  assert.strictEqual(com.success, true);
  assert.strictEqual(com.used.wise, true, "conselho não foi consumido");
});

test("chefão: na luta tudo é risco, mesmo pergunta de conceito", () => {
  assert.ok(QCONCEITO, "o banco deveria ter pergunta sem risco");
  assert.strictEqual(resolveRound(estado(40), QCONCEITO, melhor(QCONCEITO), sempre(0.5)).risky, false);
  const naLuta = resolveRound(estado(40), QCONCEITO, melhor(QCONCEITO), sempre(0.999), BOSS_MODS);
  assert.strictEqual(naLuta.risky, true);
  assert.strictEqual(naLuta.success, false, "com mods a melhor escolha pode dar errado");
});

test("chefão: delta nunca é positivo quando success é falso", () => {
  const rng = mulberry32(99);
  for (let n = 0; n < 2000; n++) {
    const pop = 1 + Math.floor(rng() * 300);
    const st = estado(pop, { shield: rng() < 0.5, double: rng() < 0.5, wise: rng() < 0.5 }, Math.floor(rng() * 4));
    const q = QUESTIONS[Math.floor(rng() * QUESTIONS.length)];
    const op = rng() < 0.5 ? melhor(q) : pior(q);
    const res = resolveRound(st, q, op, rng, BOSS_MODS);
    if (!res.success) assert.ok(res.delta < 0, `pop ${pop}: delta ${res.delta} com success falso`);
    else assert.ok(res.delta > 0, `pop ${pop}: delta ${res.delta} com success verdadeiro`);
  }
});

test("chefão: a pior escolha quase nunca dá certo", () => {
  const p = BOSS_MODS.pSuccess.loss;
  assert.ok(p <= 0.15, `chance da pior escolha (${p}) deveria ser baixa`);
  assert.strictEqual(resolveRound(estado(60), QFINAL, pior(QFINAL), sempre(p + 0.01), BOSS_MODS).success, false);
  assert.strictEqual(resolveRound(estado(60), QFINAL, pior(QFINAL), sempre(p - 0.01), BOSS_MODS).success, true);
});

// ---------- 2. resolveRound sem mods: byte a byte o de antes ----------
// Cópia literal da função como ela era antes do chefão (2026-11-30). Se o comportamento
// normal mudar em qualquer canto, a comparação abaixo acusa.
function resolveRoundAntigo(state, question, option, rng) {
  const band = getBand(state.pop);
  const chosenBest = option.effect === "gain";
  const risky = !!question.risco;
  let success = chosenBest;
  if (risky) {
    let p = P_SUCCESS[option.effect];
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
    const base = -computeEffect(state.pop, "loss", band);
    const mult = (state.buffs.shield ? 0.5 : 1) * (chosenBest ? SOFTEN : 1);
    delta = -Math.max(1, pyRound(base * mult));
  }
  const used = { wise: risky && state.buffs.wise, double: success && state.buffs.double, shield: !success && state.buffs.shield };
  return { success, chosenBest, risky, delta, streak, used };
}

test("resolveRound sem mods: idêntico à versão de antes do chefão", () => {
  for (let seed = 0; seed < 200; seed++) {
    const sorteio = mulberry32(seed);
    const pop = 1 + Math.floor(sorteio() * 300);
    const buffs = { shield: sorteio() < 0.5, double: sorteio() < 0.5, wise: sorteio() < 0.5 };
    const streak = Math.floor(sorteio() * 5);
    const q = QUESTIONS[Math.floor(sorteio() * QUESTIONS.length)];
    const op = sorteio() < 0.5 ? melhor(q) : pior(q);
    // Dois rng com a mesma semente: as duas versões veem exatamente o mesmo acaso.
    const novo = resolveRound(estado(pop, buffs, streak), q, op, mulberry32(seed + 1000));
    const velho = resolveRoundAntigo(estado(pop, buffs, streak), q, op, mulberry32(seed + 1000));
    assert.deepStrictEqual(novo, velho, `seed ${seed}`);
  }
});

test("resolveRound: mods ausente, nulo ou undefined não liga a regra do chefão", () => {
  const st = () => estado(50);
  const a = resolveRound(st(), QCONCEITO, melhor(QCONCEITO), sempre(0.999));
  const b = resolveRound(st(), QCONCEITO, melhor(QCONCEITO), sempre(0.999), undefined);
  const c = resolveRound(st(), QCONCEITO, melhor(QCONCEITO), sempre(0.999), null);
  assert.deepStrictEqual(b, a);
  assert.deepStrictEqual(c, a);
  assert.strictEqual(a.success, true, "pergunta de conceito com a melhor escolha sempre dá certo");
});

// ---------- 3. O pool do chefão ----------

test("pool do chefão: toda pergunta tem bloco risco", () => {
  for (const i of bossPool(QUESTIONS, poolNormal())) {
    assert.ok(QUESTIONS[i].risco, `${QUESTIONS[i].id} entrou na luta sem risco`);
    assert.ok(QUESTIONS[i].chefao_ok, `${QUESTIONS[i].id} entrou na luta sem chefao_ok`);
  }
  assert.ok(bossPool(QUESTIONS, poolNormal()).length >= 2, "pool do chefão pequeno demais");
});

test("pool do chefão: pool vazio cai no banco inteiro em vez de quebrar", () => {
  const cheio = bossPool(QUESTIONS, []);
  assert.ok(cheio.length > 0);
  for (const i of cheio) assert.ok(QUESTIONS[i].risco && QUESTIONS[i].chefao_ok, QUESTIONS[i].id);
  // Pool só com perguntas que não servem: também cai no banco inteiro.
  const inutil = poolNormal().filter((i) => !QUESTIONS[i].chefao_ok);
  assert.deepStrictEqual(bossPool(QUESTIONS, inutil), cheio);
});

test("bossSelect: sempre pergunta com risco, e tira do pool da partida", () => {
  for (let seed = 0; seed < 300; seed++) {
    const rng = mulberry32(seed);
    const pool = poolNormal();
    const antes = pool.length;
    for (let golpe = 1; golpe <= 2; golpe++) {
      const i = bossSelect(QUESTIONS, pool, rng);
      assert.ok(QUESTIONS[i].risco, `seed ${seed}: ${QUESTIONS[i].id} sem risco`);
      assert.ok(QUESTIONS[i].chefao_ok, `seed ${seed}: ${QUESTIONS[i].id} sem chefao_ok`);
      assert.ok(!pool.includes(i), `seed ${seed}: pergunta continuou no pool`);
    }
    assert.strictEqual(pool.length, antes - 2);
  }
});

test("bossSelect: aguenta a partida inteira já gasta (repete em vez de quebrar)", () => {
  const rng = mulberry32(7);
  const pool = []; // a pessoa viu todas as perguntas
  for (let n = 0; n < 50; n++) {
    const i = bossSelect(QUESTIONS, pool, rng);
    assert.ok(QUESTIONS[i].risco && QUESTIONS[i].chefao_ok);
  }
});

test("golpe final: é sempre a pergunta marcada com chefao, e ela tem risco", () => {
  const i = bossFinal(QUESTIONS);
  assert.ok(i >= 0, "nenhuma pergunta com chefao: true no banco");
  assert.strictEqual(QUESTIONS[i].chefao, true);
  assert.ok(QUESTIONS[i].risco, "a pergunta do golpe final precisa de risco");
});

test("a pergunta do chefão não vaza para o sorteio normal", () => {
  const pool = poolNormal();
  assert.ok(!pool.includes(bossFinal(QUESTIONS)), "q do chefão dentro do pool normal");
  // 100 partidas de 12 rodadas: ela nunca sai.
  for (let seed = 0; seed < 100; seed++) {
    const rng = mulberry32(seed);
    const p = poolNormal();
    const lastRound = {};
    let pop = START_POP;
    for (let r = 1; r <= Math.min(ROUNDS, QUESTIONS.length); r++) {
      const i = selectNext(QUESTIONS, p, r, lastRound, getBand(pop), rng);
      assert.ok(!QUESTIONS[i].chefao, `seed ${seed} rodada ${r}: sorteou a pergunta do chefão`);
      pop = Math.min(300, pop + 10);
    }
  }
});

// ---------- 4. Vida do chefão e balanço da luta ----------

// Partida completa jogando sempre a melhor escolha: 12 rodadas normais (com ovo surpresa,
// como a interface faz) e depois os três golpes. Espelha o laço de web/game.js.
function partidaCompleta(seed, mods = BOSS_MODS) {
  const rng = mulberry32(seed);
  const state = estado(START_POP);
  const pool = poolNormal();
  const lastRound = {};
  const rounds = Math.min(ROUNDS, QUESTIONS.length);

  for (let r = 1; r <= rounds && state.pop > 0; r++) {
    const q = QUESTIONS[selectNext(QUESTIONS, pool, r, lastRound, getBand(state.pop), rng)];
    rng(); // a interface sorteia a ordem das opções
    const res = resolveRound(state, q, melhor(q), rng);
    state.pop = Math.max(0, state.pop + res.delta);
    state.streak = res.streak;
    for (const k of Object.keys(res.used)) if (res.used[k]) state.buffs[k] = false;
    if (state.pop > 0 && res.chosenBest && rng() < EGG_CHANCE) {
      const premio = PRIZES[weightedIndex(PRIZES.map((p) => p.weight), rng)];
      if (premio.id === "brood") state.pop += Math.max(2, pyRound(state.pop * 0.15));
      else state.buffs[premio.id] = true;
    }
  }
  if (state.pop <= 0) return { chegou: false, venceu: false, golpes: 0 };

  let vida = BOSS_VIDA;
  let golpes = 0;
  for (let stage = 1; stage <= BOSS_VIDA; stage++) {
    const i = stage === BOSS_VIDA ? bossFinal(QUESTIONS) : bossSelect(QUESTIONS, pool, rng);
    const q = QUESTIONS[i];
    assert.ok(q.risco, `golpe ${stage}: ${q.id} sem risco`);
    rng();
    const res = resolveRound(state, q, melhor(q), rng, mods);
    golpes += 1;
    state.pop = Math.max(0, state.pop + res.delta);
    state.streak = res.streak;
    for (const k of Object.keys(res.used)) if (res.used[k]) state.buffs[k] = false;
    if (res.chosenBest && res.success) vida -= 1;
    if (state.pop <= 0) return { chegou: true, venceu: false, golpes, morreu: true };
  }
  return { chegou: true, venceu: vida <= 0, golpes, pop: state.pop };
}

test("luta: os três golpes acontecem, mesmo errando", () => {
  // Azar garantido nos três golpes: a luta vai até o fim e o chefão sai inteiro.
  const mods = { pSuccess: { gain: 0, loss: 0 }, lossFrac: 0.01 };
  const r = partidaCompleta(1, mods);
  assert.strictEqual(r.chegou, true);
  assert.strictEqual(r.golpes, BOSS_VIDA);
  assert.strictEqual(r.venceu, false);
});

test("luta: sorte garantida nos três golpes derrota o chefão", () => {
  const mods = { pSuccess: { gain: 1, loss: 1 }, lossFrac: 0.5 };
  assert.strictEqual(partidaCompleta(1, mods).venceu, true);
  assert.strictEqual(partidaCompleta(42, mods).venceu, true);
});

// Varredura de calibragem. A varredura de verdade (10 000 partidas) ficou no relatório do lote:
// ~19,3% de vitória com pSuccess.gain = 0,57. Aqui vai uma amostra menor e uma faixa larga,
// para a suíte não ficar lenta nem instável — a faixa de projeto é 15%–25%.
test("calibragem: entre 10% e 30% de vitórias jogando sempre a melhor escolha", () => {
  const N = 2000;
  let venceu = 0;
  let chegou = 0;
  for (let seed = 1; seed <= N; seed++) {
    const r = partidaCompleta(seed);
    if (r.chegou) chegou += 1;
    if (r.venceu) venceu += 1;
  }
  const taxa = (venceu / N) * 100;
  assert.ok(chegou > N * 0.9, `só ${chegou}/${N} partidas chegaram na luta`);
  assert.ok(taxa >= 10 && taxa <= 30, `taxa de vitória ${taxa.toFixed(2)}% fora de 10%–30%`);
});

// ---------- 5. Constantes ----------

test("constantes do chefão", () => {
  assert.strictEqual(BOSS_VIDA, 3);
  assert.ok(BOSS_MODS.pSuccess.gain > BOSS_MODS.pSuccess.loss);
  assert.ok(BOSS_MODS.lossFrac > 0 && BOSS_MODS.lossFrac <= 1);
  // A banda da luta puxa para as perguntas mais difíceis do banco.
  assert.ok(BOSS_BAND.tier_center >= BANDS[BANDS.length - 1].tier_center);
});
