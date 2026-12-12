# Проект «Биология 9 класс: Контест» — пересказ

## Суть проекта
Образовательная веб-платформа для 9 класса по биологии. Ученики проходят тесты разных типов, администраторы создают вопросы и проверяют открытые ответы. Платформа хостится на GitHub Pages, данные хранятся в том же репозитории через Cloudflare Worker.

## Архитектура

```
┌─────────────────┐      ┌──────────────────────┐      ┌──────────────┐
│  GitHub Pages   │─────▶│ Cloudflare Worker    │─────▶│   GitHub     │
│  (index.html,   │      │ (biologycontest.     │      │ Repository   │
│   app.js,       │◀─────│  kmaxim242.workers   │◀─────│ (JSON files) │
│   style.css)    │      │  .dev)                │      │              │
└─────────────────┘      └──────────────────────┘      └──────────────┘
```

**URL-а:**
- Сайт: `https://abema2342.github.io/BiologyContest/`
- Worker: `https://biologycontest.kmaxim242.workers.dev`
- Репо данных: `abema2342/biologydata`
- Admin Key: `abema2342`

## Стек технологий
- **Фронтенд:** чистый HTML/CSS/JS (без фреймворков)
- **CSS:** кастомные переменные тем + элементы Tailwind-стиля (glassmorphism)
- **Хранилище:** JSON-файлы в GitHub-репозитории
- **Бэкенд:** Cloudflare Worker (JS) — проксирует запросы к GitHub API с авторизацией по токену
- **CORS:** белый список origins в Worker

## Структура репозитория с данными
```
biologydata/
├── profiles/
│   └── users.json          # [{login, password, name, role}]
├── tasks/
│   └── questions.json      # {categories: [{id, name, questions: [...]}]}
├── results/
│   └── {login}.json        # История ответов пользователя
└── submissions/
    └── submissions.json    # Очередь модерации открытых ответов
```

## Маршруты Worker
| Метод | Маршрут | Файл в GitHub |
|---|---|---|
| GET/PUT | `/api/users` | `profiles/users.json` |
| GET/PUT | `/api/questions` | `tasks/questions.json` |
| GET/PUT | `/api/results/{login}` | `results/{login}.json` |
| GET/PUT | `/api/submissions` | `submissions/submissions.json` |
| POST | `/api/submissions/{id}` | обновление статуса модерации |

⚠️ **Важно:** в JS используется **короткий маршрут** (`apiPut('questions', ...)`), а не путь к файлу. Worker сам маппит на `tasks/questions.json`.

## Типы вопросов

### 1. `multiple_choice` — выбор из вариантов
```json
{
  "id": 123, "type": "multiple_choice", "text": "...",
  "options": ["А", "Б", "В"],
  "correct_index": 1,              // одиночный выбор
  // ИЛИ для множественного:
  "is_multi_select": true,
  "correct_indices": [0, 2],
  "points": 1
}
```
Варианты **шафлятся** при показе ученику (но оригинальные индексы сохраняются в value).

### 2. `text_input` — ввод текста
```json
{
  "type": "text_input",
  "accepted_answers": ["клетка", "cell"],
  "points": 1
}
```
Ответы отправляются на **модерацию** админу.

### 3. `table_fill` — заполнение таблицы
```json
{
  "type": "table_fill",
  "headers": ["Кровь", "Лимфа"],
  "rows": [
    {"cells": [
      {"value": "эритроциты", "is_hint": true},
      {"value": "лейкоциты", "is_hint": false}
    ]}
  ],
  "points": 2
}
```
Строки шафлятся, ячейки с `is_hint: true` показываются как подсказки.

### 4. `image_labeling` — подпись картинки с рисованием
```json
{
  "type": "image_labeling",
  "image_url": "https://...",
  "strokes": [                          // нарисованные стрелки админом
    {"color": "#dc3545", "sizePct": 0.5, "points": [{x, y в %}]}
  ],
  "labels": [                           // цифровые метки
    {"x": 45.2, "y": 32.1, "color": "#dc3545", "accepted_answers": ["ядро"]}
  ],
  "points": 5
}
```
**Ключевая фича:** админ рисует стрелки прямо на картинке (canvas), координаты хранятся в **процентах** от размера изображения — поэтому рисунки совпадают у ученика при любом размере. При рендере у ученика используется SVG-оверлей.

## Система модерации
1. Ученик отвечает на `text_input`/`table_fill`/`image_labeling` → создаётся submission со статусом `pending`
2. Админ видит красную цифру в бейдже вкладки «📋 Проверка ответов»
3. Может открыть:
   - Вкладку со всеми submissions
   - Модальное окно через кнопку «🔍 Проверить» у конкретного вопроса
4. После апрува — вопрос подсвечивается зелёным в списке заданий (через проверку `submissions` в `loadAndRenderTasks`)
5. Есть **retry-логика** (3 попытки) при конфликтах записи в GitHub

## Интерфейс

### Выезжающая боковая панель (drawer)
- Появляется слева при клике на бургер
- **Glassmorphism:** `backdrop-filter: blur(20px)` + полупрозрачный фон
- Пункты меню — горизонтальные скруглённые плашки с цветными иконками-чипами
- Каскадный fade-in при открытии (анимация с пружиной `cubic-bezier(.34,1.56,.64,1)`)
- Активный пункт — градиент сине-фиолетовый со свечением
- Закрытие по клику на оверлей, Escape, или клике по пункту

### Тёмная тема
- Переключается тумблером в сайдбаре
- Все цвета через CSS-переменные (`--bg-body`, `--text-main`, `--accent` и т.д.)
- Сохраняется в `localStorage` под ключом `biology_theme`

### Авторизация
- Простая: логин+пароль в `users.json`
- Роли: `user`, `admin`
- Сохраняется в `localStorage` под `biology_user`
- Админы видят: Редактор JSON, Аккаунты, Кнопка «🔍 Проверить» у вопросов

## Шафл (рандомизация)
Реализован алгоритм **Fisher-Yates**. Применяется к:
- Порядку вопросов в тесте
- Вариантам ответов (с сохранением оригинальных индексов)
- Строкам в таблицах

## Подсчёт баллов
- `multiple_choice` — всё или ничего
- `text_input` — всё или ничего (после модерации)
- `table_fill` — пропорционально верным ячейкам
- `image_labeling` — пропорционально верным подписям
- Используется переменная `earnedPoints` — предотвращает двойное начисление (был баг)

## Известные проблемы / что можно улучшить
1. **Пароли в открытом виде** в `users.json` — нужно хеширование
2. **CORS whitelist** — пока жёстко прописан в Worker, для прода нужно динамическое управление
3. **Нет валидации JSON** при редактировании через редактор (только try/catch)
4. **Картиночные submissions** показывают ответ как `[object Object]` — нужно форматировать в модерации
5. **Мобильная адаптация** — минимальная, canvas может плохо работать на touch
6. **История изменений** — GitHub даёт из коробки, но UI для просмотра нет

## Структура HTML-страниц
Всё в одном `index.html`, переключение через `.page.active`:
- `#home` — главная
- `#contest` — выбор тем + прохождение теста
- `#results` — результаты с разбором
- `#editor` — JSON-редактор вопросов (админ)
- `#tasks-page` — список всех заданий + форма добавления
- `#accounts-page` — управление аккаунтами
- `#moderation-page` — очередь проверки

## Ключевые функции в app.js
- `loadData()` — загрузка вопросов
- `performLogin()` / `logout()` — авторизация
- `startTest()` → `renderQ()` → `finishTest()` — прохождение теста
- `saveAnswer()` / `saveAnswerText()` / `saveTableAnswer()` / `saveLabelAnswer()` — сохранение ответов
- `submitForModeration()` / `loadSubmissions()` / `updateSubmissionStatus()` — модерация
- `openEditor()` / `saveToGithub()` — редактор JSON
- `openAccountsManager()` / `addAndSaveAccount()` / `deleteAccount()` — управление юзерами
- `openTasksList()` / `editQuestion()` / `saveNewQuestion()` — CRUD вопросов
- `loadImageForEditing()` / `drawIlCanvas()` / `renderStrokesOverlay()` — канвас для картинок
- `toggleTheme()` — переключение темы
- `openSidebar()` / `closeSidebar()` / `toggleSidebar()` — боковая панель

## Как запускать локально
1. Открыть `index.html` через Live Server (VS Code) на порту 5500
2. Добавить `http://127.0.0.1:5500` в `ALLOWED_ORIGINS` в Worker
3. Либо задеплоить на GitHub Pages (уже работает)

## Файлы проекта
- `index.html` — разметка + страницы
- `app.js` — вся логика (≈1500 строк)
- `style.css` — стили с CSS-переменными (≈1800 строк)
- Worker — отдельный код в Cloudflare Dashboard
