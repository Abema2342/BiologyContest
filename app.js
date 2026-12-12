// === КОНСТАНТЫ ===
const WORKER_URL = "https://biologycontest.kmaxim242.workers.dev";
const ADMIN_KEY = "abema2342";

// === ГЛОБАЛЬНОЕ СОСТОЯНИЕ ===
let allCategories = [];
let questions = [];
let currentUser = null;
let currentQIndex = 0;
let userAnswers = {};
let editingContext = null;

// Переменные для редактора картинок
let ilCanvas = null;
let ilCtx = null;
let ilImage = null;
let ilCurrentTool = 'draw';
let ilStrokes = [];
let ilLabels = [];
let ilIsDrawing = false;
let ilPendingStrokes = null;   // штрихи, ждущие конвертации после загрузки картинки
const STROKES_MAP = {};        // штрихи для показа ученику, ключ = id вопроса

// === ШАФЛ (Fisher-Yates) ===
function shuffle(array) {
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// === ТРАНСПОРТ (ВСЕ ЧЕРЕЗ ВОРКЕР) ===

async function apiGet(route) {
    const r = await fetch(`${WORKER_URL}/api/${route}`);
    if (!r.ok) throw new Error(`GET ${route}: ${r.status} ${await r.text()}`);
    return r.text();
}

// Универсальная функция сохранения через PUT воркера
async function apiPut(route, content) {
    const response = await fetch(`${WORKER_URL}/api/${route}`, {
        method: "PUT",
        headers: {
            "X-Admin-Key": ADMIN_KEY,
            "Content-Type": "application/json"
        },
        body: content
    });
    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Save failed: ${response.status} ${errorText}`);
    }
    return response.text(); // text(), а не json()
}

async function apiPost(route, bodyObj) {
    const r = await fetch(`${WORKER_URL}/api/${route}`, {
        method: "POST",
        headers: {
            "X-Admin-Key": ADMIN_KEY,
            "X-Reviewer": currentUser ? currentUser.login : "unknown",
            "Content-Type": "application/json"
        },
        body: JSON.stringify(bodyObj)
    });
    if (!r.ok) throw new Error(`POST ${route}: ${r.status} ${await r.text()}`);
    return r.json();
}

// === ИСТОРИЯ ===
async function loadUserHistory(login) {
    try {
        const res = await fetch(`${WORKER_URL}/api/results/${login}`);
        if (!res.ok) return {};
        return JSON.parse(await res.text());
    } catch (e) { return {}; }
}

async function saveUserHistory(login, historyData) {
    try {
        // Сохраняем в results/{login}.json через воркер
        await apiPut(`results/${login}`, JSON.stringify(historyData, null, 2));
    } catch (e) { console.error("Ошибка сохранения истории:", e); }
}

// === МОДЕРАЦИЯ ===
async function loadSubmissions() {
    try {
        const res = await fetch(`${WORKER_URL}/api/submissions`);
        if (!res.ok) return [];
        return JSON.parse(await res.text());
    } catch (e) { return []; }
}

async function updateSubmissionStatus(submissionId, status) {
    try {
        await apiPost(`submissions/${submissionId}`, { status });
    } catch (e) { console.error("Ошибка обновления статуса:", e); }
}

async function submitForModeration(question, answer) {
    if (!currentUser) return;
    
    let correctAnswerText = "";
    
    if (question.type === 'table_fill') {
        correctAnswerText = question.rows.map(r => r.cells.map(c => c.value).join(' / ')).join('; ');
    } 
    else if (question.type === 'image_labeling') {
        correctAnswerText = (question.labels || []).map((lbl, i) => {
            const ans = lbl.accepted_answers && lbl.accepted_answers.length > 0 
                ? lbl.accepted_answers[0] 
                : '?';
            return `${i + 1}: ${ans}`;
        }).join('; ');
    } 
    else {
        correctAnswerText = (question.accepted_answers || []).join(', ');
    }

    const submission = {
        id: `sub_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
        questionId: question.id,
        questionText: question.text,
        questionType: question.type,
        userId: currentUser.login,
        userName: currentUser.name,
        answer: answer,
        correctAnswer: correctAnswerText,
        timestamp: new Date().toISOString(),
        status: "pending"
    };
    
    // Retry логика для обработки конфликтов на стороне воркера
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            // 1. Читаем актуальный список
            const subs = await loadSubmissions();
            // 2. Добавляем новый
            subs.push(submission);
            // 3. Пишем обратно в submissions/submissions.json
            // Воркер сам получит свежий SHA перед записью
            await apiPut('submissions', JSON.stringify(subs, null, 2));
            
            console.log('Успешно отправлено на модерацию');
            return;
            
        } catch (e) {
            console.warn(`Попытка ${attempt} не удалась:`, e.message);
            
            // Если конфликт (409 от GitHub внутри воркера) или другая временная ошибка
            if ((e.message.includes('409') || e.message.toLowerCase().includes('conflict')) && attempt < maxRetries) {
                console.log(`Конфликт версий. Ждём ${attempt * 1000}мс и повторяем...`);
                await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
                continue;
            }
            
            console.error("Критическая ошибка отправки на модерацию:", e);
            return; 
        }
    }
}

// === ЗАГРУЗКА ДАННЫХ ===
async function loadData() {
    try {
        const data = JSON.parse(await apiGet("questions"));
        allCategories = data.categories || [];
        questions = allCategories.flatMap(c => c.questions);
    } catch (e) {
        console.error("Ошибка загрузки:", e);
        alert("Не удалось загрузить вопросы.");
    }
}

// === АВТОРИЗАЦИЯ ===
async function performLogin() {
    const l = document.getElementById("login-input").value.trim();
    const p = document.getElementById("pass-input").value.trim();
    if (!l || !p) { alert("Введите логин и пароль"); return; }
    try {
        const users = JSON.parse(await apiGet("users"));
        const user = users.find(u => u.login === l && u.password === p);
        if (user) {
            currentUser = user;
            localStorage.setItem("biology_user", JSON.stringify(user));
            updateUIForLoggedInUser();
            showPage("home");
        } else { alert("Неверный логин или пароль"); }
    } catch (e) {
        console.error(e);
        alert("Ошибка загрузки пользователей");
    }
}

function logout() {
    localStorage.removeItem("biology_user");
    location.reload();
}

// === UI ===
function updateUIForLoggedInUser() {
    const authSection = document.getElementById("auth-section");
    const userInfo = document.getElementById("user-info");
    const nameSpan = document.getElementById("username-display");
    const adminLink = document.getElementById("admin-link");
    const accountsLink = document.getElementById("accounts-link");
    const tasksBtn = document.getElementById("btn-add-question");
    const moderationLink = document.getElementById("moderation-link");

    if (currentUser) {
        if (authSection) authSection.style.display = "none";
        if (userInfo) userInfo.style.display = "block";
        if (nameSpan) nameSpan.innerText = currentUser.name;
        const isAdmin = currentUser.role === "admin";
		if (adminLink) adminLink.style.display = isAdmin ? "flex" : "none";
		if (accountsLink) accountsLink.style.display = isAdmin ? "flex" : "none";
		if (moderationLink) moderationLink.style.display = isAdmin ? "flex" : "none";
        if (tasksBtn) tasksBtn.style.display = isAdmin ? "inline-block" : "none";
        if (moderationLink) moderationLink.style.display = isAdmin ? "block" : "none";
        if (isAdmin) updateModerationBadge();
    } else {
        if (authSection) authSection.style.display = "block";
        if (userInfo) userInfo.style.display = "none";
        if (adminLink) adminLink.style.display = "none";
        if (accountsLink) accountsLink.style.display = "none";
        if (tasksBtn) tasksBtn.style.display = "none";
    }
}

function showPage(id) {
    document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
    const target = document.getElementById(id);
    if (target) target.classList.add("active");
    // подсветка активного пункта меню (градиент + свечение)
    document.querySelectorAll(".menu-item").forEach(m => m.classList.remove("active"));
    const link = document.querySelector(`.menu-item[onclick*="showPage('${id}')"]`);
    if (link) link.classList.add("active");
}

function goHome() { showPage("home"); }

// === ТЕСТ: ВЫБОР ТЕМ ===
function startTest() {
    if (!currentUser) { alert("Сначала войдите в аккаунт!"); return; }
    if (!allCategories || allCategories.length === 0) { alert("Нет доступных вопросов."); return; }
    showPage("contest");
    const topicScreen = document.getElementById('topic-selection-screen');
    const testScreen = document.getElementById('test-running-screen');
    if (topicScreen) topicScreen.style.display = 'block';
    if (testScreen) testScreen.style.display = 'none';
    renderTopicSelection();
}

function renderTopicSelection() {
    const container = document.getElementById('topics-checkbox-list');
    if (!container) return;
    let html = '';
    allCategories.forEach((cat, index) => {
        html += `<label class="topic-check-label">
            <input type="checkbox" class="topic-check" value="${index}" checked>
            <strong>${cat.name}</strong> (${cat.questions.length} вопр.)
        </label>`;
    });
    container.innerHTML = html;
}

function startSelectedTest() {
    const checkboxes = document.querySelectorAll('.topic-check:checked');
    if (checkboxes.length === 0) { alert("Выберите хотя бы одну тему!"); return; }
    let selectedQuestions = [];
    checkboxes.forEach(cb => {
        const cat = allCategories[parseInt(cb.value)];
        if (cat && cat.questions) selectedQuestions = selectedQuestions.concat(cat.questions);
    });
    if (selectedQuestions.length === 0) { alert("В выбранных темах нет вопросов."); return; }
    questions = shuffle(selectedQuestions);
    currentQIndex = 0;
    userAnswers = {};
    document.getElementById('topic-selection-screen').style.display = 'none';
    document.getElementById('test-running-screen').style.display = 'block';
    renderQ();
}

function startFullTest() {
    questions = shuffle(allCategories.flatMap(c => c.questions));
    currentQIndex = 0;
    userAnswers = {};
    document.getElementById('topic-selection-screen').style.display = 'none';
    document.getElementById('test-running-screen').style.display = 'block';
    renderQ();
}

// === ОТРИСОВКА ВОПРОСА ===
function renderQ() {
    if (!questions || questions.length === 0) return;
    const q = questions[currentQIndex];
    let html = `<div class="question-block"><h3>${q.text}</h3>`;

    if (q.type === "multiple_choice") {
        html += '<div class="options">';
        const isMulti = q.is_multi_select === true;
        const inputType = isMulti ? 'checkbox' : 'radio';
        const shuffledOptions = shuffle(q.options.map((opt, idx) => ({ idx, opt })));
        shuffledOptions.forEach(({ idx, opt }) => {
            let checked = "";
            if (isMulti) {
                const currentAns = Array.isArray(userAnswers[q.id]) ? userAnswers[q.id] : [];
                checked = currentAns.includes(idx) ? "checked" : "";
            } else {
                checked = userAnswers[q.id] === idx ? "checked" : "";
            }
            html += `<label>
                <input type="${inputType}" name="ans-${q.id}" value="${idx}" ${checked}
                       onchange="saveAnswer(${q.id}, ${idx}, ${isMulti})">
                ${opt}
            </label>`;
        });
        html += "</div>";
    } else if (q.type === "text_input") {
        const val = userAnswers[q.id] !== undefined ? String(userAnswers[q.id]) : "";
        html += `<input type="text" class="text-input" value="${val}" placeholder="Введите ответ..." oninput="saveAnswerText(${q.id}, this.value)">`;
    } else if (q.type === "table_fill") {
        html += `<table class="table-fill">`;
        if (q.headers && q.headers.length > 0) {
            html += `<thead><tr>${q.headers.map(h => `<th>${h}</th>`).join("")}</tr></thead>`;
        }
        html += `<tbody>`;
        const isOldFormat = q.rows && q.rows.length > 0 && q.rows[0].label !== undefined && !q.rows[0].cells;
        const shuffledRows = shuffle(q.rows);
        shuffledRows.forEach((r, rowIndex) => {
            html += `<tr>`;
            if (isOldFormat) {
                const val = (userAnswers[q.id] && userAnswers[q.id][r.key]) || "";
                html += `<td>${r.label || ""}</td>`;
                html += `<td><input type="text" class="text-input" value="${val}"
                         oninput="saveTableAnswer('${q.id}', '${r.key}', this.value)" placeholder="..."></td>`;
            } else {
                r.cells.forEach((cell, colIndex) => {
                    const uniqueKey = `${q.id}_r${rowIndex}_c${colIndex}`;
                    if (cell.is_hint) {
                        html += `<td class="hint-cell">${cell.value}</td>`;
                    } else {
                        const userVal = (userAnswers[q.id] && userAnswers[q.id][uniqueKey]) || "";
                        html += `<td><input type="text" class="text-input" value="${userVal}"
                                 oninput="saveTableAnswer('${q.id}', '${uniqueKey}', this.value)" placeholder="..."></td>`;
                    }
                });
            }
            html += `</tr>`;
        });
        html += `</tbody></table>`;
	} else if (q.type === "image_labeling") {
		STROKES_MAP[q.id] = q.strokes || [];
		html += `<div class="image-labeling-container">`;
		html += `<img src="${q.image_url}" class="labeling-image" data-qid="${q.id}" onload="renderStrokesOverlay(this)" alt="${q.text}">`;
		html += `<svg class="strokes-overlay" style="position:absolute; top:0; left:0; width:100%; height:100%; pointer-events:none; z-index:1;"></svg>`;
		q.labels.forEach((lbl, idx) => {
			html += `<div class="label-marker" style="left:${lbl.x}%; top:${lbl.y}%;">${idx + 1}</div>`;
		});
		html += `</div><div class="labeling-inputs">`;
		q.labels.forEach((lbl, idx) => {
			const key = `${q.id}_label_${idx}`;
			const val = (userAnswers[q.id] && userAnswers[q.id][key]) || "";
			html += `<div class="label-input-row">
						<span class="label-number">${idx + 1}.</span>
						<input type="text" class="text-input" value="${val}"
							   placeholder="Что обозначено цифрой ${idx + 1}?"
							   oninput="saveLabelAnswer('${q.id}', '${key}', this.value)">
					 </div>`;
		});
		html += `</div>`;
	}
    html += "</div>";
    document.getElementById("q-container").innerHTML = html;
    document.getElementById("counter").innerText = `${currentQIndex + 1} / ${questions.length}`;
    const btnPrev = document.getElementById('btn-prev');
    const btnNext = document.getElementById('btn-next');
    if (btnPrev) btnPrev.disabled = currentQIndex === 0;
    if (btnNext) btnNext.disabled = currentQIndex === questions.length - 1;
}

function renderStrokesOverlay(img) {
    const svg = img.parentElement.querySelector('.strokes-overlay');
    if (!svg) return;
    svg.innerHTML = '';
    const strokes = STROKES_MAP[img.dataset.qid] || [];
    if (!strokes.length) return;

    const w = img.clientWidth || 1;
    const h = img.clientHeight || 1;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const ns = 'http://www.w3.org/2000/svg';
    strokes.forEach(s => {
        if (!s.points || s.points.length < 2) return;
        const pl = document.createElementNS(ns, 'polyline');
        pl.setAttribute('points', s.points.map(p =>
            `${(p.x / 100 * w).toFixed(2)},${(p.y / 100 * h).toFixed(2)}`
        ).join(' '));
        pl.setAttribute('fill', 'none');
        pl.setAttribute('stroke', s.color || '#dc3545');
        pl.setAttribute('stroke-width', Math.max(1, (s.sizePct != null ? s.sizePct : 0.5) / 100 * w).toFixed(2));
        pl.setAttribute('stroke-linecap', 'round');
        pl.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(pl);
    });
}

window.addEventListener('resize', () => {
    document.querySelectorAll('.labeling-image').forEach(img => renderStrokesOverlay(img));
});

function saveAnswer(qId, val, isMulti = false) {
    if (isMulti) {
        if (!Array.isArray(userAnswers[qId])) userAnswers[qId] = [];
        const numVal = parseInt(val);
        const index = userAnswers[qId].indexOf(numVal);
        if (index > -1) {
            userAnswers[qId].splice(index, 1);
        } else {
            userAnswers[qId].push(numVal);
        }
    } else {
        userAnswers[qId] = parseInt(val);
    }
}

function saveAnswerText(qId, val) {
    userAnswers[qId] = String(val);
}

function saveTableAnswer(qId, key, val) {
    if (!userAnswers[qId]) userAnswers[qId] = {};
    userAnswers[qId][key] = String(val);
}

function saveLabelAnswer(qId, key, val) {
    if (!userAnswers[qId]) userAnswers[qId] = {};
    userAnswers[qId][key] = String(val);
}

function nextQ() { if (currentQIndex < questions.length - 1) { currentQIndex++; renderQ(); } }
function prevQ() { if (currentQIndex > 0) { currentQIndex--; renderQ(); } }

// === ВСПОМОГАТЕЛЬНАЯ: сравнение массивов ===
function arraysEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    const sa = [...a].sort();
    const sb = [...b].sort();
    return sa.every((v, i) => v === sb[i]);
}

// === ПОДСЧЁТ РЕЗУЛЬТАТА ===
async function finishTest() {
    let score = 0;
    let maxScore = 0;
    const reviewItems = [];

    for (const q of questions) {
        maxScore += q.points;
        const ans = userAnswers[q.id];
        let isCorrect = false;
        let detailText = "";
        let earnedPoints = 0;

        if (q.type === "multiple_choice") {
            if (q.is_multi_select) {
                const userAns = Array.isArray(ans) ? [...ans].sort() : [];
                const correctAns = Array.isArray(q.correct_indices) ? [...q.correct_indices].sort() : [];
                isCorrect = arraysEqual(userAns, correctAns);
                const userText = userAns.map(i => q.options[i]).join(", ") || "(нет ответа)";
                const correctText = correctAns.map(i => q.options[i]).join(", ");
                detailText = `Ваш ответ: ${userText} | Правильные: ${correctText}`;
            } else {
                isCorrect = (ans === q.correct_index);
                const userOpt = (ans !== undefined && ans !== null) ? q.options[ans] : "(нет ответа)";
                detailText = `Ваш ответ: ${userOpt} | Правильный: ${q.options[q.correct_index]}`;
            }
            earnedPoints = isCorrect ? q.points : 0;
        }
        else if (q.type === "text_input") {
            const hasAnswer = ans !== undefined && ans !== null && String(ans).trim() !== "";
            if (hasAnswer && q.accepted_answers && Array.isArray(q.accepted_answers)) {
                const normalizedAns = String(ans).toLowerCase().trim();
                isCorrect = q.accepted_answers.some(acc => acc.toLowerCase().trim() === normalizedAns);
            }
            earnedPoints = isCorrect ? q.points : 0;
            const displayAns = hasAnswer ? String(ans).trim() : "(пусто)";
            const correctList = (q.accepted_answers && q.accepted_answers.length > 0)
                ? q.accepted_answers.join(", ")
                : "(эталон не задан)";
            detailText = `Ваш ответ: "${displayAns}" | Правильные: ${correctList}`;
            if (hasAnswer) {
                await submitForModeration(q, ans);
                detailText += " | Ожидает проверки";
            }
        }
        else if (q.type === "table_fill" && ans) {
            let correctCells = 0;
            let totalTaskCells = 0;
            q.rows.forEach((r, rowIndex) => {
                if (r.cells) {
                    r.cells.forEach((cell, colIndex) => {
                        if (cell.is_hint) return;
                        totalTaskCells++;
                        const uniqueKey = `${q.id}_r${rowIndex}_c${colIndex}`;
                        const userVal = (ans[uniqueKey] || "").toLowerCase().trim();
                        const correctVal = (cell.value || "").toLowerCase().trim();
                        if (correctVal === "") return;
                        if (userVal && (userVal === correctVal || userVal.includes(correctVal) || correctVal.includes(userVal))) {
                            correctCells++;
                        }
                    });
                }
            });
            if (totalTaskCells > 0) {
                earnedPoints = Math.round((correctCells / totalTaskCells) * q.points);
                if (correctCells === totalTaskCells) isCorrect = true;
            }
            detailText = `Верно ячеек: ${correctCells}/${totalTaskCells}`;
            await submitForModeration(q, ans);
            detailText += " | Ожидает проверки";
        }
        else if (q.type === "image_labeling" && ans) {
            let correctLabels = 0;
            let totalLabels = q.labels ? q.labels.length : 0;
            q.labels.forEach((lbl, idx) => {
                const key = `${q.id}_label_${idx}`;
                const userVal = (ans[key] || "").toLowerCase().trim();
                let isMatch = false;
                if (lbl.accepted_answers && Array.isArray(lbl.accepted_answers)) {
                    isMatch = lbl.accepted_answers.some(acc => acc.toLowerCase().trim() === userVal);
                } else if (lbl.correct_answer) {
                    isMatch = lbl.correct_answer.toLowerCase().trim() === userVal;
                }
                if (isMatch) correctLabels++;
            });
            if (totalLabels > 0) {
                earnedPoints = Math.round((correctLabels / totalLabels) * q.points);
                if (correctLabels === totalLabels) isCorrect = true;
            }
            detailText = `Верно подписей: ${correctLabels}/${totalLabels}`;
            await submitForModeration(q, ans);
            detailText += " | Ожидает проверки";
        }

        score += earnedPoints;

        reviewItems.push({
            text: q.text,
            points: q.points,
            earned: earnedPoints,
            isCorrect: isCorrect,
            detail: detailText,
            type: q.type
        });
    }

    const percent = maxScore > 0 ? Math.round((score / maxScore) * 100) : 0;
    document.getElementById("score-display").innerText = `Итог: ${score} из ${maxScore} баллов (${percent}%)`;

    const container = document.getElementById('review-list-container');
    if (container) {
        let html = '<ul class="tasks-list">';
        reviewItems.forEach(item => {
            let typeName = item.type === 'multiple_choice' ? "[Выбор]" : item.type === 'text_input' ? "[Текст]" : item.type === 'table_fill' ? "[Таблица]" : "[Картинка]";
            const statusClass = item.isCorrect ? "status-correct" : "status-wrong";
            html += `
                <li class="tasks-item ${statusClass}">
                    <div style="flex-grow:1; padding-left: 10px;">
                        <span class="task-type-badge">${typeName}</span>
                        <strong>${item.text}</strong>
                        <div style="margin-top:5px; font-size:13px; color:var(--text-light);">
                            ${item.detail}<br>
                            <span style="color:var(--accent);">Получено: ${item.earned} из ${item.points}</span>
                        </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:10px; padding-right: 10px;">
                        <span class="task-status-icon ${item.isCorrect ? 'ok' : 'bad'}">${item.isCorrect ? '✓' : '✗'}</span>
                    </div>
                </li>`;
        });
        html += '</ul>';
        container.innerHTML = html;
    }

    if (currentUser) {
        try {
            let currentHistory = await loadUserHistory(currentUser.login);
            Object.assign(currentHistory, userAnswers);
            await saveUserHistory(currentUser.login, currentHistory);
        } catch (e) { console.error("Не удалось сохранить историю:", e); }
    }
    showPage("results");
}

// === АДМИН: РЕДАКТОР И АККАУНТЫ ===
function openEditor() {
    showPage("editor");
    apiGet("questions").then(t => { document.getElementById("editor-area").value = t; })
        .catch(e => { document.getElementById("save-status").innerText = "Ошибка: " + e.message; });
}

// Структурная валидация вопросов (P3)
function validateQuestionsJson(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.categories)) {
        throw new Error('Ожидается объект вида { "categories": [...] }');
    }
    data.categories.forEach((c, ci) => {
        if (!c || typeof c !== 'object') throw new Error(`Категория #${ci} должна быть объектом`);
        if (typeof c.name !== 'string' || !c.name.trim()) throw new Error(`Категория #${ci} должна иметь непустое имя`);
        if (!Array.isArray(c.questions)) throw new Error(`Категория "${c.name}" должна содержать массив questions`);
        c.questions.forEach((q, qi) => {
            if (!q || typeof q !== 'object') throw new Error(`Вопрос #${qi} категории "${c.name}" должен быть объектом`);
            if (typeof q.id !== 'number') throw new Error(`Вопрос #${qi} категории "${c.name}" должен иметь numeric id`);
            if (typeof q.type !== 'string') throw new Error(`Вопрос #${qi} категории "${c.name}" должен иметь тип`);
            if (typeof q.text !== 'string') throw new Error(`Вопрос #${qi} категории "${c.name}" должен иметь текст`);
            if (!Number.isFinite(q.points) || q.points < 0) throw new Error(`Вопрос #${qi} категории "${c.name}" должен иметь points >= 0`);
            switch (q.type) {
                case 'multiple_choice':
                    if (!Array.isArray(q.options) || q.options.length === 0) throw new Error(`Вопрос ${q.id}: multiple_choice требует непустой массив options`);
                    if (q.is_multi_select === true) {
                        if (!Array.isArray(q.correct_indices) || q.correct_indices.length === 0) throw new Error(`Вопрос ${q.id}: is_multi_select требует непустой массив correct_indices`);
                    } else if (typeof q.correct_index !== 'number') {
                        throw new Error(`Вопрос ${q.id}: для одиночного выбора требуется numeric correct_index`);
                    }
                    break;
                case 'text_input':
                    if (!Array.isArray(q.accepted_answers)) throw new Error(`Вопрос ${q.id}: text_input требует массив accepted_answers`);
                    break;
                case 'table_fill':
                    if (!Array.isArray(q.headers)) throw new Error(`Вопрос ${q.id}: table_fill требует массив headers`);
                    if (!Array.isArray(q.rows)) throw new Error(`Вопрос ${q.id}: table_fill требует массив rows`);
                    break;
                case 'image_labeling':
                    if (typeof q.image_url !== 'string' || !q.image_url) throw new Error(`Вопрос ${q.id}: image_labeling требует image_url`);
                    if (!Array.isArray(q.strokes)) throw new Error(`Вопрос ${q.id}: image_labeling требует массив strokes`);
                    if (!Array.isArray(q.labels)) throw new Error(`Вопрос ${q.id}: image_labeling требует массив labels`);
                    break;
                default:
                    throw new Error(`Вопрос ${q.id}: неизвестный тип "${q.type}"`);
            }
        });
    });
}

async function saveToGithub() {
    const content = document.getElementById("editor-area").value;
    const statusEl = document.getElementById("save-status");
    let data;
    try {
        data = JSON.parse(content);
        validateQuestionsJson(data);
    } catch (e) {
        statusEl.innerText = "Ошибка: " + (e && e.message ? e.message : "невалидный JSON");
        statusEl.style.color = "red";
        return;
    }
    try {
        await apiPut("questions", content);
        statusEl.innerText = "Сохранено"; statusEl.style.color = "green";
    } catch (e) { statusEl.innerText = "Ошибка: " + e.message; statusEl.style.color = "red"; }
}

async function openAccountsManager() {
    showPage("accounts-page");
    let users;
    try { users = JSON.parse(await apiGet("users")); } catch (e) {
        document.getElementById("accounts-container").innerHTML = `<p style="color:red;">Ошибка: ${e.message}</p>`; return;
    }
    let html = "<h3>Список аккаунтов</h3><table class=\"table-fill\"><tr><th>Логин</th><th>Имя</th><th>Роль</th><th>Действия</th></tr>";
    users.forEach((u, index) => {
        html += `<tr><td>${u.login}</td><td>${u.name}</td><td>${u.role}</td><td><button onclick="deleteAccount(${index})" class="btn-danger">Удалить</button></td></tr>`;
    });
    html += `</table><br><hr><h4>Добавить новый аккаунт</h4>
        <input type="text" id="new-login" placeholder="Логин" class="text-input">
        <input type="password" id="new-pass" placeholder="Пароль" class="text-input">
        <input type="text" id="new-name" placeholder="Отображаемое имя" class="text-input">
        <select id="new-role" class="text-input"><option value="user">Пользователь</option><option value="admin">Администратор</option></select>
        <button onclick="addAndSaveAccount()" class="btn-primary">Добавить и сохранить</button><p id="acc-status"></p>`;
    document.getElementById("accounts-container").innerHTML = html;
}

async function addAndSaveAccount() {
    const login = document.getElementById("new-login").value.trim();
    const pass = document.getElementById("new-pass").value.trim();
    const name = document.getElementById("new-name").value.trim();
    const role = document.getElementById("new-role").value;
    const statusEl = document.getElementById("acc-status");
    if (!login || !pass || !name) { statusEl.innerText = "Заполните все поля"; statusEl.style.color = "red"; return; }
    let users;
    try { users = JSON.parse(await apiGet("users")); } catch (e) { statusEl.innerText = "Ошибка: " + e.message; statusEl.style.color = "red"; return; }
    if (users.some(u => u.login === login)) { statusEl.innerText = "Такой логин уже существует"; statusEl.style.color = "red"; return; }
    users.push({ login, password: pass, name, role });
    try {
        await apiPut("users", JSON.stringify(users, null, 2));
        statusEl.innerText = "Добавлено и сохранено"; statusEl.style.color = "green";
        openAccountsManager();
    } catch (e) { statusEl.innerText = "Ошибка сохранения: " + e.message; statusEl.style.color = "red"; }
}

async function deleteAccount(index) {
    if (!confirm("Точно удалить этот аккаунт?")) return;
    let users;
    try { users = JSON.parse(await apiGet("users")); } catch (e) { alert("Ошибка: " + e.message); return; }
    users.splice(index, 1);
    try { await apiPut("users", JSON.stringify(users, null, 2)); openAccountsManager(); } catch (e) { alert("Ошибка: " + e.message); }
}

// === ВКЛАДКА ЗАДАНИЯ ===
async function openTasksList() {
    showPage('tasks-page');
    const btnAdd = document.getElementById('btn-add-question');
    if (currentUser && currentUser.role === 'admin') { if (btnAdd) btnAdd.style.display = 'inline-block'; }
    else { if (btnAdd) btnAdd.style.display = 'none'; }
    const formContainer = document.getElementById('add-form-container');
    if (formContainer) formContainer.style.display = 'none';

    let userHistory = {};
    let submissions = [];
    if (currentUser) {
        const [history, subs] = await Promise.all([
            loadUserHistory(currentUser.login),
            loadSubmissions()
        ]);
        userHistory = history;
        submissions = subs;
    }
    loadAndRenderTasks(userHistory, submissions);
}

async function loadAndRenderTasks(userHistory = {}, submissions = []) {
    const container = document.getElementById('tasks-list-container');
    try {
        const data = JSON.parse(await apiGet('questions'));
        let html = '';
        if (!data.categories || data.categories.length === 0) {
            html = '<p>Пока нет ни одного вопроса.</p>';
        } else {
            const isAdmin = currentUser && currentUser.role === 'admin';
            data.categories.forEach((cat, catIndex) => {
                html += `<h4 class="task-category-header">${cat.name}</h4>`;
                html += '<ul class="tasks-list">';
                cat.questions.forEach((q, qIndexInCat) => {
                    let typeName = q.type === 'multiple_choice' ? "[Выбор]" : q.type === 'text_input' ? "[Текст]" : q.type === 'table_fill' ? "[Таблица]" : "[Картинка]";
                    let statusClass = "";
                    const savedAns = userHistory[q.id];
                    if (savedAns !== undefined) {
                        let isCorrect = false;
                        if (q.type === 'multiple_choice') {
                            if (q.is_multi_select) {
                                const userAns = Array.isArray(savedAns) ? [...savedAns].sort() : [];
                                const correctAns = Array.isArray(q.correct_indices) ? [...q.correct_indices].sort() : [];
                                isCorrect = arraysEqual(userAns, correctAns);
                            } else {
                                isCorrect = (savedAns === q.correct_index);
                            }
                        } else if (q.type === 'text_input') {
                            const approvedSub = submissions.find(s =>
                                s.questionId === q.id && s.userId === currentUser?.login && s.status === 'approved'
                            );
                            if (approvedSub) {
                                isCorrect = true;
                            } else if (q.accepted_answers && Array.isArray(q.accepted_answers)) {
                                const normalizedAns = String(savedAns).toLowerCase().trim();
                                isCorrect = q.accepted_answers.some(acc => acc.toLowerCase().trim() === normalizedAns);
                            }
                        } else if (q.type === 'table_fill') {
                            const approvedSub = submissions.find(s =>
                                s.questionId === q.id && s.userId === currentUser?.login && s.status === 'approved'
                            );
                            if (approvedSub) {
                                isCorrect = true;
                            } else if (q.rows && q.rows[0] && q.rows[0].cells) {
                                let correctCells = 0, totalCells = 0;
                                q.rows.forEach((r, rowIndex) => {
                                    r.cells.forEach((cell, colIndex) => {
                                        if (cell.is_hint) return;
                                        totalCells++;
                                        const uniqueKey = `${q.id}_r${rowIndex}_c${colIndex}`;
                                        const userVal = (savedAns[uniqueKey] || "").toLowerCase().trim();
                                        const correctVal = (cell.value || "").toLowerCase().trim();
                                        if (correctVal === "") return;
                                        if (userVal && (userVal === correctVal || userVal.includes(correctVal) || correctVal.includes(userVal))) correctCells++;
                                    });
                                });
                                isCorrect = (totalCells > 0 && correctCells === totalCells);
                            }
                        } else if (q.type === 'image_labeling') {
                            const approvedSub = submissions.find(s =>
                                s.questionId === q.id && s.userId === currentUser?.login && s.status === 'approved'
                            );
                            if (approvedSub) {
                                isCorrect = true;
                            } else if (savedAns && q.labels) {
                                let correctLabels = 0;
                                let totalLabels = q.labels.length;
                                q.labels.forEach((lbl, idx) => {
                                    const key = `${q.id}_label_${idx}`;
                                    const userVal = (savedAns[key] || "").toLowerCase().trim();
                                    let isMatch = false;
                                    if (lbl.accepted_answers && Array.isArray(lbl.accepted_answers)) {
                                        isMatch = lbl.accepted_answers.some(acc => acc.toLowerCase().trim() === userVal);
                                    } else if (lbl.correct_answer) {
                                        isMatch = lbl.correct_answer.toLowerCase().trim() === userVal;
                                    }
                                    if (isMatch) correctLabels++;
                                });
                                isCorrect = (totalLabels > 0 && correctLabels === totalLabels);
                            }
                        }
                        statusClass = isCorrect ? "status-correct" : "status-wrong";
                    }
                    html += `<li class="tasks-item ${statusClass}">`;
                    html += `<div style="flex-grow:1; padding-left: 10px;"><span class="task-type-badge">${typeName}</span> ${q.text}</div>`;
                    html += `<div style="display:flex; align-items:center; gap:10px; padding-right: 10px;">`;
                    html += `<span class="task-points">${q.points} балл</span>`;
                    if (isAdmin) {
                        html += `<button onclick="editQuestion(${catIndex}, ${qIndexInCat})" class="btn-warn">Изменить</button>`;
                        if ((q.type === 'text_input' || q.type === 'table_fill' || q.type === 'image_labeling') && savedAns !== undefined) {
                            html += `<button onclick="openQuestionModeration('${q.id}', '${q.type}')" class="btn-info">🔍 Проверить</button>`;
                        }
                        html += `<button onclick="deleteQuestion('${cat.id}', ${qIndexInCat})" class="btn-danger">Удалить</button>`;
                    }
                    html += `</div></li>`;
                });
                html += '</ul>';
            });
        }
        container.innerHTML = html;
    } catch (e) {
        console.error(e);
        container.innerHTML = `<p style="color:red;">Ошибка загрузки списка: ${e.message}</p>`;
    }
}

async function deleteQuestion(categoryId, questionIndex) {
    if (!confirm("Точно удалить этот вопрос?")) return;
    try {
        const data = JSON.parse(await apiGet('questions'));
        const catIndex = data.categories.findIndex(c => c.id === categoryId);
        if (catIndex === -1) { alert("Категория не найдена."); return; }
        data.categories[catIndex].questions.splice(questionIndex, 1);
        await apiPut('questions', JSON.stringify(data, null, 2));
        let userHistory = currentUser ? await loadUserHistory(currentUser.login) : {};
        loadAndRenderTasks(userHistory);
    } catch (e) { alert("Ошибка: " + e.message); }
}

async function editQuestion(catIndex, qIndex) {
    try {
        const data = JSON.parse(await apiGet('questions'));
        const category = data.categories[catIndex];
        const question = category.questions[qIndex];
        editingContext = { catIndex, qIndex, questionId: question.id };
        document.getElementById('task-category').value = category.name;
        document.getElementById('task-type').value = question.type;
        document.getElementById('task-text').value = question.text;
        document.getElementById('task-points').value = question.points;
        const formTitle = document.querySelector('#add-form-container h4');
        if (formTitle) formTitle.innerText = "Редактирование вопроса";
        const saveBtn = document.querySelector('#add-form-container button.btn-primary');
        if (saveBtn) saveBtn.innerText = "Сохранить изменения";
        const form = document.getElementById('add-form-container');
        form.style.display = 'block';
        toggleTaskFields();
        setTimeout(() => fillSpecificFields(question), 100);
        showPage('tasks-page');
    } catch (e) { alert("Ошибка: " + e.message); }
}

function fillSpecificFields(q) {
    if (q.type === 'multiple_choice') {
        const list = document.getElementById('mc-options-list');
        list.innerHTML = '';
        q.options.forEach(opt => {
            const div = document.createElement('div');
            div.className = 'mc-option-row';
            div.innerHTML = `<input type="text" class="text-input mc-opt-val" value="${opt}" placeholder="Вариант"><button onclick="this.parentElement.remove()" class="btn-nav" style="color:red;">-</button>`;
            list.appendChild(div);
        });
        const isMulti = q.is_multi_select === true;
        const multiCheck = document.getElementById('mc-is-multi');
        if (multiCheck) multiCheck.checked = isMulti;
        if (isMulti) {
            toggleMultiSelectUI();
            const correctIndices = q.correct_indices || [];
            correctIndices.forEach(idx => {
                const cb = document.querySelector(`.mc-correct-check[value="${idx}"]`);
                if (cb) cb.checked = true;
            });
        } else {
            document.getElementById('mc-correct-index').value = q.correct_index || 0;
        }
    } else if (q.type === 'text_input') {
        document.getElementById('ti-accepted').value = (q.accepted_answers || []).join(', ');
    } else if (q.type === 'table_fill') {
        document.getElementById('tf-headers').value = (q.headers || []).join(', ');
        const rowsList = document.getElementById('tf-rows-list');
        rowsList.innerHTML = '';
        if (q.rows && q.rows[0] && q.rows[0].cells) {
            q.rows.forEach((r, rowIdx) => {
                const div = document.createElement('div');
                div.className = 'tf-row-block';
                let cellsHtml = '';
                r.cells.forEach((cell, i) => {
                    cellsHtml += `<div class="tf-cell-block"><label><b>Колонка ${i+1}</b></label><br><input type="text" class="text-input tf-cell-val" value="${cell.value}" style="width:70%; display:inline-block;"><label style="display:inline-block; margin-left:10px;"><input type="checkbox" class="tf-cell-hint" ${cell.is_hint ? 'checked' : ''}> Подсказка?</label></div>`;
                });
                div.innerHTML = `<strong>Строка ${rowIdx + 1}</strong>${cellsHtml}<button onclick="this.parentElement.remove()" class="btn-nav" style="color:red;">Удалить строку</button>`;
                rowsList.appendChild(div);
            });
        } else if (q.rows && q.rows[0] && q.rows[0].label !== undefined) {
            q.rows.forEach(r => {
                const div = document.createElement('div');
                div.className = 'tf-row-block';
                div.innerHTML = `<strong>Строка</strong><br><label>Метка:</label><input type="text" class="text-input tf-label" value="${r.label}"><label>Значение:</label><input type="text" class="text-input tf-value" value="${r.correct_value}"><button onclick="this.parentElement.remove()" class="btn-nav" style="color:red; float:right;">Удалить</button><div style="clear:both;"></div>`;
                rowsList.appendChild(div);
            });
        }
	} else if (q.type === 'image_labeling') {
		document.getElementById('il-image-url').value = q.image_url || '';
		ilPendingStrokes = (q.strokes || []);   // сконвертируются в onload картинки
		if (q.image_url) {
			loadImageForEditing();
			setTimeout(() => {
				ilLabels = (q.labels || []).map(l => ({ x: l.x, y: l.y, color: l.color || '#dc3545' }));
				drawIlCanvas();
				updateIlLabelsList();
				setTimeout(() => {
					const inputs = document.querySelectorAll('.il-label-answer');
					(q.labels || []).forEach((lbl, idx) => {
						if (inputs[idx] && lbl.accepted_answers && lbl.accepted_answers.length > 0) {
							inputs[idx].value = lbl.accepted_answers[0];
						}
					});
				}, 200);
			}, 500);
		}
	}
}

function toggleAddForm(forceOpen = false) {
    const form = document.getElementById('add-form-container');
    if (forceOpen || form.style.display === 'none') {
        form.style.display = 'block';
        toggleTaskFields();
    } else {
        form.style.display = 'none';
        editingContext = null;
        resetFormUI();
    }
}

function resetFormUI() {
    const formTitle = document.querySelector('#add-form-container h4');
    if (formTitle) formTitle.innerText = "Новый вопрос";
    const saveBtn = document.querySelector('#add-form-container button.btn-primary');
    if (saveBtn) saveBtn.innerText = "Сохранить вопрос";
    document.getElementById('task-category').value = '';
    document.getElementById('task-text').value = '';
    document.getElementById('task-points').value = '1';
    document.getElementById('dynamic-fields-container').innerHTML = '';
    const statusEl = document.getElementById('task-status');
    if (statusEl) statusEl.innerText = '';
    
    // СБРАСЫВАЕМ ДАННЫЕ КАНВАСА
	ilStrokes = [];
	ilLabels = [];
	ilPendingStrokes = null;
    ilCanvas = null;
    ilCtx = null;
    ilImage = null;
}

function toggleTaskFields() {
    const type = document.getElementById('task-type').value;
    const container = document.getElementById('dynamic-fields-container');
    let html = '';
    if (type === 'multiple_choice') {
        html = `
            <h4>Варианты ответов</h4>
            <div id="mc-options-list">
                <div class="mc-option-row"><input type="text" class="text-input mc-opt-val" placeholder="Вариант 1"><button onclick="this.parentElement.remove()" class="btn-nav" style="color:red;">-</button></div>
                <div class="mc-option-row"><input type="text" class="text-input mc-opt-val" placeholder="Вариант 2"><button onclick="this.parentElement.remove()" class="btn-nav" style="color:red;">-</button></div>
            </div>
            <button onclick="addMcOption()" class="btn-nav">+ Добавить вариант</button>
            <br><br>
            <label style="display:block; margin-bottom:10px; font-weight:bold;">
                <input type="checkbox" id="mc-is-multi" onchange="toggleMultiSelectUI()"> Несколько правильных вариантов
            </label>
            <div id="mc-correct-selection" style="display:none; padding:10px; border:1px dashed var(--border-input); border-radius:4px; background:var(--bg-input);">
                <p style="margin-top:0; font-size:13px; color:var(--text-muted);">Отметьте правильные варианты:</p>
                <div id="mc-correct-checkboxes"></div>
            </div>
            <div id="mc-single-index-block">
                <label>Индекс правильного ответа (начинается с 0):</label>
                <input type="number" id="mc-correct-index" value="0" min="0" class="text-input" style="width:80px;">
            </div>
        `;
    } else if (type === 'text_input') {
        html = `<h4>Проверка ответа</h4><label>Разрешённые ответы (через запятую):</label><input type="text" id="ti-accepted" placeholder="ответ1, ответ2" class="text-input">`;
    } else if (type === 'table_fill') {
        html = `<h4>Структура таблицы</h4><label>Заголовки колонок (через запятую):</label><input type="text" id="tf-headers" placeholder="Колонка 1, Колонка 2" class="text-input"><div id="tf-rows-list"></div><button onclick="addTfRow()" class="btn-nav">+ Добавить строку данных</button>`;
    } else if (type === 'image_labeling') {
        html = `
            <h4>Изображение и метки</h4>
            <label>URL изображения:</label>
            <input type="text" id="il-image-url" placeholder="https://..." class="text-input">
            <button onclick="loadImageForEditing()" class="btn-nav" style="margin-top:5px;">Загрузить изображение</button>
            <div id="il-canvas-container" style="display:none; margin-top:15px; border:1px solid var(--border-input); border-radius:6px; overflow:hidden;">
                <canvas id="il-canvas" style="width:100%; cursor:crosshair;"></canvas>
                <div style="padding:10px; background:var(--bg-button); display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
                    <label>Цвет маркера:</label>
                    <input type="color" id="il-color" value="#dc3545" style="width:40px; height:30px; border:none; cursor:pointer;">
                    <label>Размер кисти:</label>
                    <input type="range" id="il-brush-size" min="1" max="20" value="3" style="width:100px;">
                    <button onclick="setIlTool('draw')" class="btn-nav" id="il-tool-draw">✏️ Рисовать</button>
                    <button onclick="setIlTool('place')" class="btn-nav" id="il-tool-place">📍 Поставить метку</button>
                    <button onclick="undoIlStroke()" class="btn-nav">↩ Отменить</button>
                    <button onclick="clearIlCanvas()" class="btn-nav" style="color:red;">🗑 Очистить</button>
                </div>
                <div id="il-labels-list" style="padding:10px; max-height:200px; overflow-y:auto;"></div>
            </div>
        `;
    }
    container.innerHTML = html;
}

function toggleMultiSelectUI() {
    const isMulti = document.getElementById('mc-is-multi').checked;
    const multiBlock = document.getElementById('mc-correct-selection');
    const singleBlock = document.getElementById('mc-single-index-block');
    const checkboxesContainer = document.getElementById('mc-correct-checkboxes');
    if (isMulti) {
        multiBlock.style.display = 'block';
        singleBlock.style.display = 'none';
        const opts = Array.from(document.querySelectorAll('.mc-opt-val')).map(i => i.value.trim()).filter(v => v);
        let cbHtml = '';
        opts.forEach((opt, idx) => {
            cbHtml += `<label style="display:block; margin:5px 0; cursor:pointer;"><input type="checkbox" class="mc-correct-check" value="${idx}" data-opt="${opt}"> ${opt}</label>`;
        });
        if (opts.length === 0) cbHtml = '<p style="color:var(--text-light);">Сначала добавьте варианты ответов выше.</p>';
        checkboxesContainer.innerHTML = cbHtml;
    } else {
        multiBlock.style.display = 'none';
        singleBlock.style.display = 'block';
    }
}

function addMcOption() {
    const list = document.getElementById('mc-options-list');
    const div = document.createElement('div');
    div.className = 'mc-option-row';
    div.innerHTML = `<input type="text" class="text-input mc-opt-val" placeholder="Вариант ${list.children.length + 1}"><button onclick="this.parentElement.remove()" class="btn-nav" style="color:red;">-</button>`;
    list.appendChild(div);
}

function addTfRow() {
    const list = document.getElementById('tf-rows-list');
    const headersInput = document.getElementById('tf-headers').value.trim();
    if (!headersInput) { alert("Сначала заполните заголовки колонок!"); return; }
    const cols = headersInput.split(',');
    const div = document.createElement('div');
    div.className = 'tf-row-block';
    let cellsHtml = '';
    cols.forEach((colName, i) => {
        cellsHtml += `<div class="tf-cell-block"><label><b>Колонка ${i+1}: ${colName.trim()}</b></label><br><input type="text" class="text-input tf-cell-val" placeholder="Введите правильный ответ..." style="width:70%; display:inline-block;"><label style="display:inline-block; margin-left:10px;"><input type="checkbox" class="tf-cell-hint"> Подсказка?</label></div>`;
    });
    div.innerHTML = `<strong>Строка ${list.children.length + 1}</strong>${cellsHtml}<button onclick="this.parentElement.remove()" class="btn-nav" style="color:red;">Удалить строку</button>`;
    list.appendChild(div);
}

async function saveNewQuestion() {
    const category = document.getElementById('task-category').value.trim();
    const type = document.getElementById('task-type').value;
    const text = document.getElementById('task-text').value.trim();
    const points = parseInt(document.getElementById('task-points').value) || 1;
    const statusEl = document.getElementById('task-status');
    if (!category || !text) { statusEl.innerText = "Ошибка: заполните тему и текст"; statusEl.style.color = "red"; return; }
    let questionObj = { id: Date.now(), type, text, points };
    try {
        if (type === 'multiple_choice') {
            const opts = Array.from(document.querySelectorAll('.mc-opt-val')).map(i => i.value.trim()).filter(v => v);
            const isMulti = document.getElementById('mc-is-multi')?.checked;
            if (opts.length < 2) throw new Error("Нужно минимум 2 варианта");
            questionObj.options = opts;
            questionObj.is_multi_select = isMulti;
            if (isMulti) {
                const checkedBoxes = document.querySelectorAll('.mc-correct-check:checked');
                const correctIndices = Array.from(checkedBoxes).map(cb => parseInt(cb.value));
                if (correctIndices.length === 0) throw new Error("Выберите хотя бы один правильный вариант!");
                questionObj.correct_indices = correctIndices.sort((a, b) => a - b);
                delete questionObj.correct_index;
            } else {
                const correctIdx = parseInt(document.getElementById('mc-correct-index').value);
                if (isNaN(correctIdx) || correctIdx < 0 || correctIdx >= opts.length) throw new Error(`Неверный индекс (от 0 до ${opts.length - 1})`);
                questionObj.correct_index = correctIdx;
                delete questionObj.correct_indices;
                delete questionObj.is_multi_select;
            }
        } else if (type === 'text_input') {
            const accStr = document.getElementById('ti-accepted').value.trim();
            if (!accStr) throw new Error("Укажите правильный ответ");
            questionObj.accepted_answers = accStr.split(',').map(s => s.trim().toLowerCase());
        } else if (type === 'table_fill') {
            const headersStr = document.getElementById('tf-headers').value.trim();
            if (!headersStr) throw new Error("Укажите заголовки");
            questionObj.headers = headersStr.split(',').map(h => h.trim());
            const rowEls = document.querySelectorAll('#tf-rows-list > div');
            if (rowEls.length === 0) throw new Error("Добавьте хотя бы одну строку");
            questionObj.rows = [];
            rowEls.forEach(el => {
                const cellVals = el.querySelectorAll('.tf-cell-val');
                const cellHints = el.querySelectorAll('.tf-cell-hint');
                const rowData = { cells: [] };
                for (let i = 0; i < cellVals.length; i++) {
                    rowData.cells.push({ value: cellVals[i].value.trim(), is_hint: cellHints[i].checked });
                }
                if (rowData.cells.some(c => c.value !== "" || c.is_hint)) questionObj.rows.push(rowData);
            });
            if (questionObj.rows.length === 0) throw new Error("Все строки пустые");
		} else if (type === 'image_labeling') {
			const imageUrl = document.getElementById('il-image-url').value.trim();
			if (!imageUrl) throw new Error("Укажите URL изображения");
			questionObj.image_url = imageUrl;
			
			// СОХРАНЯЕМ ШТРИХИ (РИСУНКИ)
			questionObj.strokes = ilStrokes.map(s => ({
				color: s.color,
				sizePct: s.sizePct,
				points: s.points
			}));
			
			const answerInputs = document.querySelectorAll('.il-label-answer');
			questionObj.labels = ilLabels.map((lbl, idx) => {
				const answerInput = answerInputs[idx];
				const answer = answerInput ? answerInput.value.trim() : "";
				return {
					x: lbl.x,
					y: lbl.y,
					color: lbl.color,
					accepted_answers: answer ? [answer.toLowerCase()] : []
				};
			});
			if (questionObj.labels.length === 0) throw new Error("Поставьте хотя бы одну метку на изображении");
		}
        const data = JSON.parse(await apiGet('questions'));
        if (editingContext) {
            const oldCat = data.categories[editingContext.catIndex];
            const oldQuestion = oldCat ? oldCat.questions[editingContext.qIndex] : null;
            let targetCat = data.categories.find(c => c.name.toLowerCase() === category.toLowerCase());
            if (!targetCat) { targetCat = { id: category.toLowerCase().replace(/\s+/g, '_'), name: category, questions: [] }; data.categories.push(targetCat); }
            if (oldCat && oldQuestion) {
                const idxInOld = oldCat.questions.findIndex(q => q.id === editingContext.questionId);
                if (idxInOld !== -1) oldCat.questions.splice(idxInOld, 1);
            }
            if (oldQuestion) questionObj.id = oldQuestion.id;
            targetCat.questions.push(questionObj);
        } else {
            let cat = data.categories.find(c => c.name.toLowerCase() === category.toLowerCase());
            if (!cat) { cat = { id: category.toLowerCase().replace(/\s+/g, '_'), name: category, questions: [] }; data.categories.push(cat); }
            cat.questions.push(questionObj);
        }
        await apiPut('questions', JSON.stringify(data, null, 2));
        statusEl.innerText = editingContext ? "Вопрос обновлён!" : "Вопрос добавлен!";
        statusEl.style.color = "green";
        setTimeout(() => { editingContext = null; resetFormUI(); toggleAddForm(false); openTasksList(); }, 1000);
    } catch (e) {
        console.error(e);
        statusEl.innerText = "Ошибка: " + e.message;
        statusEl.style.color = "red";
    }
}

// === МОДЕРАЦИЯ: ВКЛАДКА АДМИНА И МОДАЛЬНОЕ ОКНО ===
let currentModerationFilter = 'pending';

async function openModeration() {
    if (!currentUser || currentUser.role !== 'admin') { alert("Доступ только для администраторов"); return; }
    showPage('moderation-page');
    await renderModeration();
}

async function renderModeration() {
    const container = document.getElementById('moderation-container');
    const subs = await loadSubmissions();
    const filtered = currentModerationFilter === 'all' ? subs : subs.filter(s => s.status === currentModerationFilter);
    if (filtered.length === 0) { container.innerHTML = '<p>Нет ответов для отображения.</p>'; return; }
    filtered.sort((a, b) => {
        if (a.status === 'pending' && b.status !== 'pending') return -1;
        if (a.status !== 'pending' && b.status === 'pending') return 1;
        return new Date(b.timestamp) - new Date(a.timestamp);
    });
    let html = '';
    filtered.forEach(sub => {
        const statusLabel = sub.status === 'pending' ? '⏳ Ожидает' : sub.status === 'approved' ? '✓ Принят' : '✗ Отклонён';
        html += `
            <div class="moderation-card status-${sub.status}">
                <div class="moderation-header">
                    <span><strong>${sub.userName}</strong> (${sub.userId})</span>
                    <span>${new Date(sub.timestamp).toLocaleString('ru-RU')} | ${statusLabel}</span>
                </div>
                <div class="moderation-question">[${sub.questionType === 'table_fill' ? 'Таблица' : sub.questionType === 'image_labeling' ? 'Картинка' : 'Текст'}] ${sub.questionText}</div>
                <div style="font-size:12px; color:var(--text-light); margin-bottom:5px;">Ответ ученика:</div>
                <div class="moderation-answer">${formatAnswer(sub.answer, sub.questionType)}</div>
                <div style="font-size:12px; color:var(--text-light); margin-bottom:5px;">Эталон:</div>
                <div class="moderation-answer" style="background:var(--bg-status-correct);">${sub.correctAnswer}</div>
                ${sub.status === 'pending' ? `
                    <div class="moderation-actions">
                        <button onclick="handleModeration('${sub.id}', 'approved')" class="btn-approve">✓ Принять</button>
                        <button onclick="handleModeration('${sub.id}', 'rejected')" class="btn-reject">✗ Отклонить</button>
                    </div>
                ` : ''}
            </div>
        `;
    });
    container.innerHTML = html;
}

function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatAnswer(answer, type) {
    if (answer !== null && typeof answer === 'object') {
        if (type === 'image_labeling') {
            return Object.entries(answer)
                .map(([k, v]) => {
                    const m = /_label_(\d+)$/.exec(k);
                    const n = m ? parseInt(m[1], 10) + 1 : '?';
                    return `Метка ${n}: ${escapeHtml(v)}`;
                })
                .join('<br>');
        }
        if (type === 'table_fill') {
            return Object.entries(answer).map(([k, v]) => `${k}: ${escapeHtml(v)}`).join('<br>');
        }
    }
    return String(answer);
}

function filterModeration(filter) {
    currentModerationFilter = filter;
    renderModeration();
}

async function handleModeration(submissionId, status) {
    await updateSubmissionStatus(submissionId, status);
    await renderModeration();
    updateModerationBadge();
}

async function updateModerationBadge() {
    if (!currentUser || currentUser.role !== 'admin') return;
    const subs = await loadSubmissions();
    const pendingCount = subs.filter(s => s.status === 'pending').length;
    const badge = document.getElementById('moderation-badge');
    const link = document.getElementById('moderation-link');
    if (link) link.style.display = 'block';
    if (badge) {
        if (pendingCount > 0) {
            badge.innerText = pendingCount;
            badge.style.display = 'inline-block';
        } else {
            badge.style.display = 'none';
        }
    }
}

// Модальное окно проверки конкретного вопроса
async function openQuestionModeration(questionId, questionType) {
    const subs = await loadSubmissions();
    const pendingForQ = subs.filter(s => s.questionId == questionId && s.status === 'pending');
    
    if (pendingForQ.length === 0) {
        alert("Нет ответов, ожидающих проверки для этого вопроса.");
        return;
    }

    let modalHtml = `
        <div id="mod-modal-overlay" style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.5); z-index:1000; display:flex; align-items:center; justify-content:center;">
            <div style="background:var(--bg-container); padding:20px; border-radius:8px; max-width:600px; width:90%; max-height:80vh; overflow-y:auto; box-shadow:0 4px 20px rgba(0,0,0,0.3);">
                <h3 style="margin-top:0; color:var(--accent);">Проверка ответов</h3>
                <p style="font-size:13px; color:var(--text-light); margin-bottom:15px;">Найдено ${pendingForQ.length} ответов для проверки</p>
    `;

    pendingForQ.forEach(sub => {
        modalHtml += `
            <div class="moderation-card status-pending" style="margin-bottom:15px;">
                <div class="moderation-header">
                    <span><strong>${sub.userName}</strong> (${sub.userId})</span>
                    <span>${new Date(sub.timestamp).toLocaleString('ru-RU')}</span>
                </div>
                <div style="font-size:12px; color:var(--text-light); margin-bottom:5px;">Ответ ученика:</div>
                <div class="moderation-answer">${formatAnswer(sub.answer, sub.questionType)}</div>
                <div style="font-size:12px; color:var(--text-light); margin-bottom:5px;">Эталон:</div>
                <div class="moderation-answer" style="background:var(--bg-status-correct);">${sub.correctAnswer}</div>
                <div class="moderation-actions">
                    <button onclick="handleQuestionModeration('${sub.id}', 'approved', '${questionId}')" class="btn-approve">✓ Принять</button>
                    <button onclick="handleQuestionModeration('${sub.id}', 'rejected', '${questionId}')" class="btn-reject">✗ Отклонить</button>
                </div>
            </div>
        `;
    });

    modalHtml += `
                <button onclick="closeModModal()" class="btn-nav" style="width:100%; margin-top:10px;">Закрыть</button>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
}

async function handleQuestionModeration(submissionId, status, questionId) {
    await updateSubmissionStatus(submissionId, status);
    // Обновляем список заданий чтобы статус изменился
    let userHistory = currentUser ? await loadUserHistory(currentUser.login) : {};
    let submissions = await loadSubmissions();
    loadAndRenderTasks(userHistory, submissions);
    closeModModal();
}

function closeModModal() {
    const overlay = document.getElementById('mod-modal-overlay');
    if (overlay) overlay.remove();
}

// === ЛОГИКА КАНВАСА ДЛЯ РЕДАКТОРА КАРТИНОК ===
function loadImageForEditing() {
    const url = document.getElementById('il-image-url').value.trim();
    if (!url) { alert("Укажите URL изображения"); return; }

    const container = document.getElementById('il-canvas-container');
    container.style.display = 'block';

    ilCanvas = document.getElementById('il-canvas');
    if (!ilCanvas) {
        ilCanvas = document.createElement('canvas');
        ilCanvas.id = 'il-canvas';
        ilCanvas.style.width = '100%';
        ilCanvas.style.cursor = 'crosshair';
        container.insertBefore(ilCanvas, container.firstChild);
    }
    ilCtx = ilCanvas.getContext('2d');

    ilCanvas.onmousedown = (e) => {
        const coords = getIlCoords(e);
        if (ilCurrentTool === 'place') {
            const color = document.getElementById('il-color').value;
            ilLabels.push({ x: coords.px, y: coords.py, color, number: ilLabels.length + 1 });
            drawIlCanvas();
            updateIlLabelsList();
        } else {
            ilIsDrawing = true;
            const brush = parseInt(document.getElementById('il-brush-size').value) || 3;
            ilStrokes.push({
                color: document.getElementById('il-color').value,
                sizePct: (brush / ilCanvas.width) * 100,   // толщина в % от ширины
                points: [{ x: coords.px, y: coords.py }]   // координаты в %
            });
            drawIlCanvas();
        }
    };

    ilCanvas.onmousemove = (e) => {
        if (!ilIsDrawing || ilCurrentTool !== 'draw') return;
        const coords = getIlCoords(e);
        ilStrokes[ilStrokes.length - 1].points.push({ x: coords.px, y: coords.py });
        drawIlCanvas();
    };

    // Touch support (P2): эмулируем mousedown/mousemove с первого касания
    ilCanvas.ontouchstart = (e) => {
        e.preventDefault();
        const t = e.touches[0];
        ilCanvas.onmousedown({ clientX: t.clientX, clientY: t.clientY });
    };
    ilCanvas.ontouchmove = (e) => {
        e.preventDefault();
        const t = e.touches[0];
        ilCanvas.onmousemove({ clientX: t.clientX, clientY: t.clientY });
    };
    ilCanvas.ontouchend = () => { ilIsDrawing = false; };

    ilCanvas.onmouseup = () => { ilIsDrawing = false; };
    ilCanvas.onmouseleave = () => { ilIsDrawing = false; };

    ilImage = new Image();
    ilImage.crossOrigin = "Anonymous";
    ilImage.onload = () => {
        resizeIlCanvas();
        if (ilPendingStrokes) {
            ilStrokes = migrateStrokes(ilPendingStrokes);
            ilPendingStrokes = null;
        }
        drawIlCanvas();
        updateIlLabelsList();
    };
    ilImage.onerror = () => { alert("Не удалось загрузить изображение."); };
    ilImage.src = url;
}

// Конвертация старых штрихов (в пикселях) в проценты
function migrateStrokes(strokes) {
    return strokes.map(s => {
        const isLegacy = s.points.some(p => p.x > 100 || p.y > 100);
        if (isLegacy && ilCanvas) {
            return {
                color: s.color,
                sizePct: ((s.size || 3) / ilCanvas.width) * 100,
                points: s.points.map(p => ({
                    x: (p.x / ilCanvas.width) * 100,
                    y: (p.y / ilCanvas.height) * 100
                }))
            };
        }
        return {
            color: s.color,
            sizePct: s.sizePct != null ? s.sizePct : ((s.size || 3) / ilCanvas.width) * 100,
            points: s.points.map(p => ({ x: p.x, y: p.y }))
        };
    });
}

function resizeIlCanvas() {
    if (!ilImage || !ilCanvas) return;
    const containerWidth = ilCanvas.parentElement.clientWidth;
    const scale = containerWidth / ilImage.naturalWidth;
    ilCanvas.width = containerWidth;
    ilCanvas.height = ilImage.naturalHeight * scale;
    drawIlCanvas();
}

function drawIlCanvas() {
    if (!ilCtx || !ilImage) return;
    ilCtx.clearRect(0, 0, ilCanvas.width, ilCanvas.height);
    ilCtx.drawImage(ilImage, 0, 0, ilCanvas.width, ilCanvas.height);

    ilStrokes.forEach(s => {
        if (!s.points || s.points.length < 1) return;
        ilCtx.strokeStyle = s.color;
        ilCtx.lineWidth = Math.max(1, (s.sizePct != null ? s.sizePct : 0.5) / 100 * ilCanvas.width);
        ilCtx.lineCap = 'round';
        ilCtx.lineJoin = 'round';
        ilCtx.beginPath();
        s.points.forEach((p, i) => {
            const X = p.x / 100 * ilCanvas.width;
            const Y = p.y / 100 * ilCanvas.height;
            if (i === 0) ilCtx.moveTo(X, Y); else ilCtx.lineTo(X, Y);
        });
        ilCtx.stroke();
    });

    ilLabels.forEach((lbl, idx) => {
        const x = (lbl.x / 100) * ilCanvas.width;
        const y = (lbl.y / 100) * ilCanvas.height;
        ilCtx.fillStyle = lbl.color;
        ilCtx.beginPath();
        ilCtx.arc(x, y, 15, 0, Math.PI * 2);
        ilCtx.fill();
        ilCtx.fillStyle = '#fff';
        ilCtx.font = 'bold 14px sans-serif';
        ilCtx.textAlign = 'center';
        ilCtx.textBaseline = 'middle';
        ilCtx.fillText(idx + 1, x, y);
    });
}

function setIlTool(tool) {
    ilCurrentTool = tool;
    document.getElementById('il-tool-draw').style.background = tool === 'draw' ? 'var(--accent)' : '';
    document.getElementById('il-tool-draw').style.color = tool === 'draw' ? '#fff' : '';
    document.getElementById('il-tool-place').style.background = tool === 'place' ? 'var(--accent)' : '';
    document.getElementById('il-tool-place').style.color = tool === 'place' ? '#fff' : '';
}

function getIlCoords(e) {
    const rect = ilCanvas.getBoundingClientRect();
    const scaleX = ilCanvas.width / rect.width;
    const scaleY = ilCanvas.height / rect.height;
    return {
        x: (e.clientX - rect.left) * scaleX,
        y: (e.clientY - rect.top) * scaleY,
        px: ((e.clientX - rect.left) / rect.width) * 100,
        py: ((e.clientY - rect.top) / rect.height) * 100
    };
}

function undoIlStroke() {
    ilStrokes.pop();
    drawIlCanvas();
}

function clearIlCanvas() {
    if (confirm("Очистить все рисунки и метки?")) {
        ilStrokes = [];
        ilLabels = [];
        drawIlCanvas();
        updateIlLabelsList();
    }
}

function updateIlLabelsList() {
    const list = document.getElementById('il-labels-list');
    if (!list) return;
    let html = '<h5>Метки (укажите правильные ответы):</h5>';
    ilLabels.forEach((lbl, idx) => {
        html += `<div style="margin-bottom:8px; padding:8px; background:var(--bg-input); border-radius:4px;">
            <strong>Метка ${idx + 1}</strong> (цвет: <span style="color:${lbl.color};">●</span>)<br>
            <input type="text" class="text-input il-label-answer" data-idx="${idx}" 
                   placeholder="Правильный ответ для метки ${idx+1}" style="margin-top:5px;">
        </div>`;
    });
    list.innerHTML = html;
}

// === ТЕМА ===
function toggleTheme() {
    const isDark = document.body.classList.toggle('dark-theme');
    localStorage.setItem('biology_theme', isDark ? 'dark' : 'light');
    updateThemeButton(isDark);
}
function updateThemeButton(isDark) {
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.innerText = isDark ? '☀️ Светлая тема' : '🌙 Тёмная тема';
}
function applySavedTheme() {
    const saved = localStorage.getItem('biology_theme');
    // По умолчанию — тёмная тема (как в референсе), светлая только по явному переключению
    const isDark = saved !== 'light';
    document.body.classList.toggle('dark-theme', isDark);
    updateThemeButton(isDark);
}

// === ВЫЕЗЖАЮЩАЯ БОКОВАЯ ПАНЕЛЬ ===
function openSidebar() {
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('sidebar-overlay').classList.add('show');
    document.getElementById('burger-btn').classList.add('active');
    document.body.classList.add('sidebar-open');
}

function closeSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-overlay').classList.remove('show');
    document.getElementById('burger-btn').classList.remove('active');
    document.body.classList.remove('sidebar-open');
}

function toggleSidebar() {
    document.getElementById('sidebar').classList.contains('open') ? closeSidebar() : openSidebar();
}

// Закрытие по Escape
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSidebar();
});

// === ИНИЦИАЛИЗАЦИЯ ===
window.onload = async () => {
    applySavedTheme();
    await loadData();
    const savedUser = localStorage.getItem("biology_user");
    if (savedUser) {
        try {
            currentUser = JSON.parse(savedUser);
            updateUIForLoggedInUser();
        } catch {
            currentUser = null;
            localStorage.removeItem("biology_user");
        }
    }
};