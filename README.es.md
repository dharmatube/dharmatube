[English](README.md) · **Español** · [Português](README.pt.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [العربية](README.ar.md)&lrm; · [हिन्दी](README.hi.md)<br>
[简体中文](README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Tiếng Việt](README.vi.md) · [ไทย](README.th.md) · [Bahasa Indonesia](README.id.md)

# DharmaTube

**Seleccionar lo esencial y derribar las barreras de la información y del idioma.**

DharmaTube (**https://dharmatube.tv**) reúne enseñanzas budistas de YouTube, de todas las tradiciones y en todos los idiomas, las ordena y las traduce, para que cualquier persona que quiera aprender el Dharma encuentre las charlas que merece la pena escuchar, y las entienda.

![La portada de DharmaTube](docs/screenshot.png)

## Construye una para tu propia fe

Publicamos la arquitectura técnica y el diseño de DharmaTube para que cualquiera pueda construir una biblioteca así según su propia fe. DharmaTube es la primera. La tuya puede ser JesusTube, o un tube propio.

Toda tradición tiene enseñanzas que merecen guardarse y transmitirse: sermones y charlas, clases, cantos e himnos, oraciones, grabados por sus comunidades durante muchos años. Mucho de ello ya está en YouTube, disperso, y solo lo oyen quienes hablan su idioma. Desde ahora, cada religión y cada escuela puede dejar un material valioso que se conserve y se transmita a los tiempos que vienen.

Recibes el sistema entero, funcionando: una lista de canales que alimenta un proceso de datos, un sitio en Cloudflare, búsqueda por significado, títulos y subtítulos traducidos al idioma de quien lee, un curador con IA que cita sus fuentes, acceso para agentes de IA y límites que mantienen bajos los costes. Tú aportas lo que solo tu tradición puede aportar: sus canales, lo que entra en la biblioteca y lo que no, sus escuelas y sus palabras, y un nombre propio. Hoy no basta con cambiar un ajuste: algunos términos budistas de DharmaTube siguen escritos en el código. [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (en inglés) indica cada archivo que hay que cambiar, en orden, y con qué poco se puede empezar.

Tubes construidos sobre esto:

- **DharmaTube** (https://dharmatube.tv): enseñanzas budistas, de todas las tradiciones y en muchos idiomas.

Si estás construyendo uno, abre un issue "I am building a tube", y lo añadiremos aquí cuando esté en línea.

## Por qué hicimos DharmaTube

Nunca ha habido tantas enseñanzas budistas al alcance como hoy. En YouTube hay más de un millón, de todas las tradiciones y en todos los idiomas. Pero para quien quiere aprender están dispersas: las buenas charlas quedan enterradas bajo lo que prefiere el algoritmo de recomendaciones, y por muy bien que enseñe un maestro de meditación birmano o un khenpo tibetano, quien no habla ese idioma no llega a oírlo.

Queremos que cualquier persona que quiera aprender el Dharma, hable el idioma que hable y empiece por la tradición que empiece, pueda encontrar las enseñanzas que de verdad merece la pena escuchar, y entenderlas. DharmaTube no enseña ni habla en nombre de ningún maestro. Lo que hacemos es encontrar buenas enseñanzas, ordenarlas, traducirlas y acercarlas a quien las busca.

A largo plazo esperamos que ni el idioma ni la escuela se interpongan entre una persona y el Dharma: que alguien pueda escuchar, en su propia lengua, cómo explican un mismo texto maestros de todo el mundo.

## Por qué es abierto, y qué significa aquí la igualdad

Hay dos razones. La primera es esta biblioteca: las enseñanzas pertenecen a los maestros y a las comunidades que las dan, y el trabajo de reunirlas es demasiado grande para un solo grupo. Por eso es abierta: su código, su lista de canales, las preguntas que deciden qué canales entran y el glosario que mantiene iguales los nombres y los términos entre idiomas. La segunda es que la forma de construirla es de todos: cualquier fe puede tomar su arquitectura y su diseño y construir una biblioteca propia.

Aquí, igualdad quiere decir cuatro cosas concretas:

- **No publicamos puntuaciones ni rangos de los canales.** Un canal está en la lista o no lo está. Cada canal de la lista se sitúa en una tradición, una escuela y un tipo de contenido. Un monasterio pequeño que enseña en birmano y un canal grande en inglés pasan por el mismo criterio.
- **Muchos idiomas, uno al lado del otro.** Los canales de la lista enseñan en más de 40 idiomas, desde casi 60 países y regiones. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) los muestra todos por orden alfabético; un idioma con dos canales aparece igual que uno con ochocientos.
- **Cada tradición en sus propios términos.** Las escuelas se describen como ellas se describen; los reconocimientos en disputa aparecen uno al lado del otro; y donde las tradiciones difieren, la IA da cada punto de vista con su fuente y no decide por nadie.
- **Un bien común.** La lista crece gracias a quienes conocen cada idioma y cada tradición, y lo que cualquiera añade sigue abierto para todos de la misma manera.

Aun así, el sitio tiene que elegir qué charlas aparecen primero en una página. Esa elección trata sobre todo de una sola charla y de quien la escucha: ¿está completa?, ¿merece escucharse de nuevo?, ¿es buena para escuchar primero? Las visualizaciones no cuentan para nada, y ningún canal puede llenar una lista. El sitio en línea da además un pequeño empuje a partir de un valor de trabajo por canal que no se publica. [`docs/STANDARD.md`](docs/STANDARD.md) (en inglés) explica qué es, y una biblioteca construida con la lista publicada trata a todos los canales por igual.

## Participar

No hace falta saber programar para ayudar.

- **Cuida un idioma que conozcas.** Propón los canales que faltan, revisa los que están en la lista, corrige las palabras y los nombres del glosario en ese idioma, revisa los textos del sitio en ese idioma. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) tiene todos los idiomas; abre un issue "Help with a language" y tu nombre aparecerá en [`CONTRIBUTORS.md`](CONTRIBUTORS.md) bajo ese idioma. También son bienvenidas una traducción de esta página a otro idioma o una corrección de esta, en ese issue o con un pull request.
- **Propón un canal**, sobre todo en un idioma o una tradición que falten en la lista: un issue "Suggest a channel" con el enlace, quién lo lleva y por qué debería estar.
- **Corrige el glosario**: términos, títulos de textos y nombres de maestros en cada idioma ([`glossary/`](glossary)).
- **Comparte transcripciones que tengas derecho a compartir.** Muchas charlas aún no tienen transcripción, y sin transcripción no hay traducción. Ese es el trabajo principal a partir de ahora, idioma por idioma.
- **Informa de un problema**: una etiqueta o una traducción equivocada, un vídeo o un canal que no debería estar, un fallo.
- **Código**: los pull requests son bienvenidos.

[`CONTRIBUTING.md`](CONTRIBUTING.md) (en inglés) explica cómo se hace cada cosa. Quien lleve un canal y quiera retirarlo de DharmaTube puede escribir a hello@dharmatube.tv. Los problemas de seguridad, a la misma dirección, no a un issue.

## Licencias

Cualquiera puede usar, adaptar y poner en marcha DharmaTube, para cualquier fin, y lo que añada sigue abierto para todos de la misma manera. Por eso el código está bajo la AGPL-3.0-or-later ([`LICENSE`](LICENSE)) y la lista de canales, el estándar y el glosario bajo CC BY-SA 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). El nombre y el logotipo de DharmaTube no tienen licencia.

## Más

Qué hay en el repositorio, cómo ponerlo en marcha en tu ordenador, cómo desplegar el tuyo, costes y pruebas: en el [`README.md`](README.md) en inglés. Para construir una biblioteca para otra fe: [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (en inglés). El sitio: https://dharmatube.tv

Esta página es un borrador traducido del inglés; agradecemos las correcciones de quienes leen español.
