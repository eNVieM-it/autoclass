// Content script для Нові Знання (nz.ua):
// 1. Отримання списку всіх колонок (дат/уроків) журналу та їх візуальне підсвічування
// 2. Вставлення оцінок у вибрану колонку (або всю таблицю з багатоколонкового CSV) за ПІБ учня
// 3. Автоматичне виставлення «Н» відсутнім учням у вибрану колонку за даними Google Meet
// 4. Експорт журналу у CSV (Excel)

if (!window.__nzSyncLoaded) {
    window.__nzSyncLoaded = true;

    function getGradesTable() {
        return document.querySelector('table.scores-table__box') || document.querySelector('table');
    }

    // Побудова точних заголовків стовпців (дат і типів уроків) з урахуванням colspan та rowspan у thead
    function extractColumnHeaders(table, headerColIndices) {
        const headerRow = ['ПІБ Учня'];
        const thead = table.querySelector('thead');
        if (!thead) {
            headerColIndices.forEach((_, idx) => headerRow.push(`Урок ${idx + 1}`));
            return headerRow;
        }

        const trs = Array.from(thead.querySelectorAll('tr'));
        const grid = trs.map(() => []);

        trs.forEach((tr, rIdx) => {
            let cIdx = 0;
            Array.from(tr.children).forEach(cell => {
                while (grid[rIdx][cIdx] !== undefined) {
                    cIdx++;
                }
                const rowSpan = cell.rowSpan || 1;
                const colSpan = cell.colSpan || 1;
                const text = (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();

                for (let dr = 0; dr < rowSpan; dr++) {
                    for (let dc = 0; dc < colSpan; dc++) {
                        if (grid[rIdx + dr]) {
                            grid[rIdx + dr][cIdx + dc] = text;
                        }
                    }
                }
                cIdx += colSpan;
            });
        });

        headerColIndices.forEach((colIndex, idx) => {
            const parts = [];
            for (let r = grid.length - 1; r >= 0; r--) {
                const val = grid[r][colIndex];
                if (val && !parts.includes(val)) {
                    parts.push(val);
                }
            }
            if (parts.length === 0) {
                headerRow.push(`Урок ${idx + 1}`);
            } else if (parts.length === 1) {
                headerRow.push(parts[0]);
            } else {
                headerRow.push(`${parts[0]} (${parts.slice(1).join(' ')})`);
            }
        });

        return headerRow;
    }

    function getStudentRows(table) {
        const rowsArray = Array.from(
            table ? table.querySelectorAll('tbody tr') : document.querySelectorAll('tbody tr')
        );
        const students = [];

        rowsArray.forEach((row, index) => {
            const nameEl = row.querySelector('.pt-theme a') || row.querySelector('td a');
            if (!nameEl) return;
            const studentName = (nameEl.innerText || nameEl.textContent || '').replace(/\s+/g, ' ').trim();
            if (!studentName) return;
            students.push({
                id: index,
                name: studentName,
                nameEl,
                ref: row
            });
        });

        return students;
    }

    // Повертає повний перелік доступних колонок оцінок (дат/уроків) на сторінці журналу
    function getJournalColumns(table, studentRows) {
        if (!table || !studentRows || studentRows.length === 0) {
            return [];
        }

        const firstRow = studentRows[0].ref;
        const colIndices = [];
        const todaySet = new Set();

        Array.from(firstRow.children).forEach((td, idx) => {
            if (td.querySelector('input.mark-cell')) {
                colIndices.push(idx);
                if (td.classList.contains('ptp-today')) {
                    todaySet.add(idx);
                }
            }
        });

        if (colIndices.length === 0) return [];

        const rawHeaders = extractColumnHeaders(table, colIndices).slice(1);
        return colIndices.map((colIndex, i) => ({
            colIndex,
            label: rawHeaders[i] || `Колонка ${i + 1}`,
            isToday: todaySet.has(colIndex)
        }));
    }

    // Визначає активну або рекомендовану колонку за замовчуванням
    function resolveTargetColumn(table, studentRows, explicitColIndex = null) {
        if (!studentRows || studentRows.length === 0) {
            return { colIndex: -1, columnLabel: '' };
        }

        const columns = getJournalColumns(table, studentRows);
        if (columns.length === 0) {
            return { colIndex: -1, columnLabel: '' };
        }

        // Якщо вчитель явно обрав колонку у випадаючому списку розширення
        if (explicitColIndex !== null && explicitColIndex !== undefined && explicitColIndex !== '') {
            const parsed = Number(explicitColIndex);
            const found = columns.find(c => c.colIndex === parsed);
            if (found) {
                return { colIndex: found.colIndex, columnLabel: found.label };
            }
        }

        // Інакше: 1) клікнута клітинка, 2) сьогоднішня дата (.ptp-today), 3) єдина або остання колонка
        let colIndex = -1;
        const activeInput = document.activeElement;
        const targetInput = (activeInput && activeInput.classList && activeInput.classList.contains('mark-cell'))
            ? activeInput
            : window.__lastClickedMarkCell;

        if (targetInput && document.body.contains(targetInput)) {
            const td = targetInput.closest('td');
            const tr = td ? td.closest('tr') : null;
            if (td && tr) {
                colIndex = Array.from(tr.children).indexOf(td);
            }
        }

        if (colIndex === -1) {
            const todayCol = columns.find(c => c.isToday);
            if (todayCol) colIndex = todayCol.colIndex;
        }

        if (colIndex === -1 && columns.length === 1) {
            colIndex = columns[0].colIndex;
        }

        const matchedCol = columns.find(c => c.colIndex === colIndex);
        return {
            colIndex: matchedCol ? matchedCol.colIndex : -1,
            columnLabel: matchedCol ? matchedCol.label : ''
        };
    }

    // Наочне підсвічування обраної колонки в журналі NZ.ua, щоб вчитель бачив куди підуть оцінки
    function highlightColumnInDom(studentRows, colIndex) {
        document.querySelectorAll('.eduhub-col-preview').forEach(el => {
            el.classList.remove('eduhub-col-preview');
            el.style.outline = '';
            el.style.backgroundColor = '';
        });

        if (colIndex < 0 || !studentRows) return;
        studentRows.forEach(({ ref: row }) => {
            const td = row.children[colIndex];
            if (td) {
                td.classList.add('eduhub-col-preview');
                td.style.backgroundColor = '#fff3e0';
                td.style.outline = '2px solid #f47f20';
            }
        });

        const firstTd = studentRows[0]?.ref?.children?.[colIndex];
        if (firstTd && firstTd.scrollIntoView) {
            firstTd.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
        }
    }

    async function applyBatchUpdates(updates) {
        const BATCH = 20;
        let count = 0;

        for (let i = 0; i < updates.length; i += BATCH) {
            const slice = updates.slice(i, i + BATCH);
            await new Promise(resolve => requestAnimationFrame(() => {
                slice.forEach(({ input, value, bgColor }) => {
                    input.value = value;
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                    input.dispatchEvent(new Event('blur', { bubbles: true }));
                    input.style.backgroundColor = bgColor || '#d4edda';
                    input.style.transition = 'background-color 0.3s ease';
                    count++;
                });
                resolve();
            }));
            if (globalThis.scheduler?.yield) {
                await globalThis.scheduler.yield();
            }
        }

        return count;
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request?.action === 'inspectNz') {
            try {
                const table = getGradesTable();
                const students = getStudentRows(table);
                const columns = getJournalColumns(table, students);
                const { colIndex, columnLabel } = resolveTargetColumn(table, students);

                sendResponse({
                    success: true,
                    hasTable: Boolean(table && students.length > 0),
                    studentCount: students.length,
                    studentNames: students.map(s => s.name),
                    columns,
                    selectedColIndex: colIndex,
                    hasSelectedColumn: colIndex !== -1,
                    selectedColumnLabel: columnLabel
                });
            } catch (err) {
                sendResponse({ success: false, message: err.message });
            }
            return true;
        }

        if (request?.action === 'highlightNzColumn') {
            try {
                const table = getGradesTable();
                const students = getStudentRows(table);
                highlightColumnInDom(students, Number(request.colIndex));
                sendResponse({ success: true });
            } catch (err) {
                sendResponse({ success: false, message: err.message });
            }
            return true;
        }

        if (request?.action === 'exportCsv') {
            try {
                const table = getGradesTable();
                if (!table) {
                    sendResponse({ success: false, message: 'Не знайдено таблицю журналу на сторінці.' });
                    return true;
                }

                const students = getStudentRows(table);
                if (students.length === 0) {
                    sendResponse({ success: false, message: 'Не знайдено учнів на сторінці журналу.' });
                    return true;
                }

                const matrix = [];
                const headerColIndices = [];

                students.forEach(({ name, ref: row }) => {
                    const rowData = [name];
                    const tds = Array.from(row.children);
                    tds.forEach((td, index) => {
                        const input = td.querySelector('input.mark-cell');
                        if (input) {
                            rowData.push((input.value || '').trim());
                            if (headerColIndices.length < rowData.length - 1) {
                                headerColIndices.push(index);
                            }
                        }
                    });
                    matrix.push(rowData);
                });

                const headerRow = extractColumnHeaders(table, headerColIndices);
                const esc = window.EduHubShared.escapeCsvField;

                let csv = '\uFEFF' + headerRow.map(esc).join(';') + '\n';
                matrix.forEach(r => {
                    csv += r.map(esc).join(';') + '\n';
                });

                const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                const date = new Date().toLocaleDateString('uk-UA').replace(/\./g, '-');
                a.download = `Журнал_Оцінки_${date}.csv`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);

                sendResponse({ success: true, studentCount: students.length });
            } catch (error) {
                console.error('Помилка експорту CSV:', error);
                sendResponse({ success: false, message: `Помилка експорту: ${error.message}` });
            }
            return true;
        }

        if (request?.action === 'pasteGrades') {
            (async () => {
                try {
                    const storageData = await chrome.storage.local.get(['savedGrades', 'nameAliases']);
                    const grades = storageData.savedGrades || {};
                    const aliases = storageData.nameAliases || {};

                    if (Object.keys(grades).length === 0) {
                        sendResponse({
                            success: false,
                            message: 'Немає оцінок у списку. Візьміть оцінки з Classroom або вставте свій список.'
                        });
                        return;
                    }

                    const isFullMatrix = Object.values(grades).some(g => Array.isArray(g));
                    const table = getGradesTable();
                    const students = getStudentRows(table);

                    if (students.length === 0) {
                        sendResponse({ success: false, message: 'Таблицю з учнями не знайдено на сторінці.' });
                        return;
                    }

                    let colIndex = -1;
                    let columnLabel = '';
                    if (!isFullMatrix) {
                        const resolved = resolveTargetColumn(table, students, request.targetColIndex);
                        colIndex = resolved.colIndex;
                        columnLabel = resolved.columnLabel;

                        if (colIndex === -1) {
                            sendResponse({
                                success: false,
                                message: 'Оберіть дату (колонку уроку) у списку вище!'
                            });
                            return;
                        }
                    }

                    const { matched, unmatchedSources } = window.EduHubShared.matchRecordsToRows(
                        students,
                        grades,
                        aliases
                    );

                    const inputsToUpdate = [];
                    students.forEach(({ ref: row }) => {
                        const matchEntry = matched.get(row);
                        if (!matchEntry) return;
                        const grade = matchEntry.value;

                        if (Array.isArray(grade)) {
                            const tds = Array.from(row.children);
                            let gradeIndex = 0;
                            tds.forEach(td => {
                                const input = td.querySelector('input.mark-cell');
                                if (input && gradeIndex < grade.length) {
                                    const newGrade = String(grade[gradeIndex] ?? '').trim();
                                    const currentVal = String(input.value || '').trim();
                                    if (newGrade !== '' && currentVal !== newGrade) {
                                        inputsToUpdate.push({ input, value: newGrade, bgColor: '#d4edda' });
                                    }
                                    gradeIndex++;
                                }
                            });
                        } else {
                            const targetTd = row.children[colIndex];
                            if (targetTd) {
                                const input = targetTd.querySelector('input.mark-cell');
                                if (input) {
                                    const newGrade = String(grade ?? '').trim();
                                    if (newGrade !== '') {
                                        inputsToUpdate.push({ input, value: newGrade, bgColor: '#d4edda' });
                                    }
                                }
                            }
                        }
                    });

                    const insertedCount = await applyBatchUpdates(inputsToUpdate);

                    sendResponse({
                        success: true,
                        count: insertedCount,
                        columnLabel,
                        unmatched: unmatchedSources,
                        studentNames: students.map(s => s.name)
                    });
                } catch (error) {
                    console.error('Помилка вставлення:', error);
                    sendResponse({ success: false, message: error.message });
                }
            })();
            return true;
        }

        if (request?.action === 'markAbsences') {
            (async () => {
                try {
                    const presentNames = Array.isArray(request.presentNames) ? request.presentNames : [];
                    const skipWithGrades = request.skipWithGrades !== false;
                    const absenceSymbol = String(request.absenceSymbol || 'Н').trim() || 'Н';

                    if (presentNames.length === 0) {
                        sendResponse({
                            success: false,
                            message: 'Список присутніх порожній!'
                        });
                        return;
                    }

                    const table = getGradesTable();
                    const students = getStudentRows(table);
                    if (students.length === 0) {
                        sendResponse({
                            success: false,
                            message: 'Таблицю з учнями на сторінці nz.ua не знайдено.'
                        });
                        return;
                    }

                    const { colIndex, columnLabel } = resolveTargetColumn(table, students, request.targetColIndex);
                    if (colIndex === -1) {
                        sendResponse({
                            success: false,
                            message: 'Оберіть дату (колонку уроку) у списку!'
                        });
                        return;
                    }

                    const storageData = await chrome.storage.local.get(['nameAliases']);
                    const aliases = storageData.nameAliases || {};

                    const presentSourceMap = {};
                    presentNames.forEach(n => {
                        const cleaned = String(n || '').trim();
                        if (cleaned) presentSourceMap[cleaned] = true;
                    });

                    const { matched, unmatchedSources, unmatchedTargets } = window.EduHubShared.matchRecordsToRows(
                        students,
                        presentSourceMap,
                        aliases
                    );

                    for (const [row] of matched.entries()) {
                        const td = row.children[colIndex];
                        const input = td?.querySelector('input.mark-cell');
                        if (input && !input.value.trim()) {
                            input.style.boxShadow = 'inset 0 0 0 1px #86efac';
                        }
                    }

                    const updates = [];
                    const markedStudents = [];
                    const skippedStudents = [];
                    let alreadyMarkedCount = 0;

                    unmatchedTargets.forEach(student => {
                        const td = student.ref.children[colIndex];
                        const input = td?.querySelector('input.mark-cell');
                        if (!input) return;

                        const currentVal = String(input.value || '').trim();
                        if (currentVal.toUpperCase() === absenceSymbol.toUpperCase()) {
                            alreadyMarkedCount++;
                            return;
                        }

                        if (currentVal !== '' && skipWithGrades) {
                            skippedStudents.push(`${student.name} (${currentVal})`);
                            return;
                        }

                        updates.push({
                            input,
                            value: absenceSymbol,
                            bgColor: '#fee2e2'
                        });
                        markedStudents.push(student.name);
                    });

                    const markedCount = await applyBatchUpdates(updates);

                    sendResponse({
                        success: true,
                        totalStudents: students.length,
                        presentCount: matched.size,
                        markedCount,
                        alreadyMarkedCount,
                        columnLabel,
                        markedStudents,
                        skippedStudents,
                        unrecognizedMeetNames: unmatchedSources,
                        allClassStudents: students.map(s => s.name)
                    });
                } catch (err) {
                    console.error('Помилка виставлення Н:', err);
                    sendResponse({ success: false, message: `Помилка виставлення «Н»: ${err.message}` });
                }
            })();
            return true;
        }

        return false;
    });

    const rememberMarkCell = (e) => {
        const target = e.target;
        if (!target || !target.closest) return;
        const cellInput = target.closest('input.mark-cell') || target.closest('td')?.querySelector?.('input.mark-cell');
        if (cellInput) {
            window.__lastClickedMarkCell = cellInput;
        }
    };

    document.addEventListener('focusin', rememberMarkCell, true);
    document.addEventListener('mousedown', rememberMarkCell, true);
}
