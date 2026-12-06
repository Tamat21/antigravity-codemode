# antigravity-codemode

**Русский** | [English](./README.en.md)

[![Google Antigravity](https://img.shields.io/badge/Google%20Antigravity-Skill%20%26%20Plugin-4285F4?style=flat-square)](https://github.com/Tamat21/antigravity-codemode)
[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](./LICENSE)
[![CI](https://github.com/Tamat21/antigravity-codemode/actions/workflows/ci.yml/badge.svg)](https://github.com/Tamat21/antigravity-codemode/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Tamat21/antigravity-codemode?style=flat-square)](https://github.com/Tamat21/antigravity-codemode/releases/latest)
[![Node.js >= 22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19.0-339933?style=flat-square)](./package.json)
[![Экономия токенов](https://img.shields.io/badge/%D0%AD%D0%BA%D0%BE%D0%BD%D0%BE%D0%BC%D0%B8%D1%8F--31.2%25%20%D1%85%D0%BE%D0%B4%D0%BE%D0%B2%20%7C%20--19.6%25%20%D0%BA%D0%B2%D0%BE%D1%82%D1%8B-1A7F37?style=flat-square)](#реальные-показатели-экономии)

Плагин и скилл `code-mode` для экономии токенов и времени в Google Antigravity. Агент выполняет многошаговые JavaScript-сценарии внутри изолированной WASM-песочницы QuickJS вместо длинной цепочки отдельных вызовов инструментов.

Внутри одного вызова `execute` скрипт ищет файлы, читает и правит код, запускает shell-команды и Python, фильтрует большие логи и возвращает модели только итоговую выжимку. Встроенный MCP-шлюз подхватывает другие MCP-серверы по требованию и держит их схемы вне системного промпта.

## Что внутри

- Песочница QuickJS WASM (`@earendil-works/pi-codemode`): изоляция JS-рантайма (без `process`, `require`, `fetch`), прерывание по таймауту и лимит памяти `256 МБ`.
- Shell-шаблоны `$` и `$.pwsh`: цепочки `.text()`, `.json()`, `.lines()`, `.cwd()`, `.timeout()`, `.env()`, `.nothrow()` и автоматическое экранирование аргументов. На Windows для `$.pwsh` принудительно выставляется UTF-8 без BOM.
- Файловые и Python-хэлперы: `read`, `readJson`, `write`, `edit`, `ls`, `glob`, `grep`, `bash` / `sh`, `pwsh`, `python` / `py`. Поддерживаются и позиционные аргументы, и объект параметров; Python получает код напрямую в UTF-8 через `stdin` без шелл-экранирования.
- Сессионное состояние `store` / `load`: сохраняется в памяти текущей сессии только при успешном завершении скрипта; при ошибке изменения откатываются.
- Ленивый MCP-шлюз (`@earendil-works/pi-mcp`): читает конфиги и локальный кэш схем без запуска дочерних процессов, ищет инструменты через BM25 (`search_tools` / `searchTools`) и подключает серверы только при вызове `mcp.connect` или `mcp.call`.
- Умная сжималка сайтов и длинных логов (`fetchDigest`, `digest`, `compact`, адаптировано из [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh) под чистый кросс-платформенный Node.js 22): `fetchDigest(url, opts?)` качает HTTP(S) с SSRF-защитой и кэшем на 1 час (`ETag 304`), конвертирует HTML в компактную карту заголовков `L1..LN` и сжимает JSON API (добор нужных секций через `query` / `section` / `find` / `lines` за `2–5 мс`); `compact()` и авто-дистилляция overflow сжимают шумные логи, убирают ANSI/прогресс-бары и сохраняют 100% строк с ошибками.
- Контроль размера вывода: при превышении лимита многострочный вывод, JSON, HTML, Markdown и diff автоматически сжимаются структурно (`smart-distilled`), а полная версия всё так же сохраняется во временный файл в каталоге `agy-codemode` системной `tmp`-папки.

## Реальные показатели экономии

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/savings-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/savings-light.svg">
  <img alt="График экономии токенов и времени antigravity-codemode для Google Antigravity (token-saving skill)" src="./assets/savings-dark.svg" width="100%">
</picture>

Замер обновлён по **74 рабочим сессиям Antigravity за 15 дней** (`2026-11-22 — 2026-12-06`: `3 450` ходов модели, `1 467` вызовов `execute` — из них `1 185` успешных JS-скриптов и `155` прямых `lang="python"`, плюс `26` вызовов `search_tools`). В базовую таблицу вошли только подтверждённые многошаговые запуски (`>=2` внутренних операций); стоимость рассчитана по рыночному API-эквиваленту старших моделей Gemini с учётом 2× тарифа на контекст `>200k`.

| Показатель | Подтверждённый результат (15 дней) |
| :--- | :--- |
| Внутренних операций выполнено в `execute` | `2 770` (максимум `84` за ход, медиана скрипта `2.1 с`) |
| Сокращено лишних ходов модели | `1 567` (`−31.2%`, `3 450` вместо `5 017`) |
| Экономия чистого ожидания модели (`15.0 с` мед. / `22.1 с` ср. на ход) | `~6.5–9.6 часа` (`392–577 мин`) |
| Сэкономлено токенов кэш-чтения (`cache_read`) | `~252.7M` |
| Сэкономлено свежего ввода (`input`) | `~4.85M` |
| Сэкономлено вывода и рассуждений (`output`) | `~1.61M` |
| Экономия квоты (API-эквивалент, база `v1.0–v1.2.1`) | **`−19.6%`** (`~$123.6` за 15 дней при расходе `$507.4`, эквивалент **`~$247/мес`**) |

### Дополнительная экономия с обновлением `v1.3.0` (`fetchDigest` + `smartDigest`)

На тех же 74 сессиях было зафиксировано `199` переполнений вывода (`spill`), `397` HTTP/веб-запросов внутри скриптов и `49` лишних ходов модели на дочитывание обрезанных файлов (`~$3.6`, `~12–18 мин`). Прямой прогон новых модулей `v1.3.0` на реальных файлах и сайтах:

| Тест (`v1.3.0`) | Сырой размер | После сжатия | Коэффициент | Кэш / время |
| :--- | ---: | ---: | ---: | :--- |
| Реальные spill-логи `agy-codemode` (`11` файлов: JSON/MD/diff/log) | `282.4 KB` | **`17.8 KB`** | **`15.9×`** (`10.7×` мед.) | `100%` строк ошибок сохранено |
| HTML-документация (`doc.rust-lang.org` `struct.String`) | `667.4 KB` | **`3.67 KB`** | **`179.9×`** | `420 мс` холодн. / **`5 мс`** кэш |
| GitHub API JSON (`commits?per_page=20`) | `43.6 KB` | **`4.32 KB`** | **`10.1×`** | `557 мс` холодн. / **`2 мс`** кэш |

С учётом авто-сжатия переполнений и кэширования веб/API-запросов `v1.3.0` добавляет ориентировочно **`−8–15%`** экономии на веб- и лог-тяжёлых задачах (за счёт более медленного роста контекста и отсрочки порога `>200k` / компакции на `500k`), доводя суммарный эффект `antigravity-codemode` до **`~25–30%` квоты (`~$300–$380/мес` в API-эквиваленте)** при **0 дополнительных токенах на старте сессии**.

Итоговый выигрыш зависит от доли многошаговых задач, скорости модели и размера активного контекста.

## Структура плагина

```text
antigravity-codemode/
├── plugin.json                 # Манифест плагина для Antigravity
├── mcp_config.json             # Регистрация MCP-сервера repl (execute, search_tools)
├── codemode-mcp.json           # Приватные MCP-серверы только для Code Mode (по умолчанию пусто)
├── codemode-mcp.example.json   # Пример настройки дополнительных MCP-серверов
├── package.json                # Зависимости и npm-скрипты (start, test)
├── README.md                   # Документация на русском
├── README.en.md                # Документация на английском
├── CHANGELOG.md                # История версий
├── assets/
│   ├── savings-dark.svg        # График экономии для тёмной темы GitHub
│   └── savings-light.svg       # График экономии для светлой темы GitHub
├── rules/
│   └── AGENTS.md               # Правила маршрутизации и шпаргалка для агента
├── skills/
│   └── code-mode/
│       └── SKILL.md            # Навык с примерами сценариев
├── src/
│   ├── server.mjs              # Stdio MCP-сервер, обработка roots и вызовов
│   ├── sandbox.mjs             # Исполнитель QuickJS WASM, $, store/load, авто-сжатие overflow
│   ├── tools-local.mjs         # Файловые операции, ripgrep, Git Bash, PowerShell, Python
│   ├── digest.mjs              # Умный дистиллятор JSON, HTML->MD, Markdown, diff и логов
│   ├── web.mjs                 # Кэшируемый fetchDigest (1 ч + ETag 304 + SSRF-защита)
│   ├── mcp-bridge.mjs          # Индексация кэша и ленивое подключение MCP-серверов
│   └── search.mjs              # Локальный BM25-поиск и генерация TypeScript-сигнатур
└── test/
    ├── verify.mjs              # Самодостаточный набор из 17 автотестов
    └── mock-mcp.mjs            # Тестовый MCP-сервер для проверки шлюза
```

## Требования

- Google Antigravity (Desktop или CLI)
- Node.js `>= 22.19.0`
- Опционально:
  - `rg` (ripgrep) ускоряет `glob()` и `grep()`; если его нет, срабатывает встроенный обход файловой системы на Node.js
  - Git Bash на Windows используется в `$` и `bash()`; если не найден, команды уходят в PowerShell
  - Python 3 нужен только при вызове `python()` / `py()`

## Установка

### Вариант 1: глобально для всех проектов (рекомендуется)

> [!TIP]
> Клонируйте репозиторий в папку с именем `codemode`, чтобы оно совпадало с полем `"name": "codemode"` в `plugin.json`. Тогда инструменты получат имена `mcp_codemode_repl_execute` и `mcp_codemode_repl_search_tools`, на которые ссылается `rules/AGENTS.md`.

**Windows (PowerShell):**

```powershell
$pluginsDir = Join-Path $HOME ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
git clone https://github.com/Tamat21/antigravity-codemode.git (Join-Path $pluginsDir "codemode")
Set-Location (Join-Path $pluginsDir "codemode")
npm ci
npm test
```

**macOS / Linux:**

```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/Tamat21/antigravity-codemode.git ~/.gemini/config/plugins/codemode
cd ~/.gemini/config/plugins/codemode
npm ci
npm test
```

### Вариант 2: локально в конкретном проекте

Если плагин нужен только внутри одного репозитория или для всей команды:

```bash
mkdir -p .agents/plugins
git clone https://github.com/Tamat21/antigravity-codemode.git .agents/plugins/codemode
cd .agents/plugins/codemode
npm ci
npm test
```

После установки откройте новую сессию в Antigravity. Проверить подключение можно в разделе **Customizations** (плагин `codemode`) и в меню **Additional Options (...) -> MCP Servers** (сервер `repl` с инструментами `execute` и `search_tools`).

### Обновление и удаление

Обновление установленного плагина:

```bash
cd ~/.gemini/config/plugins/codemode
git pull
npm ci
npm test
```

Чтобы отключить или удалить плагин полностью, выключите `codemode` на странице Customizations в Antigravity или удалите каталог `plugins/codemode`.

## Подключение MCP-серверов без раздувания контекста

При старте `McpBridge` сканирует три источника конфигураций и локальный кэш схем `~/.gemini/antigravity/mcp`:

1. `~/.gemini/config/mcp_config.json` (глобальные серверы Antigravity)
2. `~/.gemini/config/codemode-mcp.json` (пользовательские серверы только для Code Mode)
3. `plugins/codemode/codemode-mcp.json` (конфиг внутри самого плагина)

Если вы хотите вынести тяжёлые MCP-серверы из основного списка инструментов модели и вызывать их только из скриптов, пропишите их в `~/.gemini/config/codemode-mcp.json` (на Windows: `%USERPROFILE%\.gemini\config\codemode-mcp.json`) или в `codemode-mcp.json` внутри плагина. Готовый шаблон лежит в `codemode-mcp.example.json`:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "YOUR_GITHUB_TOKEN"
      }
    },
    "remote-docs": {
      "url": "https://mcp.example.com/mcp"
    }
  }
}
```

До первого вызова `mcp.connect()` или `mcp.call()` дочерние процессы не запускаются, а их JSON-схемы не попадают в контекст модели. Сам плагин исключается из индексации, чтобы избежать рекурсивного вызова самого себя.

## Примеры сценариев

Внутри параметра `code` передаётся чистый JavaScript без Markdown-ограждений ```` ```js ````. В нём работают `top-level await` и `return`.

### 1. Поиск, правка и проверка теста за один шаг

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
const files = await $`rg -l "function retryPolicy" src`.lines();
if (files.length === 0) return { edited: null };
const target = files[0];
await edit(target, "maxAttempts: 3", "maxAttempts: 5");
const testRun = await $`npm test -- retryPolicy`.nothrow();
return {
  edited: target,
  exitCode: testRun.exitCode,
  stdout: testRun.stdout.slice(-1500),
};
```

### 2. Параллельный разбор файлов проекта

```js
const files = await glob("**/*.json", { limit: 100 });
const parsed = await Promise.allSettled(files.map((f) => readJson(f)));
return files
  .map((f, i) => ({
    file: f,
    ok: parsed[i].status === "fulfilled",
    name: parsed[i].value?.name,
  }))
  .filter((x) => !x.ok || x.name);
```

### 3. Постраничный обход через `store` и `load`

Записи `store()` фиксируются только при выходе без исключений:

```js
const cursor = (await load("scan_cursor")) ?? 0;
const all = await glob("src/**/*.ts");
const batch = all.slice(cursor, cursor + 20);
await store("scan_cursor", cursor + batch.length);
return {
  processed: batch.length,
  remaining: Math.max(0, all.length - cursor - batch.length),
};
```

### 4. Ленивый поиск и вызов MCP-инструмента

```js
const sig = await describeTool("github.list_issues");
const issues = await mcp.call("github", "list_issues", {
  owner: "org",
  repo: "app",
});
return { signature: sig?.signature, count: Array.isArray(issues) ? issues.length : 0 };
```

### 5. Встроенный Python без проблем с кавычками и кодировкой

Передавайте Python-код через `String.raw` вместо склейки команд в `bash -c`:

```js
const res = await python(String.raw`
import json, re, sys
print(json.dumps({"arg": sys.argv[1], "ok": bool(re.search(r"[/\\]", "a\\b"))}, ensure_ascii=False))
`, { args: ["café—1"] });
return JSON.parse(res.stdout);
```

### 6. Сжатие документации и длинных логов (`fetchDigest` / `compact`)

Вместо скачивания 500 KB HTML через `curl` и забивания контекста `fetchDigest` возвращает компактную карту `L1..LN` и кэширует страницу на 1 час (`ETag 304`), а повторный запрос по нужной секции или запросу отрабатывает за `2–5 мс`:

```js
const map = await fetchDigest("https://doc.rust-lang.org/std/string/struct.String.html");
const detail = await fetchDigest("https://doc.rust-lang.org/std/string/struct.String.html", {
  query: "utf8 capacity",
  maxChars: 2000,
});
return { mapPreview: map.slice(0, 500), detail };
```

## Справочник API

### Инструменты MCP-сервера `repl`

| Инструмент | Параметры | Назначение |
| :--- | :--- | :--- |
| `execute` | `code` (обязателен), `lang` (`js` \| `python`), `args`, `cwd`, `timeoutMs` (`100..300000`), `maxOutputChars` (`120..24000`, по умолч. `5000`) | Выполняет JS-скрипт в QuickJS WASM или прямой Python через UTF-8 `stdin` и возвращает сжатый вывод |
| `search_tools` | `query`, `namespace`, `detail` (`summary` \| `signatures` \| `full`), `limit` (`1..100`, по умолч. `6`) | BM25-поиск по локальным хэлперам и кэшированным/живым MCP-серверам |

Первой строкой скрипта можно задать лимиты через комментарий:

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
```

### Глобалы внутри песочницы

| Категория | Доступные функции (все асинхронные, нужен `await`) |
| :--- | :--- |
| **Shell** | `` $`cmd` ``, `` $.pwsh`cmd` ``, `bash(cmd, opts?)`, `sh(cmd, opts?)`, `pwsh(cmd, opts?)`, `python(code, opts?)`, `py(code, opts?)` |
| **Файлы** | `read(path, opts?)`, `readJson(path)`, `write(path, content, opts?)`, `edit(path, oldText, newText, opts?)`, `ls(dir?, opts?)`, `glob(pattern, opts?)`, `grep(pattern, opts?)` |
| **Веб и сжатие** | `fetchDigest(url, opts?)` (`query`, `section`, `find`, `lines`, `fresh`, `blockPrivate`), `digest(text, opts?)`, `compact(text, opts?)` |
| **Поиск и MCP** | `searchTools(q, opts?)`, `describeTool(name)`, `describeNamespace(ns)`, `mcp.listServers()`, `mcp.connect(srv)`, `mcp.call(srv, tool, args)`, `mcp.disconnect(srv)`, `mcp.listResources(srv)`, `mcp.readResource(srv, uri)`, `tools.<name>(args)`, `ALL_TOOLS` |
| **Вывод и память** | `text(val)`, `image(val)`, `console.log(...)`, `exit()`, `store(key, val)`, `load(key)` |

## Безопасность и ограничения

- Внутри QuickJS WASM отключены `process`, `require` и `fetch`, а потребление памяти самого скрипта ограничено `256 МБ`.
- Таймаут по умолчанию равен `60 с` (потолок `300 с`). Потоки `stdout` и `stderr` дочерних процессов ограничены `1 МиБ`; при превышении полный лог сбрасывается во временный файл.
- Встроенная проверка `CATASTROPHIC_RX` блокирует рекурсивное удаление корня диска, каталога `Windows`, `~`, `/home/...` и `Users/...`.
- Файловые функции и команды shell работают на хосте с правами текущего пользователя ОС. Песочница защищает от утечек внутри JS-рантайма и случайных зависаний, но не изолирует файловую систему на уровне контейнера.

## Решение проблем

- Сервер не запускается или падает `npm test`: проверьте версию Node.js (`node -v` должна быть `22.19.0` или выше) и убедитесь, что в папке плагина выполнена команда `npm ci` (каталог `node_modules` на месте).
- Ошибка `TypeError: ... is not a function` при работе с `ls`, `glob`, `read`, `mcp`: перед вызовом забыли `await`. Все хэлперы песочницы возвращают `Promise`.
- На Windows `python()` запускает заглушку Microsoft Store: установите Python 3 с добавлением в `PATH` выше `WindowsApps` или задайте переменную окружения `PYTHON` с путём к нужному `python.exe`.
- На Windows не найден Git Bash: передайте путь в `GIT_BASH`, либо код автоматически переключится на `powershell.exe`.

## Серия скиллов экономии токенов для Google Antigravity

| Репозиторий | Задача | Подтверждённый эффект |
| :--- | :--- | :--- |
| [antigravity-codemode](https://github.com/Tamat21/antigravity-codemode) | QuickJS WASM REPL, ленивый MCP-шлюз и дистиллятор веба/логов (`v1.3`) | `−31.2%` ходов, `−19.6%` квоты (`~25–30%` с v1.3), `~6.5–9.6 ч` за 15 дней |
| [antigravity-lean-coding](https://github.com/Tamat21/antigravity-lean-coding) | Минимальные полные правки без лишних чтений | `−18.6%` стоимости, `−20.5%` времени, `−32.7%` кода и тестов |
| [antigravity-read-guard-lite](https://github.com/Tamat21/antigravity-read-guard-lite) | Тихий `PreToolUse`-хук на `read_file` и правила контекста | `−5–8%` квоты и `~1–1.5 ч` авто (`−10–15%` с `/compact`) |
| [antigravity-ast-grep](https://github.com/Tamat21/antigravity-ast-grep) | Tree-sitter `outline`, AST-поиск и пакетные codemod без MCP | `−35–60` ходов, `~8–15M` кэша и `~16–30 мин` за 7 дней |
| [antigravity-lean-review](https://github.com/Tamat21/antigravity-lean-review) | On-demand ревью diff, аудит репо (поломки вне diff) и учёт `shortcut:` | `100%` багов вне diff (vs `78%`), `~5–15 мин/нед`, 0 правил в `AGENTS.md` |
| [antigravity-cache-shield](https://github.com/Tamat21/antigravity-cache-shield) | Защита Prompt Cache: Plan Mode `>=80K`, картинки `>=150K`, баннер TTL | `−5.4–7.6%` квоты авто (до `−10.1%` с TTL-подсказками) |
| [antigravity-token-audit](https://github.com/Tamat21/antigravity-token-audit) | On-demand профайлер сессий, MCP-диета и замер «до / после» | Read-only аудит за 2 с, `0` правил в `AGENTS.md`, `0` хуков |

Для заметного эффекта лучше поставить серию целиком: `antigravity-codemode` убирает лишние ходы в многошаговых задачах, `antigravity-lean-coding` режет лишнюю генерацию и переделки, `antigravity-read-guard-lite` не даёт большим файлам забивать контекст, `antigravity-ast-grep` заменяет слепое чтение папок и массовые диффы локальным Tree-sitter CLI, а `antigravity-lean-review` подключается по запросу для жёсткого ревью и аудита.

## Частые вопросы (FAQ)

**За счёт чего снижается расход токенов?**
Скрипты локально ищут файлы, правят код и фильтруют длинные логи внутри песочницы, возвращая модели только компактную сводку вместо сырого вывода каждого инструмента.

**Загружаются ли схемы всех MCP-серверов в системный промпт?**
Нет. Инструмент `search_tools` ищет по локальному индексу BM25 и не запускает сторонние MCP-серверы до первого вызова `mcp.connect()` или `mcp.call()`.

**Насколько изолировано выполнение кода?**
JS-код крутится в QuickJS WASM без `process`, `require` и `fetch`, с лимитом памяти `256 МБ`, таймаутом и защитой от рекурсивного удаления системных каталогов. Файловые и shell-хэлперы работают с правами вашего пользователя ОС.

## Лицензия и благодарности

Проект распространяется под лицензией [MIT](LICENSE). Эвристики структурного сжатия веб-страниц и логов (`src/digest.mjs`, `src/web.mjs`) вдохновлены и адаптированы для кросс-платформенного Node.js из [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh) (MIT).
