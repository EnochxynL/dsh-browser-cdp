/**
 * dsh-browser-cdp 的首次使用引导文案（4 步；结构与措辞走 guide-kit 的统一契约）。
 *
 * 为什么单独一个文件：`guide.tsx` 是 `_tools/guide-kit/` 的**生成副本**（会被同步覆盖），
 * 本插件专属文案不能放在里面，否则下一次 sync 就没了。
 *
 * 位次说明：首步是「配合 dsh-union-search 免 Key 搜索」的联合能力提示（推广位提前），
 * 随后才是连浏览器 / 懒注入 / 可视 三步基础。`guideSteps()` 按整 locale 数组取词，
 * 故 10 语各自维护完整 4 步，技术 token（插件名、命令、链接、引擎名、bcdp_help 等）不译。
 *
 * 术语来源（不在本文件自造译名）：
 * - 分组名 `工具封印 / 基础 / 截图与推流 / 评审`：`FAM_FIELD_GROUPS` 的 `zh/en`；
 * - `bcdp_help` / 懒注入 / 扩展能力：`src/client/index.ts` 的 `toolInjection`、`toolExtended` 字段组。
 */
import type { GuideLocale, GuideStep } from './guide.tsx'

export const BROWSER_CDP_GUIDE_STEPS: Partial<Record<GuideLocale, readonly GuideStep[]>> = {
  zh: [
    {
      title: '配合 dsh-union-search 免费免 API Key 搜索',
      body: '本插件负责「打开并操作网页」；dsh-union-search 内置 Bing / DuckDuckGo / SearXNG 等免费引擎，负责「免 API Key 的联合搜索」，不配任何 Key 开箱即用。二者搭配，agent 无需搜索 Key 就能先搜后开。GitHub: github.com/drscrewdriver/dsh-union-search ；npm: dsh-union-search ；装机：desktop 在对应 profile 目录执行 pnpm install dsh-union-search，非 desktop 用 dsh plugin add dsh-union-search（已装则 dsh plugin update dsh-union-search），也可在 DSH 插件市场搜「dsh-union-search」安装。',
    },
    {
      title: '先连上一个浏览器',
      body: '「工具封印」下面的连接目标决定每一次 bcdp_* 调用打谁，顺序即优先级。ego / Tabbit / 本机 Chrome / 远端 CDP 任选其一，先探测再激活；列表为空时点「新建」填端点。',
    },
    {
      title: '工具是懒注入的，不要以为没装上',
      body: '默认只常驻 bcdp_help（它是解锁入口），其余工具在你第一次调用 bcdp_* 之后才铺开；闲置回收后又收起。想一挂载就全给，把「工具注入模式」改成 always。',
    },
    {
      title: 'agent 在动页面时你能看见',
      body: '右侧浮窗逐个页面显示网址、标题和实时截图；被驱动页面的右上角还会出现淡出角标。看到「检测到人机验证」就转人工处理，别硬刷。',
    },
  ],
  en: [
    {
      title: 'Free, keyless search with dsh-union-search',
      body: 'This plugin opens and drives pages; dsh-union-search supplies keyless union search via free engines (Bing / DuckDuckGo / SearXNG and more) that work with no API key. Together the agent can search-then-open without any search key. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; to install, run pnpm install dsh-union-search inside the matching profile, or outside desktop use dsh plugin add dsh-union-search (dsh plugin update dsh-union-search if already installed); you can also search "dsh-union-search" in the DSH plugin marketplace.',
    },
    {
      title: 'Attach a browser first',
      body: 'Under "Tool sealing", the connection targets decide who every bcdp_* call hits; order is priority. Pick ego / Tabbit / local Chrome / remote CDP, probe then activate; an empty list means "New" with an endpoint.',
    },
    {
      title: 'Tools are lazily injected, not missing',
      body: 'Only bcdp_help stays resident by default (it is the unlock entry); the rest arrive after your first bcdp_* call and are sealed back on idle reaping. Want everything at mount? Set "Injection mode" to always.',
    },
    {
      title: 'You can watch the agent drive pages',
      body: 'The right-hand bubble lists every live page with URL, title and a live thumbnail; the driven page also shows a fading corner badge. If you see "captcha detected", hand it back to a human instead of retrying.',
    },
  ],
  ja: [
    {
      title: 'dsh-union-search で無料・APIキー不要の検索',
      body: '本プラグインは「ページを開いて操作する」役割を担い、dsh-union-search は Bing / DuckDuckGo / SearXNG などの無料エンジンを内蔵し、APIキー不要の統合検索を担います。組み合わせればエージェントは検索キーなしで「まず検索→次に開く」が可能です。GitHub: github.com/drscrewdriver/dsh-union-search ；npm: dsh-union-search ；導入：desktop は対象 profile ディレクトリで pnpm install dsh-union-search、非 desktop は dsh plugin add dsh-union-search（導入済みなら dsh plugin update dsh-union-search）、DSH プラグインマーケットで「dsh-union-search」を検索しても導入できます。',
    },
    {
      title: 'まずブラウザに接続',
      body: '「ツールシーリング」下の接続先が各 bcdp_* 呼び出しの対象を決め、順序が優先度です。ego / Tabbit / ローカル Chrome / リモート CDP を選び、まず探索してから有効化します。一覧が空なら「新規」でエンドポイントを入力してください。',
    },
    {
      title: 'ツールは遅延注入、未インストールではありません',
      body: 'デフォルトでは bcdp_help のみ常駐（これが解放の入口）で、他のツールは最初の bcdp_* 呼び出し後に展開され、アイドル回収後に再び畳まれます。マウント時に全て欲しい場合は「ツール注入モード」を always にしてください。',
    },
    {
      title: 'エージェントがページを動かすのが見えます',
      body: '右側のバブルは各ライブページを URL・タイトル・ライブサムネイルで表示し、操作されるページの右上にはフェードするバッジが出ます。「captcha detected」が見えたら再試行せず人間に引き渡してください。',
    },
  ],
  ko: [
    {
      title: 'dsh-union-search로 무료·API 키 없이 검색',
      body: '이 플러그인은 "페이지를 열고 조작"하고, dsh-union-search는 Bing / DuckDuckGo / SearXNG 등 무료 엔진을 내장해 API 키 없는 통합 검색을 담당합니다. 함께 쓰면 에이전트가 검색 키 없이도 먼저 검색하고 열 수 있습니다. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; 설치: desktop은 해당 profile 디렉터리에서 pnpm install dsh-union-search, 비desktop은 dsh plugin add dsh-union-search(이미 설치됨이면 dsh plugin update dsh-union-search), DSH 플러그인 마켓에서 "dsh-union-search"를 검색해 설치해도 됩니다.',
    },
    {
      title: '먼저 브라우저에 연결',
      body: '"도구 봉인" 아래의 연결 대상이 각 bcdp_* 호출의 대상을 결정하며 순서가 우선순위입니다. ego / Tabbit / 로컬 Chrome / 원격 CDP 중 하나를 골라 먼저 탐지한 뒤 활성화하세요. 목록이 비어 있으면 "새로 만들기"에서 엔드포인트를 입력합니다.',
    },
    {
      title: '도구는 지연 주입, 설치 안 된 게 아닙니다',
      body: '기본으로는 bcdp_help만 상주(해제 입구)하고, 나머지는 첫 bcdp_* 호출 후 펼쳐지며 유회수 후 다시 닫힙니다. 마운트 시 모두 원하면 "도구 주입 모드"를 always로 설정하세요.',
    },
    {
      title: '에이전트가 페이지를 조작하는 걸 볼 수 있어요',
      body: '오른쪽 버블이 각 라이브 페이지를 URL, 제목, 실시간 썸네일로 표시하고, 조작되는 페이지 우측 상단에 사라지는 배지가 나타납니다. "captcha detected"가 보이면 재시도 대신 사람에게 넘기세요.',
    },
  ],
  fr: [
    {
      title: 'Recherche gratuite et sans clé avec dsh-union-search',
      body: 'Ce plugin ouvre et pilote les pages ; dsh-union-search fournit une recherche unifiée sans clé via des moteurs gratuits (Bing / DuckDuckGo / SearXNG et plus), sans aucune API key. Ensemble, l\'agent peut chercher puis ouvrir sans clé de recherche. GitHub : github.com/drscrewdriver/dsh-union-search ; npm : dsh-union-search ; installation : sur desktop, lancez pnpm install dsh-union-search dans le profil concerné, sinon utilisez dsh plugin add dsh-union-search (dsh plugin update dsh-union-search si déjà installé), ou recherchez « dsh-union-search » dans le marketplace DSH.',
    },
    {
      title: 'Connectez d\'abord un navigateur',
      body: 'Sous « Scellage des outils », les cibles de connexion décident de qui chaque appel bcdp_* atteint ; l\'ordre est la priorité. Choisissez ego / Tabbit / Chrome local / CDP distant, sondez puis activez ; une liste vide signifie « Nouveau » avec un point de terminaison.',
    },
    {
      title: 'Les outils sont injectés à la demande, pas absents',
      body: 'Seul bcdp_help reste résident par défaut (c\'est l\'entrée de déverrouillage) ; les autres arrivent après votre premier appel bcdp_* et se referment lors du ramassage d\'inactivité. Tout vouloir au montage ? Mettez le « Mode d\'injection » sur always.',
    },
    {
      title: 'Vous voyez l\'agent piloter les pages',
      body: 'La bulle de droite liste chaque page active avec URL, titre et miniature en direct ; la page pilotée affiche aussi un badge d\'angle qui s\'estompe. Si vous voyez « captcha détecté », rendez la main à un humain au lieu de réessayer.',
    },
  ],
  de: [
    {
      title: 'Kostenlose Suche ohne API-Key mit dsh-union-search',
      body: 'Dieses Plugin öffnet und steuert Seiten; dsh-union-search liefert Schlüsselsuche über kostenlose Engines (Bing / DuckDuckGo / SearXNG u. a.) ganz ohne API-Key. Zusammen kann der Agent erst suchen dann öffnen – ohne jeden Such-Key. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; Installation: auf Desktop im passenden Profil pnpm install dsh-union-search ausführen, außerhalb von Desktop dsh plugin add dsh-union-search (bei bereits installiert: dsh plugin update dsh-union-search), oder im DSH-Marktplatz nach "dsh-union-search" suchen.',
    },
    {
      title: 'Zuerst einen Browser anhängen',
      body: 'Unter "Werkzeug-Versiegelung" bestimmen die Verbindungsziele, wen jeder bcdp_*-Aufruf trifft; die Reihenfolge ist die Priorität. Wählen Sie ego / Tabbit / lokales Chrome / Remote-CDP, erst prüfen dann aktivieren; eine leere Liste bedeutet "Neu" mit Endpoint.',
    },
    {
      title: 'Werkzeuge werden nachgeladen, nicht vermisst',
      body: 'Standardmäßig bleibt nur bcdp_help resident (der Entsiegelungs-Einstieg); die übrigen erscheinen nach dem ersten bcdp_*-Aufruf und werden bei Leerlauf-Wiederholung wieder versiegelt. Alles beim Mount? Setzen Sie "Injektionsmodus" auf always.',
    },
    {
      title: 'Sie sehen, wie der Agent Seiten steuert',
      body: 'Die Blase rechts listet jede Live-Seite mit URL, Titel und Live-Miniatur; die gesteuerte Seite zeigt zudem ein verblassendes Eck-Abzeichen. Bei "Captcha erkannt" lieber an einen Menschen übergeben statt erneut zu versuchen.',
    },
  ],
  it: [
    {
      title: 'Ricerca gratuita e senza chiave con dsh-union-search',
      body: 'Questo plugin apre e pilota le pagine; dsh-union-search fornisce ricerca unificata senza chiave tramite motori gratuiti (Bing / DuckDuckGo / SearXNG e altri), senza API key. Insieme, l\'agent può cercare e poi aprire senza alcuna chiave di ricerca. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; installazione: su desktop esegui pnpm install dsh-union-search nel profilo corrispondente, fuori da desktop usa dsh plugin add dsh-union-search (dsh plugin update dsh-union-search se già installato), oppure cerca "dsh-union-search" nel marketplace DSH.',
    },
    {
      title: 'Collega prima un browser',
      body: 'Sotto "Sigillo degli strumenti", i target di connessione decidono chi raggiunge ogni chiamata bcdp_*; l\'ordine è priorità. Scegli ego / Tabbit / Chrome locale / CDP remoto, prima sondare poi attivare; elenco vuoto significa "Nuovo" con un endpoint.',
    },
    {
      title: 'Gli strumenti sono iniettati al bisogno, non mancanti',
      body: 'Per impostazione predefinita resta residente solo bcdp_help (è l\'ingresso di sblocco); gli altri arrivano dopo la prima chiamata bcdp_* e si richiudono allo smaltimento da inattività. Vuoi tutto al mount? Imposta "Modalità di iniezione" su always.',
    },
    {
      title: 'Puoi vedere l\'agent pilotare le pagine',
      body: 'La bolla a destra elenca ogni pagina live con URL, titolo e miniatura dal vivo; la pagina pilotata mostra anche un badge d\'angolo che svanisce. Se vedi "captcha rilevato", passa a un umano invece di riprovare.',
    },
  ],
  ru: [
    {
      title: 'Бесплатный поиск без API-ключа с dsh-union-search',
      body: 'Этот плагин открывает и управляет страницами; dsh-union-search обеспечивает объединённый поиск без ключа через бесплатные движки (Bing / DuckDuckGo / SearXNG и др.) вообще без API-ключа. Вместе агент может сначала искать, затем открывать — без какого-либо ключа поиска. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; установка: на desktop выполните pnpm install dsh-union-search в соответствующем профиле, вне desktop используйте dsh plugin add dsh-union-search (если уже установлен — dsh plugin update dsh-union-search), либо найдите «dsh-union-search» в маркетплейсе DSH.',
    },
    {
      title: 'Сначала подключите браузер',
      body: 'Под «Пломбированием инструментов» цели соединения определяют, куда идёт каждый вызов bcdp_*; порядок — это приоритет. Выберите ego / Tabbit / локальный Chrome / удалённый CDP, сначала проверьте, затем активируйте; пустой список — это «Создать» с эндпоинтом.',
    },
    {
      title: 'Инструменты внедряются лениво, а не отсутствуют',
      body: 'По умолчанию резидентен только bcdp_help (это вход разблокировки); остальные появляются после первого вызова bcdp_* и снова запечатываются при сборке простоя. Хотите всё при монтировании? Установите «Режим внедрения» на always.',
    },
    {
      title: 'Вы видите, как агент управляет страницами',
      body: 'Пузырь справа перечисляет каждую живую страницу с URL, заголовком и живым миниатюрным снимком; управляемая страница также показывает угловой значок, который исчезает. Если видите «капча обнаружена», передайте человеку, а не повторяйте.',
    },
  ],
  es: [
    {
      title: 'Búsqueda gratuita y sin clave con dsh-union-search',
      body: 'Este plugin abre y maneja páginas; dsh-union-search ofrece búsqueda unificada sin clave mediante motores gratuitos (Bing / DuckDuckGo / SearXNG y más) sin API key. Juntos, el agente puede buscar y luego abrir sin ninguna clave de búsqueda. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; instalación: en desktop ejecuta pnpm install dsh-union-search en el perfil correspondiente, o fuera de desktop usa dsh plugin add dsh-union-search (dsh plugin update dsh-union-search si ya está instalado); también puedes buscar "dsh-union-search" en el marketplace de DSH.',
    },
    {
      title: 'Conecta un navegador primero',
      body: 'Bajo "Sellado de herramientas", los destinos de conexión deciden a quién llega cada llamada bcdp_*; el orden es prioridad. Elige ego / Tabbit / Chrome local / CDP remoto, sondea y luego activa; una lista vacía significa "Nuevo" con un endpoint.',
    },
    {
      title: 'Las herramientas se inyectan de forma diferida, no faltan',
      body: 'Por defecto solo bcdp_help permanece residente (es la entrada de desbloqueo); las demás llegan tras tu primera llamada bcdp_* y se sellan de nuevo al recoger la inactividad. ¿Quieres todo al montar? Pon "Modo de inyección" en always.',
    },
    {
      title: 'Puedes ver al agente manejar páginas',
      body: 'La burbuja derecha enumera cada página activa con URL, título y miniatura en vivo; la página controlada también muestra una insignia de esquina que se desvanece. Si ves "captcha detectado", pásalo a un humano en vez de reintentar.',
    },
  ],
  pt: [
    {
      title: 'Busca gratuita e sem chave com dsh-union-search',
      body: 'Este plugin abre e controla páginas; o dsh-union-search oferece busca unificada sem chave por meio de mecanismos gratuitos (Bing / DuckDuckGo / SearXNG e mais) sem API key. Juntos, o agente pode buscar e depois abrir sem nenhuma chave de busca. GitHub: github.com/drscrewdriver/dsh-union-search ; npm: dsh-union-search ; instalação: no desktop, rode pnpm install dsh-union-search no perfil correspondente, ou fora do desktop use dsh plugin add dsh-union-search (dsh plugin update dsh-union-search se já instalado); você também pode buscar "dsh-union-search" no marketplace do DSH.',
    },
    {
      title: 'Conecte um navegador primeiro',
      body: 'Sob "Selamento de ferramentas", os alvos de conexão decidem quem cada chamada bcdp_* atinge; a ordem é prioridade. Escolha ego / Tabbit / Chrome local / CDP remoto, sonde e então ative; lista vazia significa "Novo" com um endpoint.',
    },
    {
      title: 'As ferramentas são injetadas sob demanda, não ausentes',
      body: 'Por padrão apenas o bcdp_help permanece residente (é a entrada de desbloqueio); as demais chegam após a primeira chamada bcdp_* e são seladas de novo na coleta de ociosidade. Quer tudo ao montar? Defina "Modo de injeção" como always.',
    },
    {
      title: 'Você vê o agente controlar páginas',
      body: 'A bolha à direita lista cada página ao vivo com URL, título e miniatura ao vivo; a página controlada também exibe um selo de canto que desvanece. Se vir "captcha detectado", passe a um humano em vez de tentar de novo.',
    },
  ],
}
