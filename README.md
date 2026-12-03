# Jogo do Pombo

Você é um pombo cuidando do bando numa cidade. A cada rodada aparece uma situação
(o bem-te-vi de olho no ninho, salgadinho na faixa de ônibus, forro do mercado ou
marquise da biblioteca?) e duas escolhas: uma faz o bando crescer, a outra encolher.
Depois de escolher, o pombo explica o porquê, sempre com um conceito de **ecologia
de populações**: pirâmide etária, natalidade, mortalidade, capacidade de suporte,
regulação dependente da densidade, metapopulações, nicho e sinantropia.

Tem **ranking**: você entra com um nome e uma palavra-chave (que não é senha de verdade — se
esquecer, escolhe outro nome e segue o jogo), e o seu melhor bando aparece num placar que todo
mundo vê. Dá pra jogar sem nome, só não entra no placar. Nome parado há 3 meses é apagado.

E tem o **Gavião Fantasma**: um chefão raro, sorteado pelo servidor, que aparece em média a cada
17 partidas e no máximo a cada 25 (mais a regra de que, se ninguém o vê há 3 dias, a próxima
partida é dele). Quem o encontra enfrenta três golpes depois da última rodada, e quem derrota
entra num mural à parte. Sobreviver não basta: cada golpe só tira vida do Gavião quando a boa
escolha dá certo, então jogando bem dá pra vencer em ~19% das vezes.

Trabalho da faculdade (ESALQ/USP).

**Jogar:** https://robin-ud.github.io/pombaiera/ — funciona no celular, dá para
instalar como app e roda offline.

## Terminal

Também tem a versão de terminal, em Python puro:

```bash
python3 jogo_pombo.py                 # 12 rodadas sorteadas do banco
python3 jogo_pombo.py --rounds 5      # partida curta
python3 jogo_pombo.py --seed 42       # mesma ordem sempre
python3 jogo_pombo.py --auto best     # teste: sempre a melhor escolha
```

## Arquivos

- `perguntas.json` — as perguntas, por categoria (fonte única)
  - campo opcional `"imagem": "img/arquivo.webp"`: ilustração mostrada acima do cenário (ex.: q01, duelo pombo × bem-te-vi)
- `gerar_perguntas_js.py` — gera `web/perguntas.js` a partir do JSON; rode de novo depois de editar
- `web/` — o jogo web (HTML/CSS/JS sem framework, PWA), publicado pelo GitHub Pages a cada push
- `web/img/` — ilustrações em webp; imagem nova também entra no `FILES` do `web/sw.js` (senão não abre offline)
  - desenhos do grupo: `pombo` (narrador e tela inicial), `pombo-joinha`/`pombo-bravo` (narram o resultado bom/ruim
    e a tela final), `filhote` (ovo surpresa), `pombo-boxeador` (subida de faixa), `duelo` (q01), `parque`
  - `logo` — a logo do jogo ("O JOGO DO POMBO", com o pombo dentro do Ó final); os ícones do app em
    `web/icons/` são o pombo recortado dessa logo, achatado contra o fundo `#16292e`. O `icon-maskable-512.png`
    deixa ~10% de margem de cada lado, senão o Android corta o bico ao recortar no formato dele
  - `cenario-dia`, `cenario-tarde`, `cenario-por-do-sol` — fundo da tela inicial (sempre o dia) e da partida, **gerados por IA** (dizer no
    relatório); o dia passa a cada terço das rodadas
- `web/ranking.js` — placar e tela de entrada; fala com o Supabase só por funções, nunca com as tabelas
- `metricas/` — métricas anônimas de partida no Supabase (sem dado pessoal); veja o `LEIA-ME.md`
  - `ranking.sql` — tabelas e funções do placar e do chefão; cole no SQL Editor, pode rodar de novo
  - `testar_ranking.py` — confere, com a chave pública, que ela NÃO lê o banco e que não dá pra
    forjar pontuação nem façanha do chefão
- `testes/` — `node --test testes/*.test.js`; congela o balanço das 12 rodadas para o chefão não
  estragar a comparação com as partidas já coletadas
- O nome do jogador **nunca** entra em `public.events`: placar e métricas são dois mundos que não
  se cruzam, senão a promessa de "nada pessoal" deixaria de ser verdade
- `Perguntas jogo do pombo.md` — o texto original das perguntas
