// Спільний модуль Освітнього Хабу: нормалізація та розумне зіставлення ПІБ,
// словник українських пестливих/скорочених імен, псевдоніми та конвертер оцінок.

if (!window.EduHubShared) {
    const DEFAULT_MON_THRESHOLDS = [0, 10, 20, 30, 40, 50, 60, 68, 75, 82, 90, 96];
    const LOYAL_MON_THRESHOLDS = [0, 8, 16, 25, 35, 45, 55, 64, 72, 80, 88, 94];

    const DEFAULT_SCALE_SETTINGS = {
        mode: 'proportional',     // Завжди пропорційне переведення на користь учня
        sourceMax: 0,             // 0 = визначати автоматично (напр. /34 у Classroom)
        targetMax: 12,            // Цільова шкала (за замовчуванням 12)
        rounding: 'favor',        // Завжди на користь учня (округлення вгору)
        minGradeForPositive: 1,   // Мінімальний бал, якщо учень набрав > 0
        minGradeForZero: 1,       // Мінімальний бал при 0 (у NZ.ua мінімальна оцінка 1)
        autoConvertOnExtract: false,
        monThresholds: [...DEFAULT_MON_THRESHOLDS]
    };

    // Групи еквівалентних українських імен (повне ім'я ↔ поширені скорочення у Google Meet / Classroom)
    // Чоловічі та жіночі форми розділені, щоб ніколи не плутати Олександра і Олександру.
    const NAME_EQUIVALENT_GROUPS = [
        ['олександр', 'саша', 'сашко', 'лесь', 'алекс', 'alex'],
        ['олександра', 'саша_ж', 'леся', 'алекса'],
        ['володимир', 'вова', 'володя', 'владлен'],
        ['владислав', 'влад', 'владік', 'владик'],
        ['владислава', 'влада'],
        ['вячеслав', 'слава', 'славік', 'славик'],
        ['святослав', 'свят', 'святик'],
        ['ярослав', 'ярік', 'ярик'],
        ['михайло', 'міша', 'мишко', 'миша'],
        ['микола', 'коля', 'ніколай', 'миколка'],
        ['дмитро', 'діма', 'дима', 'митю', 'дмитрик'],
        ['олексій', 'льоша', 'альоша', 'леша', 'олекса'],
        ['артем', 'тьома', 'артьом'],
        ['максим', 'макс', 'max'],
        ['богдан', 'бодя', 'даня_б'],
        ['данило', 'даня', 'даніїл', 'даниїл', 'деніл'],
        ['денис', 'ден', 'денчик'],
        ['євген', 'євгеній'],
        ['євгенія', 'єва_ж'],
        ['павло', 'паша', 'павлик'],
        ['петро', 'петя', 'петрик'],
        ['іван', 'ваня', 'іванко'],
        ['сергій', 'серьожа', 'сергійко'],
        ['андрій', 'андрійко', 'енді'],
        ['юрій', 'юра', 'юрко'],
        ['віктор', 'вітя'],
        ['вікторія', 'віка', 'віта'],
        ['костянтин', 'костя', 'костік'],
        ['роман', 'рома', 'ромчик'],
        ['руслан', 'русік'],
        ['тимофій', 'тіма', 'тиміш'],
        ['матвій', 'матвійко'],
        ['назар', 'назарій', 'назік'],
        ['іллі', 'ілля', 'ілюша'],
        ['кирило', 'кіріл', 'кирил'],
        ['анастасія', 'настя', 'настуся', 'ася'],
        ['марія', 'маша', 'марічка', 'маруся'],
        ['дарья', 'дарина', 'дарія', 'даша', 'даруся'],
        ['катерина', 'катя', 'катруся', 'кетрін'],
        ['єлизавета', 'ліза', 'лиза'],
        ['анна', 'гануся', 'ганна', 'аня', 'нюта'],
        ['софія', 'соня', 'софійка'],
        ['олена', 'альона', 'лена', 'ленка'],
        ['наталія', 'наталя', 'наташа', 'наталка'],
        ['тетяна', 'таня', 'танюша'],
        ['оксана', 'ксюша', 'ксана'],
        ['ірина', 'іра', 'іруся'],
        ['юлія', 'юля', 'юлічка'],
        ['маргарита', 'ріта', 'рита'],
        ['вероніка', 'ніка'],
        ['василина', 'вася_ж'],
        ['василь', 'вася', 'василько'],
        ['валерія', 'лєра', 'лера'],
        ['уляна', 'уля'],
        ['христина', 'крістіна', 'кріс'],
        ['поліна', 'поля'],
        ['діана', 'діанка'],
        ['аліна', 'алінка'],
        ['каріна', 'карина'],
        ['мілана', 'милана', 'міла']
    ];

    const CANONICAL_NAME_MAP = new Map();
    NAME_EQUIVALENT_GROUPS.forEach((group, groupIdx) => {
        group.forEach(variant => {
            CANONICAL_NAME_MAP.set(variant, `grp_${groupIdx}`);
        });
    });

    // Спільні гендерно-нейтральні скорочення (Саша, Женя, Валя) — дозволяємо збіг як 1 бал, тільки коли прізвище теж збігається
    const GENDER_NEUTRAL_DIMINUTIVES = {
        'саша': ['олександр', 'олександра'],
        'женя': ['євген', 'євгеній', 'євгенія'],
        'валя': ['валентин', 'валентина'],
        'слава': ['вячеслав', 'владислав', 'ярослав', 'мирослав', 'мирослава', 'ярослава', 'владислава']
    };

    function cleanDisplayName(rawName) {
        return String(rawName || '')
            .replace(/\((?:ви|you|організатор зустрічі|meeting host|презентація|presentation)\)/gi, '')
            .replace(/\[[^\]]*\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function normalize(name) {
        const s = cleanDisplayName(name)
            .replace(/['`’‘ʼ´"]/g, '')
            .trim();

        const map = {
            'a': 'а', 'A': 'а',
            'B': 'в',
            'c': 'с', 'C': 'с',
            'e': 'е', 'E': 'е',
            'H': 'н',
            'i': 'і', 'I': 'і',
            'k': 'к', 'K': 'к',
            'M': 'м',
            'o': 'о', 'O': 'о',
            'p': 'р', 'P': 'р',
            'T': 'т',
            'x': 'х', 'X': 'х',
            'y': 'у', 'Y': 'у',
            'ґ': 'г', 'Ґ': 'г'
        };

        return s
            .replace(/[aBcCeHiIkMoOpTxXyYґҐ]/g, m => map[m] || m)
            .toLowerCase();
    }

    function splitNameWords(name) {
        return normalize(name)
            .split(/[\s.,()/\\|_-]+/)
            .filter(w => w.length > 0 && !/^\d+$/.test(w));
    }

    function isMaleFemaleCollision(w1, w2) {
        const shorter = w1.length <= w2.length ? w1 : w2;
        const longer = w1.length <= w2.length ? w2 : w1;
        if (shorter.length < 4) return false;
        return (
            longer === shorter + 'а' ||
            longer === shorter + 'я' ||
            longer === shorter + 'ія' ||
            longer === shorter + 'іна' ||
            longer === shorter + 'ина' ||
            longer === shorter + 'на'
        );
    }

    // Оцінка збігу двох слів ПІБ:
    // 2 — точний збіг або точний словниковий еквівалент імені (Влад === Владислав)
    // 1 — безпечний префіксний збіг або гендерно-нейтральне ім'я (Саша ~ Олександр/Олександра)
    // 0 — не збігаються
    function getWordMatchScore(w1, w2) {
        if (!w1 || !w2) return 0;
        if (w1 === w2) return 2;

        const g1 = CANONICAL_NAME_MAP.get(w1);
        const g2 = CANONICAL_NAME_MAP.get(w2);
        if (g1 && g2 && g1 === g2) {
            return 2;
        }

        if (
            (GENDER_NEUTRAL_DIMINUTIVES[w1] && GENDER_NEUTRAL_DIMINUTIVES[w1].includes(w2)) ||
            (GENDER_NEUTRAL_DIMINUTIVES[w2] && GENDER_NEUTRAL_DIMINUTIVES[w2].includes(w1))
        ) {
            return 1;
        }

        const minLen = Math.min(w1.length, w2.length);
        if (minLen < 3) return 0;

        if (w1.startsWith(w2) || w2.startsWith(w1)) {
            if (isMaleFemaleCollision(w1, w2)) {
                return 0;
            }
            return 1;
        }

        return 0;
    }

    // Універсальне зіставлення списку цільових рядків (напр. учні в NZ або Classroom)
    // зі словником джерела { sourceName: payload } та опційними псевдонімами { aliasNormalized: targetFullName }
    function matchRecordsToRows(targetItems, sourceMap, aliases = {}) {
        // targetItems: Array<{ id, name, ref }>
        // sourceMap: Object { [rawSourceName]: value }
        // Повертає: { matched: Map<ref, { value, sourceName }>, unmatchedSources: string[], unmatchedTargets: Array<{id, name, ref}> }
        const available = {};
        const normalizedAliasLookup = {};

        for (const [aliasKey, canonicalTarget] of Object.entries(aliases || {})) {
            if (aliasKey && canonicalTarget) {
                normalizedAliasLookup[normalize(aliasKey)] = normalize(canonicalTarget);
            }
        }

        for (const [k, v] of Object.entries(sourceMap || {})) {
            available[k] = v;
        }

        const matched = new Map();

        // Pass 0: Прямі псевдоніми (aliases), налаштовані вчителем (напр. нікнейм у Google Meet -> ПІБ учня)
        for (const item of targetItems) {
            const targetNorm = normalize(item.name);
            if (!targetNorm) continue;

            for (const srcName of Object.keys(available)) {
                const mappedTargetNorm = normalizedAliasLookup[normalize(srcName)];
                if (mappedTargetNorm && (mappedTargetNorm === targetNorm || targetNorm.includes(mappedTargetNorm) || mappedTargetNorm.includes(targetNorm))) {
                    matched.set(item.ref, { value: available[srcName], sourceName: srcName });
                    delete available[srcName];
                    break;
                }
            }
        }

        // Pass 1: Надійний збіг за >= 2 словами ПІБ (прізвище + ім'я у будь-якому порядку, включно зі скороченнями Влад/Владислав)
        const candidatePairs = [];
        targetItems.forEach((item, rowIndex) => {
            if (matched.has(item.ref)) return;
            const targetWords = splitNameWords(item.name);
            if (targetWords.length === 0) return;

            for (const srcName of Object.keys(available)) {
                const srcWords = splitNameWords(srcName);
                if (srcWords.length === 0) continue;

                let matchedWords = 0;
                let totalScore = 0;
                const usedSrc = new Set();

                for (const tw of targetWords) {
                    let bestIdx = -1;
                    let bestScore = 0;
                    for (let i = 0; i < srcWords.length; i++) {
                        if (!usedSrc.has(i)) {
                            const score = getWordMatchScore(tw, srcWords[i]);
                            if (score > bestScore) {
                                bestScore = score;
                                bestIdx = i;
                            }
                        }
                    }
                    if (bestIdx !== -1) {
                        matchedWords++;
                        totalScore += bestScore;
                        usedSrc.add(bestIdx);
                    }
                }

                if (matchedWords >= 2) {
                    candidatePairs.push({ item, rowIndex, srcName, matchedWords, totalScore });
                }
            }
        });

        candidatePairs.sort((a, b) => {
            if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
            if (b.matchedWords !== a.matchedWords) return b.matchedWords - a.matchedWords;
            return a.rowIndex - b.rowIndex;
        });

        for (const pair of candidatePairs) {
            if (!matched.has(pair.item.ref) && Object.prototype.hasOwnProperty.call(available, pair.srcName)) {
                matched.set(pair.item.ref, { value: available[pair.srcName], sourceName: pair.srcName });
                delete available[pair.srcName];
            }
        }

        // Pass 2: Однослівний унікальний збіг (напр. у Meet підписано лише унікальним прізвищем або рідкісним ім'ям)
        // або фонетичний збіг за приголосними (транслітерація / друкарська помилка)
        targetItems.forEach(item => {
            if (matched.has(item.ref)) return;
            const targetWords = splitNameWords(item.name);
            if (targetWords.length === 0) return;

            const oneMatchCandidates = [];
            for (const [srcName, val] of Object.entries(available)) {
                const srcWords = splitNameWords(srcName);
                let matchedWords = 0;
                for (const tw of targetWords) {
                    for (const sw of srcWords) {
                        if (getWordMatchScore(tw, sw) > 0) {
                            matchedWords++;
                            break;
                        }
                    }
                }
                if (matchedWords === 1) {
                    // Перевіряємо, щоб це однослівне співпадіння також було однозначним серед решти учнів класу
                    oneMatchCandidates.push({ srcName, val, words: srcWords });
                }
            }

            if (oneMatchCandidates.length === 1) {
                const candidate = oneMatchCandidates[0];
                // Додатковий захист: якщо в Meet лише ім'я (напр. "Олександр"), а в класі ще є інший незіставлений Олександр — не ризикуємо!
                let competingTargets = 0;
                for (const otherItem of targetItems) {
                    if (matched.has(otherItem.ref)) continue;
                    const otherWords = splitNameWords(otherItem.name);
                    let m = 0;
                    for (const ow of otherWords) {
                        for (const sw of candidate.words) {
                            if (getWordMatchScore(ow, sw) > 0) {
                                m++;
                                break;
                            }
                        }
                    }
                    if (m >= 1) competingTargets++;
                }

                if (competingTargets === 1) {
                    matched.set(item.ref, { value: candidate.val, sourceName: candidate.srcName });
                    delete available[candidate.srcName];
                }
            } else if (oneMatchCandidates.length > 1) {
                const getConsonants = s => s.replace(/[аеєиіїоуюяь]/g, '');
                for (const cand of oneMatchCandidates) {
                    let consMatches = 0;
                    for (const tw of targetWords) {
                        const twC = getConsonants(tw);
                        for (const sw of cand.words) {
                            const swC = getConsonants(sw);
                            if (twC.length >= 2 && swC.length >= 2 && (twC === swC || twC.startsWith(swC) || swC.startsWith(twC))) {
                                consMatches++;
                                break;
                            }
                        }
                    }
                    if (consMatches >= 2) {
                        matched.set(item.ref, { value: cand.val, sourceName: cand.srcName });
                        delete available[cand.srcName];
                        break;
                    }
                }
            }
        });

        const unmatchedTargets = targetItems.filter(item => !matched.has(item.ref));
        const unmatchedSources = Object.keys(available);

        return {
            matched,
            unmatchedSources,
            unmatchedTargets
        };
    }

    // Конвертація балу з довільної шкали (напр. 17, 20, 34, 40, 50) у цільову (напр. 12-бальну)
    function convertScore(rawScore, sourceMax, rawSettings = {}) {
        const settings = { ...DEFAULT_SCALE_SETTINGS, ...(rawSettings || {}) };
        const score = Number(rawScore);
        const max = Number(sourceMax);
        const targetMax = Math.max(1, Number(settings.targetMax) || 12);

        if (Number.isNaN(score) || Number.isNaN(max) || max <= 0) {
            return null;
        }

        const clampedScore = Math.max(0, Math.min(score, max));
        const percent = (clampedScore / max) * 100;

        if (clampedScore === 0) {
            return Math.max(0, Math.min(targetMax, Number(settings.minGradeForZero ?? 1)));
        }

        // Переведення завжди на користь учня: будь-який спірний дробовий бал округлюється вгору (Math.ceil)
        const exact = (clampedScore / max) * targetMax;
        // Віднімаємо мікродопуск 1e-9, щоб точні цілі значення (напр. 10/20 * 12 = 6.000000000000001) не ставали 7
        const result = Math.ceil(exact - 1e-9);

        const minPos = Math.max(0, Number(settings.minGradeForPositive ?? 1));
        return Math.max(minPos, Math.min(targetMax, result));
    }

    function escapeCsvField(field) {
        const str = String(field ?? '');
        if (str.includes(';') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
            return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
    }

    function formatMinutes(totalSeconds) {
        const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
        if (sec < 60) return '< 1 хв';
        return `${Math.round(sec / 60)} хв`;
    }

    window.EduHubShared = {
        DEFAULT_MON_THRESHOLDS,
        LOYAL_MON_THRESHOLDS,
        DEFAULT_SCALE_SETTINGS,
        cleanDisplayName,
        normalize,
        splitNameWords,
        getWordMatchScore,
        matchRecordsToRows,
        convertScore,
        escapeCsvField,
        formatMinutes
    };
}
