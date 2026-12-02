// Content script для Google Classroom:
// 1. Зчитування сирих балів і максимального балу тесту (напр. /17, /20, /34, /50) для попереднього перегляду та перерахунку
// 2. Збір виставлених оцінок у пам'ять
// 3. Автоматичне виставлення підготовлених оцінок у клітинки Google Classroom за прізвищем та ім'ям учня

if (!window.__classroomSyncLoaded) {
    window.__classroomSyncLoaded = true;

    function sleep(ms) {
        return new Promise(r => setTimeout(r, ms));
    }

    function isElementVisible(el) {
        if (!el || !el.getBoundingClientRect) return false;
        if (el.offsetParent === null) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function findGradeInputInRow(container) {
        if (!container || !container.querySelector) return null;
        return container.querySelector(
            'input.mark-cell, input[aria-label*="Оцінка"], input[aria-label*="Grade"], input[aria-label*="бал"], input[type="text"], input:not([type="checkbox"]):not([type="hidden"]):not([type="radio"])'
        );
    }

    function hasGradeCue(el) {
        if (!el) return false;
        if (el.querySelector?.('.csHi5d')) return true;
        if (findGradeInputInRow(el)) return true;
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ');
        return /(?:_{2,}\s*\/\s*\d+|\/\s*\d+(?:[.,]\d+)?|чернетка|draft)/i.test(txt);
    }

    function countDistinctStudentsInNode(el) {
        if (!el || !el.querySelectorAll) return 0;
        const subIds = new Set();
        el.querySelectorAll('[data-submission-id]').forEach(n => {
            const v = n.getAttribute('data-submission-id');
            if (v) subIds.add(v);
        });
        if (subIds.size > 1) return subIds.size;

        const studentLinks = new Set();
        el.querySelectorAll('a[href*="/student/"]').forEach(a => {
            const k = a.getAttribute('data-focus-id') || a.getAttribute('href') || a;
            studentLinks.add(k);
        });
        if (studentLinks.size > 1) return studentLinks.size;

        const studentIds = new Set();
        el.querySelectorAll('[data-student-id]').forEach(n => {
            const v = n.getAttribute('data-student-id');
            if (v) studentIds.add(v);
        });
        return Math.max(subIds.size, studentLinks.size, studentIds.size);
    }

    function findCommonRowContainer(anchorEl) {
        if (!anchorEl) return null;
        const semanticRow = anchorEl.closest?.('tr, [role="row"], [role="listitem"]');

        let cur = anchorEl;
        let bestWithName = semanticRow && countDistinctStudentsInNode(semanticRow) <= 1 ? semanticRow : anchorEl;

        for (let depth = 0; depth < 6 && cur && cur !== document.body; depth++) {
            if (countDistinctStudentsInNode(cur) > 1) {
                break;
            }
            const hasName = Boolean(cur.querySelector?.('.YVvGBb') || cur.matches?.('.YVvGBb'));
            if (hasName) {
                bestWithName = cur;
                if (hasGradeCue(cur)) {
                    return cur;
                }
            }
            cur = cur.parentElement;
        }

        return bestWithName || semanticRow || anchorEl;
    }

    function findGradeElementInContainer(container) {
        if (!container || !container.querySelector) return null;
        const direct = container.querySelector('.csHi5d') || findGradeInputInRow(container);
        if (direct) return direct;

        const candidates = Array.from(container.querySelectorAll('td, [role="gridcell"], div, span, button'));
        let best = null;
        for (const el of candidates) {
            if (el.classList?.contains('eduhub-cr-badge')) continue;
            if (el.querySelector?.('.YVvGBb')) continue;
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt || txt.length > 40) continue;
            if (/(?:_{2,}\s*\/\s*\d+|\d+(?:[.,]\d+)?\s*\/\s*\d+(?:[.,]\d+)?|\/\s*\d+(?:[.,]\d+)?|чернетка|draft)/i.test(txt)) {
                best = el;
                if (el.children.length === 0) return el;
            }
        }
        return best;
    }

    function getNeighborContainers(row) {
        if (!row) return [];
        const neighbors = [];
        const addIfSingleStudent = (el) => {
            if (el && el !== row && el !== document.body && countDistinctStudentsInNode(el) <= 1) {
                neighbors.push(el);
            }
        };
        addIfSingleStudent(row.nextElementSibling);
        addIfSingleStudent(row.previousElementSibling);
        addIfSingleStudent(row.parentElement);
        return neighbors;
    }

    function findStudentRowNodes() {
        const direct = Array.from(document.querySelectorAll('tr[data-student-id]')).filter(isElementVisible);
        if (direct.length > 0) return direct;

        const byAttr = [];
        const seenAttr = new Set();
        document.querySelectorAll('[data-student-id]').forEach(el => {
            if (!isElementVisible(el)) return;
            const row = el.closest('tr, [role="row"]') || el;
            if (row && isElementVisible(row) && !seenAttr.has(row)) {
                seenAttr.add(row);
                byAttr.push(row);
            }
        });
        if (byAttr.length > 0) return byAttr;

        // Нова розмітка Google Classroom: [data-submission-id] та a[href*="/student/"][data-focus-id]
        const modernAnchors = Array.from(
            document.querySelectorAll('[data-submission-id], a[href*="/student/"][data-focus-id]')
        ).filter(isElementVisible);

        if (modernAnchors.length > 0) {
            const rows = [];
            const seenNodes = new Set();
            const seenSubIds = new Set();
            const seenFocusIds = new Set();
            const seenNames = new Set();

            for (const anchor of modernAnchors) {
                const row = findCommonRowContainer(anchor);
                if (!row || !isElementVisible(row) || seenNodes.has(row)) continue;

                const subId = row.getAttribute('data-submission-id') ||
                    anchor.getAttribute('data-submission-id') ||
                    row.querySelector('[data-submission-id]')?.getAttribute('data-submission-id') ||
                    null;
                const focusId = row.getAttribute('data-focus-id') ||
                    anchor.getAttribute('data-focus-id') ||
                    row.querySelector('[data-focus-id]')?.getAttribute('data-focus-id') ||
                    null;

                const nameEl = row.querySelector('.YVvGBb') || anchor.querySelector('.YVvGBb');
                const rawName = nameEl ? (nameEl.innerText || nameEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
                const normName = rawName
                    ? (window.EduHubShared ? window.EduHubShared.normalize(rawName) : rawName.toLowerCase())
                    : '';

                if (subId && seenSubIds.has(subId)) continue;
                if (focusId && seenFocusIds.has(focusId)) continue;
                if (normName && seenNames.has(normName)) continue;

                seenNodes.add(row);
                if (subId) seenSubIds.add(subId);
                if (focusId) seenFocusIds.add(focusId);
                if (normName) seenNames.add(normName);
                rows.push(row);
            }

            if (rows.length > 0) return rows;
        }

        return Array.from(document.querySelectorAll('tbody tr, [role="row"]')).filter(row => {
            if (!isElementVisible(row)) return false;
            const hasName = Boolean(row.querySelector('.YVvGBb, a[href*="/u/"], a[href*="/student/"], td:first-child span'));
            const hasGradeArea = Boolean(
                row.querySelector('.csHi5d, input[type="text"], input[aria-label*="Оцінка"], input[aria-label*="Grade"], input[aria-label*="бал"]')
            );
            return hasName && hasGradeArea;
        });
    }

    function relocateRowInDom(r) {
        if (!r) return null;
        let foundEl = null;
        if (r.studentId) {
            foundEl = document.querySelector(`[data-student-id="${CSS.escape(r.studentId)}"]`);
        }
        if (!foundEl && r.submissionId) {
            foundEl = document.querySelector(`[data-submission-id="${CSS.escape(r.submissionId)}"]`);
        }
        if (!foundEl && r.focusId) {
            foundEl = document.querySelector(`[data-focus-id="${CSS.escape(r.focusId)}"]`);
        }
        if (!foundEl) return null;
        return r.studentId
            ? (foundEl.closest('tr, [role="row"]') || foundEl)
            : findCommonRowContainer(foundEl);
    }

    async function clickAndWaitForInput(clickTarget, searchRoots) {
        if (!clickTarget) return null;
        clickTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        clickTarget.click();
        for (let attempt = 0; attempt < 8; attempt++) {
            await sleep(50);
            for (const root of searchRoots) {
                const appeared = findGradeInputInRow(root);
                if (appeared && document.body.contains(appeared)) {
                    return appeared;
                }
            }
        }
        return null;
    }

    async function ensureGradeInputInRow(r) {
        if (!r.row || !document.body.contains(r.row)) {
            const newRow = relocateRowInDom(r);
            if (newRow && document.body.contains(newRow)) {
                r.row = newRow;
                r.gradeInput = findGradeInputInRow(newRow);
                r.gradeContainer = findGradeElementInContainer(newRow) ||
                    (r.gradeInput ? r.gradeInput.closest('td, [role="gridcell"]') : newRow.children?.[1] || null);
            }
        }

        if (!r.row || !document.body.contains(r.row)) {
            return null;
        }

        if (r.gradeInput && document.body.contains(r.gradeInput)) {
            return r.gradeInput;
        }

        const existingInRow = findGradeInputInRow(r.row);
        if (existingInRow) {
            r.gradeInput = existingInRow;
            return existingInRow;
        }

        if (r.row.scrollIntoView) {
            r.row.scrollIntoView({ block: 'center', behavior: 'instant' });
        }

        const neighbors = getNeighborContainers(r.row);
        const searchRoots = [r.row, ...neighbors];

        // 1. Пробуємо відкрити поле кліком у межах r.row
        const primaryTarget = r.gradeContainer ||
            findGradeElementInContainer(r.row) ||
            r.row.querySelector('.csHi5d, td:nth-child(2), [jsslot]');

        if (primaryTarget) {
            const appeared = await clickAndWaitForInput(primaryTarget, searchRoots);
            if (appeared) {
                r.gradeInput = appeared;
                return appeared;
            }
        }

        // 2. Якщо у межах r.row не відкрилось — шукаємо область оцінки (___/30, input.mark-cell, input) у сусідніх вузлах
        for (const neighbor of neighbors) {
            const existingInNeighbor = findGradeInputInRow(neighbor);
            if (existingInNeighbor) {
                r.gradeInput = existingInNeighbor;
                return existingInNeighbor;
            }
            const neighborGradeEl = findGradeElementInContainer(neighbor);
            if (neighborGradeEl && neighborGradeEl !== primaryTarget) {
                const appeared = await clickAndWaitForInput(neighborGradeEl, [neighbor, r.row]);
                if (appeared) {
                    r.gradeInput = appeared;
                    return appeared;
                }
            }
        }

        return null;
    }

    function parseRowScoreAndMax(row) {
        const nameEl = row.querySelector('.YVvGBb') ||
            row.querySelector('a[href*="/student/"] span, td:first-child a, td:first-child span, [role="gridcell"]:first-child span');
        if (!nameEl) return null;

        const rawName = (nameEl.innerText || nameEl.textContent || '').replace(/\s+/g, ' ').trim();
        if (!rawName) return null;

        const neighbors = getNeighborContainers(row);
        let gradeInput = findGradeInputInRow(row);
        if (!gradeInput) {
            for (const n of neighbors) {
                const found = findGradeInputInRow(n);
                if (found) {
                    gradeInput = found;
                    break;
                }
            }
        }

        let gradeContainer = row.querySelector('.csHi5d') ||
            (gradeInput ? gradeInput.closest('td, [role="gridcell"]') : null) ||
            findGradeElementInContainer(row) ||
            row.children?.[1] ||
            null;

        if (!gradeContainer) {
            for (const n of neighbors) {
                const found = findGradeElementInContainer(n);
                if (found) {
                    gradeContainer = found;
                    break;
                }
            }
        }

        let rawScoreText = '';
        if (gradeInput && gradeInput.value.trim() !== '') {
            rawScoreText = gradeInput.value.trim();
        } else if (gradeContainer) {
            const clone = gradeContainer.cloneNode(true);
            clone.querySelectorAll('.eduhub-cr-badge').forEach(b => b.remove());
            rawScoreText = (clone.innerText || clone.textContent || '').trim();
        }

        let rowMax = null;
        const maxSources = [gradeContainer, row, ...neighbors].filter(Boolean);
        for (const srcEl of maxSources) {
            const containerClone = srcEl.cloneNode(true);
            containerClone.querySelectorAll('.eduhub-cr-badge').forEach(b => b.remove());
            const containerText = (containerClone.innerText || containerClone.textContent || '').replace(/\s+/g, ' ');
            const slashMatch = containerText.match(/\/\s*(\d+(?:[.,]\d+)?)/);
            if (slashMatch) {
                const parsedMax = Number(slashMatch[1].replace(',', '.'));
                if (!Number.isNaN(parsedMax) && parsedMax > 0) {
                    rowMax = parsedMax;
                    break;
                }
            }
        }

        if (!rowMax && gradeInput) {
            const aria = gradeInput.getAttribute('aria-label') || '';
            const ariaMaxMatch = aria.match(/(?:з|из|out of|\/)\s*(\d+(?:[.,]\d+)?)/i);
            if (ariaMaxMatch) {
                const parsedMax = Number(ariaMaxMatch[1].replace(',', '.'));
                if (!Number.isNaN(parsedMax) && parsedMax > 0) {
                    rowMax = parsedMax;
                }
            }
        }

        let rawScore = null;
        if (rawScoreText) {
            const beforeSlash = rawScoreText.split('/')[0];
            // Якщо перед "/" стоять підкреслення (___/30) без цифр — оцінка ще не виставлена (rawScore = null)
            const scoreMatch = beforeSlash.match(/(\d+(?:[.,]\d+)?)/);
            if (scoreMatch) {
                const num = Number(scoreMatch[1].replace(',', '.'));
                if (!Number.isNaN(num)) {
                    rawScore = num;
                }
            }
        }

        const studentId = row.getAttribute('data-student-id') ||
            row.querySelector('[data-student-id]')?.getAttribute('data-student-id') ||
            null;
        const submissionId = row.getAttribute('data-submission-id') ||
            row.querySelector('[data-submission-id]')?.getAttribute('data-submission-id') ||
            null;
        const focusId = row.getAttribute('data-focus-id') ||
            row.querySelector('[data-focus-id]')?.getAttribute('data-focus-id') ||
            null;

        return {
            row,
            studentId,
            submissionId,
            focusId,
            name: rawName,
            gradeInput,
            gradeContainer,
            rawScore,
            rowMax
        };
    }

    function detectPageMaxPoints(parsedRows) {
        const freq = new Map();
        for (const r of parsedRows) {
            if (r.rowMax && r.rowMax > 0) {
                freq.set(r.rowMax, (freq.get(r.rowMax) || 0) + 1);
            }
        }

        if (freq.size > 0) {
            let bestMax = null;
            let bestCount = -1;
            for (const [val, cnt] of freq.entries()) {
                if (cnt > bestCount) {
                    bestMax = val;
                    bestCount = cnt;
                }
            }
            if (bestMax) return bestMax;
        }

        const headerInputs = document.querySelectorAll('input[aria-label*="бал"], input[aria-label*="point"], input[aria-label*="Макс"]');
        for (const inp of headerInputs) {
            const val = Number(String(inp.value || '').replace(',', '.').trim());
            if (!Number.isNaN(val) && val > 0) {
                return val;
            }
        }

        return null;
    }

    function inspectClassroomRows() {
        const rowNodes = findStudentRowNodes();
        const parsedRows = rowNodes.map(parseRowScoreAndMax).filter(Boolean);
        const detectedMax = detectPageMaxPoints(parsedRows);
        const editableCount = parsedRows.filter(r => Boolean(r.gradeInput)).length;
        const gradedRows = parsedRows.filter(r => r.rawScore !== null);

        return {
            parsedRows,
            detectedMax,
            totalStudents: parsedRows.length,
            gradedCount: gradedRows.length,
            editableCount
        };
    }

    async function writeValueToClassroomInput(input, newValue, badgeText = '', isRetry = false) {
        if (!input || !document.body.contains(input)) return false;
        const strVal = String(newValue).trim();

        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            'value'
        )?.set;

        // Активуємо поле як користувач і даємо Google Classroom час увімкнути контролер редагування
        input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        input.focus();
        input.click();
        await sleep(45);

        if (typeof input.select === 'function') {
            try { input.select(); } catch (_) { /* ignore */ }
        }

        if (nativeInputValueSetter) {
            nativeInputValueSetter.call(input, strVal);
        } else {
            input.value = strVal;
        }

        input.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            data: strVal,
            inputType: 'insertReplacementText'
        }));
        input.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            data: strVal,
            inputType: 'insertText'
        }));
        input.dispatchEvent(new Event('change', { bubbles: true }));

        await sleep(35);

        input.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true
        }));
        input.dispatchEvent(new KeyboardEvent('keyup', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true
        }));
        input.blur();
        input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));

        await sleep(120);

        const currentVal = String(input.value ?? '').trim();
        if (currentVal !== strVal) {
            if (!isRetry) {
                return writeValueToClassroomInput(input, newValue, badgeText, true);
            }
            return false;
        }

        input.style.backgroundColor = '#e6f4ea';
        input.style.borderRadius = '4px';
        input.style.transition = 'background-color 0.25s ease';

        if (badgeText) {
            const host = input.closest('td, [role="gridcell"]') || input.parentElement;
            if (host) {
                let badge = host.querySelector('.eduhub-cr-badge');
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'eduhub-cr-badge';
                    Object.assign(badge.style, {
                        display: 'inline-block',
                        marginLeft: '6px',
                        padding: '1px 5px',
                        borderRadius: '4px',
                        fontSize: '10px',
                        fontWeight: '600',
                        backgroundColor: '#eef4ff',
                        color: '#1e3a5f',
                        border: '1px solid #cbd5e1',
                        verticalAlign: 'middle',
                        whiteSpace: 'nowrap'
                    });
                    host.appendChild(badge);
                }
                badge.textContent = badgeText;
            }
        }

        return true;
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request?.action === 'inspectClassroom') {
            try {
                const info = inspectClassroomRows();
                sendResponse({
                    success: true,
                    totalStudents: info.totalStudents,
                    gradedCount: info.gradedCount,
                    editableCount: info.editableCount,
                    detectedMax: info.detectedMax,
                    studentNames: info.parsedRows.map(r => r.name)
                });
            } catch (err) {
                sendResponse({ success: false, message: err.message });
            }
            return true;
        }

        // Збір оцінок як є (або сирих даних з максимумом для подальшого попереднього перерахунку)
        if (request?.action === 'extractGrades') {
            (async () => {
                try {
                    const { parsedRows, detectedMax } = inspectClassroomRows();
                    if (parsedRows.length === 0) {
                        sendResponse({
                            success: false,
                            message: 'Відкрийте вкладку «Роботи учнів» у завданні Classroom.'
                        });
                        return;
                    }

                    const grades = {};
                    const rawScores = {};

                    for (const r of parsedRows) {
                        if (r.rawScore === null || r.rawScore === undefined) continue;
                        const cleanStudentName = String(r.name || '').trim();
                        if (!cleanStudentName) continue;
                        const effMax = r.rowMax || detectedMax || null;
                        grades[cleanStudentName] = Math.round(r.rawScore);
                        rawScores[cleanStudentName] = {
                            raw: r.rawScore,
                            max: effMax
                        };
                    }

                    const count = Object.keys(grades).length;
                    if (count === 0) {
                        sendResponse({
                            success: false,
                            message: 'На сторінці немає виставлених балів.'
                        });
                        return;
                    }

                    await chrome.storage.local.set({
                        savedGrades: grades,
                        savedRawScores: rawScores,
                        savedPreviewDetails: {},
                        savedAt: Date.now(),
                        savedSource: detectedMax ? `Classroom (/${detectedMax})` : 'Classroom',
                        savedClassroomUrl: window.location.href
                    });

                    sendResponse({
                        success: true,
                        grades,
                        rawScores,
                        count,
                        detectedMax
                    });
                } catch (error) {
                    sendResponse({
                        success: false,
                        message: `Помилка збору: ${error.message}`
                    });
                }
            })();
            return true;
        }

        // Лише зчитування сирих балів зі сторінки Classroom для НЕДЕСТРУКТИВНОГО попереднього перегляду (без вписування в поля!)
        if (request?.action === 'readRawClassroomScores') {
            try {
                const { parsedRows, detectedMax } = inspectClassroomRows();
                if (parsedRows.length === 0) {
                    sendResponse({
                        success: false,
                        message: 'Відкрийте вкладку «Роботи учнів» у Classroom.'
                    });
                    return true;
                }

                const rawScores = {};
                for (const r of parsedRows) {
                    if (r.rawScore === null) continue;
                    rawScores[r.name] = {
                        raw: r.rawScore,
                        max: r.rowMax || detectedMax || null
                    };
                }

                sendResponse({
                    success: true,
                    rawScores,
                    detectedMax,
                    count: Object.keys(rawScores).length
                });
            } catch (err) {
                sendResponse({ success: false, message: err.message });
            }
            return true;
        }

        // Фактичне виставлення підготовлених оцінок у клітинки Google Classroom (автоматичний пошук збігів за ПІБ)
        if (request?.action === 'writeSavedGradesToClassroom') {
            (async () => {
                try {
                    const { parsedRows } = inspectClassroomRows();
                    if (parsedRows.length === 0) {
                        sendResponse({
                            success: false,
                            message: 'Відкрийте вкладку «Роботи учнів» у Google Classroom.'
                        });
                        return;
                    }

                    const storageData = await chrome.storage.local.get([
                        'savedGrades',
                        'savedPreviewDetails',
                        'nameAliases'
                    ]);
                    const savedGrades = storageData.savedGrades || {};
                    const previewDetails = storageData.savedPreviewDetails || {};
                    const aliases = storageData.nameAliases || {};

                    if (Object.keys(savedGrades).length === 0) {
                        sendResponse({
                            success: false,
                            message: 'Спочатку візьміть, вставте або переведіть оцінки!'
                        });
                        return;
                    }

                    const flatSourceMap = {};
                    for (const [studentName, val] of Object.entries(savedGrades)) {
                        if (Array.isArray(val)) {
                            const firstNonEmpty = val.find(v => String(v ?? '').trim() !== '');
                            if (firstNonEmpty !== undefined) flatSourceMap[studentName] = firstNonEmpty;
                        } else if (String(val ?? '').trim() !== '') {
                            flatSourceMap[studentName] = val;
                        }
                    }

                    const targetItems = parsedRows.map((r, idx) => ({
                        id: idx,
                        name: r.name,
                        ref: r
                    }));

                    const { matched, unmatchedSources } = window.EduHubShared.matchRecordsToRows(
                        targetItems,
                        flatSourceMap,
                        aliases
                    );

                    let writtenCount = 0;
                    const writtenEntries = [];
                    const failedRows = [];
                    for (const [rowObj, matchInfo] of matched.entries()) {
                        const inputEl = await ensureGradeInputInRow(rowObj);
                        if (!inputEl) {
                            failedRows.push(`${rowObj.name} (поле не відкрилось)`);
                            continue;
                        }

                        const finalVal = matchInfo.value;
                        const fromText = previewDetails[matchInfo.sourceName] || '';
                        const badge = fromText ? `${fromText} → ${finalVal}` : '';

                        const ok = await writeValueToClassroomInput(inputEl, finalVal, badge);
                        if (!ok) {
                            failedRows.push(`${rowObj.name} (поле не відкрилось)`);
                            continue;
                        }
                        writtenEntries.push({ rowObj, finalVal, badge });
                        writtenCount++;
                    }

                    // Фінальна звірка: якщо Classroom відкотив значення у першому чи будь-якому іншому рядку
                    // після асинхронного перерендеру, автоматично повторюємо запис саме для таких рядків
                    if (writtenEntries.length > 0) {
                        await sleep(220);
                        for (const entry of writtenEntries) {
                            const { rowObj, finalVal, badge } = entry;
                            const expectedNum = Number(String(finalVal).replace(',', '.'));
                            const freshRow = (!rowObj.row || !document.body.contains(rowObj.row))
                                ? (relocateRowInDom(rowObj) || rowObj.row)
                                : rowObj.row;
                            if (freshRow) rowObj.row = freshRow;

                            const parsedNow = rowObj.row ? parseRowScoreAndMax(rowObj.row) : null;
                            const actualScore = parsedNow?.rawScore;
                            const needsRetry = parsedNow && (
                                (!Number.isNaN(expectedNum) && actualScore !== expectedNum) ||
                                (Number.isNaN(expectedNum) && String(parsedNow.gradeInput?.value ?? '').trim() !== String(finalVal).trim())
                            );

                            if (needsRetry) {
                                rowObj.gradeInput = parsedNow.gradeInput;
                                rowObj.gradeContainer = parsedNow.gradeContainer;
                                const retryInput = await ensureGradeInputInRow(rowObj);
                                const retryOk = retryInput
                                    ? await writeValueToClassroomInput(retryInput, finalVal, badge, false)
                                    : false;
                                if (!retryOk) {
                                    writtenCount = Math.max(0, writtenCount - 1);
                                    failedRows.push(`${rowObj.name} (значення не збереглося)`);
                                }
                            }
                        }
                    }

                    sendResponse({
                        success: true,
                        count: writtenCount,
                        unmatched: [...unmatchedSources, ...failedRows]
                    });
                } catch (err) {
                    sendResponse({
                        success: false,
                        message: `Помилка запису в Classroom: ${err.message}`
                    });
                }
            })();
            return true;
        }

        return false;
    });
}
