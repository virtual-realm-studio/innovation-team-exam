import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SNAPSHOT_KEY = 'innovationTeamExamSnapshot';
const BACKUP_KEY = 'innovationTeamExamSnapshotBackup';
const PENDING_KEY = 'innovationTeamExamSnapshotPending';

let server;
let browser;
let baseUrl;
let probeOk = true;

function findChromeExecutable() {
    const candidates = [
        process.env.CHROME_PATH,
        '/opt/google/chrome/chrome',
        '/usr/local/bin/chromium',
        '/usr/local/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable'
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
}

before(async () => {
    server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
            return;
        }
        if (reqUrl.pathname === '/favicon.ico') {
            res.writeHead(200, { 'Content-Type': 'image/x-icon' });
            res.end(fs.readFileSync(path.join(ROOT, 'favicon.ico')));
            return;
        }
        if (reqUrl.pathname === '/probe') {
            if (probeOk) {
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('ok');
            } else {
                res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('unavailable');
            }
            return;
        }
        if (reqUrl.pathname === '/blank.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!DOCTYPE html><html><body>blank</body></html>');
            return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({
        executablePath: findChromeExecutable(),
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
});

after(async () => {
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
});

async function createContext(config = {}) {
    const context = await browser.newContext();
    await context.route('**/*', route => {
        const url = route.request().url();
        if (url.startsWith(baseUrl)) return route.continue();
        return route.abort();
    });
    await context.addInitScript(cfg => {
        window.__EXAM_NETWORK_CONFIG__ = cfg;
    }, Object.assign({
        probeUrl: '/probe',
        timeoutMs: 500,
        retryMs: 80,
        healthCheckMs: 0
    }, config));
    return context;
}

async function openApp(context) {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => {
        const overlay = document.getElementById('loading-overlay');
        return document.readyState === 'complete' && (!overlay || overlay.style.display === 'none' || overlay.style.display === '');
    }, null, { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
        window.confirm = () => true;
        window.alert = () => {};
        if (!document.querySelector('#exam-list .exam-card')) {
            renderExamList();
            updateCoinDisplay();
        }
    });
    return page;
}

async function withBlankPage(context, fn) {
    const blank = await context.newPage();
    await blank.goto(`${baseUrl}/blank.html`, { waitUntil: 'load' });
    try {
        await fn(blank);
    } finally {
        await blank.close();
    }
}

async function readSnapshot(page) {
    return page.evaluate(key => {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    }, SNAPSHOT_KEY);
}

async function waitForSnapshot(page, predicate, timeout = 4000) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeout) {
        last = await readSnapshot(page);
        if (last && predicate(last)) return last;
        await page.waitForTimeout(30);
    }
    throw new Error(`等待快照超时，最后快照: ${JSON.stringify(last)}`);
}

async function readKeys(page) {
    return page.evaluate(keys => ({
        current: localStorage.getItem(keys[0]),
        backup: localStorage.getItem(keys[1]),
        pending: localStorage.getItem(keys[2])
    }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
}

async function startMainExam(page) {
    await page.locator('#exam-list .exam-card .btn').first().click();
    await page.waitForSelector('#exam-info-page.active');
    await page.locator('#begin-exam-btn').click();
    await page.waitForSelector('#exam-page.active');
    const snapshot = await waitForSnapshot(page, s => s.examId === 'main' && Array.isArray(s.answers));
    return snapshot;
}

test('刷新恢复：恢复答案、当前题号、标记题和剩余时间', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await page.locator('#next-question-btn').click();
        await page.locator('#options-container .option').nth(2).click();
        await page.locator('#mark-question-btn').click();

        const saved = await waitForSnapshot(page, s =>
            s.currentQuestion === 1 && s.answers[0] === 1 && s.answers[1] === 2 &&
            s.markedQuestions.main_1 === true && s.completed === false && s.abandoned === false
        );

        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#exam-page.active');
        await page.waitForTimeout(100);
        const restored = await page.evaluate(() => ({
            currentQuestion: examState.currentQuestion,
            answers: examState.answers.slice(0, 3),
            timeRemaining: examState.timeRemaining,
            marked: !!userData.markedQuestions.main_1,
            navMarked: document.querySelectorAll('.question-btn.marked').length,
            selected: document.querySelector('.option.selected')?.textContent || '',
            overlay: !!document.getElementById('pause-overlay')
        }));
        assert.equal(restored.currentQuestion, 1);
        assert.deepEqual(restored.answers, [1, 2, null]);
        assert.equal(restored.marked, true);
        assert.equal(restored.navMarked, 1);
        assert.match(restored.selected, /^C\./);
        assert.equal(restored.overlay, false);
        assert.ok(restored.timeRemaining <= saved.timeRemaining, '恢复后剩余时间不应超过快照');
        assert.ok(restored.timeRemaining >= saved.timeRemaining - 3, '恢复后仅按正常计时继续');
    } finally {
        await context.close();
    }
});

test('卸载保存：答题后立即刷新仍能恢复最新答案', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#exam-page.active');
        const restored = await page.evaluate(() => ({
            answers: examState.answers.slice(0, 2),
            selected: document.querySelector('.option.selected')?.textContent || ''
        }));
        assert.deepEqual(restored.answers, [1, null]);
        assert.match(restored.selected, /^B\./);
    } finally {
        await context.close();
    }
});

test('重开恢复：关闭后重新打开恢复，不按墙钟扣时，手动暂停状态持久化', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await page.locator('#next-question-btn').click();
        await page.locator('#options-container .option').nth(2).click();
        await page.locator('#mark-question-btn').click();
        await waitForSnapshot(page, s =>
            s.currentQuestion === 1 && s.answers[0] === 1 && s.answers[1] === 2 && s.markedQuestions.main_1 === true
        );
        await page.close();

        await withBlankPage(context, async blank => {
            await blank.evaluate(() => {
                const raw = localStorage.getItem('innovationTeamExamSnapshot');
                const snap = JSON.parse(raw);
                snap.savedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
                snap.timeRemaining = 700;
                snap.paused = true;
                snap.manualPaused = true;
                snap.networkPaused = false;
                localStorage.setItem('innovationTeamExamSnapshot', JSON.stringify(snap));
            });
        });

        page = await openApp(context);
        await page.waitForSelector('#exam-page.active');
        await page.waitForSelector('#pause-overlay');
        const restored = await page.evaluate(() => ({
            currentQuestion: examState.currentQuestion,
            answers: examState.answers.slice(0, 3),
            timeRemaining: examState.timeRemaining,
            marked: !!userData.markedQuestions.main_1,
            paused: examState.paused,
            manualPaused: examState.manualPaused,
            timer: examState.timerInterval,
            pauseTime: document.getElementById('pause-time')?.textContent,
            resultActive: document.getElementById('result-page').classList.contains('active'),
            historyLength: userData.examHistory.length,
            completed: examState.completed
        }));
        assert.equal(restored.currentQuestion, 1);
        assert.deepEqual(restored.answers, [1, 2, null]);
        assert.equal(restored.marked, true);
        assert.equal(restored.paused, true);
        assert.equal(restored.manualPaused, true);
        assert.equal(restored.timer, null);
        assert.equal(restored.timeRemaining, 700);
        assert.equal(restored.pauseTime, '11:40');
        assert.equal(restored.resultActive, false);
        assert.equal(restored.historyLength, 0);
        assert.equal(restored.completed, false);

        await page.waitForTimeout(1200);
        assert.equal(await page.evaluate(() => examState.timeRemaining), 700, '暂停期间计时必须冻结');
        assert.equal(await page.locator('#pause-time').textContent(), '11:40');

        await page.locator('#resume-exam-btn').click();
        await page.waitForSelector('#pause-overlay', { state: 'detached' });
        await waitForSnapshot(page, s => s.paused === false && s.manualPaused === false);
        await page.waitForTimeout(1200);
        const afterResume = await page.evaluate(() => examState.timeRemaining);
        assert.ok(afterResume < 700 && afterResume >= 696, `继续后应计时，实际 ${afterResume}`);
    } finally {
        await context.close();
    }
});

test('断网暂停恢复：冻结计时和作答，恢复后继续', async () => {
    const context = await createContext({ healthCheckMs: 100 });
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await waitForSnapshot(page, s => s.examId === 'main');
        const initialRemaining = await page.evaluate(() => examState.timeRemaining);

        await context.setOffline(true);
        await page.waitForSelector('#pause-overlay', { timeout: 5000 });
        await waitForSnapshot(page, s => s.paused === true && s.networkPaused === true);
        const frozen = await page.evaluate(() => ({
            timeRemaining: examState.timeRemaining,
            timer: examState.timerInterval,
            networkPaused: examState.networkPaused,
            paused: examState.paused,
            overlayText: document.getElementById('pause-overlay')?.textContent || ''
        }));
        assert.equal(frozen.networkPaused, true);
        assert.equal(frozen.paused, true);
        assert.equal(frozen.timer, null);
        assert.ok(frozen.overlayText.includes('网络'));
        assert.ok(frozen.timeRemaining <= initialRemaining);

        await page.evaluate(() => {
            document.querySelectorAll('#options-container .option')[0].click();
        });
        assert.equal(await page.evaluate(() => examState.answers[0]), null, '暂停时作答必须被冻结');

        await page.waitForTimeout(1200);
        assert.equal(await page.evaluate(() => examState.timeRemaining), frozen.timeRemaining, '断网暂停期间计时必须冻结');
        const pausedSnapshot = await readSnapshot(page);
        assert.equal(pausedSnapshot.paused, true);
        assert.equal(pausedSnapshot.networkPaused, true);
        assert.equal(pausedSnapshot.timeRemaining, frozen.timeRemaining);

        await context.setOffline(false);
        await page.waitForSelector('#pause-overlay', { state: 'detached', timeout: 6000 });
        await waitForSnapshot(page, s => s.paused === false && s.networkPaused === false);
        await page.locator('#options-container .option').nth(0).click();
        await waitForSnapshot(page, s => s.answers[0] === 0);
        await page.waitForTimeout(1200);
        const afterResume = await page.evaluate(() => examState.timeRemaining);
        assert.ok(afterResume < frozen.timeRemaining, '网络恢复后计时继续');
    } finally {
        await context.close();
    }
});

test('可控考试源探测：探测失败暂停，重试成功后继续', async () => {
    const context = await createContext({ retryMs: 60000 });
    try {
        probeOk = true;
        const page = await openApp(context);
        await startMainExam(page);
        await waitForSnapshot(page, s => s.examId === 'main');

        probeOk = false;
        await page.evaluate(() => refreshExamNetworkState());
        await page.waitForSelector('#pause-overlay');
        await waitForSnapshot(page, s => s.networkPaused === true && s.paused === true);
        const frozenRemaining = await page.evaluate(() => examState.timeRemaining);
        await page.waitForTimeout(1100);
        assert.equal(await page.evaluate(() => examState.timeRemaining), frozenRemaining);

        probeOk = true;
        await page.locator('#retry-network-btn').click();
        await page.waitForSelector('#pause-overlay', { state: 'detached', timeout: 5000 });
        await waitForSnapshot(page, s => s.networkPaused === false && s.paused === false);
        await page.waitForTimeout(1200);
        assert.ok(await page.evaluate(() => examState.timeRemaining) < frozenRemaining);
    } finally {
        probeOk = true;
        await context.close();
    }
});

test('24 小时过期：删除快照且不恢复、不交卷', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        await page.close();

        await withBlankPage(context, async blank => {
            await blank.evaluate(() => {
                const raw = localStorage.getItem('innovationTeamExamSnapshot');
                const snap = JSON.parse(raw);
                snap.savedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
                localStorage.setItem('innovationTeamExamSnapshot', JSON.stringify(snap));
            });
        });

        page = await openApp(context);
        await page.waitForSelector('#home-page.active');
        const state = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            examActive: document.getElementById('exam-page').classList.contains('active'),
            resultActive: document.getElementById('result-page').classList.contains('active'),
            history: userData.examHistory.length,
            completedExams: userData.completedExams,
            status: userData.examStatus.main,
            examProgress: userData.examProgress
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(state.current, null);
        assert.equal(state.backup, null);
        assert.equal(state.pending, null);
        assert.equal(state.examActive, false);
        assert.equal(state.resultActive, false);
        assert.equal(state.history, 0);
        assert.equal(state.completedExams, 0);
        assert.equal(state.status, false);
        assert.equal(state.examProgress.currentExam, null);
    } finally {
        await context.close();
    }
});

test('交卷清理：正常交卷清除快照并保留成绩记录', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);

        await page.evaluate(() => submitExam());
        await page.waitForSelector('#result-page.active');
        const state = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            history: userData.examHistory.length,
            completedExams: userData.completedExams,
            status: userData.examStatus.main
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(state.current, null);
        assert.equal(state.backup, null);
        assert.equal(state.pending, null);
        assert.equal(state.history, 1);
        assert.equal(state.completedExams, 1);
        assert.equal(state.status, true);
    } finally {
        await context.close();
    }
});

test('快照 timeRemaining=0：重开按时间到交卷并清理', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        await page.close();

        await withBlankPage(context, async blank => {
            await blank.evaluate(() => {
                const raw = localStorage.getItem('innovationTeamExamSnapshot');
                const snap = JSON.parse(raw);
                snap.timeRemaining = 0;
                snap.savedAt = new Date().toISOString();
                snap.paused = false;
                snap.manualPaused = false;
                snap.networkPaused = false;
                localStorage.setItem('innovationTeamExamSnapshot', JSON.stringify(snap));
            });
        });

        page = await openApp(context);
        await page.waitForSelector('#result-page.active');
        const state = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            history: userData.examHistory.length,
            completedExams: userData.completedExams,
            status: userData.examStatus.main,
            score: userData.examHistory[0]?.score
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(state.current, null);
        assert.equal(state.backup, null);
        assert.equal(state.pending, null);
        assert.equal(state.history, 1);
        assert.equal(state.completedExams, 1);
        assert.equal(state.status, true);
        assert.equal(state.score, 5);
    } finally {
        await context.close();
    }
});

test('放弃本次考试：清快照，不记成绩/完成/缺考', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);

        await page.locator('#abandon-exam-btn').click();
        await page.waitForSelector('#home-page.active');
        const state = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            history: userData.examHistory.length,
            completedExams: userData.completedExams,
            status: userData.examStatus.main,
            wrongQuestions: userData.wrongQuestions.length,
            studyTime: userData.profile.studyTime,
            coins: userData.coins,
            examProgress: userData.examProgress
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(state.current, null);
        assert.equal(state.backup, null);
        assert.equal(state.pending, null);
        assert.equal(state.history, 0);
        assert.equal(state.completedExams, 0);
        assert.equal(state.status, false);
        assert.equal(state.wrongQuestions, 0);
        assert.equal(state.studyTime, 0);
        assert.equal(state.coins, 80);
        assert.equal(state.examProgress.currentExam, null);

        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#home-page.active');
        assert.equal(await page.evaluate(key => localStorage.getItem(key), SNAPSHOT_KEY), null);
    } finally {
        await context.close();
    }
});

test('快照损坏：回退上一份有效备份，两者都损坏时清理且不恢复', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        await page.waitForTimeout(350);
        await page.locator('#next-question-btn').click();
        await waitForSnapshot(page, s => s.currentQuestion === 1 && s.answers[0] === 1);

        const backup = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), BACKUP_KEY);
        assert.equal(backup.currentQuestion, 0);
        assert.equal(backup.answers[0], 1);

        await page.evaluate(() => {
            examState.inProgress = false;
            if (examSnapshotSaveTimer) {
                clearTimeout(examSnapshotSaveTimer);
                examSnapshotSaveTimer = null;
            }
            localStorage.setItem('innovationTeamExamSnapshot', '{broken-json');
        });
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#exam-page.active');

        const restored = await page.evaluate(() => ({
            currentQuestion: examState.currentQuestion,
            answers: examState.answers.slice(0, 2),
            selected: document.querySelector('.option.selected')?.textContent || '',
            currentRaw: localStorage.getItem('innovationTeamExamSnapshot'),
            backupRaw: localStorage.getItem('innovationTeamExamSnapshotBackup')
        }));
        assert.equal(restored.currentQuestion, 0);
        assert.deepEqual(restored.answers, [1, null]);
        assert.match(restored.selected, /^B\./);
        const repaired = JSON.parse(restored.currentRaw);
        assert.equal(repaired.currentQuestion, 0);
        assert.equal(repaired.answers[0], 1);
        assert.ok(JSON.parse(restored.backupRaw));

        const pageErrors = [];
        page.on('pageerror', error => pageErrors.push(String(error)));
        await page.evaluate(() => {
            examState.inProgress = false;
            if (examSnapshotSaveTimer) {
                clearTimeout(examSnapshotSaveTimer);
                examSnapshotSaveTimer = null;
            }
            localStorage.setItem('innovationTeamExamSnapshot', 'not-json');
            localStorage.setItem('innovationTeamExamSnapshotBackup', '{"schemaVersion":999}');
        });
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#home-page.active');
        const afterBothBad = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            examActive: document.getElementById('exam-page').classList.contains('active'),
            history: userData.examHistory.length
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(afterBothBad.current, null);
        assert.equal(afterBothBad.backup, null);
        assert.equal(afterBothBad.pending, null);
        assert.equal(afterBothBad.examActive, false);
        assert.equal(afterBothBad.history, 0);
        assert.deepEqual(pageErrors, []);
    } finally {
        await context.close();
    }
});

test('已完成或已放弃的快照在加载时清理且不恢复、不交卷', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        const raw = await page.evaluate(key => localStorage.getItem(key), SNAPSHOT_KEY);
        await page.close();

        for (const flag of ['completed', 'abandoned']) {
            await withBlankPage(context, async blank => {
                await blank.evaluate(({ raw, flag }) => {
                    const snap = JSON.parse(raw);
                    snap[flag] = true;
                    localStorage.setItem('innovationTeamExamSnapshot', JSON.stringify(snap));
                    localStorage.setItem('innovationTeamExamSnapshotBackup', JSON.stringify(snap));
                }, { raw, flag });
            });
            page = await openApp(context);
            await page.waitForSelector('#home-page.active');
            const state = await page.evaluate(keys => ({
                current: localStorage.getItem(keys[0]),
                backup: localStorage.getItem(keys[1]),
                pending: localStorage.getItem(keys[2]),
                examActive: document.getElementById('exam-page').classList.contains('active'),
                resultActive: document.getElementById('result-page').classList.contains('active'),
                history: userData.examHistory.length,
                status: userData.examStatus.main
            }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
            assert.equal(state.current, null, `${flag} 快照应被清理`);
            assert.equal(state.backup, null, `${flag} 备份应被清理`);
            assert.equal(state.pending, null);
            assert.equal(state.examActive, false);
            assert.equal(state.resultActive, false);
            assert.equal(state.history, 0);
            assert.equal(state.status, false);
            await page.close();
        }
    } finally {
        await context.close();
    }
});

test('无客户端依赖：源码无客户端桥接且普通浏览器可独立使用', async () => {
    const source = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const forbidden = [
        /postMessage\s*\(/,
        /ipcRenderer/,
        /contextBridge/,
        /window\.electron/,
        /electronAPI/,
        /navigator\.userAgent/,
        /__EXAM_CLIENT__/,
        /window\.examClient/,
        /chuangxindui-exam-system/
    ];
    for (const pattern of forbidden) {
        assert.equal(pattern.test(source), false, `页面不应包含客户端依赖: ${pattern}`);
    }

    const context = await createContext();
    try {
        const page = await openApp(context);
        assert.equal(await page.evaluate(() => typeof window.__EXAM_CLIENT__), 'undefined');
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        const snapshot = await waitForSnapshot(page, s => s.answers[0] === 1);
        assert.equal(snapshot.schemaVersion, 1);
        assert.equal(snapshot.examId, 'main');
        assert.equal(snapshot.questionBankVersion, 1);
        assert.equal(snapshot.timeLimit, 5400);
        assert.equal(typeof snapshot.savedAt, 'string');
        assert.equal(typeof snapshot.paused, 'boolean');
    } finally {
        await context.close();
    }
});
