// Контролер Autoclass:
// - Попередній перегляд при перерахунку балів (без миттєвого перезапису)
// - Вставка скопійованих списків оцінок із таблиць / Форм / тексту з автопошуком за прізвищем та ім'ям
// - Вибір конкретної колонки (дати уроку) для журналу NZ.ua

const isSidePanel = new URLSearchParams(window.location.search).get('mode') === 'sidepanel';
if (isSidePanel) {
    document.body.classList.add('is-sidepanel');
}

const PRESET_SCALES = [5, 10, 12, 100];

const state = {
    activeTabName: 'grades',
    scaleSettings: { ...window.EduHubShared.DEFAULT_SCALE_SETTINGS },
    detectedClassroomMax: null,
    nzColumns: [],
    selectedNzColIndex: '',
    meetSession: null,
    meetHistory: [],
    selectedHistoryId: 'current',
    meetListCollapsed: false,
    nameAliases: {},
    knownClassStudents: [],
    lastUnrecognizedMeetNames: []
};

const SNAKE_CASE_ARTIFACT_RE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;

function isArtifactMeetName(name) {
    return SNAKE_CASE_ARTIFACT_RE.test(String(name || '').trim());
}

function sanitizeMeetSession(session) {
    if (!session || !session.participants) return session;
    const cleaned = {};
    for (const [k, p] of Object.entries(session.participants)) {
        if (p && !isArtifactMeetName(p.name)) {
            cleaned[k] = p;
        }
    }
    return { ...session, participants: cleaned };
}

function sanitizeMeetHistory(history) {
    if (!Array.isArray(history)) return [];
    return history.map(item => ({
        ...item,
        participants: Array.isArray(item.participants)
            ? item.participants.filter(([name]) => !isArtifactMeetName(name))
            : []
    }));
}

// ---------------- Повідомлення ----------------

let statusHideTimer = null;

function showStatus(text, type = 'success') {
    const banner = document.getElementById('statusBanner');
    if (!banner) return;
    if (statusHideTimer) {
        clearTimeout(statusHideTimer);
        statusHideTimer = null;
    }
    if (!text) {
        banner.hidden = true;
        banner.textContent = '';
        return;
    }
    banner.hidden = false;
    banner.className = `toast-banner ${type}`;
    banner.textContent = text;
    if (type === 'success') {
        statusHideTimer = setTimeout(() => {
            banner.hidden = true;
            banner.textContent = '';
            statusHideTimer = null;
        }, 4500);
    }
}

function showDetails(titleText, items = []) {
    const box = document.getElementById('detailsBox');
    if (!box) return;
    if (!items || items.length === 0) {
        box.hidden = true;
        box.textContent = '';
        return;
    }
    box.hidden = false;
    box.textContent = '';

    const strong = document.createElement('strong');
    strong.textContent = `${titleText} (${items.length}):`;
    const listDiv = document.createElement('div');
    listDiv.textContent = items.join(', ');

    box.appendChild(strong);
    box.appendChild(listDiv);
}

function switchTab(tabName) {
    state.activeTabName = tabName;
    document.querySelectorAll('.icon-tab').forEach(btn => {
        const active = btn.dataset.tab === tabName;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-pane').forEach(pane => {
        const active = pane.id === `tab-${tabName}`;
        pane.classList.toggle('is-active', active);
        pane.hidden = !active;
    });
}

async function sendMessageWithFallback(tabId, scriptFile, message) {
    try {
        return await chrome.tabs.sendMessage(tabId, message);
    } catch (_) {
        try {
            await chrome.scripting.executeScript({
                target: { tabId },
                files: ['shared.js', scriptFile]
            });
            return await chrome.tabs.sendMessage(tabId, message);
        } catch (_) {
            throw new Error('Оновіть сторінку (F5) і спробуйте ще раз.');
        }
    }
}

async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
}

async function findTabByHost(hostSubstring) {
    const active = await getActiveTab();
    if (active?.url && active.url.includes(hostSubstring)) {
        return active;
    }
    const allTabs = await chrome.tabs.query({ currentWindow: true });
    return allTabs.find(t => t.url && t.url.includes(hostSubstring)) || null;
}

// ---------------- Розумний парсер вставленого тексту / таблиці оцінок ----------------

function parseScoreToken(str) {
    const cleaned = String(str || '')
        .replace(/(?:балів|бали|бал|б\.|pts|points|%)/gi, '')
        .trim();
    const m = cleaned.match(/^(\d+(?:[.,]\d+)?)(?:\s*\/\s*(\d+(?:[.,]\d+)?))?$/);
    if (!m) return null;
    const raw = Number(m[1].replace(',', '.'));
    const max = m[2] ? Number(m[2].replace(',', '.')) : null;
    if (Number.isNaN(raw)) return null;
    return { raw, max: (max && !Number.isNaN(max) && max > 0) ? max : null };
}

function isLikelyIgnoreToken(cell) {
    const s = String(cell || '').trim();
    if (!s) return true;
    if (s.includes('@')) return true; // email
    // Дата або час (напр. з Google Форм "26.11.2026 14:22:10")
    if (/^\d{1,4}[./-]\d{1,2}[./-]\d{1,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.test(s)) return true;
    if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(s)) return true;
    return false;
}

function isHeaderRowText(line) {
    const l = line.toLowerCase();
    return (
        (l.includes('прізвище') || l.includes('піб') || l.includes('учень') || l.includes('ім\'я') || l.includes('позначка часу') || l.includes('timestamp')) &&
        (l.includes('бал') || l.includes('оцінка') || l.includes('результат') || l.includes('score') || l.includes('points'))
    );
}

function parseFreeformGradesText(text) {
    const lines = String(text || '')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);

    const grades = {};
    const rawScores = {};
    let detectedMax = null;

    lines.forEach((line, idx) => {
        if (idx === 0 && isHeaderRowText(line)) return;

        // Варіант 1: Скопійовані клітинки з таблиці (розділені табуляцією або крапкою з комою)
        if (line.includes('\t') || line.includes(';')) {
            const sep = line.includes('\t') ? '\t' : ';';
            const cells = line.split(sep).map(c => c.trim()).filter(c => c !== '');
            if (cells.length < 2) return;

            const nameParts = [];
            let scoreObj = null;

            cells.forEach((cell, cIdx) => {
                // Пропускаємо порядковий номер у першій колонці, якщо колонок >= 3
                if (cIdx === 0 && cells.length >= 3 && /^\d+[.)]?$/.test(cell)) return;
                if (isLikelyIgnoreToken(cell)) return;

                const parsedScore = parseScoreToken(cell);
                if (parsedScore && !scoreObj) {
                    scoreObj = parsedScore;
                    return;
                }

                if (/[а-яіїєґa-z]/i.test(cell)) {
                    nameParts.push(cell);
                }
            });

            const cleanName = nameParts.join(' ').replace(/^\d+[.)]\s*/, '').replace(/\s+/g, ' ').trim();
            if (cleanName && scoreObj) {
                grades[cleanName] = Math.round(scoreObj.raw);
                rawScores[cleanName] = scoreObj;
                if (scoreObj.max) detectedMax = scoreObj.max;
            }
            return;
        }

        // Варіант 2: Звичайний рядок тексту ("1. Іваненко Олександр — 27/34" або "11 Коваленко Марія")
        let work = line.replace(/^\d+[.)]\s*/, '').trim();

        // Оцінка в кінці рядка
        const endMatch = work.match(/^(.+?)[—–\-:=\s]+(\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)?)\s*(?:балів|бали|бал|б\.|pts|%)?$/i);
        if (endMatch) {
            const cleanName = endMatch[1].replace(/[—–\-:;,.]+$/, '').replace(/\s+/g, ' ').trim();
            const scoreObj = parseScoreToken(endMatch[2]);
            if (cleanName && /[а-яіїєґa-z]/i.test(cleanName) && scoreObj) {
                grades[cleanName] = Math.round(scoreObj.raw);
                rawScores[cleanName] = scoreObj;
                if (scoreObj.max) detectedMax = scoreObj.max;
                return;
            }
        }

        // Оцінка на початку рядка ("10 Іваненко Олександр")
        const startMatch = work.match(/^(\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)?)[—–\-:=\s]+(.+)$/);
        if (startMatch) {
            const scoreObj = parseScoreToken(startMatch[1]);
            const cleanName = startMatch[2].replace(/\s+/g, ' ').trim();
            if (cleanName && /[а-яіїєґa-z]/i.test(cleanName) && scoreObj) {
                grades[cleanName] = Math.round(scoreObj.raw);
                rawScores[cleanName] = scoreObj;
                if (scoreObj.max) detectedMax = scoreObj.max;
            }
        }
    });

    return { grades, rawScores, detectedMax };
}

// ---------------- Інтерактивний попередній перегляд ----------------

async function refreshBufferUI(forceOpenPreview = false) {
    const data = await chrome.storage.local.get([
        'savedGrades',
        'savedSource',
        'savedPreviewDetails'
    ]);
    const grades = data.savedGrades || {};
    const previewDetails = data.savedPreviewDetails || {};
    const keys = Object.keys(grades);
    const count = keys.length;

    const pill = document.getElementById('toggleBufferPreviewBtn');
    const countEl = document.getElementById('bufferCountText');
    const clearBtn = document.getElementById('clearBufferBtn');
    const drawer = document.getElementById('bufferPreviewBox');

    if (count === 0) {
        pill?.classList.remove('has-data');
        if (countEl) countEl.textContent = '0 оцінок';
        if (clearBtn) clearBtn.hidden = true;
        if (drawer) drawer.hidden = true;
        return;
    }

    pill?.classList.add('has-data');
    const src = data.savedSource ? ` · ${data.savedSource}` : '';
    if (countEl) countEl.textContent = `Перегляд: ${count} оц.${src}`;
    if (clearBtn) clearBtn.hidden = false;

    if (drawer) {
        if (forceOpenPreview) drawer.hidden = false;
        drawer.textContent = '';

        keys.forEach(name => {
            const row = document.createElement('div');
            row.className = 'preview-row';

            const nSpan = document.createElement('span');
            nSpan.className = 'preview-name';
            nSpan.textContent = name;
            nSpan.title = name;

            const right = document.createElement('div');
            right.className = 'preview-right';

            if (previewDetails[name]) {
                const fromSpan = document.createElement('span');
                fromSpan.className = 'preview-from';
                fromSpan.textContent = `${previewDetails[name]} ➔`;
                right.appendChild(fromSpan);
            }

            const g = grades[name];
            if (Array.isArray(g)) {
                const valStrong = document.createElement('strong');
                valStrong.textContent = g.filter(Boolean).join('; ');
                right.appendChild(valStrong);
            } else {
                const gInput = document.createElement('input');
                gInput.type = 'text';
                gInput.className = 'preview-grade-input';
                gInput.value = String(g);
                gInput.title = 'Можна підкоригувати оцінку вручну перед виставленням';
                gInput.addEventListener('change', async () => {
                    const newVal = gInput.value.trim();
                    const cur = await chrome.storage.local.get(['savedGrades']);
                    const updated = cur.savedGrades || {};
                    if (newVal === '') {
                        delete updated[name];
                    } else {
                        const num = Number(newVal.replace(',', '.'));
                        updated[name] = !Number.isNaN(num) ? Math.round(num) : newVal;
                    }
                    await chrome.storage.local.set({ savedGrades: updated });
                });
                right.appendChild(gInput);
            }

            row.appendChild(nSpan);
            row.appendChild(right);
            drawer.appendChild(row);
        });
    }
}

// ---------------- Налаштування системи балів ----------------

async function saveScaleSettings() {
    await chrome.storage.local.set({ scaleSettings: state.scaleSettings });
    syncScaleUI();
}

function syncScaleUI() {
    const s = state.scaleSettings;
    const target = Math.max(1, Number(s.targetMax) || 12);

    const srcInput = document.getElementById('sourceMaxInput');
    if (srcInput) {
        srcInput.value = s.sourceMax > 0 ? String(s.sourceMax) : '';
        srcInput.placeholder = state.detectedClassroomMax ? `/${state.detectedClassroomMax}` : 'Авто';
    }

    const targetInput = document.getElementById('targetMaxInput');
    if (targetInput) {
        targetInput.value = String(target);
    }
}

// ---------------- Список колонок (дат) із журналу NZ.ua ----------------

function populateNzColumnSelects() {
    const selects = [
        document.getElementById('nzColumnSelect'),
        document.getElementById('nzMeetColumnSelect')
    ].filter(Boolean);

    selects.forEach(sel => {
        sel.textContent = '';

        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = state.nzColumns.length > 0
            ? 'Авто (сьогодні / обрана)'
            : 'Відкрийте журнал NZ.ua...';
        sel.appendChild(autoOpt);

        state.nzColumns.forEach(col => {
            const opt = document.createElement('option');
            opt.value = String(col.colIndex);
            opt.textContent = col.isToday ? `📅 ${col.label} (сьогодні)` : col.label;
            sel.appendChild(opt);
        });

        sel.value = state.selectedNzColIndex !== '' ? String(state.selectedNzColIndex) : '';
    });
}

async function refreshNzColumns(showToast = false) {
    const nzHint = document.getElementById('nzPageHint');
    const nzTab = await findTabByHost('nz.ua');
    if (!nzTab) {
        if (showToast) showStatus('Відкрийте вкладку журналу nz.ua!', 'error');
        return;
    }

    try {
        const info = await sendMessageWithFallback(nzTab.id, 'nz.js', { action: 'inspectNz' });
        if (info?.success && info.hasTable) {
            state.knownClassStudents = info.studentNames || [];
            state.nzColumns = info.columns || [];

            if (state.selectedNzColIndex === '' && info.selectedColIndex !== -1) {
                state.selectedNzColIndex = String(info.selectedColIndex);
            } else if (
                state.selectedNzColIndex !== '' &&
                !state.nzColumns.some(c => String(c.colIndex) === String(state.selectedNzColIndex))
            ) {
                state.selectedNzColIndex = info.selectedColIndex !== -1 ? String(info.selectedColIndex) : '';
            }

            populateNzColumnSelects();

            const activeColToHighlight = state.selectedNzColIndex !== ''
                ? Number(state.selectedNzColIndex)
                : info.selectedColIndex;
            if (activeColToHighlight !== -1 && !Number.isNaN(activeColToHighlight)) {
                sendMessageWithFallback(nzTab.id, 'nz.js', {
                    action: 'highlightNzColumn',
                    colIndex: activeColToHighlight
                }).catch(() => {});
            }

            if (nzHint) {
                nzHint.textContent = `${info.studentCount} учн.`;
                nzHint.hidden = !(info.studentCount > 0);
            }
            if (showToast) {
                showStatus(`Оновлено колонки журналу (${state.nzColumns.length} дат).`, 'success');
            }
        }
    } catch (err) {
        if (showToast) showStatus(err.message, 'error');
    }
}

async function handleNzColumnSelection(newVal) {
    state.selectedNzColIndex = newVal;
    populateNzColumnSelects();

    const nzTab = await findTabByHost('nz.ua');
    if (nzTab && newVal !== '') {
        try {
            await sendMessageWithFallback(nzTab.id, 'nz.js', {
                action: 'highlightNzColumn',
                colIndex: Number(newVal)
            });
        } catch (_) { /* ignore */ }
    }
}

// ---------------- Присутність у Google Meet (правило 10% + хмарна історія) ----------------

function getLessonDurationSeconds(session) {
    if (!session) return 60;
    return Math.max(60, Math.round(((session.updatedAt || Date.now()) - (session.startedAt || Date.now())) / 1000));
}

function isParticipantChecked(p, session) {
    if (p.isSelf) return false;
    if (typeof p.manualOverride === 'boolean') return p.manualOverride;
    const lessonSec = getLessonDurationSeconds(session);
    const sec = Number(p.totalSeconds) || 0;
    return sec >= lessonSec * 0.10;
}

function getCheckedPresentNames() {
    const session = state.meetSession;
    if (!session || !session.participants) return [];
    const names = [];
    for (const p of Object.values(session.participants)) {
        if (isArtifactMeetName(p?.name)) continue;
        if (isParticipantChecked(p, session)) {
            names.push(p.name);
        }
    }
    return names;
}

function populateMeetHistorySelect() {
    const row = document.getElementById('meetHistoryRow');
    const sel = document.getElementById('meetHistorySelect');
    if (!row || !sel) return;

    if (!state.meetHistory || state.meetHistory.length === 0) {
        row.hidden = true;
        return;
    }

    row.hidden = false;
    sel.textContent = '';

    const curOpt = document.createElement('option');
    curOpt.value = 'current';
    curOpt.textContent = 'Поточний / останній урок';
    sel.appendChild(curOpt);

    state.meetHistory.forEach(item => {
        const opt = document.createElement('option');
        opt.value = item.id;
        const d = new Date(item.startedAt || Date.now());
        const dateStr = d.toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' });
        const timeStr = d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
        const mins = Math.max(1, Math.round(((item.updatedAt || item.startedAt) - item.startedAt) / 60000));
        opt.textContent = `☁️ ${dateStr} ${timeStr} · ${item.code} (${mins} хв, ${item.participants?.length || 0} учн.)`;
        sel.appendChild(opt);
    });

    sel.value = state.selectedHistoryId || 'current';
}

function renderMeetUI() {
    const session = state.meetSession;
    const liveDot = document.getElementById('meetLiveDot');
    const heroNum = document.getElementById('meetHeroNumber');
    const metaEl = document.getElementById('meetSessionMeta');
    const listEl = document.getElementById('meetParticipantsList');
    const navPill = document.getElementById('meetNavCount');
    const searchRow = document.getElementById('meetSearchRow');
    const toggleBtn = document.getElementById('toggleMeetListBtn');
    const toggleText = document.getElementById('meetListToggleText');
    const toggleChevron = document.getElementById('meetListToggleChevron');
    const filterQuery = (document.getElementById('meetSearchInput')?.value || '').trim().toLowerCase();

    const entries = session?.participants
        ? Object.entries(session.participants).filter(([, p]) => p && !p.isSelf && !isArtifactMeetName(p.name))
        : [];

    let checkedTotal = 0;
    let anyOnline = false;
    entries.forEach(([, p]) => {
        if (isParticipantChecked(p, session)) checkedTotal++;
        if (p.isOnline) anyOnline = true;
    });

    if (heroNum) heroNum.textContent = String(checkedTotal);
    liveDot?.classList.toggle('is-live', anyOnline || entries.length > 0);

    if (navPill) {
        if (entries.length > 0) {
            navPill.hidden = false;
            navPill.textContent = String(checkedTotal);
        } else {
            navPill.hidden = true;
        }
    }

    const collapsed = Boolean(state.meetListCollapsed);
    if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', String(!collapsed));
        toggleBtn.classList.toggle('is-collapsed', collapsed);
    }
    if (toggleText) {
        toggleText.textContent = entries.length > 0
            ? (collapsed ? `Список учнів (${checkedTotal} з ${entries.length})` : `Список учнів (${entries.length})`)
            : 'Список учнів (0)';
    }
    if (toggleChevron) {
        toggleChevron.textContent = collapsed ? '▾' : '▴';
    }

    if (listEl) {
        listEl.hidden = collapsed;
    }

    if (!session || entries.length === 0) {
        if (metaEl) metaEl.textContent = 'учн.';
        if (searchRow) searchRow.hidden = true;
        if (listEl) {
            listEl.innerHTML = `
              <div class="visual-empty">
                <img src="icons/fa/meet.svg" class="shock-ic lg" alt="">
                <span>Очікування уроку Meet</span>
              </div>
            `;
        }
        return;
    }

    const durationMins = Math.max(1, Math.round(((session.updatedAt || Date.now()) - (session.startedAt || Date.now())) / 60000));
    if (metaEl) metaEl.textContent = `учн. · ${durationMins} хв`;
    if (searchRow) searchRow.hidden = collapsed || entries.length < 6;

    entries.sort((a, b) => a[1].name.localeCompare(b[1].name, 'uk'));

    listEl.textContent = '';
    const filtered = filterQuery
        ? entries.filter(([, p]) => p.name.toLowerCase().includes(filterQuery))
        : entries;

    const lessonSec = getLessonDurationSeconds(session);
    const thresholdSec = lessonSec * 0.10;

    filtered.forEach(([key, p]) => {
        const checked = isParticipantChecked(p, session);
        const isShort = (Number(p.totalSeconds) || 0) < thresholdSec;

        const row = document.createElement('div');
        row.className = `participant-row${checked ? '' : ' is-unchecked'}`;

        const left = document.createElement('label');
        left.className = 'participant-left';

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = checked;
        chk.addEventListener('change', async () => {
            if (!state.meetSession?.participants?.[key]) return;
            state.meetSession.participants[key].manualOverride = chk.checked;
            if (state.selectedHistoryId === 'current') {
                await chrome.storage.local.set({ meetSession: state.meetSession });
            }
            renderMeetUI();
        });

        const dot = document.createElement('span');
        dot.className = `online-dot${p.isOnline ? ' is-online' : ''}`;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'participant-name';
        nameSpan.textContent = p.name;
        nameSpan.title = p.name;

        left.appendChild(chk);
        left.appendChild(dot);
        left.appendChild(nameSpan);

        const right = document.createElement('div');
        right.className = 'participant-right';

        const minBadge = document.createElement('span');
        minBadge.className = `minutes-badge${isShort ? ' is-short' : ''}`;
        const clockImg = document.createElement('img');
        clockImg.src = 'icons/fa/clock.svg';
        clockImg.className = 'shock-ic xs';
        clockImg.alt = '';
        const minText = document.createElement('span');
        minText.textContent = isShort
            ? `${window.EduHubShared.formatMinutes(p.totalSeconds)} (<10% → Н)`
            : window.EduHubShared.formatMinutes(p.totalSeconds);
        minBadge.appendChild(clockImg);
        minBadge.appendChild(minText);

        const selfBtn = document.createElement('button');
        selfBtn.type = 'button';
        selfBtn.className = 'self-btn';
        selfBtn.textContent = '×';
        selfBtn.title = 'Прибрати зі списку';
        selfBtn.addEventListener('click', async () => {
            if (!state.meetSession?.participants?.[key]) return;
            state.meetSession.participants[key].isSelf = true;
            if (state.selectedHistoryId === 'current') {
                await chrome.storage.local.set({ meetSession: state.meetSession });
            }
            renderMeetUI();
        });

        right.appendChild(minBadge);
        right.appendChild(selfBtn);

        row.appendChild(left);
        row.appendChild(right);
        listEl.appendChild(row);
    });
}

function renderUnrecognizedMeetLinker(unrecognizedNames = []) {
    state.lastUnrecognizedMeetNames = unrecognizedNames;
    const block = document.getElementById('aliasLinkerBlock');
    const list = document.getElementById('unrecognizedMeetList');
    if (!block || !list) return;

    if (!unrecognizedNames || unrecognizedNames.length === 0) {
        block.hidden = true;
        list.textContent = '';
        return;
    }

    block.hidden = false;
    list.textContent = '';

    unrecognizedNames.forEach(nick => {
        const row = document.createElement('div');
        row.className = 'alias-row';

        const nickSpan = document.createElement('span');
        nickSpan.className = 'alias-nick';
        nickSpan.textContent = `${nick} ➔`;
        nickSpan.title = nick;

        let targetControl;
        if (state.knownClassStudents.length > 0) {
            targetControl = document.createElement('select');
            targetControl.className = 'clean-select';
            const defOpt = document.createElement('option');
            defOpt.value = '';
            defOpt.textContent = 'Учень класу...';
            targetControl.appendChild(defOpt);

            state.knownClassStudents.forEach(stName => {
                const opt = document.createElement('option');
                opt.value = stName;
                opt.textContent = stName;
                targetControl.appendChild(opt);
            });
        } else {
            targetControl = document.createElement('input');
            targetControl.type = 'text';
            targetControl.className = 'clean-input';
            targetControl.placeholder = 'ПІБ учня';
        }

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'hud-icon-btn primary';
        saveBtn.textContent = '✓';
        saveBtn.addEventListener('click', async () => {
            const chosen = targetControl.value.trim();
            if (!chosen) return;
            state.nameAliases[nick] = chosen;
            await chrome.storage.local.set({ nameAliases: state.nameAliases });
            const remaining = state.lastUnrecognizedMeetNames.filter(n => n !== nick);
            renderUnrecognizedMeetLinker(remaining);
            showStatus(`${nick} ➔ ${chosen}. Натисніть «Н» ще раз.`, 'success');
        });

        row.appendChild(nickSpan);
        row.appendChild(targetControl);
        row.appendChild(saveBtn);
        list.appendChild(row);
    });
}

// ---------------- Контекст відкритих вкладок ----------------

async function inspectCurrentBrowserContext() {
    const contextPill = document.getElementById('contextBadge');
    const contextText = document.getElementById('contextText');
    const crCard = document.getElementById('classroomStepCard');
    const nzCard = document.getElementById('nzStepCard');
    const crHint = document.getElementById('classroomPageHint');

    crCard?.classList.remove('is-here-cr');
    nzCard?.classList.remove('is-here-nz');

    const tab = await getActiveTab();
    const url = tab?.url || '';

    if (url.includes('classroom.google.com')) {
        if (contextPill) contextPill.className = 'site-pill is-classroom';
        if (contextText) contextText.textContent = 'Google Classroom';
        crCard?.classList.add('is-here-cr');
    } else if (url.includes('meet.google.com')) {
        if (contextPill) contextPill.className = 'site-pill is-meet';
        if (contextText) contextText.textContent = 'Google Meet';

        try {
            const res = await sendMessageWithFallback(tab.id, 'meet.js', { action: 'getMeetStatus' });
            if (res?.session && state.selectedHistoryId === 'current') {
                state.meetSession = sanitizeMeetSession(res.session);
                renderMeetUI();
            }
        } catch (_) { /* ignore */ }
    } else if (url.includes('nz.ua')) {
        if (contextPill) contextPill.className = 'site-pill is-nz';
        if (contextText) contextText.textContent = 'Нові Знання';
        nzCard?.classList.add('is-here-nz');
    } else {
        if (contextPill) contextPill.className = 'site-pill';
        if (contextText) contextText.textContent = 'Classroom · Meet · NZ';
    }

    // Підтягуємо інформацію з Classroom (якщо є вкладка у вікні)
    const crTab = await findTabByHost('classroom.google.com');
    if (crTab) {
        try {
            const st = await chrome.storage.local.get(['savedClassroomUrl', 'savedSource']);
            const isFromCr = st.savedSource && st.savedSource.includes('Classroom');
            if (isFromCr && st.savedClassroomUrl && st.savedClassroomUrl !== crTab.url) {
                // Користувач перейшов в інший клас/завдання — очищаємо старий перегляд попереднього класу
                await chrome.storage.local.remove(['savedGrades', 'savedRawScores', 'savedPreviewDetails', 'savedSource']);
                await refreshBufferUI(false);
            }
            const info = await sendMessageWithFallback(crTab.id, 'classroom.js', { action: 'inspectClassroom' });
            if (info?.success && info.totalStudents > 0) {
                state.detectedClassroomMax = info.detectedMax || null;
                if (crHint) {
                    const text = info.detectedMax
                        ? `${info.totalStudents} учн. · /${info.detectedMax}`
                        : `${info.totalStudents} учн.`;
                    crHint.textContent = text;
                    crHint.hidden = false;
                }
                syncScaleUI();
            } else if (crHint) {
                crHint.textContent = '';
                crHint.hidden = true;
            }
        } catch (_) {
            if (crHint) {
                crHint.textContent = '';
                crHint.hidden = true;
            }
        }
    } else if (crHint) {
        crHint.textContent = '';
        crHint.hidden = true;
    }

    // Підтягуємо колонки дат із NZ.ua (якщо вкладка відкрита у вікні)
    await refreshNzColumns(false);
}

// ---------------- CSV утиліти ----------------

function parseCsvLine(line, separator) {
    const result = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === separator && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

async function readCsvFileText(file) {
    const buffer = await file.arrayBuffer();
    try {
        const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
        return utf8Decoder.decode(buffer);
    } catch {
        const win1251Decoder = new TextDecoder('windows-1251');
        return win1251Decoder.decode(buffer);
    }
}

// ---------------- Обробники подій ----------------

function bindEvents() {
    document.querySelectorAll('.icon-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            showStatus('');
            showDetails('', []);
            switchTab(btn.dataset.tab);
        });
    });

    document.getElementById('openSidePanelBtn')?.addEventListener('click', async () => {
        try {
            const tab = await getActiveTab();
            if (tab?.windowId) {
                await chrome.sidePanel.open({ windowId: tab.windowId });
                window.close();
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    // Форма вставки скопійованого списку оцінок
    const pasteBox = document.getElementById('pasteFormBox');
    const pasteBtn = document.getElementById('togglePasteFormBtn');

    pasteBtn?.addEventListener('click', () => {
        if (!pasteBox) return;
        pasteBox.hidden = !pasteBox.hidden;
        pasteBtn.classList.toggle('is-open', !pasteBox.hidden);
        if (!pasteBox.hidden) {
            document.getElementById('pasteListTextarea')?.focus();
        }
    });

    document.getElementById('closePasteFormBtn')?.addEventListener('click', () => {
        if (pasteBox) pasteBox.hidden = true;
        pasteBtn?.classList.remove('is-open');
    });

    document.getElementById('parsePastedListBtn')?.addEventListener('click', async () => {
        const textarea = document.getElementById('pasteListTextarea');
        const rawText = textarea?.value || '';
        const { grades, rawScores, detectedMax } = parseFreeformGradesText(rawText);
        const count = Object.keys(grades).length;

        if (count === 0) {
            showStatus('Не знайдено рядків із ПІБ та оцінкою!', 'error');
            return;
        }

        if (detectedMax && !state.scaleSettings.sourceMax) {
            state.detectedClassroomMax = detectedMax;
            syncScaleUI();
        }

        await chrome.storage.local.set({
            savedGrades: grades,
            savedRawScores: rawScores,
            savedPreviewDetails: {},
            savedAt: Date.now(),
            savedSource: 'Список'
        });

        if (pasteBox) pasteBox.hidden = true;
        pasteBtn?.classList.remove('is-open');
        await refreshBufferUI(true);
        showStatus(`Розпізнано ${count} учн.! Перевірте або переведіть бали нижче.`, 'success');
    });

    document.getElementById('toggleBufferPreviewBtn')?.addEventListener('click', () => {
        const drawer = document.getElementById('bufferPreviewBox');
        if (drawer && drawer.children.length > 0) {
            drawer.hidden = !drawer.hidden;
        }
    });

    document.getElementById('clearBufferBtn')?.addEventListener('click', async () => {
        await chrome.storage.local.remove([
            'savedGrades',
            'savedRawScores',
            'savedPreviewDetails',
            'savedSource',
            'savedAt'
        ]);
        await refreshBufferUI();
    });

    // Налаштування системи балів (просте поле вводу, завжди на користь учня)
    document.getElementById('sourceMaxInput')?.addEventListener('change', async (e) => {
        const num = Number(String(e.target.value).replace(',', '.').trim());
        state.scaleSettings.sourceMax = (!Number.isNaN(num) && num > 0) ? num : 0;
        await saveScaleSettings();
    });

    document.getElementById('targetMaxInput')?.addEventListener('change', async (e) => {
        const val = Math.max(1, Math.round(Number(e.target.value) || 12));
        state.scaleSettings.targetMax = val;
        await saveScaleSettings();
    });

    // ---------------- ДІЯ 1: Взяти з Classroom ----------------
    document.getElementById('extractClassroomBtn')?.addEventListener('click', async () => {
        showDetails('', []);
        try {
            const crTab = await findTabByHost('classroom.google.com');
            if (!crTab) {
                showStatus('Відкрийте завдання у Classroom!', 'error');
                return;
            }

            const res = await sendMessageWithFallback(crTab.id, 'classroom.js', {
                action: 'extractGrades'
            });

            if (res?.success) {
                if (crTab.url) {
                    await chrome.storage.local.set({ savedClassroomUrl: crTab.url });
                }
                if (res.detectedMax) {
                    state.detectedClassroomMax = res.detectedMax;
                    syncScaleUI();
                }
                await refreshBufferUI(true);
                showStatus(`Взято з Classroom: ${res.count} оц.`, 'success');
            } else {
                showStatus(res?.message || 'Оцінок не знайдено.', 'error');
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    // ---------------- ДІЯ 2: Перевести (ПОПЕРЕДНІЙ ПЕРЕГЛЯД без перезапису Classroom!) ----------------
    document.getElementById('convertPreviewBtn')?.addEventListener('click', async () => {
        showDetails('', []);
        try {
            const liveSrcVal = Number(String(document.getElementById('sourceMaxInput')?.value || '').replace(',', '.').trim());
            const liveTargetVal = Math.max(1, Math.round(Number(document.getElementById('targetMaxInput')?.value) || 12));
            state.scaleSettings.sourceMax = (!Number.isNaN(liveSrcVal) && liveSrcVal > 0) ? liveSrcVal : 0;
            state.scaleSettings.targetMax = liveTargetVal;
            await chrome.storage.local.set({ scaleSettings: state.scaleSettings });

            const stored = await chrome.storage.local.get(['savedRawScores', 'savedGrades', 'savedSource', 'savedClassroomUrl']);
            let rawScores = stored.savedRawScores || {};

            // Якщо активна вкладка — Google Classroom і поточні дані не зі списку/Excel (або змінився URL завдання/класу),
            // завжди зчитуємо свіжі бали з відкритого зараз класу!
            const activeTab = await getActiveTab();
            const isFromClassroom = !stored.savedSource || (!stored.savedSource.includes('Список') && !stored.savedSource.includes('Excel'));
            if (activeTab?.url?.includes('classroom.google.com') && (Object.keys(rawScores).length === 0 || isFromClassroom || stored.savedClassroomUrl !== activeTab.url)) {
                const res = await sendMessageWithFallback(activeTab.id, 'classroom.js', {
                    action: 'readRawClassroomScores'
                });
                if (res?.success && res.count > 0) {
                    rawScores = res.rawScores;
                    if (res.detectedMax) {
                        state.detectedClassroomMax = res.detectedMax;
                        syncScaleUI();
                    }
                    await chrome.storage.local.set({ savedClassroomUrl: activeTab.url });
                }
            }

            // Якщо з Classroom не зчитано, але є звичайні оцінки у savedGrades (напр. з Excel)
            if (Object.keys(rawScores).length === 0 && stored.savedGrades) {
                for (const [name, val] of Object.entries(stored.savedGrades)) {
                    const single = Array.isArray(val) ? val.find(v => v !== '') : val;
                    const num = Number(String(single ?? '').replace(',', '.'));
                    if (!Number.isNaN(num)) {
                        rawScores[name] = { raw: num, max: null };
                    }
                }
            }

            if (Object.keys(rawScores).length === 0) {
                showStatus('Спочатку візьміть бали з Classroom або вставте список!', 'error');
                return;
            }

            const explicitMax = Number(state.scaleSettings.sourceMax) > 0
                ? Number(state.scaleSettings.sourceMax)
                : null;
            const targetMax = Math.max(1, Number(state.scaleSettings.targetMax) || 12);

            const convertedGrades = {};
            const previewDetails = {};
            let usedMax = explicitMax || state.detectedClassroomMax;

            for (const [name, info] of Object.entries(rawScores)) {
                const effMax = explicitMax || info.max || state.detectedClassroomMax;
                if (!effMax || effMax <= 0) {
                    showStatus('Вкажіть максимум балів тесту у лівому полі (напр. 20, 34, 50)!', 'error');
                    document.getElementById('sourceMaxInput')?.focus();
                    return;
                }
                usedMax = effMax;
                const newGrade = window.EduHubShared.convertScore(info.raw, effMax, state.scaleSettings);
                if (newGrade !== null) {
                    convertedGrades[name] = newGrade;
                    previewDetails[name] = `${info.raw}/${effMax}`;
                }
            }

            await chrome.storage.local.set({
                savedGrades: convertedGrades,
                savedRawScores: rawScores,
                savedPreviewDetails: previewDetails,
                savedAt: Date.now(),
                savedSource: `${usedMax}➔${targetMax}`
            });

            await refreshBufferUI(true);
            showStatus(
                `Переведено (${usedMax} ➔ ${targetMax} б.)! Перегляньте список і натисніть «Виставити».`,
                'success'
            );
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    // ---------------- ДІЯ 3: Виставити в Classroom (пошук за ПІБ) ----------------
    document.getElementById('writeBufferToClassroomBtn')?.addEventListener('click', async () => {
        showDetails('', []);
        try {
            const crTab = await findTabByHost('classroom.google.com');
            if (!crTab) {
                showStatus('Відкрийте «Роботи учнів» у Classroom!', 'error');
                return;
            }

            showStatus('Виставляю у Classroom...', 'warning');
            const res = await sendMessageWithFallback(crTab.id, 'classroom.js', {
                action: 'writeSavedGradesToClassroom'
            });

            if (res?.success) {
                showStatus(`Виставлено в Classroom: ${res.count} оц.!`, 'success');
                if (res.unmatched?.length > 0) {
                    showDetails('Не знайдено у Classroom', res.unmatched);
                }
            } else {
                showStatus(res?.message || 'Помилка виставлення.', 'error');
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    // ---------------- ДІЯ 4: Вибір колонки (дати) та виставлення в NZ.ua ----------------
    document.getElementById('nzColumnSelect')?.addEventListener('change', (e) => {
        handleNzColumnSelection(e.target.value);
    });
    document.getElementById('nzMeetColumnSelect')?.addEventListener('change', (e) => {
        handleNzColumnSelection(e.target.value);
    });

    document.getElementById('refreshNzColsBtn')?.addEventListener('click', () => refreshNzColumns(true));
    document.getElementById('refreshNzMeetColsBtn')?.addEventListener('click', () => refreshNzColumns(true));

    document.getElementById('pasteNzBtn')?.addEventListener('click', async () => {
        showDetails('', []);
        try {
            const nzTab = await findTabByHost('nz.ua');
            if (!nzTab) {
                showStatus('Відкрийте журнал nz.ua!', 'error');
                return;
            }

            const targetColIndex = state.selectedNzColIndex !== ''
                ? Number(state.selectedNzColIndex)
                : null;

            const res = await sendMessageWithFallback(nzTab.id, 'nz.js', {
                action: 'pasteGrades',
                targetColIndex
            });

            if (res?.success) {
                if (Array.isArray(res.studentNames) && res.studentNames.length > 0) {
                    state.knownClassStudents = res.studentNames;
                }
                const colNote = res.columnLabel ? ` (${res.columnLabel})` : '';
                showStatus(`Виставлено в NZ${colNote}: ${res.count} оц.! Натисніть «Зберегти» на сайті.`, 'success');
                if (res.unmatched?.length > 0) {
                    showDetails('Не знайдено у класі', res.unmatched);
                }
            } else {
                showStatus(res?.message || 'Помилка вставки.', 'error');
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    // ---------------- Дії Google Meet та «Н» ----------------

    document.getElementById('toggleMeetListBtn')?.addEventListener('click', async () => {
        state.meetListCollapsed = !state.meetListCollapsed;
        await chrome.storage.local.set({ meetListCollapsed: state.meetListCollapsed });
        renderMeetUI();
    });

    document.getElementById('meetHistorySelect')?.addEventListener('change', async (e) => {
        const val = e.target.value;
        state.selectedHistoryId = val;
        if (val === 'current') {
            const localData = await chrome.storage.local.get(['meetSession']);
            state.meetSession = sanitizeMeetSession(localData.meetSession || null);
        } else {
            const found = state.meetHistory.find(h => h.id === val);
            if (found) {
                const participantsObj = {};
                (found.participants || []).forEach(([name, sec], idx) => {
                    if (isArtifactMeetName(name)) return;
                    participantsObj[`hist_${idx}`] = {
                        name,
                        totalSeconds: sec,
                        isOnline: false,
                        isSelf: false,
                        manualOverride: null
                    };
                });
                state.meetSession = {
                    meetingCode: found.code,
                    startedAt: found.startedAt,
                    updatedAt: found.updatedAt,
                    ended: true,
                    participants: participantsObj
                };
            }
        }
        renderMeetUI();
    });

    let clearHistoryConfirmTimer = null;
    let clearHistoryArmed = false;

    document.getElementById('clearMeetHistoryBtn')?.addEventListener('click', async () => {
        const btn = document.getElementById('clearMeetHistoryBtn');
        const img = btn?.querySelector('img');

        if (!clearHistoryArmed) {
            clearHistoryArmed = true;
            if (img) img.src = 'icons/fa/trash-confirm.svg';
            if (btn) btn.title = 'Натисніть ще раз для підтвердження';
            showStatus('Натисніть ще раз для підтвердження очищення', 'warning');
            clearTimeout(clearHistoryConfirmTimer);
            clearHistoryConfirmTimer = setTimeout(() => {
                clearHistoryArmed = false;
                if (img) img.src = 'icons/fa/trash.svg';
                if (btn) btn.title = 'Видалити обраний урок або очистити історію';
            }, 3500);
            return;
        }

        clearHistoryArmed = false;
        clearTimeout(clearHistoryConfirmTimer);
        if (img) img.src = 'icons/fa/trash.svg';
        if (btn) btn.title = 'Видалити обраний урок або очистити історію';

        if (state.selectedHistoryId !== 'current') {
            const targetId = state.selectedHistoryId;
            state.meetHistory = state.meetHistory.filter(h => h.id !== targetId);
            state.selectedHistoryId = 'current';
            await Promise.all([
                chrome.storage.local.set({ meetHistory: state.meetHistory.slice(0, 25) }),
                chrome.storage.sync.set({ cloudMeetHistory: state.meetHistory.slice(0, 8) }).catch(() => {})
            ]);
            const localData = await chrome.storage.local.get(['meetSession']);
            state.meetSession = sanitizeMeetSession(localData.meetSession || null);
            populateMeetHistorySelect();
            renderMeetUI();
            showStatus('Обраний урок видалено з історії.', 'success');
            return;
        }

        state.meetHistory = [];
        state.selectedHistoryId = 'current';
        await Promise.all([
            chrome.storage.local.remove(['meetHistory']),
            chrome.storage.sync.remove(['cloudMeetHistory']).catch(() => {})
        ]);

        let hasActiveCall = false;
        const meetTab = await findTabByHost('meet.google.com');
        if (meetTab) {
            try {
                const statusRes = await sendMessageWithFallback(meetTab.id, 'meet.js', { action: 'getMeetStatus' });
                hasActiveCall = Boolean(statusRes?.inCall);
            } catch (_) { /* ignore */ }
        }

        if (!hasActiveCall) {
            state.meetSession = null;
            await chrome.storage.local.remove(['meetSession']);
            chrome.runtime.sendMessage({ action: 'clearMeetBadge' }).catch(() => {});
            renderUnrecognizedMeetLinker([]);
        } else {
            const localData = await chrome.storage.local.get(['meetSession']);
            state.meetSession = sanitizeMeetSession(localData.meetSession || null);
        }

        populateMeetHistorySelect();
        renderMeetUI();
        showStatus(hasActiveCall ? 'Історію уроків очищено.' : 'Історію та поточний список очищено.', 'success');
    });

    document.getElementById('meetSearchInput')?.addEventListener('input', () => {
        renderMeetUI();
    });


    document.getElementById('scanMeetBtn')?.addEventListener('click', async () => {
        try {
            const meetTab = await findTabByHost('meet.google.com');
            if (!meetTab) {
                showStatus('Відкрийте урок у Google Meet!', 'error');
                return;
            }
            const res = await sendMessageWithFallback(meetTab.id, 'meet.js', { action: 'scanMeetNow' });
            if (res?.success && res.session) {
                state.selectedHistoryId = 'current';
                const histSel = document.getElementById('meetHistorySelect');
                if (histSel) histSel.value = 'current';
                state.meetSession = sanitizeMeetSession(res.session);
                renderMeetUI();
                showStatus(`Оновлено: ${res.count} учн.`, 'success');
            } else {
                showStatus(res?.message || 'Урок Meet не активний.', 'error');
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    document.getElementById('resetMeetBtn')?.addEventListener('click', async () => {
        try {
            state.selectedHistoryId = 'current';
            const histSel = document.getElementById('meetHistorySelect');
            if (histSel) histSel.value = 'current';
            state.meetSession = null;
            await chrome.storage.local.remove(['meetSession']);
            chrome.runtime.sendMessage({ action: 'clearMeetBadge' }).catch(() => {});

            const meetTab = await findTabByHost('meet.google.com');
            let inCall = false;
            if (meetTab) {
                try {
                    const res = await sendMessageWithFallback(meetTab.id, 'meet.js', { action: 'resetMeetSession' });
                    inCall = Boolean(res?.inCall);
                    state.meetSession = inCall ? sanitizeMeetSession(res?.session || null) : null;
                } catch (_) {
                    state.meetSession = null;
                }
            }

            renderUnrecognizedMeetLinker([]);
            renderMeetUI();
            showStatus(inCall ? 'Новий урок розпочато.' : 'Поточний список Meet очищено.', 'success');
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    document.getElementById('markAbsencesNzBtn')?.addEventListener('click', async () => {
        showDetails('', []);
        try {
            const presentNames = getCheckedPresentNames();
            if (presentNames.length === 0) {
                showStatus('Немає списку присутніх із Meet!', 'error');
                return;
            }

            const nzTab = await findTabByHost('nz.ua');
            if (!nzTab) {
                showStatus('Відкрийте журнал nz.ua!', 'error');
                return;
            }

            const targetColIndex = state.selectedNzColIndex !== ''
                ? Number(state.selectedNzColIndex)
                : null;

            const res = await sendMessageWithFallback(nzTab.id, 'nz.js', {
                action: 'markAbsences',
                presentNames,
                targetColIndex,
                skipWithGrades: true,
                absenceSymbol: 'Н'
            });

            if (res?.success) {
                if (Array.isArray(res.allClassStudents) && res.allClassStudents.length > 0) {
                    state.knownClassStudents = res.allClassStudents;
                }
                const colNote = res.columnLabel ? ` (${res.columnLabel})` : '';
                if (res.markedCount === 0) {
                    const reasons = [];
                    if (res.presentCount > 0) reasons.push(`присутні: ${res.presentCount}`);
                    if (res.alreadyMarkedCount > 0) reasons.push(`вже є «Н»: ${res.alreadyMarkedCount}`);
                    if (res.skippedWithGradeCount > 0) reasons.push(`є оцінки/позначки: ${res.skippedWithGradeCount}`);
                    if (res.externatSkippedCount > 0) reasons.push(`екстернат: ${res.externatSkippedCount}`);
                    if (res.noInputCount > 0) reasons.push(`немає поля вводу: ${res.noInputCount}`);
                    const detailsStr = reasons.length > 0 ? ` (${reasons.join(', ')})` : '';
                    showStatus(`Нових «Н» не поставлено${colNote}${detailsStr}.`, 'warning');
                } else {
                    const extNote = res.externatSkippedCount > 0
                        ? ` · Екстернат пропущено: ${res.externatSkippedCount}`
                        : '';
                    showStatus(`Присутні: ${res.presentCount} · Поставлено «Н»${colNote}: ${res.markedCount}${extNote}`, 'success');
                }
                if (res.markedStudents?.length > 0) {
                    showDetails('Поставлено «Н»', res.markedStudents);
                } else if (res.skippedStudents?.length > 0) {
                    showDetails('Пропущено (вже є оцінки/позначки)', res.skippedStudents);
                }
                renderUnrecognizedMeetLinker(res.unrecognizedMeetNames || []);
            } else {
                showStatus(res?.message || 'Помилка виставлення «Н».', 'error');
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    // ---------------- Дії Excel / CSV ----------------

    document.getElementById('exportNzCsvBtn')?.addEventListener('click', async () => {
        showDetails('', []);
        try {
            const nzTab = await findTabByHost('nz.ua');
            if (!nzTab) {
                showStatus('Відкрийте журнал nz.ua!', 'error');
                return;
            }
            const res = await sendMessageWithFallback(nzTab.id, 'nz.js', { action: 'exportCsv' });
            if (res?.success) {
                showStatus('Журнал скачано в Excel!', 'success');
            } else {
                showStatus(res?.message || 'Помилка експорту.', 'error');
            }
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    document.getElementById('exportMeetCsvBtn')?.addEventListener('click', () => {
        const session = state.meetSession;
        const entries = session?.participants
            ? Object.values(session.participants).filter(p => !p.isSelf)
            : [];

        if (entries.length === 0) {
            showStatus('Немає даних із Meet.', 'error');
            return;
        }

        const esc = window.EduHubShared.escapeCsvField;
        const header = ['Учень', 'Вхід', 'Хвилин', 'Статус'];
        let csv = '\uFEFF' + header.map(esc).join(';') + '\n';

        entries
            .sort((a, b) => a.name.localeCompare(b.name, 'uk'))
            .forEach(p => {
                const firstTime = p.firstSeen ? new Date(p.firstSeen).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' }) : '';
                const mins = Math.max(1, Math.round((Number(p.totalSeconds) || 0) / 60));
                const status = isParticipantChecked(p, session) ? 'Присутній' : 'Відсутній (<10%)';
                csv += [p.name, firstTime, mins, status].map(esc).join(';') + '\n';
            });

        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const date = new Date().toLocaleDateString('uk-UA').replace(/\./g, '-');
        a.href = url;
        a.download = `Присутність_Meet_${date}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        showStatus('Присутність скачано!', 'success');
    });

    document.getElementById('importCsvBtn')?.addEventListener('click', () => {
        document.getElementById('csvFileInput')?.click();
    });

    document.getElementById('bindDocumentsLogBtn')?.addEventListener('click', async () => {
        try {
            const existing = await getDocsLogHandle();
            if (existing) {
                const perm = await existing.queryPermission({ mode: 'readwrite' });
                if (perm !== 'granted') {
                    await syncDocsLogFile(true);
                    return;
                }
            }

            if (!window.showSaveFilePicker) {
                showStatus('Ваш браузер не підтримує вибір файлу в Документах.', 'error');
                return;
            }

            const handle = await window.showSaveFilePicker({
                suggestedName: 'Autoclass_Log_Meet.csv',
                startIn: 'documents',
                types: [{
                    description: 'CSV файл (Excel)',
                    accept: { 'text/csv': ['.csv'] }
                }]
            });

            await saveDocsLogHandle(handle);
            await syncDocsLogFile(true);
        } catch (err) {
            if (err?.name !== 'AbortError') {
                showStatus(`Помилка файлу: ${err.message}`, 'error');
            }
        }
    });

    document.getElementById('csvFileInput')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;

        showDetails('', []);
        try {
            const rawText = await readCsvFileText(file);
            const text = String(rawText || '').replace(/^\uFEFF/, '');
            const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);

            if (lines.length === 0) {
                showStatus('Файл порожній!', 'error');
                return;
            }

            const firstLine = lines[0];
            const separator = firstLine.includes(';') ? ';' : (firstLine.includes('\t') ? '\t' : ',');
            const firstParts = parseCsvLine(firstLine, separator);
            const lowerHeaders = firstParts.map(h => h.toLowerCase());

            let nameColIdx = 0;
            let scoreColIndices = null;

            const foundNameIdx = lowerHeaders.findIndex(h =>
                h.includes('піб') || h.includes('прізвище') || h.includes('учня') || h.includes('учень') || h.includes('ім\'я') || h.includes('імя') || h.includes('student') || h.includes('name')
            );
            const foundScoreIdx = lowerHeaders.findIndex(h =>
                h.includes('бал') || h.includes('оцінка') || h.includes('результат') || h.includes('score') || h.includes('total points')
            );

            const isHeader = foundNameIdx !== -1 || foundScoreIdx !== -1 || lowerHeaders[0].includes('timestamp') || lowerHeaders[0].includes('позначка часу');
            if (foundNameIdx !== -1) nameColIdx = foundNameIdx;
            if (foundScoreIdx !== -1 && foundNameIdx !== -1 && firstParts.length <= 8) {
                scoreColIndices = [foundScoreIdx];
            }

            const grades = {};
            const rawScores = {};
            let detectedCsvMax = null;
            const startIndex = isHeader ? 1 : 0;

            for (let i = startIndex; i < lines.length; i++) {
                const parts = parseCsvLine(lines[i].trim(), separator);
                if (parts.length < 2) continue;

                const name = (parts[nameColIdx] || '').replace(/\s+/g, ' ').trim();
                if (!name) continue;

                const colsToRead = scoreColIndices || parts.map((_, idx) => idx).filter(idx => idx !== nameColIdx);
                const studentGrades = [];

                for (const cIdx of colsToRead) {
                    const rawCell = (parts[cIdx] || '').trim();
                    if (rawCell === '') {
                        studentGrades.push('');
                        continue;
                    }

                    const slashParts = rawCell.split('/');
                    const numPart = Number(slashParts[0].trim().replace(',', '.'));
                    const cellMax = slashParts[1] ? Number(slashParts[1].trim().replace(',', '.')) : null;

                    if (!Number.isNaN(numPart)) {
                        studentGrades.push(Math.round(numPart));
                        if (colsToRead.length === 1) {
                            rawScores[name] = { raw: numPart, max: cellMax };
                            if (cellMax) detectedCsvMax = cellMax;
                        }
                    } else {
                        studentGrades.push(rawCell);
                    }
                }

                if (studentGrades.length === 1 && studentGrades[0] !== '') {
                    grades[name] = studentGrades[0];
                } else if (studentGrades.some(g => g !== '')) {
                    grades[name] = studentGrades;
                }
            }

            const count = Object.keys(grades).length;
            if (count === 0) {
                showStatus('Не знайдено оцінок у файлі!', 'error');
                return;
            }

            if (detectedCsvMax && !state.scaleSettings.sourceMax) {
                state.detectedClassroomMax = detectedCsvMax;
                syncScaleUI();
            }

            await chrome.storage.local.set({
                savedGrades: grades,
                savedRawScores: rawScores,
                savedPreviewDetails: {},
                savedAt: Date.now(),
                savedSource: 'Excel'
            });

            switchTab('grades');
            await refreshBufferUI(true);
            showStatus(`Завантажено ${count} учн.! За потреби натисніть «Перевести», а потім «Виставити».`, 'success');
        } catch (err) {
            showStatus(err.message, 'error');
        }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.meetSession && state.selectedHistoryId === 'current') {
            state.meetSession = sanitizeMeetSession(changes.meetSession.newValue || null);
            renderMeetUI();
        }
    });

    if (isSidePanel) {
        chrome.tabs.onActivated.addListener(() => {
            inspectCurrentBrowserContext().catch(() => {});
        });
        chrome.tabs.onUpdated.addListener((_, changeInfo) => {
            if (changeInfo.status === 'complete') {
                inspectCurrentBrowserContext().catch(() => {});
            }
        });
    }
}

// ---------------- Лог-файл у папці Документи (File System Access API) ----------------

function openHandlesDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open('EduHubHandlesDB', 1);
        req.onupgradeneeded = () => {
            req.result.createObjectStore('handles');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function saveDocsLogHandle(handle) {
    const db = await openHandlesDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').put(handle, 'meetDocsLog');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

async function getDocsLogHandle() {
    try {
        const db = await openHandlesDb();
        return await new Promise((resolve) => {
            const tx = db.transaction('handles', 'readonly');
            const req = tx.objectStore('handles').get('meetDocsLog');
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch {
        return null;
    }
}

async function removeDocsLogHandle() {
    try {
        const db = await openHandlesDb();
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').delete('meetDocsLog');
    } catch { /* ignore */ }
}

function buildMeetHistoryCsv(history) {
    const esc = window.EduHubShared.escapeCsvField;
    let csv = '\uFEFF' + ['Дата', 'Час початку', 'Код уроку', 'Тривалість уроку (хв)', 'Учень', 'Хвилин на уроці', 'Статус'].map(esc).join(';') + '\n';

    for (const lesson of (history || [])) {
        const d = new Date(lesson.startedAt || Date.now());
        const dateStr = d.toLocaleDateString('uk-UA');
        const timeStr = d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
        const lessonSec = Math.max(60, Math.round(((lesson.updatedAt || lesson.startedAt) - lesson.startedAt) / 1000));
        const lessonMins = Math.max(1, Math.round(lessonSec / 60));
        const thresholdSec = lessonSec * 0.10;

        for (const [name, sec] of (lesson.participants || [])) {
            const mins = Math.max(1, Math.round((Number(sec) || 0) / 60));
            const status = (Number(sec) || 0) >= thresholdSec ? 'Присутній' : 'Відсутній (<10%)';
            csv += [dateStr, timeStr, lesson.code || '', lessonMins, name, mins, status].map(esc).join(';') + '\n';
        }
    }
    return csv;
}

function setDocsLogButtonLabel(mainText, subText = '') {
    const titleEl = document.getElementById('docsLogBtnTitle');
    const btnEl = document.getElementById('bindDocumentsLogBtn');
    if (btnEl) {
        btnEl.title = subText
            ? `${mainText} — ${subText}`
            : 'Для просунутих: обрати файл у папці Документи для автоматичного запису всіх уроків';
    }
    if (!titleEl) return;
    titleEl.textContent = '';

    const mainSpan = document.createElement('span');
    mainSpan.className = 'diagram-main-line';
    mainSpan.textContent = mainText;
    titleEl.appendChild(mainSpan);

    if (subText) {
        const subSpan = document.createElement('span');
        subSpan.className = 'diagram-subtitle';
        subSpan.textContent = subText;
        titleEl.appendChild(subSpan);
    }
}

async function syncDocsLogFile(requestPerm = false) {
    const handle = await getDocsLogHandle();
    if (!handle) {
        setDocsLogButtonLabel('Лог-файл у Документах');
        return;
    }

    try {
        let perm = await handle.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted' && requestPerm) {
            perm = await handle.requestPermission({ mode: 'readwrite' });
        }
        if (perm !== 'granted') {
            setDocsLogButtonLabel('Підтвердити лог Meet', handle.name);
            return;
        }

        // Читаємо існуючий файл, щоб зберегти старі записи, і дописуємо всі нові/хмарні уроки
        const existingFile = await handle.getFile();
        const existingText = (await existingFile.text()).replace(/^\uFEFF/, '');
        const existingLines = existingText.split(/\r?\n/).filter(l => l.trim().length > 0);
        const headerLine = existingLines.length > 0 && existingLines[0].startsWith('Дата;')
            ? existingLines[0]
            : ['Дата', 'Час початку', 'Код уроку', 'Тривалість уроку (хв)', 'Учень', 'Хвилин на уроці', 'Статус'].join(';');

        const existingDataRows = new Set(
            existingLines.slice(existingLines[0]?.startsWith('Дата;') ? 1 : 0)
        );

        const freshCsv = buildMeetHistoryCsv(state.meetHistory).replace(/^\uFEFF/, '');
        const freshLines = freshCsv.split(/\r?\n/).filter(l => l.trim().length > 0).slice(1);

        freshLines.forEach(line => existingDataRows.add(line));

        const mergedCsv = '\uFEFF' + headerLine + '\n' + Array.from(existingDataRows).join('\n') + '\n';
        const writable = await handle.createWritable();
        await writable.write(mergedCsv);
        await writable.close();

        setDocsLogButtonLabel('Лог Meet підключено', handle.name);
    } catch (err) {
        const lockErrors = new Set([
            'NoModificationAllowedError',
            'InvalidStateError',
            'NotReadableError'
        ]);
        if (err && lockErrors.has(err.name)) {
            setDocsLogButtonLabel('Файл відкритий в Excel', handle.name);
            if (requestPerm) {
                showStatus('Файл відкритий в Excel — закрийте його для оновлення логу.', 'warning');
            }
            return;
        }
        if (err?.name === 'NotFoundError') {
            await removeDocsLogHandle();
            setDocsLogButtonLabel('Лог-файл у Документах');
            return;
        }
        setDocsLogButtonLabel('Помилка доступу до логу', handle.name);
    }
}

// ---------------- Старт ----------------

document.addEventListener('DOMContentLoaded', async () => {
    const [stored, syncStored] = await Promise.all([
        chrome.storage.local.get(['scaleSettings', 'meetSession', 'meetHistory', 'nameAliases', 'meetListCollapsed']),
        chrome.storage.sync.get(['cloudMeetHistory']).catch(() => ({}))
    ]);

    if (stored.scaleSettings) {
        state.scaleSettings = {
            ...window.EduHubShared.DEFAULT_SCALE_SETTINGS,
            ...stored.scaleSettings
        };
    }

    const mergedMap = new Map();
    [...(stored.meetHistory || []), ...(syncStored?.cloudMeetHistory || [])].forEach(item => {
        if (item && item.id && !mergedMap.has(item.id)) {
            mergedMap.set(item.id, item);
        }
    });
    state.meetHistory = sanitizeMeetHistory(
        Array.from(mergedMap.values()).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    );
    state.meetSession = sanitizeMeetSession(stored.meetSession || null);
    state.meetListCollapsed = Boolean(stored.meetListCollapsed);
    state.nameAliases = stored.nameAliases || {};

    bindEvents();
    syncScaleUI();
    populateNzColumnSelects();
    populateMeetHistorySelect();
    renderMeetUI();
    syncDocsLogFile(false).catch(() => {});
    await refreshBufferUI(false);
    await inspectCurrentBrowserContext();

    const urlTab = new URLSearchParams(window.location.search).get('tab');
    const activeTab = await getActiveTab();
    if (urlTab === 'meet' || (activeTab?.url?.includes('meet.google.com') && !isSidePanel)) {
        switchTab('meet');
    }
});
