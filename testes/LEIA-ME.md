# Testes das regras

Rodar, na raiz do projeto (precisa só do Node, sem instalar nada): `node --test testes/*.test.js`
(no Node 22 `node --test testes/` falha, por tratar a pasta como módulo; `node --test` sem argumento também acha o arquivo).

`regras.test.js` é um teste "golden": joga partidas inteiras com sementes fixas (`mulberry32`) e compara com os números gravados em 2026-11-30, antes do chefão.
Se um número mudar, o balanço das 12 rodadas mudou e as partidas novas deixam de ser comparáveis com as ~250 do relatório.
Não atualize o número esperado sem saber por quê. O teste ignora perguntas com `chefao: true`; ovo surpresa e subida de faixa (interface) não entram.
Também confere `pyRound`, `selectNext`, `computeEffect`, `comboMult` e a sanidade do `perguntas.json`.
