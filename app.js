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
let ilInlineImageData = null;  // изображение, загруженное с компьютера (data URL)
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
        if (isAdmin) updateModerationBadge();
    } else {
        if (authSection) authSection.style.display = "block";
        if (userInfo) userInfo.style.display = "none";
        if (adminLink) adminLink.style.display = "none";
        if (accountsLink) accountsLink.style.display = "none";
        if (tasksBtn) tasksBtn.style.display = "none";
    }
    const railAuth = document.getElementById('rail-auth-btn');
    if (railAuth) railAuth.title = currentUser ? currentUser.name : 'Вход';
}

function showPage(id) {
    document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
    const target = document.getElementById(id);
    if (target) target.classList.add("active");
    // подсветка активного пункта меню (градиент + свечение)
    document.querySelectorAll(".menu-item").forEach(m => m.classList.remove("active"));
    const link = document.querySelector(`.menu-item[data-page="${id}"]`);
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
    let html = `<div class="question-block"><h3>${escapeHtml(q.text)}</h3>`;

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
                ${escapeHtml(opt)}
            </label>`;
        });
        html += "</div>";
    } else if (q.type === "text_input") {
        const val = userAnswers[q.id] !== undefined ? String(userAnswers[q.id]) : "";
        html += `<input type="text" class="text-input" value="${escapeHtml(val)}" placeholder="Введите ответ..." oninput="saveAnswerText(${q.id}, this.value)">`;
    } else if (q.type === "table_fill") {
        html += `<table class="table-fill">`;
        if (q.headers && q.headers.length > 0) {
            html += `<thead><tr>${q.headers.map(h => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`;
        }
        html += `<tbody>`;
        const isOldFormat = q.rows && q.rows.length > 0 && q.rows[0].label !== undefined && !q.rows[0].cells;
        const shuffledRows = shuffle(q.rows);
        shuffledRows.forEach((r, rowIndex) => {
            html += `<tr>`;
            if (isOldFormat) {
                const val = (userAnswers[q.id] && userAnswers[q.id][r.key]) || "";
                html += `<td>${escapeHtml(r.label || "")}</td>`;
                html += `<td><input type="text" class="text-input" value="${escapeHtml(val)}"
                         oninput="saveTableAnswer('${q.id}', '${r.key}', this.value)" placeholder="..."></td>`;
            } else {
                r.cells.forEach((cell, colIndex) => {
                    const uniqueKey = `${q.id}_r${rowIndex}_c${colIndex}`;
                    if (cell.is_hint) {
                        html += `<td class="hint-cell">${escapeHtml(cell.value)}</td>`;
                    } else {
                        const userVal = (userAnswers[q.id] && userAnswers[q.id][uniqueKey]) || "";
                        html += `<td><input type="text" class="text-input" value="${escapeHtml(userVal)}"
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
		html += `<img src="${escapeHtml(q.image_url)}" class="labeling-image" data-qid="${q.id}" onload="renderStrokesOverlay(this)" alt="${escapeHtml(q.text)}">`;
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
						<input type="text" class="text-input" value="${escapeHtml(val)}"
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
                        const correctVal = (cell.value || "").toLowerCase().trim();
                        if (!correctVal) return;
                        totalTaskCells++;
                        const uniqueKey = `${q.id}_r${rowIndex}_c${colIndex}`;
                        const userVal = (ans[uniqueKey] || "").toLowerCase().trim();
                        if (userVal && (userVal === correctVal || userVal.includes(correctVal) || correctVal.includes(userVal))) {
                            correctCells++;
                        }
                    });
                } else if (r.key !== undefined) {
                    const correctVal = (r.correct_value || "").toLowerCase().trim();
                    if (!correctVal) return;
                    totalTaskCells++;
                    const userVal = (ans[r.key] || "").toLowerCase().trim();
                    if (userVal && (userVal === correctVal || userVal.includes(correctVal) || correctVal.includes(userVal))) {
                        correctCells++;
                    }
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
                        <strong>${escapeHtml(item.text)}</strong>
                        <div style="margin-top:5px; font-size:13px; color:var(--text-light);">
                            ${escapeHtml(item.detail)}<br>
                            <span style="color:var(--accent);">Получено: ${item.earned} из ${item.points}</span>
                        </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:10px; padding-right: 10px;">
                        <span class="task-status-icon ${item.isCorrect ? 'ok' : 'bad'}"><svg class="status-svg"><use href="${item.isCorrect ? '#i-check' : '#i-x'}"></use></svg></span>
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

// Склонение слова «вопрос» для счётчиков
function questionsWord(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'вопрос';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'вопроса';
    return 'вопросов';
}

// Клик по теме сбоку: прокручиваем к карточке и подсвечиваем её на секунду
function focusTopic(index) {
    const card = document.getElementById('topic-card-' + index);
    const nav = document.querySelector('.topics-nav-item[data-topic-nav="' + index + '"]');

    if (nav) {
        nav.classList.remove('nav-flash');
        void nav.offsetWidth;
        nav.classList.add('nav-flash');
        setTimeout(() => nav.classList.remove('nav-flash'), 1000);
    }
    if (!card) return;

    // Мгновенная (без анимации) прокрутка: надёжно работает и при скрытой вкладке,
    // а внимание всё равно привлекает вспышка карточки.
    const rect = card.getBoundingClientRect();
    const margin = 24;
    if (rect.top < margin || rect.bottom > window.innerHeight - margin) {
        const targetY = window.scrollY + rect.top - Math.max(margin, (window.innerHeight - rect.height) / 2);
        window.scrollTo(0, Math.max(0, targetY));
    }

    card.classList.remove('topic-flash');
    void card.offsetWidth;
    card.classList.add('topic-flash');
    setTimeout(() => card.classList.remove('topic-flash'), 1000);
}

async function loadAndRenderTasks(userHistory = {}, submissions = []) {
    const container = document.getElementById('tasks-list-container');
    try {
        const data = JSON.parse(await apiGet('questions'));
        fillCategorySuggestions(data.categories);
        let cardsHtml = '';
        let navHtml = '';
        if (!data.categories || data.categories.length === 0) {
            cardsHtml = '<p>Пока нет ни одного вопроса.</p>';
        } else {
            const isAdmin = currentUser && currentUser.role === 'admin';
            data.categories.forEach((cat, catIndex) => {
                const count = cat.questions.length;
                cardsHtml += `<section class="topic-card" id="topic-card-${catIndex}">
                    <header class="topic-card-head">
                        <h3 class="topic-card-title">${escapeHtml(cat.name)}</h3>
                        <span class="topic-card-meta">${count} ${questionsWord(count)}</span>
                    </header>
                    <div class="topic-card-body">
                        <ul class="tasks-list topic-tasks">`;
                navHtml += `<button type="button" class="topics-nav-item" data-topic-nav="${catIndex}" onclick="focusTopic(${catIndex})"><span class="topics-nav-name">${escapeHtml(cat.name)}</span><span class="topics-nav-count">${count}</span></button>`;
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
                    cardsHtml += `<li class="tasks-item ${statusClass}">`;
                    cardsHtml += `<div class="task-main"><span class="task-type-badge">${typeName}</span> <span class="task-text">${escapeHtml(q.text)}</span></div>`;
                    cardsHtml += `<div class="task-side">`;
                    cardsHtml += `<span class="task-points">${q.points} балл</span>`;
                    if (isAdmin) {
                        cardsHtml += `<button onclick="editQuestion(${catIndex}, ${qIndexInCat})" class="btn-warn">Изменить</button>`;
                        if ((q.type === 'text_input' || q.type === 'table_fill' || q.type === 'image_labeling') && savedAns !== undefined) {
                            cardsHtml += `<button onclick="openQuestionModeration('${q.id}', '${q.type}')" class="btn-info"><svg class="btn-icon"><use href="#i-search"></use></svg>Проверить</button>`;
                        }
                        cardsHtml += `<button onclick="deleteQuestion('${cat.id}', ${qIndexInCat})" class="btn-danger">Удалить</button>`;
                    }
                    cardsHtml += `</div></li>`;
                });
                cardsHtml += '</ul></div></section>';
            });
        }
        container.innerHTML = (!data.categories || data.categories.length === 0)
            ? cardsHtml
            : `<div class="topics-layout"><div class="topics-grid">${cardsHtml}</div><aside class="topics-nav"><h4 class="topics-nav-title">Темы</h4>${navHtml}</aside></div>`;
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

function fillCategorySuggestions(categories) {
    const dl = document.getElementById('category-suggestions');
    if (!dl) return;
    dl.innerHTML = (categories || [])
        .map(c => `<option value="${escapeHtml(c.name)}"></option>`)
        .join('');
}

function fillSpecificFields(q) {
    if (q.type === 'multiple_choice') {
        const list = document.getElementById('mc-options-list');
        if (!list) return;
        list.innerHTML = '';
        const isMulti = q.is_multi_select === true;
        const multiCheck = document.getElementById('mc-is-multi');
        if (multiCheck) multiCheck.checked = isMulti;
        const correct = isMulti ? (q.correct_indices || []) : [q.correct_index];
        q.options.forEach((opt, i) => addMcOption(opt, correct.includes(i)));
    } else if (q.type === 'text_input') {
        const answersList = document.getElementById('ti-answers-list');
        if (!answersList) return;
        answersList.innerHTML = '';
        const answers = q.accepted_answers || [];
        if (answers.length) answers.forEach(a => addTiAnswer(a));
        else addTiAnswer();
    } else if (q.type === 'table_fill') {
        let headers = Array.isArray(q.headers) ? [...q.headers] : [];
        let rows = [];
        if (q.rows && q.rows[0] && q.rows[0].cells) {
            rows = q.rows.map(r => r.cells.map(c => ({ value: c.value || '', is_hint: !!c.is_hint })));
        } else if (q.rows && q.rows[0] && q.rows[0].label !== undefined) {
            headers = ['Название', 'Значение'];
            rows = q.rows.map(r => [
                { value: r.label || '', is_hint: true },
                { value: r.correct_value || '', is_hint: false }
            ]);
        }
        if (headers.length === 0) headers = ['', ''];
        if (rows.length === 0) rows = [headers.map(() => ({ value: '', is_hint: false }))];
        renderTfGrid(headers, rows);
	} else if (q.type === 'image_labeling') {
		ilInlineImageData = /^data:image\//i.test(q.image_url || '') ? q.image_url : null;
		const urlInput = document.getElementById('il-image-url');
		urlInput.value = ilInlineImageData ? '' : (q.image_url || '');
		urlInput.placeholder = ilInlineImageData ? 'Изображение загружено из файла' : 'https://... (png/jpg)';
		ilPendingStrokes = (q.strokes || []);   // сконвертируются в onload картинки
		if (q.image_url) {
			loadImageForEditing();
			setTimeout(() => {
				ilLabels = (q.labels || []).map(l => ({
					x: l.x,
					y: l.y,
					color: l.color || '#dc3545',
					answer: (Array.isArray(l.accepted_answers) && l.accepted_answers.length) ? l.accepted_answers[0] : ''
				}));
				drawIlCanvas();
				updateIlLabelsList();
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
	ilInlineImageData = null;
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
            <p class="form-hint">Отметьте правильный вариант слева от текста. Если правильных несколько — включите режим ниже. Можно вставить готовый список из буфера (каждый вариант с новой строки).</p>
            <label class="check-row"><input type="checkbox" id="mc-is-multi" onchange="toggleMultiSelectUI()"> Несколько правильных вариантов</label>
            <div id="mc-options-list" onpaste="handleMcPaste(event)"></div>
            <button type="button" class="btn-nav" onclick="addMcOption()">+ Добавить вариант</button>
        `;
    } else if (type === 'text_input') {
        html = `
            <h4>Допустимые ответы</h4>
            <p class="form-hint">Ответ ученика засчитывается, если совпадает с любым из вариантов (регистр и лишние пробелы не важны). Можно вставить список из буфера — каждый вариант с новой строки.</p>
            <div id="ti-answers-list" onpaste="handleTiPaste(event)"></div>
            <button type="button" class="btn-nav" onclick="addTiAnswer()">+ Добавить вариант ответа</button>
        `;
    } else if (type === 'table_fill') {
        html = `
            <h4>Таблица</h4>
            <p class="form-hint">Впишите заголовки колонок и правильные значения. Галочка «П» помечает ячейку-подсказку: она будет видна ученику готовой. Можно скопировать таблицу в Excel и вставить её в левую верхнюю ячейку — заголовки и строки заполнятся сами.</p>
            <div class="tf-scroll">
                <table class="tf-grid" onpaste="handleTfPaste(event)">
                    <thead><tr id="tf-head-row"></tr></thead>
                    <tbody id="tf-body"></tbody>
                </table>
            </div>
            <div class="tf-toolbar">
                <button type="button" class="btn-nav" onclick="addTfColumn()">+ Колонка</button>
                <button type="button" class="btn-nav" onclick="addTfRow()">+ Строка</button>
            </div>
        `;
    } else if (type === 'image_labeling') {
        html = `
            <h4>Изображение и метки</h4>
            <label>Загрузить с компьютера:</label>
            <input type="file" id="il-image-file" accept="image/*" class="text-input" onchange="handleIlFileUpload(event)">
            <label style="display:block; margin-top:8px;">или прямая ссылка на изображение:</label>
            <input type="text" id="il-image-url" placeholder="https://... (png/jpg)" class="text-input" oninput="ilInlineImageData=null">
            <button onclick="loadImageForEditing()" class="btn-nav" style="margin-top:5px;">Загрузить по ссылке</button>
            <p id="il-image-status" class="form-hint" style="margin:6px 0 0;"></p>
            <div id="il-canvas-container" style="display:none; margin-top:15px; border:1px solid var(--border-input); border-radius:6px; overflow:hidden;">
                <canvas id="il-canvas" style="width:100%; cursor:crosshair;"></canvas>
                <div style="padding:10px; background:var(--bg-button); display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
                    <label>Цвет маркера:</label>
                    <input type="color" id="il-color" value="#dc3545" style="width:40px; height:30px; border:none; cursor:pointer;">
                    <label>Размер кисти:</label>
                    <input type="range" id="il-brush-size" min="1" max="20" value="3" style="width:100px;">
                    <button onclick="setIlTool('draw')" class="btn-nav" id="il-tool-draw"><svg class="btn-icon"><use href="#i-pen"></use></svg>Рисовать</button>
                    <button onclick="setIlTool('place')" class="btn-nav" id="il-tool-place"><svg class="btn-icon"><use href="#i-pin"></use></svg>Поставить метку</button>
                    <button onclick="undoIlStroke()" class="btn-nav"><svg class="btn-icon"><use href="#i-undo"></use></svg>Отменить</button>
                    <button onclick="clearIlCanvas()" class="btn-nav" style="color:red;"><svg class="btn-icon"><use href="#i-trash"></use></svg>Очистить</button>
                </div>
                <div id="il-labels-list" style="padding:10px; max-height:200px; overflow-y:auto;"></div>
            </div>
        `;
    }
    container.innerHTML = html;
    if (type === 'multiple_choice') {
        addMcOption();
        addMcOption();
    } else if (type === 'text_input') {
        addTiAnswer();
    } else if (type === 'table_fill') {
        renderTfGrid(['', ''], [[{ value: '', is_hint: false }, { value: '', is_hint: false }]]);
    }
}

function mcIsMulti() {
    const cb = document.getElementById('mc-is-multi');
    return !!(cb && cb.checked);
}

function toggleMultiSelectUI() {
    const isMulti = mcIsMulti();
    const inputs = Array.from(document.querySelectorAll('.mc-correct'));
    inputs.forEach(inp => {
        const checked = inp.checked;
        inp.type = isMulti ? 'checkbox' : 'radio';
        inp.name = 'mc-correct';
        inp.checked = checked;
    });
    if (!isMulti) {
        const checked = inputs.filter(i => i.checked);
        checked.slice(1).forEach(i => { i.checked = false; });
    }
}

function addMcOption(value = '', checked = false, afterRow = null) {
    const list = document.getElementById('mc-options-list');
    if (!list) return;
    const isMulti = mcIsMulti();
    const row = document.createElement('div');
    row.className = 'mc-option-row';
    row.innerHTML = `
        <input type="${isMulti ? 'checkbox' : 'radio'}" name="mc-correct" class="mc-correct" ${checked ? 'checked' : ''} title="Правильный ответ">
        <input type="text" class="text-input mc-opt-val" value="${escapeHtml(value)}" placeholder="Вариант ${list.children.length + 1}">
        <button type="button" class="icon-btn" onclick="removeMcOption(this)" title="Удалить вариант"><svg class="inline-icon"><use href="#i-x"></use></svg></button>
    `;
    list.insertBefore(row, afterRow ? afterRow.nextSibling : null);
    syncMcNumbers();
    return row;
}

function removeMcOption(btn) {
    const row = btn.closest('.mc-option-row');
    if (row) row.remove();
    syncMcNumbers();
}

function syncMcNumbers() {
    document.querySelectorAll('#mc-options-list .mc-option-row').forEach((row, i) => {
        const input = row.querySelector('.mc-opt-val');
        if (input) input.placeholder = `Вариант ${i + 1}`;
    });
}

function addTiAnswer(value = '', afterRow = null) {
    const list = document.getElementById('ti-answers-list');
    if (!list) return;
    const row = document.createElement('div');
    row.className = 'ti-answer-row';
    row.innerHTML = `
        <input type="text" class="text-input ti-answer-val" value="${escapeHtml(value)}" placeholder="Вариант ответа ${list.children.length + 1}">
        <button type="button" class="icon-btn" onclick="removeTiAnswer(this)" title="Удалить вариант"><svg class="inline-icon"><use href="#i-x"></use></svg></button>
    `;
    list.insertBefore(row, afterRow ? afterRow.nextSibling : null);
    return row;
}

function removeTiAnswer(btn) {
    const row = btn.closest('.ti-answer-row');
    if (row) row.remove();
}

/* === РЕДАКТОР ТАБЛИЦЫ === */
function readTfState() {
    const headers = Array.from(document.querySelectorAll('.tf-header-val')).map(inp => inp.value);
    const rows = Array.from(document.querySelectorAll('#tf-body > tr')).map(tr =>
        Array.from(tr.querySelectorAll('.tf-cell')).map(cell => ({
            value: cell.querySelector('.tf-cell-val') ? cell.querySelector('.tf-cell-val').value : '',
            is_hint: cell.querySelector('.tf-cell-hint') ? cell.querySelector('.tf-cell-hint').checked : false
        }))
    );
    return { headers, rows };
}

function renderTfGrid(headers, rows) {
    const headRow = document.getElementById('tf-head-row');
    const body = document.getElementById('tf-body');
    if (!headRow || !body) return;
    const colCount = Math.max(headers.length, 1);
    headRow.innerHTML = headers.map((h, i) => `
        <th>
            <div class="tf-head-cell">
                <input type="text" class="text-input tf-header-val" value="${escapeHtml(h)}" placeholder="Колонка ${i + 1}">
                <button type="button" class="icon-btn" onclick="removeTfColumn(${i})" title="Удалить колонку"><svg class="inline-icon"><use href="#i-x"></use></svg></button>
            </div>
        </th>
    `).join('') + '<th class="tf-actions-col"></th>';
    body.innerHTML = rows.map(row => {
        let cellsHtml = '';
        for (let i = 0; i < colCount; i++) {
            const c = row[i] || { value: '', is_hint: false };
            cellsHtml += `
                <td class="tf-data-cell">
                    <div class="tf-cell">
                        <input type="text" class="text-input tf-cell-val" value="${escapeHtml(c.value || '')}" placeholder="Ответ">
                        <label class="tf-hint" title="Показывать как подсказку"><input type="checkbox" class="tf-cell-hint" ${c.is_hint ? 'checked' : ''}> П</label>
                    </div>
                </td>
            `;
        }
        return `<tr>${cellsHtml}<td class="tf-actions-col"><button type="button" class="icon-btn" onclick="removeTfRow(this)" title="Удалить строку"><svg class="inline-icon"><use href="#i-x"></use></svg></button></td></tr>`;
    }).join('');
}

function addTfColumn() {
    const state = readTfState();
    state.headers.push('');
    state.rows.forEach(r => r.push({ value: '', is_hint: false }));
    renderTfGrid(state.headers, state.rows);
}

function removeTfColumn(idx) {
    const state = readTfState();
    if (state.headers.length <= 1) { alert('Должна остаться хотя бы одна колонка'); return; }
    state.headers.splice(idx, 1);
    state.rows.forEach(r => r.splice(idx, 1));
    renderTfGrid(state.headers, state.rows);
}

function addTfRow() {
    const state = readTfState();
    state.rows.push(state.headers.map(() => ({ value: '', is_hint: false })));
    renderTfGrid(state.headers, state.rows);
}

function removeTfRow(btn) {
    const tr = btn.closest('tr');
    if (tr) tr.remove();
}

/* === ВСТАВКА ИЗ БУФЕРА (Excel / список) === */
function clipboardLines(event) {
    const text = event.clipboardData ? event.clipboardData.getData('text') : '';
    if (!text || text.indexOf('\n') === -1) return null;
    const lines = text.replace(/\r/g, '').split('\n').filter(l => l.trim() !== '');
    return lines.length > 1 ? lines : null;
}

function handleMcPaste(event) {
    const lines = clipboardLines(event);
    if (!lines) return;
    event.preventDefault();
    const target = event.target;
    const input = target.classList && target.classList.contains('mc-opt-val') ? target : null;
    if (!input) { lines.forEach(v => addMcOption(v.trim())); return; }
    const row = input.closest('.mc-option-row');
    input.value = lines[0].trim();
    let last = row;
    lines.slice(1).forEach(v => { last = addMcOption(v.trim(), false, last) || last; });
}

function handleTiPaste(event) {
    const lines = clipboardLines(event);
    if (!lines) return;
    event.preventDefault();
    const target = event.target;
    const input = target.classList && target.classList.contains('ti-answer-val') ? target : null;
    if (!input) { lines.forEach(v => addTiAnswer(v.trim())); return; }
    const row = input.closest('.ti-answer-row');
    input.value = lines[0].trim();
    let last = row;
    lines.slice(1).forEach(v => { last = addTiAnswer(v.trim(), last) || last; });
}

function handleTfPaste(event) {
    const text = event.clipboardData ? event.clipboardData.getData('text') : '';
    const clean = text.replace(/\r/g, '');
    if (!clean || !/[\t\n]/.test(clean)) return;
    const target = event.target;
    const isHeader = target.classList && target.classList.contains('tf-header-val');
    const isCell = target.classList && target.classList.contains('tf-cell-val');
    if (!isHeader && !isCell) return;
    event.preventDefault();

    const matrix = clean.split('\n').filter(l => l.trim() !== '').map(l => {
        const cells = l.split('\t');
        while (cells.length > 1 && cells[cells.length - 1].trim() === '') cells.pop();
        return cells;
    });
    if (matrix.length === 0) return;

    let startCol = 0;
    let startRow = -1; // -1 = строка заголовков
    if (isHeader) {
        startCol = Array.from(document.querySelectorAll('.tf-header-val')).indexOf(target);
    } else {
        const tr = target.closest('tr');
        const cells = Array.from(tr.querySelectorAll('.tf-cell-val'));
        startCol = cells.indexOf(target);
        startRow = Array.from(document.querySelectorAll('#tf-body > tr')).indexOf(tr);
    }
    if (startCol < 0) startCol = 0;
    if (startRow < -1) startRow = -1;

    const width = Math.max.apply(null, matrix.map(r => r.length).concat([1]));
    const state = readTfState();
    while (state.headers.length < startCol + width) state.headers.push('');

    matrix.forEach((cells, ri) => {
        const combined = startRow + ri;
        if (combined < 0) {
            cells.forEach((val, ci) => { state.headers[startCol + ci] = (val || '').trim(); });
            return;
        }
        while (state.rows.length <= combined) state.rows.push([]);
        const row = state.rows[combined];
        while (row.length < startCol + cells.length) row.push({ value: '', is_hint: false });
        cells.forEach((val, ci) => {
            const col = startCol + ci;
            if (!row[col]) row[col] = { value: '', is_hint: false };
            row[col].value = (val || '').trim();
        });
    });

    state.rows.forEach(r => { while (r.length < state.headers.length) r.push({ value: '', is_hint: false }); });
    renderTfGrid(state.headers, state.rows);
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
            const rows = Array.from(document.querySelectorAll('#mc-options-list .mc-option-row')).map(row => ({
                value: row.querySelector('.mc-opt-val').value.trim(),
                checked: row.querySelector('.mc-correct').checked
            })).filter(r => r.value !== '');
            const opts = rows.map(r => r.value);
            const isMulti = mcIsMulti();
            if (opts.length < 2) throw new Error("Нужно минимум 2 варианта");
            const correctIndices = rows.map((r, i) => r.checked ? i : -1).filter(i => i >= 0);
            questionObj.options = opts;
            if (isMulti) {
                if (correctIndices.length === 0) throw new Error("Отметьте хотя бы один правильный вариант");
                questionObj.is_multi_select = true;
                questionObj.correct_indices = correctIndices;
                delete questionObj.correct_index;
            } else {
                if (correctIndices.length !== 1) throw new Error("Отметьте один правильный вариант");
                questionObj.correct_index = correctIndices[0];
                delete questionObj.correct_indices;
                delete questionObj.is_multi_select;
            }
        } else if (type === 'text_input') {
            const answers = Array.from(document.querySelectorAll('.ti-answer-val'))
                .map(i => i.value.trim().toLowerCase())
                .filter(v => v);
            if (answers.length === 0) throw new Error("Укажите хотя бы один правильный ответ");
            questionObj.accepted_answers = answers;
        } else if (type === 'table_fill') {
            const state = readTfState();
            const headers = state.headers.map(h => h.trim());
            if (headers.length === 0 || headers.some(h => !h)) throw new Error("Заполните все заголовки колонок");
            questionObj.headers = headers;
            questionObj.rows = [];
            state.rows.forEach(row => {
                const cells = row.map(c => ({ value: (c.value || '').trim(), is_hint: !!c.is_hint }));
                if (cells.some(c => c.value !== '' || c.is_hint)) questionObj.rows.push({ cells });
            });
            if (questionObj.rows.length === 0) throw new Error("Добавьте хотя бы одну заполненную строку");
		} else if (type === 'image_labeling') {
			const imageUrl = normalizeImageUrl(document.getElementById('il-image-url').value || ilInlineImageData || '');
			if (!imageUrl) throw new Error("Укажите URL изображения или выберите файл");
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
				const stored = lbl.answer !== undefined && lbl.answer !== null ? String(lbl.answer).trim() : '';
				const answer = stored !== '' ? stored : (answerInput ? answerInput.value.trim() : "");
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
        const statusIcon = sub.status === 'pending' ? '#i-clock' : sub.status === 'approved' ? '#i-check' : '#i-x';
        const statusText = sub.status === 'pending' ? 'Ожидает' : sub.status === 'approved' ? 'Принят' : 'Отклонён';
        const statusLabel = `<svg class="inline-icon${sub.status === 'pending' ? ' clock' : ''}"><use href="${statusIcon}"></use></svg> ${statusText}`;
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
                        <button onclick="handleModeration('${sub.id}', 'approved')" class="btn-approve"><svg class="btn-icon"><use href="#i-check"></use></svg>Принять</button>
                        <button onclick="handleModeration('${sub.id}', 'rejected')" class="btn-reject"><svg class="btn-icon"><use href="#i-x"></use></svg>Отклонить</button>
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
    return escapeHtml(String(answer));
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
    if (link) link.style.display = 'flex';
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
                    <button onclick="handleQuestionModeration('${sub.id}', 'approved', '${questionId}')" class="btn-approve"><svg class="btn-icon"><use href="#i-check"></use></svg>Принять</button>
                    <button onclick="handleQuestionModeration('${sub.id}', 'rejected', '${questionId}')" class="btn-reject"><svg class="btn-icon"><use href="#i-x"></use></svg>Отклонить</button>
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
// Приводим ссылку к прямой: GitHub-страницу файла превращаем в raw-ссылку
function normalizeImageUrl(raw) {
    const url = (raw || '').trim();
    if (!url) return url;
    if (/^data:image\//i.test(url)) return url;

    const ghFile = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/([^/?#]+)\/([^?#]+)(?:\?.*)?$/i);
    if (ghFile) {
        return `https://raw.githubusercontent.com/${ghFile[1]}/${ghFile[2]}/${ghFile[3]}/${ghFile[4]}`;
    }
    if (/^https?:\/\/(www\.)?github\.com\//i.test(url)) {
        throw new Error("Это ссылка на страницу GitHub, а не на сам файл. Откройте изображение на GitHub, нажмите «Raw» и скопируйте адрес — или загрузите файл с компьютера.");
    }
    return url;
}

// Загрузка картинки с компьютера: сжимаем и сохраняем как data URL
function handleIlFileUpload(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) {
        alert("Выберите файл изображения (png, jpg и т.п.).");
        input.value = '';
        return;
    }

    const status = document.getElementById('il-image-status');
    if (status) status.innerText = 'Обработка изображения…';

    const reader = new FileReader();
    reader.onload = () => {
        const img = new Image();
        img.onload = () => {
            const MAX_SIDE = 1400;
            const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
            const w = Math.max(1, Math.round(img.naturalWidth * scale));
            const h = Math.max(1, Math.round(img.naturalHeight * scale));

            const cv = document.createElement('canvas');
            cv.width = w;
            cv.height = h;
            const cx = cv.getContext('2d');
            cx.fillStyle = '#ffffff';
            cx.fillRect(0, 0, w, h);
            cx.drawImage(img, 0, 0, w, h);

            let dataUrl = cv.toDataURL('image/jpeg', 0.85);
            if (dataUrl.length > 1000000) dataUrl = cv.toDataURL('image/jpeg', 0.7);
            if (dataUrl.length > 1000000) dataUrl = cv.toDataURL('image/jpeg', 0.55);

            ilInlineImageData = dataUrl;
            const urlInput = document.getElementById('il-image-url');
            urlInput.value = '';
            urlInput.placeholder = 'Изображение загружено из файла';
            if (status) {
                const kb = Math.round(dataUrl.length * 0.75 / 1024);
                status.innerText = `Загружено: ${file.name} — ${w}×${h} px, ~${kb} КБ (сохранится вместе с вопросом).`;
            }
            loadImageForEditing();
            input.value = '';
        };
        img.onerror = () => {
            if (status) status.innerText = '';
            alert("Не удалось прочитать изображение. Попробуйте другой файл.");
            input.value = '';
        };
        img.src = reader.result;
    };
    reader.onerror = () => {
        if (status) status.innerText = '';
        alert("Не удалось прочитать файл.");
        input.value = '';
    };
    reader.readAsDataURL(file);
}

function loadImageForEditing() {
    let url;
    try {
        url = normalizeImageUrl(document.getElementById('il-image-url').value || ilInlineImageData || '');
    } catch (e) {
        alert(e.message);
        return;
    }
    if (!url) { alert("Укажите URL изображения или выберите файл"); return; }
    if (!/^data:image\//i.test(url)) document.getElementById('il-image-url').value = url;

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
            ilLabels.push({ x: coords.px, y: coords.py, color, number: ilLabels.length + 1, answer: '' });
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
    // crossOrigin не ставим: картинка только рисуется на канвасе, пиксели не читаются,
    // поэтому подходят и хосты, которые не отдают CORS-заголовки
    ilImage.onload = () => {
        resizeIlCanvas();
        if (ilPendingStrokes) {
            ilStrokes = migrateStrokes(ilPendingStrokes);
            ilPendingStrokes = null;
        }
        drawIlCanvas();
        updateIlLabelsList();
    };
    ilImage.onerror = () => {
        const container = document.getElementById('il-canvas-container');
        if (container) container.style.display = 'none';
        alert("Не удалось загрузить изображение. Проверьте, что ссылка ведёт прямо на файл (png/jpg) и открывается без входа в аккаунт — или загрузите файл с компьютера.");
    };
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
    if (ilLabels.length === 0) {
        html += '<p class="form-hint" style="margin:0;">Выберите «Поставить метку» и кликните по изображению. Затем впишите ответ для каждой метки.</p>';
    }
    ilLabels.forEach((lbl, idx) => {
        html += `<div class="il-label-row">
            <span class="il-label-badge" style="background:${escapeHtml(lbl.color || '#dc3545')};">${idx + 1}</span>
            <input type="text" class="text-input il-label-answer" data-idx="${idx}"
                   value="${escapeHtml(lbl.answer || '')}"
                   oninput="updateIlLabelAnswer(${idx}, this.value)"
                   placeholder="Правильный ответ для метки ${idx + 1}">
            <button type="button" class="icon-btn" onclick="removeIlLabel(${idx})" title="Удалить метку"><svg class="inline-icon"><use href="#i-x"></use></svg></button>
        </div>`;
    });
    list.innerHTML = html;
}

function updateIlLabelAnswer(idx, value) {
    if (ilLabels[idx]) ilLabels[idx].answer = value;
}

function removeIlLabel(idx) {
    ilLabels.splice(idx, 1);
    drawIlCanvas();
    updateIlLabelsList();
}

// === ТЕМА ===
const THEME_MODES = ['dark', 'light', 'system'];
const SYSTEM_DARK_QUERY = window.matchMedia('(prefers-color-scheme: dark)');

function getStoredThemeMode() {
    const saved = localStorage.getItem('biology_theme');
    return THEME_MODES.includes(saved) ? saved : 'dark';
}

function resolveIsDark(mode) {
    if (mode === 'system') return SYSTEM_DARK_QUERY.matches;
    return mode === 'dark';
}

function updateThemeButton(mode, isDark) {
    const btn = document.getElementById('theme-toggle');
    if (!btn) return;
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', mode === 'system' ? '#i-monitor' : (isDark ? '#i-moon' : '#i-sun'));
    const label = document.getElementById('theme-label');
    if (label) label.innerText = mode === 'system' ? 'Системная тема' : (isDark ? 'Тёмная тема' : 'Светлая тема');
    btn.title = 'Тема оформления';
}

function updateThemeMenuState(mode) {
    document.querySelectorAll('.theme-menu-item').forEach(item => {
        const active = item.dataset.theme === mode;
        item.classList.toggle('active', active);
        item.setAttribute('aria-checked', active ? 'true' : 'false');
    });
}

function applyThemeMode(mode) {
    const isDark = resolveIsDark(mode);
    document.body.classList.toggle('dark-theme', isDark);
    document.body.dataset.theme = mode;
    updateThemeButton(mode, isDark);
    updateThemeMenuState(mode);
}

function applySavedTheme() {
    applyThemeMode(getStoredThemeMode());
}

function setTheme(mode) {
    if (!THEME_MODES.includes(mode)) return;
    localStorage.setItem('biology_theme', mode);
    applyThemeMode(mode);
    closeThemeMenu();
}

function openThemeMenu() {
    const menu = document.getElementById('theme-menu');
    const btn = document.getElementById('theme-toggle');
    if (!menu || !btn) return;
    updateThemeMenuState(getStoredThemeMode());
    menu.classList.add('show');
    const r = btn.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    let left = r.right + 10;
    if (left + mw > window.innerWidth - 8) left = r.left - mw - 10;
    left = Math.max(8, Math.min(left, window.innerWidth - mw - 8));
    let top = r.bottom - mh;
    top = Math.max(8, Math.min(top, window.innerHeight - mh - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
}

function closeThemeMenu() {
    const menu = document.getElementById('theme-menu');
    if (menu) menu.classList.remove('show');
}

function toggleThemeMenu(event) {
    if (event) event.stopPropagation();
    const menu = document.getElementById('theme-menu');
    if (!menu) return;
    if (menu.classList.contains('show')) closeThemeMenu(); else openThemeMenu();
}

// Закрытие меню темы по клику вне его и по Escape
document.addEventListener('click', (e) => {
    const menu = document.getElementById('theme-menu');
    if (!menu || !menu.classList.contains('show')) return;
    if (!menu.contains(e.target)) closeThemeMenu();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeThemeMenu();
});
window.addEventListener('resize', closeThemeMenu);

// Режим «Системная» реагирует на смену темы в ОС
if (SYSTEM_DARK_QUERY.addEventListener) {
    SYSTEM_DARK_QUERY.addEventListener('change', () => {
        if (getStoredThemeMode() === 'system') applyThemeMode('system');
    });
}

// === ВЫЕЗЖАЮЩАЯ БОКОВАЯ ПАНЕЛЬ ===
const SIDEBAR_WIDE_QUERY = window.matchMedia('(min-width: 900px)');
function isWideSidebar() { return SIDEBAR_WIDE_QUERY.matches; }

function openSidebar() {
    if (isWideSidebar()) return;
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('sidebar-overlay').classList.add('show');
    document.getElementById('burger-btn').classList.add('active');
    document.body.classList.add('sidebar-open');
}

function closeSidebar() {
    if (isWideSidebar()) return;
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-overlay').classList.remove('show');
    document.getElementById('burger-btn').classList.remove('active');
    document.body.classList.remove('sidebar-open');
}

function toggleSidebar() {
    document.getElementById('sidebar').classList.contains('open') ? closeSidebar() : openSidebar();
}

// === СВОРАЧИВАНИЕ САЙДБАРА ДО ИКОНОК (десктоп) ===
function updateCollapseButton(collapsed) {
    const btn = document.getElementById('sidebar-collapse');
    if (!btn) return;
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', collapsed ? '#i-chevron-right' : '#i-chevron-left');
    btn.title = collapsed ? 'Развернуть меню' : 'Свернуть меню';
    btn.setAttribute('aria-label', btn.title);
}

function applySidebarState() {
    const collapsed = localStorage.getItem('biology_sidebar_collapsed') === '1';
    const sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.classList.toggle('collapsed', collapsed);
    document.body.classList.toggle('sidebar-rail', collapsed);
    updateCollapseButton(collapsed);
}

function toggleSidebarCollapse() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    const collapsed = sidebar.classList.toggle('collapsed');
    document.body.classList.toggle('sidebar-rail', collapsed);
    localStorage.setItem('biology_sidebar_collapsed', collapsed ? '1' : '0');
    updateCollapseButton(collapsed);
}

function expandSidebarFromRail() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar || !sidebar.classList.contains('collapsed')) return;
    sidebar.classList.remove('collapsed');
    document.body.classList.remove('sidebar-rail');
    localStorage.setItem('biology_sidebar_collapsed', '0');
    updateCollapseButton(false);
    const auth = document.getElementById('auth-section');
    const input = document.getElementById('login-input');
    if (input && auth && auth.style.display !== 'none') {
        setTimeout(() => input.focus(), 250);
    }
}

// При переходе на мобильную ширину убираем десктопные состояния
function syncSidebarMode() {
    if (!isWideSidebar()) {
        const overlay = document.getElementById('sidebar-overlay');
        if (overlay) overlay.classList.remove('show');
        document.body.classList.remove('sidebar-open');
    }
}
if (SIDEBAR_WIDE_QUERY.addEventListener) {
    SIDEBAR_WIDE_QUERY.addEventListener('change', syncSidebarMode);
}

// Закрытие по Escape
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSidebar();
});

// === ИНИЦИАЛИЗАЦИЯ ===
window.onload = async () => {
    applySavedTheme();
    applySidebarState();
    syncSidebarMode();
    showPage('home');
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