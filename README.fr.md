[English](README.md) · [Español](README.es.md) · [Português](README.pt.md) · **Français** · [Русский](README.ru.md) · [العربية](README.ar.md)&lrm; · [हिन्दी](README.hi.md)<br>
[简体中文](README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Tiếng Việt](README.vi.md) · [ไทย](README.th.md) · [Bahasa Indonesia](README.id.md)

# DharmaTube

**Dégager l'essentiel, et faire tomber les barrières de l'information et de la langue.**

DharmaTube (**https://dharmatube.tv**) rassemble des enseignements bouddhistes trouvés sur YouTube, de toutes les traditions et dans toutes les langues, les met en ordre et les traduit dans d'autres langues, pour que toute personne qui veut apprendre le Dharma puisse trouver les enseignements qui méritent d'être écoutés, et les comprendre.

![La page d'accueil de DharmaTube](docs/screenshot.png)

## Construisez une bibliothèque pour votre propre foi

Nous publions l'architecture et la conception de DharmaTube pour que chacun puisse construire une bibliothèque semblable selon sa propre foi. DharmaTube est la première bibliothèque construite sur cette base. La vôtre peut être JesusTube, ou un tube bien à vous.

Chaque tradition a des enseignements qui méritent d'être conservés et transmis : sermons, causeries, conférences, chants et prières, enregistrés par ses communautés au fil de longues années. Une grande partie se trouve sur YouTube, dispersée, et n'est entendue que par ceux qui en parlent la langue. Dès aujourd'hui, chaque religion et chaque école peut laisser un matériau précieux, conservé et transmis aux temps à venir.

Vous recevez le système complet, en état de marche : une liste de chaînes qui alimente un pipeline de traitement, un site sur Cloudflare, une recherche par le sens, des titres et sous-titres traduits dans la langue du lecteur, un curateur IA qui cite ses sources, un accès pour les agents IA, et des limites qui gardent les coûts bas. Vous apportez ce que seule votre tradition peut apporter : ses chaînes, ce qui a sa place dans la bibliothèque et ce qui ne l'a pas, ses écoles et ses mots, et un nom bien à elle. Ce n'est pas encore un simple réglage : certains termes bouddhistes de DharmaTube sont encore écrits dans le code. [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (en anglais) donne la liste de chaque fichier à modifier, dans l'ordre, et indique avec quel minimum on peut commencer.

Les tubes construits jusqu'ici sur cette base :

- **DharmaTube** (https://dharmatube.tv) : enseignements bouddhistes, toutes traditions et toutes langues confondues.

Si vous en construisez un, ouvrez une issue « I am building a tube », et nous l'ajouterons ici quand il sera en ligne.

## Pourquoi nous l'avons fait

Jamais autant d'enseignements bouddhistes n'ont été à portée de main qu'aujourd'hui. YouTube en compte bien plus d'un million, de toutes les traditions et dans toutes les langues. Mais pour qui veut apprendre, ils sont dispersés : les bons enseignements restent enfouis sous ce que préfère l'algorithme de recommandation, et un maître de méditation birman ou un khenpo tibétain a beau très bien enseigner, ceux qui ne parlent pas sa langue ne l'entendent jamais.

Nous voulons que toute personne qui souhaite apprendre le Dharma, quelle que soit sa langue et quelle que soit la tradition par laquelle elle commence, puisse trouver les enseignements qui méritent d'être écoutés, et les comprendre. DharmaTube n'enseigne pas, et ne parle au nom d'aucun maître. Ce que nous faisons, c'est trouver de bons enseignements, les mettre en ordre, les traduire et les apporter à ceux qui les cherchent.

À long terme, nous espérons que ni la langue ni l'école ne se dresseront entre une personne et le Dharma : que chacun pourra entendre, dans sa propre langue, comment des maîtres du monde entier expliquent un même texte.

## Pourquoi c'est ouvert, et ce que l'égalité veut dire ici

Il y a deux raisons. La première, c'est cette bibliothèque. Les enseignements appartiennent aux maîtres et aux communautés qui les donnent, et le travail de les rassembler est trop vaste pour un seul groupe. C'est pourquoi son code, sa liste de chaînes, les questions qui décident quelles chaînes y figurent et le glossaire qui garde les noms et les termes identiques d'une langue à l'autre sont ouverts, pour que chacun puisse les utiliser, les corriger et les compléter. La seconde, c'est que la façon de la construire appartient à tous : toute foi peut reprendre l'architecture et la conception, et construire sa propre bibliothèque.

L'égalité, ici, veut dire quatre choses simples.

- **Nous ne publions aucune note ni aucun classement des chaînes.** Une chaîne est dans la liste ou elle n'y est pas. Chaque chaîne est rangée sous une tradition et une école, et sous un type de contenu. Un petit monastère qui enseigne en birman est jugé selon les mêmes critères qu'une grande chaîne anglophone.
- **Beaucoup de langues côte à côte.** La liste compte des chaînes dans plus de 40 langues, venant de près de 60 pays et régions. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) les présente toutes par ordre alphabétique ; une langue qui a deux chaînes y figure de la même façon qu'une langue qui en a huit cents.
- **Chaque tradition dans ses propres termes.** Les écoles sont décrites comme elles se décrivent elles-mêmes, les reconnaissances contestées sont présentées côte à côte, et là où les traditions divergent, l'IA donne chaque point de vue avec sa source, sans trancher.
- **Un bien commun.** La liste s'enrichit grâce aux personnes qui connaissent chaque langue et chaque tradition, et ce que chacun ajoute reste ouvert à tous, de la même façon.

Le site doit tout de même choisir quels enseignements viennent en premier sur une page. Ce choix porte surtout sur l'enseignement lui-même et sur la personne qui l'écoute : s'il est complet, s'il mérite d'être réécouté, s'il est bon pour commencer. Le nombre de vues ne joue aucun rôle, et aucune chaîne ne peut remplir une liste à elle seule. Le site en ligne donne aussi un léger coup de pouce à partir d'une valeur de travail par chaîne, qui n'est pas publiée. [`docs/STANDARD.md`](docs/STANDARD.md) (en anglais) explique ce que c'est, et une bibliothèque construite à partir de la liste publiée traite toutes les chaînes de la même manière.

## Participer

Pas besoin de savoir coder pour aider.

- **Prenez soin d'une langue que vous connaissez.** Proposez les chaînes qui manquent, vérifiez celles qui sont dans la liste, corrigez les mots et les noms du glossaire dans cette langue, relisez les textes du site dans cette langue. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) donne la liste de toutes les langues ; ouvrez une issue « Help with a language » et votre nom figurera dans [`CONTRIBUTORS.md`](CONTRIBUTORS.md) sous cette langue. Une traduction de cette page dans une autre langue, ou une correction de celle-ci, est aussi la bienvenue, dans cette issue ou sous forme de pull request.
- **Proposez une chaîne**, surtout dans une langue ou une tradition qui manque à la liste : une issue « Suggest a channel » avec le lien, qui la gère et pourquoi elle y a sa place.
- **Corrigez le glossaire** : termes, textes et noms de maîtres dans chaque langue ([`glossary/`](glossary)).
- **Partagez des transcriptions que vous avez le droit de partager.** Beaucoup d'enseignements n'ont pas encore de transcription, et sans transcription il n'y a pas de traduction. C'est le principal travail à partir de maintenant, une langue après l'autre.
- **Signalez un problème** : une étiquette ou une traduction erronée, une vidéo ou une chaîne qui ne devrait pas figurer dans la liste, un bug.
- **Code** : les pull requests sont les bienvenues.

[`CONTRIBUTING.md`](CONTRIBUTING.md) (en anglais) explique comment procéder dans chaque cas. Le propriétaire d'une chaîne qui souhaite la retirer de DharmaTube peut écrire à hello@dharmatube.tv. Les problèmes de sécurité se signalent à la même adresse, pas dans une issue.

## Licences

Chacun peut utiliser, adapter et faire tourner DharmaTube, à quelque fin que ce soit, et ce qu'il y ajoute reste ouvert à tous de la même façon. C'est pourquoi le code est sous licence AGPL-3.0-or-later ([`LICENSE`](LICENSE)), et la liste des chaînes, la norme et le glossaire sous CC BY-SA 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). Le nom et le logo de DharmaTube ne sont pas sous licence.

## En savoir plus

Ce que contient le dépôt, comment le lancer en local, comment déployer le vôtre, les coûts et les tests : dans le [`README.md`](README.md) en anglais. Pour construire une bibliothèque pour une autre foi : [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (en anglais). Le site : https://dharmatube.tv

Cette page est un premier jet traduit de l'anglais ; les corrections des personnes qui connaissent le français sont les bienvenues.
