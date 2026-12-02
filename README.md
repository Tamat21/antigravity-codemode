# antigravity-codemode

Плагин и скилл `code-mode` для экономии токенов и времени в Google Antigravity. Агент выполняет многошаговые JavaScript-сценарии внутри изолированной WASM-песочницы QuickJS вместо длинной цепочки отдельных вызовов инструментов.

Внутри одного вызова `execute` скрипт ищет файлы, читает и правит код, запускает shell-команды и Python, фильтрует большие логи и возвращает модели только итоговую выжимку. Встроенный MCP-шлюз подхватывает другие MCP-серверы по требованию и держит их схемы вне системного промпта.

## Что внутри

- Песочница QuickJS WASM (`@earendil-works/pi-codemode`): изоляция JS-рантайма (без `process`, `require`, `fetch`), прерывание по таймауту и лимит памяти `256 МБ`.
- Shell-шаблоны `$` и `$.pwsh`: цепочки `.text()`, `.json()`, `.lines()`, `.cwd()`, `.timeout()`, `.env()`, `.nothrow()` и автоматическое экранирование аргументов. На Windows для `$.pwsh` принудительно выставляется UTF-8 без BOM.
- Файловые и Python-хэлперы: `read`, `readJson`, `write`, `edit`, `ls`, `glob`, `grep`, `bash` / `sh`, `pwsh`, `python` / `py`. Поддерживаются и позиционные аргументы, и объект параметров; Python получает код напрямую в UTF-8 через `stdin` без шелл-экранирования.
- Сессионное состояние `store` / `load`: сохраняется в памяти текущей сессии только при успешном завершении скрипта; при ошибке изменения откатываются.
- Ленивый MCP-шлюз (`@earendil-works/pi-mcp`): читает конфиги и локальный кэш схем без запуска дочерних процессов, ищет инструменты через BM25 (`search_tools` / `searchTools`) и подключает серверы только при вызове `mcp.connect` или `mcp.call`.
- Контроль размера вывода: при превышении лимита длинный текст обрезается, а полная версия сохраняется во временный файл в каталоге `agy-codemode` системной `tmp`-папки.

## Реальные показатели экономии

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/savings-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/savings-light.svg">
  <img alt="График реальной экономии токенов и времени antigravity-codemode" src="./assets/savings-dark.svg" width="100%">
</picture>

Замер собран по 50 рабочим сессиям Antigravity за 10 дней (`2 281` ход модели, `907` вызовов `execute`, из них `823` успешных, и `18` вызовов `search_tools`). В расчёт вошли только подтверждённые счётчиком рантайма многошаговые скрипты (`>=2` внутренних вызовов), без учёта дополнительной экономии от фильтрации длинного `stdout` внутри скриптов.

| Показатель | Результат |
| :--- | :--- |
| Внутренних вызовов выполнено в `execute` | `1 513` (максимум `84` за ход, медиана скрипта `2.1 с`) |
| Сокращено лишних ходов модели | `757` (`−24.9%`, `2 281` вместо `3 038`) |
| Экономия чистого ожидания модели (`13 с` мед. / `19.4 с` ср. на ход) | `~2.7–4.1 часа` (`164–245 мин`) за 10 дней |
| Сэкономлено токенов кэш-чтения (`cache_read`) | `~95.0M` |
| Сэкономлено свежего ввода (`input`) | `~2.51M` |
| Сэкономлено вывода и рассуждений (`output`) | `~0.85M` |
| Экономия квоты (API-эквивалент) | `−12.6%` (`~$34.6` за 10 дней при расходе `$239.4`) |

Итоговый выигрыш зависит от доли многошаговых задач, скорости модели и размера активного контекста.

## Структура плагина

```text
antigravity-codemode/
├── plugin.json                 # Манифест плагина для Antigravity
├── mcp_config.json             # Регистрация MCP-сервера repl (execute, search_tools)
├── codemode-mcp.json           # Приватные MCP-серверы только для Code Mode (по умолчанию пусто)
├── codemode-mcp.example.json   # Пример настройки дополнительных MCP-серверов
├── package.json                # Зависимости и npm-скрипты (start, test)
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
│   ├── sandbox.mjs             # Исполнитель QuickJS WASM, $, store/load, обрезка вывода
│   ├── tools-local.mjs         # Файловые операции, ripgrep, Git Bash, PowerShell, Python
│   ├── mcp-bridge.mjs          # Индексация кэша и ленивое подключение MCP-серверов
│   └── search.mjs              # Локальный BM25-поиск и генерация TypeScript-сигнатур
└── test/
    ├── verify.mjs              # Самодостаточный набор из 12 автотестов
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

## Справочник API

### Инструменты MCP-сервера `repl`

| Инструмент | Параметры | Назначение |
| :--- | :--- | :--- |
| `execute` | `code` (обязателен), `cwd`, `timeoutMs` (`100..300000`), `maxOutputChars` (`120..24000`) | Выполняет JS-скрипт в QuickJS WASM и возвращает текст, консоль или изображения |
| `search_tools` | `query`, `namespace`, `detail` (`summary` \| `signatures` \| `full`), `limit` (`1..100`) | BM25-поиск по локальным хэлперам и кэшированным/живым MCP-серверам |

Первой строкой скрипта можно задать лимиты через комментарий:

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
```

### Глобалы внутри песочницы

| Категория | Доступные функции (все асинхронные, нужен `await`) |
| :--- | :--- |
| **Shell** | `` $`cmd` ``, `` $.pwsh`cmd` ``, `bash(cmd, opts?)`, `sh(cmd, opts?)`, `pwsh(cmd, opts?)`, `python(code, opts?)`, `py(code, opts?)` |
| **Файлы** | `read(path, opts?)`, `readJson(path)`, `write(path, content, opts?)`, `edit(path, oldText, newText, opts?)`, `ls(dir?, opts?)`, `glob(pattern, opts?)`, `grep(pattern, opts?)` |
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

## Лицензия

Проект распространяется под лицензией [MIT](LICENSE).
