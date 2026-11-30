"use strict";
// Teste "golden" das regras do jogo. Rodar: node --test testes/
// Não depende de Math.random: tudo usa mulberry32 com semente fixa.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const {
  BANDS, ROUNDS, START_POP, getBand, computeEffect, pyRound,
  selectNext, mulberry32, resolveRound, comboMult,
} = require("../web/game.js");

const RAIZ = path.join(__dirname, "..");
const dados = JSON.parse(fs.readFileSync(path.join(RAIZ, "perguntas.json"), "utf8"));
// Mesmo preenchimento de tier que o jogo faz ao carregar as perguntas.
// O filtro de `chefao` congela as 12 rodadas normais: perguntas do chefão (campo
// `chefao: true`, adicionado depois de 2026-11-30) nunca entram no banco normal.
// Com o banco original de 48 perguntas o filtro não muda nada.
const QUESTIONS = dados.questions.filter((q) => !q.chefao).map((q) => ({ ...q, tier: q.tier ?? dados.category_order.indexOf(q.category) }));
const MIN_GAP = 3; // espelha a constante (não exportada) de web/game.js
const LOSS_MIN = 2; // idem

// Reproduz o laço de uma partida usando só as funções de regras exportadas.
// NÃO simula o ovo surpresa nem a subida de faixa: são interface (web/game.js,
// bloco "if (typeof document ...)"). Não é esquecimento: o golden test cobre só
// o balanço das rodadas normais.
// Políticas: "best" (sempre a opção gain), "worst" (sempre a loss),
// "alterna" (gain nas rodadas ímpares, loss nas pares).
function simula(seed, politica) {
  const rng = mulberry32(seed);
  const state = {
    pop: START_POP, round: 0, streak: 0, maxStreak: 0, bestChoices: 0,
    buffs: { shield: false, double: false, wise: false },
  };
  const rounds = Math.min(ROUNDS, QUESTIONS.length);
  const pool = QUESTIONS.map((_, i) => i);
  const lastRound = {};
  const perguntas = [];
  while (state.pop > 0 && state.round < rounds) {
    state.round += 1;
    const band = getBand(state.pop);
    const i = selectNext(QUESTIONS, pool, state.round, lastRound, band, rng);
    const q = QUESTIONS[i];
    perguntas.push(q.id);
    const queroGain = politica === "best" || (politica === "alterna" && state.round % 2 === 1);
    const opcao = [q.option_a, q.option_b].find((o) => (o.effect === "gain") === queroGain);
    const res = resolveRound(state, q, opcao, rng);
    state.pop = Math.max(0, state.pop + res.delta);
    state.streak = res.streak;
    state.maxStreak = Math.max(state.maxStreak, state.streak);
    if (res.chosenBest) state.bestChoices += 1;
    for (const k of Object.keys(res.used)) if (res.used[k]) state.buffs[k] = false;
  }
  return { pop: state.pop, round: state.round, maxStreak: state.maxStreak, bestChoices: state.bestChoices, perguntas };
}

// ---------- 1. Partida determinística ----------
// Estes números foram gravados do comportamento do jogo em 2026-11-30, antes do
// chefão. Se um deles mudar, o balanço das 12 rodadas mudou e os dados novos não
// são mais comparáveis com as ~250 partidas do relatório. Não atualize o número
// sem saber por quê.
const BEST = { pop: 141, round: 12, maxStreak: 12, bestChoices: 12 };
const WORST_MORTO = { pop: 0, round: 2, maxStreak: 0, bestChoices: 0 };
const GOLDEN = [
  [1, "best", { ...BEST, perguntas: ["q32","q01","q48","q38","q13","q30","q36","q11","q47","q18","q19","q08"] }],
  [42, "best", { ...BEST, perguntas: ["q31","q26","q47","q33","q03","q09","q36","q45","q14","q40","q23","q10"] }],
  [123, "best", { ...BEST, perguntas: ["q36","q04","q07","q46","q33","q39","q35","q12","q31","q45","q10","q21"] }],
  [2026, "best", { ...BEST, perguntas: ["q28","q29","q45","q26","q04","q37","q36","q09","q03","q22","q08","q13"] }],
  [1, "worst", { ...WORST_MORTO, perguntas: ["q32","q01"] }],
  [42, "worst", { ...WORST_MORTO, perguntas: ["q31","q26"] }],
  [123, "worst", { ...WORST_MORTO, perguntas: ["q36","q04"] }],
  [2026, "worst", { ...WORST_MORTO, perguntas: ["q28","q29"] }],
  // "alterna" exercita acaso, combo quebrado e faixas misturadas: sensível a mais regras.
  [1, "alterna", { pop: 0, round: 8, maxStreak: 1, bestChoices: 4, perguntas: ["q32","q01","q48","q38","q13","q30","q36","q25"] }],
  [42, "alterna", { pop: 0, round: 8, maxStreak: 1, bestChoices: 4, perguntas: ["q31","q26","q47","q33","q03","q13","q35","q45"] }],
  [123, "alterna", { pop: 0, round: 8, maxStreak: 1, bestChoices: 4, perguntas: ["q36","q04","q07","q46","q33","q35","q45","q25"] }],
  [2026, "alterna", { pop: 4, round: 12, maxStreak: 1, bestChoices: 6, perguntas: ["q28","q29","q45","q26","q04","q46","q34","q10","q02","q33","q20","q03"] }],
];

for (const [seed, politica, esperado] of GOLDEN) {
  test(`golden: seed ${seed}, política ${politica}`, () => {
    assert.deepStrictEqual(simula(seed, politica), esperado);
  });
}

test("golden: mesma seed duas vezes dá a mesma partida", () => {
  assert.deepStrictEqual(simula(7, "alterna"), simula(7, "alterna"));
});

// ---------- 2. pyRound ----------
// Arredondamento bancário como o round() do Python (.5 vai pro par).
// Negativos: a implementação usa floor, então -0.5 -> 0, -1.5 -> -2, -2.5 -> -2
// (= Python: round(-0.5) == 0 [-0.0], round(-1.5) == -2, round(-2.5) == -2).
// Nada esquisito: bate com o Python (o único detalhe é que Python dá -0.0 e aqui sai 0).
test("pyRound: .5 vai pro par", () => {
  assert.strictEqual(pyRound(0.5), 0);
  assert.strictEqual(pyRound(1.5), 2);
  assert.strictEqual(pyRound(2.5), 2);
  assert.strictEqual(pyRound(3.5), 4);
});

test("pyRound: negativos e não-.5", () => {
  assert.strictEqual(pyRound(-0.5), 0);
  assert.strictEqual(pyRound(-1.5), -2);
  assert.strictEqual(pyRound(-2.5), -2);
  assert.strictEqual(pyRound(-0.4), 0);
  assert.strictEqual(pyRound(-0.6), -1);
  assert.strictEqual(pyRound(0.4), 0);
  assert.strictEqual(pyRound(0.6), 1);
});

// ---------- 3. selectNext ----------
test("selectNext: índice válido, pool encolhe 1 por chamada, sem repetir", () => {
  const rng = mulberry32(5);
  const pool = QUESTIONS.map((_, i) => i);
  const lastRound = {};
  const vistos = new Set();
  for (let r = 1; r <= QUESTIONS.length; r++) {
    const antes = pool.length;
    const i = selectNext(QUESTIONS, pool, r, lastRound, getBand(START_POP), rng);
    assert.ok(Number.isInteger(i) && i >= 0 && i < QUESTIONS.length);
    assert.strictEqual(pool.length, antes - 1);
    assert.ok(!pool.includes(i));
    assert.ok(!vistos.has(i), "pergunta repetida");
    vistos.add(i);
  }
  assert.strictEqual(pool.length, 0);
});

// Comportamento real: se alguém é elegível (categoria fora do MIN_GAP), a escolha
// sai só dos elegíveis. Se ninguém é, cai no fallback: a categoria mais antiga
// do pool. Confere cada escolha de 100 partidas contra o estado de antes dela.
test("selectNext: respeita MIN_GAP quando há folga; senão usa a categoria mais antiga", () => {
  for (let seed = 0; seed < 100; seed++) {
    const rng = mulberry32(seed);
    const pool = QUESTIONS.map((_, i) => i);
    const lastRound = {};
    let pop = START_POP;
    for (let r = 1; r <= 12; r++) {
      const last = (i) => lastRound[QUESTIONS[i].category] ?? -999;
      const elegiveis = pool.filter((i) => last(i) <= r - MIN_GAP);
      const maisAntigo = Math.min(...pool.map(last));
      const antesDaEscolha = Object.fromEntries(pool.map((i) => [i, last(i)]));
      const i = selectNext(QUESTIONS, pool, r, lastRound, getBand(pop), rng);
      if (elegiveis.length) {
        assert.ok(elegiveis.includes(i), `seed ${seed} rodada ${r}: fora dos elegíveis`);
      } else {
        assert.strictEqual(antesDaEscolha[i], maisAntigo, `seed ${seed} rodada ${r}: fallback não pegou a mais antiga`);
      }
      pop = Math.min(300, pop + 10); // varia a faixa ao longo da partida
    }
  }
});

test("selectNext: fallback pela categoria mais antiga (banco sintético)", () => {
  const qs = [{ category: "A", tier: 1 }, { category: "B", tier: 1 }, { category: "C", tier: 1 }];
  // Rodada 5, gap 3: elegível exige última rodada <= 2. Aqui ninguém é
  // (A=4, B=3, C=4), então vale a mais antiga: B.
  const i = selectNext(qs, [0, 1, 2], 5, { A: 4, B: 3, C: 4 }, BANDS[0], mulberry32(1));
  assert.strictEqual(qs[i].category, "B");
  // Com folga, só o elegível sai: C (rodada 2) é o único com distância >= 3.
  const j = selectNext(qs, [0, 1, 2], 5, { A: 4, B: 3, C: 2 }, BANDS[0], mulberry32(1));
  assert.strictEqual(qs[j].category, "C");
});

test("selectNext: pool de um elemento devolve esse elemento", () => {
  const pool = [17];
  const i = selectNext(QUESTIONS, pool, 1, {}, BANDS[0], mulberry32(3));
  assert.strictEqual(i, 17);
  assert.deepStrictEqual(pool, []);
});

// ---------- 4. computeEffect e faixas ----------
test("getBand: limites das faixas", () => {
  assert.strictEqual(getBand(0).name, "ninho");
  assert.strictEqual(getBand(19).name, "ninho");
  assert.strictEqual(getBand(20).name, "bando");
  assert.strictEqual(getBand(60).name, "colônia");
  assert.strictEqual(getBand(150).name, "metrópole");
  assert.strictEqual(getBand(9999).name, "metrópole");
});

test("computeEffect: ganho >= 1, perda <= -LOSS_MIN (já negativa)", () => {
  for (let pop = 1; pop <= 500; pop++) {
    const band = getBand(pop);
    assert.ok(computeEffect(pop, "gain", band) >= 1, `ganho pop ${pop}`);
    assert.ok(computeEffect(pop, "loss", band) <= -LOSS_MIN, `perda pop ${pop}`);
  }
});

test("computeEffect: bando grande cresce proporcionalmente menos", () => {
  const g10 = computeEffect(10, "gain", getBand(10)) / 10;
  const g200 = computeEffect(200, "gain", getBand(200)) / 200;
  assert.ok(g200 < g10, `${g200} deveria ser < ${g10}`);
});

// ---------- 5. comboMult ----------
test("comboMult", () => {
  assert.strictEqual(comboMult(0), 1);
  assert.strictEqual(comboMult(1), 1);
  assert.strictEqual(comboMult(2), 1.5);
  assert.strictEqual(comboMult(3), 2);
  assert.strictEqual(comboMult(10), 2);
});

// ---------- 6. Sanidade do banco de perguntas ----------
test("banco: ids únicos e campos obrigatórios", () => {
  const ids = new Set();
  for (const q of dados.questions) {
    assert.ok(q.id && !ids.has(q.id), `id repetido/ausente: ${q.id}`);
    ids.add(q.id);
    assert.ok(q.category, `${q.id}: sem category`);
    assert.ok(q.scenario, `${q.id}: sem scenario`);
    assert.ok(Array.isArray(q.feedback) && q.feedback.length > 0, `${q.id}: feedback vazio`);
  }
});

test("banco: exatamente uma opção gain e uma loss", () => {
  for (const q of dados.questions) {
    const efeitos = [q.option_a?.effect, q.option_b?.effect].sort();
    assert.deepStrictEqual(efeitos, ["gain", "loss"], `${q.id}: efeitos ${efeitos}`);
  }
});

test("banco: risco tem azar e sorte", () => {
  for (const q of dados.questions.filter((x) => x.risco)) {
    assert.ok(q.risco.azar, `${q.id}: risco sem azar`);
    assert.ok(q.risco.sorte, `${q.id}: risco sem sorte`);
  }
});

test("banco: category está em category_order", () => {
  for (const q of dados.questions) {
    assert.ok(dados.category_order.includes(q.category), `${q.id}: categoria fora da ordem: ${q.category}`);
  }
});

test("banco: imagens existem em web/", () => {
  for (const q of dados.questions.filter((x) => x.imagem)) {
    assert.ok(fs.existsSync(path.join(RAIZ, "web", q.imagem)), `${q.id}: imagem ausente ${q.imagem}`);
  }
});
