[English](README.md) · [Español](README.es.md) · **Português** · [Français](README.fr.md) · [Русский](README.ru.md) · [العربية](README.ar.md)&lrm; · [हिन्दी](README.hi.md)<br>
[简体中文](README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Tiếng Việt](README.vi.md) · [ไทย](README.th.md) · [Bahasa Indonesia](README.id.md)

# DharmaTube

**Selecionar o essencial e derrubar as barreiras da informação e da língua.**

O DharmaTube (**https://dharmatube.tv**) reúne, organiza e traduz para outras línguas ensinamentos budistas do YouTube, de todas as tradições e em todas as línguas, para que qualquer pessoa que queira aprender o Dharma encontre as palestras que vale a pena ouvir, e as compreenda.

![A página inicial do DharmaTube](docs/screenshot.png)

## Construa uma biblioteca para a sua própria fé

Publicamos a arquitetura e o design do DharmaTube para que qualquer pessoa possa construir uma biblioteca como esta segundo a sua própria fé. O DharmaTube é a primeira construída sobre essa base. A sua pode ser o JesusTube, ou um tube só seu.

Cada tradição tem ensinamentos que merecem ser guardados e transmitidos: sermões, palestras, aulas, cânticos e orações, gravados pelas suas comunidades ao longo de muitos anos. Boa parte disso está no YouTube, dispersa, e só a ouve quem fala a língua em que foi gravada. A partir de agora, cada religião e cada escola pode deixar um material precioso, que seja guardado e transmitido aos tempos que virão.

Você recebe o sistema completo e em funcionamento: uma lista de canais que alimenta um pipeline de dados, um site na Cloudflare, pesquisa por significado, títulos e legendas traduzidos para a língua de quem lê, um curador com IA que cita as suas fontes, acesso para agentes de IA e limites que mantêm os custos baixos. Você traz o que só a sua tradição pode trazer: os seus canais, o que entra na biblioteca e o que não entra, as suas escolas e as suas palavras, e um nome próprio. Hoje isso ainda não é uma simples configuração: alguns termos budistas do DharmaTube continuam escritos no código. [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (em inglês) lista cada arquivo a alterar, na ordem certa, e o mínimo com que se pode começar.

Tubes já construídos sobre essa base:

- **DharmaTube** (https://dharmatube.tv): ensinamentos budistas de diversas tradições e línguas.

Se você está construindo um, abra uma issue “I am building a tube”, e nós o acrescentaremos aqui quando estiver online.

## Por que fizemos o DharmaTube

Nunca houve tantos ensinamentos budistas ao alcance como hoje. O YouTube tem bem mais de um milhão deles, de todas as tradições e em todas as línguas. Mas, para quem quer aprender, eles estão dispersos: as boas palestras ficam enterradas sob o que o algoritmo de recomendação prefere, e por melhor que ensine um mestre de meditação birmanês ou um khenpo tibetano, quem não fala a língua dele nunca chega a ouvi-lo.

Queremos que todos os que desejam aprender o Dharma, seja qual for a língua que falem e a tradição por onde comecem, possam encontrar os ensinamentos que vale a pena ouvir, e compreendê-los. O DharmaTube não ensina, nem fala em nome de nenhum mestre. O que fazemos é encontrar bons ensinamentos, organizá-los, traduzi-los e levá-los a quem os procura.

A longo prazo, esperamos que nem a língua nem a escola fiquem entre uma pessoa e o Dharma: que alguém possa ouvir, na sua própria língua, como mestres de todo o mundo explicam o mesmo texto.

## Por que é aberto, e o que igualdade significa aqui

Há duas razões. A primeira é esta biblioteca. Os ensinamentos pertencem aos mestres e às comunidades que os transmitem, e o trabalho de reuni-los é grande demais para um só grupo. Por isso, o seu código, a sua lista de canais, as perguntas que decidem que canais entram nela e o glossário que mantém nomes e termos iguais entre as línguas são abertos, para qualquer pessoa usar, corrigir e ampliar. A segunda é que a forma como ela é construída pertence a todos: qualquer fé pode usar a arquitetura e o design para construir uma biblioteca própria.

Aqui, igualdade significa quatro coisas simples.

- **Não publicamos pontuação nem classificação de nenhum canal.** Um canal está na lista ou não está. Cada canal é atribuído a uma tradição e escola e a um tipo de conteúdo. Um pequeno mosteiro que ensina em birmanês é avaliado pelo mesmo critério que um grande canal em inglês.
- **Muitas línguas lado a lado.** A lista tem canais em mais de 40 línguas, de quase 60 países e regiões. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) mostra todas em ordem alfabética; uma língua com dois canais aparece da mesma forma que uma com oitocentos.
- **Cada tradição nos seus próprios termos.** As escolas são descritas como elas mesmas se descrevem, os reconhecimentos contestados aparecem lado a lado, e onde as tradições divergem a IA apresenta cada visão com a sua fonte e não decide entre elas.
- **Um bem comum.** A lista cresce graças às pessoas que conhecem cada língua e cada tradição, e o que qualquer pessoa acrescenta continua aberto a todos da mesma forma.

O site ainda tem de escolher que palestras aparecem primeiro numa página. Na maior parte das vezes, essa escolha diz respeito a uma única palestra e a quem a ouve: se está completa, se vale a pena ouvi-la de novo, se é uma boa palestra para começar. O número de visualizações não conta, e nenhum canal pode ocupar uma lista inteira. O site em funcionamento também dá um pequeno impulso com base num valor interno de trabalho por canal, que não é publicado. [`docs/STANDARD.md`](docs/STANDARD.md) (em inglês) explica o que é esse valor, e uma biblioteca construída a partir da lista publicada trata todos os canais da mesma forma.

## Participe

Não é preciso saber programar para ajudar.

- **Cuide de uma língua que conheça.** Sugira os canais que faltam, verifique os que estão na lista, corrija as palavras e os nomes do glossário nessa língua, revise os textos do site nessa língua. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) lista todas as línguas; abra uma issue “Help with a language” e o seu nome aparecerá em [`CONTRIBUTORS.md`](CONTRIBUTORS.md) sob essa língua. Uma tradução desta página para outra língua, ou uma correção a esta, também é bem-vinda, nessa issue ou num pull request.
- **Sugira um canal**, sobretudo numa língua ou tradição que ainda não está na lista: uma issue “Suggest a channel” com o link, quem mantém o canal e o motivo para ele estar na lista.
- **Corrija o glossário**: termos, textos e nomes de mestres em cada língua ([`glossary/`](glossary)).
- **Compartilhe transcrições que você tem o direito de compartilhar.** Muitas palestras ainda não têm transcrição, e sem ela não há tradução. Esse é o principal trabalho daqui em diante, uma língua de cada vez.
- **Informe um problema**: uma etiqueta ou tradução errada, um vídeo ou canal que não deveria estar na lista, um bug.
- **Código**: pull requests são bem-vindos.

[`CONTRIBUTING.md`](CONTRIBUTING.md) (em inglês) explica como funciona cada uma dessas formas de ajudar. O dono de um canal que queira retirá-lo do DharmaTube pode escrever para hello@dharmatube.tv. Problemas de segurança vão para o mesmo endereço, não para uma issue.

## Licenças

Qualquer pessoa pode usar, adaptar e executar o DharmaTube, para qualquer fim, e o que acrescentar continua aberto a todos da mesma forma. É por isso que o código está sob a AGPL-3.0-or-later ([`LICENSE`](LICENSE)) e a lista de canais, o padrão e o glossário sob a CC BY-SA 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). O nome e o logotipo do DharmaTube não estão licenciados.

## Mais

O que há no repositório, como executá-lo localmente, como publicar a sua própria versão, custos e testes: no [`README.md`](README.md) em inglês. Para construir uma biblioteca para outra fé: [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (em inglês). O site: https://dharmatube.tv

Esta página é um primeiro rascunho traduzido do inglês; correções de quem conhece português são bem-vindas.
