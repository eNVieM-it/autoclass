// Content script для Google Meet: автоматичний збір присутніх протягом уроку,
// підрахунок тривалості присутності кожного учня у хвилинах та компактний індикатор на сторінці.

if (!window.__eduHubMeetLoaded) {
    window.__eduHubMeetLoaded = true;

    const TICK_MS = 10000; // Оновлення кожні 10 секунд
    const SESSION_RESUME_MAX_GAP_MS = 90 * 60 * 1000; // 90 хв для відновлення тієї ж сесії при перезавантаженні вкладки

    const IGNORED_EXACT_TEXTS = new Set([
        'ви', 'you',
        'організатор зустрічі', 'meeting host',
        'співдоповідач', 'co-host',
        'ваша презентація', 'your presentation',
        'презентація', 'presentation',
        'учасники', 'люди', 'people', 'participants',
        'усі учасники дзвінка', 'in call', 'in the meeting',
        'звук вимкнено', 'muted',
        'закріпити', 'pin', 'відкріпити', 'unpin',
        'більше дій', 'more actions', 'more options',
        'підняв руку', 'підняла руку', 'hand raised',
        'пошук людей', 'search for people',
        'запросити', 'add people'
    ]);

    let lastTickTime = Date.now();
    let saveInProgress = false;
    let cachedSession = null;
    let wasInCall = false;
    let lastCloudSyncAt = 0;

    // Компактне збереження уроку в хмарну історію (chrome.storage.sync, ліміт ~8KB на елемент)
    async function saveSessionToCloudHistory(session) {
        if (!session || !session.participants) return;
        const students = Object.values(session.participants).filter(p => !p.isSelf);
        if (students.length === 0) return;

        const lessonId = `${session.meetingCode || 'meet'}_${session.startedAt}`;
        const compactParticipants = students.map(p => [
            String(p.name || '').slice(0, 48),
            Math.round(Number(p.totalSeconds) || 0)
        ]);

        const compactRecord = {
            id: lessonId,
            code: session.meetingCode || 'урок',
            startedAt: session.startedAt,
            updatedAt: session.updatedAt || Date.now(),
            ended: Boolean(session.ended),
            participants: compactParticipants
        };

        try {
            const localData = await chrome.storage.local.get(['meetHistory']);
            const localHist = Array.isArray(localData.meetHistory) ? localData.meetHistory : [];
            const idxLocal = localHist.findIndex(x => x.id === lessonId);
            if (idxLocal >= 0) localHist[idxLocal] = compactRecord;
            else localHist.unshift(compactRecord);
            await chrome.storage.local.set({ meetHistory: localHist.slice(0, 25) });
        } catch (_) { /* ignore */ }

        try {
            const syncData = await chrome.storage.sync.get(['cloudMeetHistory']);
            let cloudHist = Array.isArray(syncData.cloudMeetHistory) ? syncData.cloudMeetHistory : [];
            const idxCloud = cloudHist.findIndex(x => x.id === lessonId);
            if (idxCloud >= 0) cloudHist[idxCloud] = compactRecord;
            else cloudHist.unshift(compactRecord);

            // Тримаємо останні 8 уроків, щоб гарантовано вкластися в квоту chrome.storage.sync
            cloudHist = cloudHist.slice(0, 8);
            await chrome.storage.sync.set({ cloudMeetHistory: cloudHist });
            lastCloudSyncAt = Date.now();
        } catch (err) {
            console.warn('Хмарна синхронізація Meet:', err);
        }
    }

    function getMeetingCode() {
        const match = window.location.pathname.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i);
        return match ? match[1].toLowerCase() : null;
    }

    function isActivelyInCall() {
        if (!getMeetingCode()) return false;
        const leaveBtn = document.querySelector(
            'button[aria-label*="Завершити дзвінок"], button[aria-label*="Покинути дзвінок"], button[aria-label*="Leave call"], button[jsname="CQylAd"]'
        );
        if (leaveBtn) return true;

        const peopleBtn = findPeopleToggleButton();
        if (peopleBtn) return true;

        const participantNodes = document.querySelectorAll('[data-participant-id]');
        return participantNodes.length > 0;
    }

    function findPeopleToggleButton() {
        const selectors = [
            'button[aria-label*="Показати всіх"]',
            'button[aria-label*="Люди"]',
            'button[aria-label*="Учасники"]',
            'button[aria-label*="Show everyone"]',
            'button[aria-label*="People"]',
            'button[data-promo-anchor-id="a11y-people-button"]'
        ];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn) return btn;
        }
        return null;
    }

    const MATERIAL_ICON_CLASSES = [
        'google-material-icons',
        'material-icons',
        'material-symbols-outlined',
        'google-symbols'
    ];

    function isMaterialIconNode(node, rootEl = null) {
        let cur = node instanceof Element ? node : node?.parentElement;
        while (cur) {
            if (cur.tagName === 'I' || cur.getAttribute('aria-hidden') === 'true') {
                return true;
            }
            if (cur.classList && MATERIAL_ICON_CLASSES.some(cls => cur.classList.contains(cls))) {
                return true;
            }
            if (rootEl && cur === rootEl) break;
            cur = cur.parentElement;
        }
        return false;
    }

    function parseParticipantElement(el) {
        if (!el) return null;
        const fullText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!fullText) return null;

        // Ігноруємо плитку демонстрації екрана
        if (/(?:ваша презентація|your presentation|\(презентація\)|\(presentation\)|презентує екран|is presenting)/i.test(fullText)) {
            return null;
        }

        const isSelf = /\((?:ви|you)\)/i.test(fullText) ||
            Array.from(el.querySelectorAll('span, div')).some(node => {
                if (isMaterialIconNode(node, el)) return false;
                const t = (node.textContent || '').trim().toLowerCase();
                return t === '(ви)' || t === '(you)' || t === 'ви' || t === 'you';
            });

        const isHost = /(?:організатор зустрічі|meeting host)/i.test(fullText);

        // Шукаємо найточніший елемент імені в Google Meet
        const candidateSelectors = [
            'span.zWGUib',
            '[data-self-name]',
            '.XEazBc .notranslate',
            '.zWGUib'
        ];

        let rawName = '';
        for (const sel of candidateSelectors) {
            const matches = el.querySelectorAll(sel);
            for (const found of matches) {
                if (isMaterialIconNode(found, el)) continue;
                const txt = (found.textContent || '').replace(/\s+/g, ' ').trim();
                if (txt && !IGNORED_EXACT_TEXTS.has(txt.toLowerCase())) {
                    rawName = txt;
                    break;
                }
            }
            if (rawName) break;
        }

        if (!rawName) {
            const aria = el.getAttribute('aria-label') || '';
            if (aria && !IGNORED_EXACT_TEXTS.has(aria.trim().toLowerCase())) {
                rawName = aria.split(',')[0].trim();
            }
        }

        if (!rawName) {
            const clone = el.cloneNode(true);
            clone.querySelectorAll(
                'i, button, [aria-hidden="true"], .google-material-icons, .material-icons, .material-symbols-outlined, .google-symbols'
            ).forEach(techNode => techNode.remove());

            const lines = (clone.innerText || clone.textContent || '')
                .split(/\r?\n/)
                .map(s => s.trim())
                .filter(Boolean);
            for (const line of lines) {
                if (!IGNORED_EXACT_TEXTS.has(line.toLowerCase()) && line.length >= 2 && line.length <= 80) {
                    rawName = line;
                    break;
                }
            }
        }

        const cleanName = window.EduHubShared
            ? window.EduHubShared.cleanDisplayName(rawName)
            : rawName.replace(/\((?:ви|you)\)/gi, '').trim();

        if (!cleanName || cleanName.length < 2) return null;
        if (IGNORED_EXACT_TEXTS.has(cleanName.toLowerCase())) return null;
        // Ігноруємо суто технічні рядки на кшталт "+12" або таймерів "12:34"
        if (/^[+\d:\s]+$/.test(cleanName)) return null;
        // Ігноруємо технічні назви іконок Google Material Symbols у форматі snake_case
        if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(cleanName)) return null;

        return {
            name: cleanName,
            isSelf: Boolean(isSelf),
            isHost: Boolean(isHost)
        };
    }

    function collectCurrentParticipants() {
        const map = new Map(); // normalizedKey -> { name, isSelf, isHost }

        // 1. Перевіряємо відкриту панель «Люди» (список учасників)
        const listItems = document.querySelectorAll('[role="listitem"][data-participant-id], [aria-label*="Учасники"] [role="listitem"], [aria-label*="Люди"] [role="listitem"], [aria-label*="People"] [role="listitem"]');
        const isFullListVisible = listItems.length > 0;

        listItems.forEach(item => {
            const parsed = parseParticipantElement(item);
            if (!parsed) return;
            const key = window.EduHubShared ? window.EduHubShared.normalize(parsed.name) : parsed.name.toLowerCase();
            if (!key) return;
            const prev = map.get(key);
            map.set(key, {
                name: parsed.name,
                isSelf: Boolean(prev?.isSelf || parsed.isSelf),
                isHost: Boolean(prev?.isHost || parsed.isHost)
            });
        });

        // 2. Додатково скануємо плитки відео у сітці (працює навіть коли панель «Люди» закрита)
        const tiles = document.querySelectorAll('[data-participant-id], [data-requested-participant-id]');
        tiles.forEach(tile => {
            const parsed = parseParticipantElement(tile);
            if (!parsed) return;
            const key = window.EduHubShared ? window.EduHubShared.normalize(parsed.name) : parsed.name.toLowerCase();
            if (!key) return;
            const prev = map.get(key);
            map.set(key, {
                name: prev?.name || parsed.name,
                isSelf: Boolean(prev?.isSelf || parsed.isSelf),
                isHost: Boolean(prev?.isHost || parsed.isHost)
            });
        });

        return {
            participantsMap: map,
            isFullListVisible
        };
    }

    // Відстежуємо спливаючі сповіщення Google Meet про вхід/вихід, коли панель «Люди» закрита
    function observeMeetNotifications() {
        const observer = new MutationObserver((mutations) => {
            if (!cachedSession || !isActivelyInCall()) return;
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (!(node instanceof HTMLElement)) continue;
                    const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
                    if (!text || text.length > 140) continue;

                    // Приклад: "Іван Петренко приєднався" / "Олена Коваль залишила зустріч" / "John joined" / "John left"
                    const joinMatch = text.match(/^(.+?)\s+(?:приєднався|приєдналася|приєднується|joined)(?:\s|$)/i);
                    if (joinMatch) {
                        const clean = window.EduHubShared ? window.EduHubShared.cleanDisplayName(joinMatch[1]) : joinMatch[1].trim();
                        const key = window.EduHubShared ? window.EduHubShared.normalize(clean) : clean.toLowerCase();
                        if (key && clean.length >= 2 && !IGNORED_EXACT_TEXTS.has(key)) {
                            const now = Date.now();
                            const existing = cachedSession.participants[key];
                            if (!existing) {
                                cachedSession.participants[key] = {
                                    name: clean,
                                    firstSeen: now,
                                    lastSeen: now,
                                    totalSeconds: 5,
                                    isOnline: true,
                                    missedTicks: 0,
                                    isSelf: false,
                                    isHost: false,
                                    manualOverride: null
                                };
                            } else {
                                existing.isOnline = true;
                                existing.missedTicks = 0;
                                existing.lastSeen = now;
                            }
                        }
                    }

                    const leaveMatch = text.match(/^(.+?)\s+(?:залишив|залишила|покинув|покинула|left)(?:\s|$)/i);
                    if (leaveMatch) {
                        const clean = window.EduHubShared ? window.EduHubShared.cleanDisplayName(leaveMatch[1]) : leaveMatch[1].trim();
                        const key = window.EduHubShared ? window.EduHubShared.normalize(clean) : clean.toLowerCase();
                        if (key && cachedSession.participants[key]) {
                            cachedSession.participants[key].isOnline = false;
                            cachedSession.participants[key].missedTicks = 4;
                            cachedSession.participants[key].lastSeen = Date.now();
                        }
                    }
                }
            }
        });

        if (document.body) {
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }

    async function ensureSession(meetingCode, forceReset = false) {
        const now = Date.now();
        const stored = await chrome.storage.local.get(['meetSession']);
        const prev = stored.meetSession;

        if (
            !forceReset &&
            prev &&
            prev.meetingCode === meetingCode &&
            (now - (prev.updatedAt || prev.startedAt || now)) < SESSION_RESUME_MAX_GAP_MS
        ) {
            cachedSession = prev;
            return cachedSession;
        }

        cachedSession = {
            meetingCode,
            startedAt: now,
            updatedAt: now,
            isFullListVisible: false,
            participants: {}
        };
        await chrome.storage.local.set({ meetSession: cachedSession });
        return cachedSession;
    }

    function countTrackedStudents(session) {
        if (!session || !session.participants) return 0;
        return Object.values(session.participants).filter(p => !p.isSelf).length;
    }

    function updateFloatingPill(session, inCall) {
        let pill = document.getElementById('eduhub-meet-pill');
        if (!inCall || !session) {
            if (pill) pill.remove();
            return;
        }

        if (!pill) {
            pill = document.createElement('div');
            pill.id = 'eduhub-meet-pill';
            Object.assign(pill.style, {
                position: 'fixed',
                top: '14px',
                left: '14px',
                zIndex: '99999',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                padding: '6px 11px',
                borderRadius: '999px',
                backgroundColor: 'rgba(24, 34, 48, 0.88)',
                color: '#ffffff',
                fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
                fontSize: '12px',
                fontWeight: '600',
                boxShadow: '0 2px 8px rgba(0,0,0,0.28)',
                border: '1px solid rgba(255,255,255,0.16)',
                backdropFilter: 'blur(6px)',
                userSelect: 'none'
            });

            const dot = document.createElement('span');
            dot.id = 'eduhub-meet-dot';
            Object.assign(dot.style, {
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                backgroundColor: '#22c55e',
                flexShrink: '0'
            });

            const label = document.createElement('span');
            label.id = 'eduhub-meet-label';
            label.style.fontVariantNumeric = 'tabular-nums';

            const scanBtn = document.createElement('button');
            scanBtn.type = 'button';
            scanBtn.textContent = 'Звірити всіх';
            scanBtn.title = 'Відкрити панель «Люди» та оновити повний список учнів';
            Object.assign(scanBtn.style, {
                background: 'rgba(255,255,255,0.14)',
                color: '#fff',
                border: '1px solid rgba(255,255,255,0.22)',
                borderRadius: '999px',
                padding: '2px 8px',
                fontSize: '11px',
                fontWeight: '600',
                cursor: 'pointer'
            });

            scanBtn.addEventListener('click', async () => {
                scanBtn.textContent = 'Сканую...';
                await openPeoplePanelAndScan();
                scanBtn.textContent = 'Оновлено ✓';
                setTimeout(() => {
                    if (scanBtn.isConnected) scanBtn.textContent = 'Звірити всіх';
                }, 1800);
            });

            pill.appendChild(dot);
            pill.appendChild(label);
            pill.appendChild(scanBtn);
            document.body.appendChild(pill);
        }

        const count = countTrackedStudents(session);
        const lessonMins = Math.max(1, Math.round((Date.now() - (session.startedAt || Date.now())) / 60000));
        const labelEl = pill.querySelector('#eduhub-meet-label');
        if (labelEl) {
            labelEl.textContent = `Урок ${lessonMins} хв · Присутні: ${count}`;
        }
    }

    function findPeopleListScrollContainer() {
        const listEl = document.querySelector('[aria-label*="Учасники"] [role="list"], [aria-label*="Люди"] [role="list"], [aria-label*="People"] [role="list"], [role="list"]');
        let cur = listEl;
        while (cur && cur !== document.body) {
            if (cur.scrollHeight > cur.clientHeight + 4) {
                return cur;
            }
            cur = cur.parentElement;
        }
        return listEl?.parentElement || null;
    }

    async function runAttendanceTick(addElapsed = true, overrideParticipantsMap = null) {
        if (saveInProgress) return cachedSession;
        const meetingCode = getMeetingCode();
        const inCall = isActivelyInCall();

        if (!meetingCode || !inCall) {
            if (wasInCall && cachedSession) {
                wasInCall = false;
                cachedSession.ended = true;
                cachedSession.updatedAt = Date.now();
                await chrome.storage.local.set({ meetSession: cachedSession });
                await saveSessionToCloudHistory(cachedSession);
                try {
                    await chrome.runtime.sendMessage({ action: 'meetEndedOpenPanel' });
                } catch (_) { /* ignore */ }
            }
            updateFloatingPill(null, false);
            try {
                await chrome.runtime.sendMessage({ action: 'clearMeetBadge' });
            } catch (_) { /* ignore */ }
            lastTickTime = Date.now();
            return cachedSession;
        }

        wasInCall = true;

        saveInProgress = true;
        try {
            const now = Date.now();
            const dtSec = addElapsed
                ? Math.min(25, Math.max(1, Math.round((now - lastTickTime) / 1000)))
                : 0;
            lastTickTime = now;

            const session = await ensureSession(meetingCode, false);
            const collected = collectCurrentParticipants();
            const participantsMap = overrideParticipantsMap instanceof Map
                ? overrideParticipantsMap
                : collected.participantsMap;
            const isFullListVisible = overrideParticipantsMap instanceof Map
                ? true
                : collected.isFullListVisible;

            const listContainer = isFullListVisible ? findPeopleListScrollContainer() : null;
            const isListScrollable = Boolean(
                listContainer && listContainer.scrollHeight > listContainer.clientHeight
            );

            session.isFullListVisible = isFullListVisible;
            session.updatedAt = now;

            // Додаємо або оновлюємо видимих зараз учасників
            for (const [key, info] of participantsMap.entries()) {
                const existing = session.participants[key];
                if (!existing) {
                    session.participants[key] = {
                        name: info.name,
                        firstSeen: now,
                        lastSeen: now,
                        totalSeconds: Math.max(5, dtSec),
                        isOnline: true,
                        missedTicks: 0,
                        isSelf: Boolean(info.isSelf || info.isHost),
                        isHost: info.isHost,
                        manualOverride: null
                    };
                } else {
                    existing.name = info.name || existing.name;
                    existing.lastSeen = now;
                    existing.isOnline = true;
                    existing.missedTicks = 0;
                    if (info.isSelf || info.isHost) existing.isSelf = true;
                    if (info.isHost) existing.isHost = true;
                    if (addElapsed) {
                        existing.totalSeconds = (Number(existing.totalSeconds) || 0) + dtSec;
                    }
                }
            }

            // Обробка тих, кого зараз не видно в DOM:
            // Якщо повний список зібрано через повний скрол (overrideParticipantsMap) або список вміщується без скролу — решта офлайн після порогу або одразу при повному скані.
            // Якщо панель «Люди» відкрита і має віртуалізований скрол (scrollHeight > clientHeight) — не скидаємо isOnline після першого пропуску, чекаємо 4 пропущені тіки поспіль.
            for (const [key, p] of Object.entries(session.participants)) {
                if (!participantsMap.has(key)) {
                    if (overrideParticipantsMap instanceof Map) {
                        p.missedTicks = 4;
                        p.isOnline = false;
                    } else if (isFullListVisible) {
                        p.missedTicks = (Number(p.missedTicks) || 0) + 1;
                        const maxMissed = isListScrollable ? 4 : 3;
                        if (p.missedTicks >= maxMissed) {
                            p.isOnline = false;
                        } else if (p.isOnline && addElapsed) {
                            p.totalSeconds = (Number(p.totalSeconds) || 0) + dtSec;
                            p.lastSeen = now;
                        }
                    } else if (p.isOnline && addElapsed) {
                        p.totalSeconds = (Number(p.totalSeconds) || 0) + dtSec;
                        p.lastSeen = now;
                    }
                }
            }

            await chrome.storage.local.set({ meetSession: session });
            if (Date.now() - lastCloudSyncAt > 60000) {
                saveSessionToCloudHistory(session).catch(() => {});
            }
            updateFloatingPill(session, true);

            const studentCount = countTrackedStudents(session);
            try {
                await chrome.runtime.sendMessage({ action: 'updateMeetBadge', count: studentCount });
            } catch (_) { /* ignore */ }

            return session;
        } finally {
            saveInProgress = false;
        }
    }

    async function sleep(ms) {
        return new Promise(r => setTimeout(r, ms));
    }

    function mergeIntoParticipantsMap(targetMap, sourceMap) {
        for (const [key, info] of sourceMap.entries()) {
            const prev = targetMap.get(key);
            targetMap.set(key, {
                name: prev?.name || info.name,
                isSelf: Boolean(prev?.isSelf || info.isSelf),
                isHost: Boolean(prev?.isHost || info.isHost)
            });
        }
    }

    async function openPeoplePanelAndScan() {
        const meetingCode = getMeetingCode();
        if (!meetingCode || !isActivelyInCall()) {
            return { success: false, message: 'Відкрийте активний урок у Google Meet.' };
        }

        const listItems = document.querySelectorAll('[role="listitem"][data-participant-id]');
        let openedTemporarily = false;

        if (listItems.length === 0) {
            const btn = findPeopleToggleButton();
            if (btn) {
                btn.click();
                openedTemporarily = true;
                await sleep(550);
            }
        }

        const mergedParticipants = new Map();
        mergeIntoParticipantsMap(mergedParticipants, collectCurrentParticipants().participantsMap);

        // Прокручуємо список учасників, якщо в класі багато учнів і список має скрол,
        // збираючи всіх учасників у mergedParticipants без проміжних викликів runAttendanceTick()
        const listContainer = findPeopleListScrollContainer();
        if (listContainer && listContainer.scrollHeight > listContainer.clientHeight) {
            const origScroll = listContainer.scrollTop;
            const step = Math.max(150, listContainer.clientHeight);
            for (let pos = 0; pos <= listContainer.scrollHeight; pos += step) {
                listContainer.scrollTop = pos;
                await sleep(120);
                mergeIntoParticipantsMap(mergedParticipants, collectCurrentParticipants().participantsMap);
            }
            listContainer.scrollTop = origScroll;
        }

        const session = await runAttendanceTick(false, mergedParticipants);

        if (openedTemporarily) {
            // Залишаємо панель відкритою або не чіпаємо — відкрита панель «Люди» дає 100% точність трекінгу
        }

        return {
            success: true,
            session,
            inCall: true,
            count: countTrackedStudents(session)
        };
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request?.action === 'getMeetStatus') {
            (async () => {
                try {
                    const meetingCode = getMeetingCode();
                    const inCall = isActivelyInCall();
                    if (meetingCode && inCall) {
                        const session = await runAttendanceTick(false);
                        sendResponse({
                            success: true,
                            inCall: true,
                            meetingCode,
                            session
                        });
                    } else {
                        const stored = await chrome.storage.local.get(['meetSession']);
                        sendResponse({
                            success: true,
                            inCall: false,
                            meetingCode,
                            session: stored.meetSession || null
                        });
                    }
                } catch (err) {
                    sendResponse({ success: false, message: err.message });
                }
            })();
            return true;
        }

        if (request?.action === 'scanMeetNow') {
            (async () => {
                try {
                    const res = await openPeoplePanelAndScan();
                    sendResponse(res);
                } catch (err) {
                    sendResponse({ success: false, message: err.message });
                }
            })();
            return true;
        }

        if (request?.action === 'resetMeetSession') {
            (async () => {
                try {
                    const inCall = isActivelyInCall();
                    if (!inCall) {
                        cachedSession = null;
                        wasInCall = false;
                        await chrome.storage.local.remove(['meetSession']);
                        updateFloatingPill(null, false);
                        try {
                            await chrome.runtime.sendMessage({ action: 'clearMeetBadge' });
                        } catch (_) { /* ignore */ }
                        sendResponse({
                            success: true,
                            inCall: false,
                            session: null
                        });
                        return;
                    }

                    const meetingCode = getMeetingCode() || 'manual';
                    await ensureSession(meetingCode, true);
                    lastTickTime = Date.now();
                    const session = await runAttendanceTick(false);
                    sendResponse({
                        success: true,
                        inCall: true,
                        session
                    });
                } catch (err) {
                    sendResponse({ success: false, message: err.message });
                }
            })();
            return true;
        }

        return false;
    });

    observeMeetNotifications();
    setInterval(() => {
        runAttendanceTick(true).catch(() => {});
    }, TICK_MS);

    // Початкова перевірка після завантаження сторінки
    setTimeout(() => {
        runAttendanceTick(false).catch(() => {});
    }, 1800);

    // Збереження в хмару при закритті вкладки Meet
    window.addEventListener('pagehide', () => {
        if (wasInCall && cachedSession) {
            cachedSession.ended = true;
            cachedSession.updatedAt = Date.now();
            chrome.storage.local.set({ meetSession: cachedSession });
            saveSessionToCloudHistory(cachedSession);
        }
    });
}
