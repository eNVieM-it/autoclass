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

    function findStudentRowNodes() {
        const direct = Array.from(document.querySelectorAll('tr[data-student-id]')).filter(isElementVisible);
        if (direct.length > 0) return direct;

        const byAttr = [];
        const seen = new Set();
        document.querySelectorAll('[data-student-id]').forEach(el => {
            if (!isElementVisible(el)) return;
            const row = el.closest('tr, [role="row"]') || el;
            if (row && isElementVisible(row) && !seen.has(row)) {
                seen.add(row);
                byAttr.push(row);
            }
        });
        if (byAttr.length > 0) return byAttr;

        return Array.from(document.querySelectorAll('tbody tr, [role="row"]')).filter(row => {
            if (!isElementVisible(row)) return false;
            const hasName = Boolean(row.querySelector('.YVvGBb, a[href*="/u/"], td:first-child span'));
            const hasGradeArea = Boolean(
                row.querySelector('.csHi5d, input[type="text"], input[aria-label*="Оцінка"], input[aria-label*="Grade"], input[aria-label*="бал"]')
            );
            return hasName && hasGradeArea;
        });
    }

    function findGradeInputInRow(row) {
        return row.querySelector(
            'input[aria-label*="Оцінка"], input[aria-label*="Grade"], input[aria-label*="бал"], input[type="text"], input:not([type="checkbox"]):not([type="hidden"]):not([type="radio"])'
        );
    }

    async function ensureGradeInputInRow(r) {
        if ((!r.row || !document.body.contains(r.row)) && r.studentId) {
            const foundEl = document.querySelector(`[data-student-id="${CSS.escape(r.studentId)}"]`);
            const newRow = foundEl ? (foundEl.closest('tr, [role="row"]') || foundEl) : null;
            if (newRow && document.body.contains(newRow)) {
                r.row = newRow;
                r.gradeInput = findGradeInputInRow(newRow);
                r.gradeContainer = newRow.querySelector('.csHi5d') || (r.gradeInput ? r.gradeInput.closest('td, [role="gridcell"]') : newRow.children[1]);
            }
        }

        if (!r.row || !document.body.contains(r.row)) {
            return null;
        }

        if (r.gradeInput && document.body.contains(r.gradeInput)) {
            return r.gradeInput;
        }

        if (r.row.scrollIntoView) {
            r.row.scrollIntoView({ block: 'center', behavior: 'instant' });
        }

        const clickTarget = r.gradeContainer || r.row.querySelector('.csHi5d, td:nth-child(2), [jsslot]');
        if (clickTarget) {
            clickTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            clickTarget.click();
            for (let attempt = 0; attempt < 8; attempt++) {
                await sleep(50);
                const appeared = findGradeInputInRow(r.row);
                if (appeared) {
                    r.gradeInput = appeared;
                    return appeared;
                }
            }
        }
        return null;
    }

    function parseRowScoreAndMax(row) {
        const nameEl = row.querySelector('.YVvGBb') || row.querySelector('td:first-child a, td:first-child span, [role="gridcell"]:first-child span');
        if (!nameEl) return null;

        const rawName = (nameEl.innerText || nameEl.textContent || '').replace(/\s+/g, ' ').trim();
        if (!rawName) return null;

        const gradeInput = findGradeInputInRow(row);
        const gradeContainer = row.querySelector('.csHi5d') || (gradeInput ? gradeInput.closest('td, [role="gridcell"]') : row.children[1]);

        let rawScoreText = '';
        if (gradeInput && gradeInput.value.trim() !== '') {
            rawScoreText = gradeInput.value.trim();
        } else if (gradeContainer) {
            const clone = gradeContainer.cloneNode(true);
            clone.querySelectorAll('.eduhub-cr-badge').forEach(b => b.remove());
            rawScoreText = (clone.innerText || clone.textContent || '').trim();
        }

        let rowMax = null;
        if (gradeContainer) {
            const containerClone = gradeContainer.cloneNode(true);
            containerClone.querySelectorAll('.eduhub-cr-badge').forEach(b => b.remove());
            const containerText = (containerClone.innerText || containerClone.textContent || '').replace(/\s+/g, ' ');
            const slashMatch = containerText.match(/\/\s*(\d+(?:[.,]\d+)?)/);
            if (slashMatch) {
                const parsedMax = Number(slashMatch[1].replace(',', '.'));
                if (!Number.isNaN(parsedMax) && parsedMax > 0) {
                    rowMax = parsedMax;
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
            const scoreMatch = beforeSlash.match(/(\d+(?:[.,]\d+)?)/);
            if (scoreMatch) {
                const num = Number(scoreMatch[1].replace(',', '.'));
                if (!Number.isNaN(num)) {
                    rawScore = num;
                }
            }
        }

        return {
            row,
            studentId: row.getAttribute('data-student-id') || null,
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
        if (!input) return false;
        const strVal = String(newValue);

        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            'value'
        )?.set;

        input.focus();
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

        await sleep(80);

        if (String(input.value ?? '').trim() !== strVal.trim()) {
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
                        if (r.rawScore === null) continue;
                        const effMax = r.rowMax || detectedMax || null;
                        grades[r.name] = Math.round(r.rawScore);
                        rawScores[r.name] = {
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
                        writtenCount++;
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
