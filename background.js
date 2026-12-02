// Фоновий сервіс-воркер Autoclass (Manifest V3)
// Без глобального стану в пам'яті — всі дані зберігаються у chrome.storage.local

const CONTEXT_MENU_OPEN_PANEL = 'eduhub-open-sidepanel';

chrome.runtime.onInstalled.addListener(async (details) => {
    chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({
            id: CONTEXT_MENU_OPEN_PANEL,
            title: 'Відкрити бічну панель Autoclass',
            contexts: ['action', 'page'],
            documentUrlPatterns: [
                'https://classroom.google.com/*',
                'https://meet.google.com/*',
                'https://nz.ua/*',
                'https://*.nz.ua/*'
            ]
        });
    });

    if (details.reason === 'install') {
        const existing = await chrome.storage.local.get(['scaleSettings']);
        if (!existing.scaleSettings) {
            await chrome.storage.local.set({
                scaleSettings: {
                    mode: 'proportional', // 'proportional' | 'mon'
                    sourceMax: 0,         // 0 = автовизначення зі сторінки
                    targetMax: 12,
                    rounding: 'round',    // 'round' | 'favor'
                    minGradeForPositive: 1,
                    minGradeForZero: 1,
                    autoConvertOnExtract: false,
                    monThresholds: [0, 10, 20, 30, 40, 50, 60, 68, 75, 82, 90, 96]
                }
            });
        }
    }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === CONTEXT_MENU_OPEN_PANEL && tab?.windowId) {
        try {
            await chrome.sidePanel.open({ windowId: tab.windowId });
        } catch (err) {
            console.warn('Не вдалося відкрити бічну панель:', err);
        }
    }
});

async function exportFullMeetLogToDownloads() {
    try {
        const { meetHistory = [] } = await chrome.storage.local.get(['meetHistory']);
        if (!Array.isArray(meetHistory) || meetHistory.length === 0) return;

        const esc = (v) => {
            const s = String(v ?? '');
            return (s.includes(';') || s.includes('"') || s.includes('\n'))
                ? `"${s.replace(/"/g, '""')}"`
                : s;
        };

        let csv = '\uFEFF' + ['Дата', 'Час початку', 'Код уроку', 'Тривалість уроку (хв)', 'Учень', 'Хвилин на уроці', 'Статус'].map(esc).join(';') + '\n';

        for (const lesson of meetHistory) {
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

        const dataUrl = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
        await chrome.downloads.download({
            url: dataUrl,
            filename: 'Autoclass_Log_Meet.csv',
            conflictAction: 'overwrite',
            saveAs: false
        });
    } catch (err) {
        console.warn('Помилка збереження лог-файлу:', err);
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.action === 'updateMeetBadge') {
        (async () => {
            try {
                const count = Number(message.count || 0);
                const tabId = sender?.tab?.id;
                const text = count > 0 ? String(count) : '';
                if (tabId) {
                    await chrome.action.setBadgeText({ text, tabId });
                    await chrome.action.setBadgeBackgroundColor({ color: '#0F6CBD', tabId });
                } else {
                    await chrome.action.setBadgeText({ text });
                    await chrome.action.setBadgeBackgroundColor({ color: '#0F6CBD' });
                }
                sendResponse({ success: true });
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }

    if (message?.action === 'clearMeetBadge') {
        (async () => {
            try {
                const tabId = sender?.tab?.id;
                if (tabId) {
                    await chrome.action.setBadgeText({ text: '', tabId });
                } else {
                    await chrome.action.setBadgeText({ text: '' });
                }
                sendResponse({ success: true });
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }

    if (message?.action === 'meetEndedOpenPanel') {
        (async () => {
            try {
                await exportFullMeetLogToDownloads();
                const winId = sender?.tab?.windowId;
                if (winId && chrome.sidePanel?.open) {
                    try {
                        await chrome.sidePanel.open({ windowId: winId });
                        sendResponse({ success: true, mode: 'sidePanel' });
                        return;
                    } catch (_) {
                        // Якщо Chrome блокує sidePanel.open без прямого кліку — відкриваємо компактне вікно зі списком Meet
                    }
                }
                await chrome.windows.create({
                    url: chrome.runtime.getURL('popup.html?mode=sidepanel&tab=meet'),
                    type: 'popup',
                    width: 450,
                    height: 640
                });
                sendResponse({ success: true, mode: 'window' });
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }

    return false;
});
