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
    const candidates = [process.env.CHROME_PATH];
    if (process.platform === 'win32') {
        const programRoots = [
            process.env.PROGRAMFILES,
            process.env['PROGRAMFILES(X86)'],
            process.env['ProgramFiles(x86)'],
            process.env.LOCALAPPDATA
        ].filter(Boolean);
        for (const root of programRoots) {
            candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
            candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
        }
    } else if (process.platform === 'darwin') {
        candidates.push(
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        );
    } else {
        candidates.push(
            '/opt/google/chrome/chrome',
            '/usr/local/bin/chromium',
            '/usr/local/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable'
        );
    }
    for (const candidate of candidates.filter(Boolean)) {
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

async function openApp(context, pageErrors) {
    const page = await context.newPage();
    if (pageErrors) page.on('pageerror', error => pageErrors.push(String(error)));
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

async function waitForNetworkProbeIdle(page, timeout = 3000) {
    await page.waitForFunction(() => !examState.networkPaused && !examNetworkProbeInFlight, null, { timeout });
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
        await waitForNetworkProbeIdle(page);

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
        /chuangxindui-exam-system/,
        /window\.chrome\b/,
        /window\.require\b/,
        /process\.versions/,
        /window\.__TAURI__/,
        /window\.__ELECTRON__/,
        /addEventListener\(\s*['"]message/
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

test('页面卸载立即保存：节流窗口内离开页面仍写入最新答案', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(2).click();
        await page.goto(`${baseUrl}/blank.html`, { waitUntil: 'load' });

        const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), SNAPSHOT_KEY);
        assert.equal(saved.answers[0], 2);
        assert.equal(saved.currentQuestion, 0);
        assert.equal(typeof saved.savedAt, 'string');

        page = await openApp(context);
        await page.waitForSelector('#exam-page.active');
        const restored = await page.evaluate(() => ({
            answers: examState.answers.slice(0, 2),
            selected: document.querySelector('.option.selected')?.textContent || ''
        }));
        assert.deepEqual(restored.answers, [2, null]);
        assert.match(restored.selected, /^C\./);
    } finally {
        await context.close();
    }
});

test('手动暂停：冻结计时与作答，断网恢复后仍停留在手动暂停', async () => {
    const context = await createContext({ healthCheckMs: 80 });
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#exam-pause-btn').click();
        await page.waitForSelector('#pause-overlay');
        const pausedSnapshot = await waitForSnapshot(page, s =>
            s.paused === true && s.manualPaused === true && s.networkPaused === false
        );
        assert.equal(pausedSnapshot.timeRemaining, await page.evaluate(() => examState.timeRemaining));
        const frozen = pausedSnapshot.timeRemaining;
        assert.equal(await page.evaluate(() => examState.timerInterval), null);

        await page.evaluate(() => {
            document.querySelectorAll('#options-container .option')[1].click();
        });
        assert.equal(await page.evaluate(() => examState.answers[0]), null, '手动暂停时作答必须被冻结');
        assert.equal(await page.locator('#text-answer').isDisabled(), true);
        assert.equal(await page.locator('#next-question-btn').isDisabled(), true);

        await page.waitForTimeout(1100);
        assert.equal(await page.evaluate(() => examState.timeRemaining), frozen, '手动暂停期间计时必须冻结');

        await context.setOffline(true);
        await page.waitForFunction(() => {
            const overlay = document.getElementById('pause-overlay');
            return examState.networkPaused === true && overlay &&
                /网络/.test(overlay.querySelector('h2')?.textContent || '');
        }, null, { timeout: 5000 });
        assert.equal(await page.evaluate(() => examState.paused), true);
        assert.equal(await page.evaluate(() => examState.timeRemaining), frozen);

        await context.setOffline(false);
        await page.waitForFunction(() => {
            const overlay = document.getElementById('pause-overlay');
            return examState.networkPaused === false && examState.manualPaused === true &&
                overlay && !/网络/.test(overlay.querySelector('h2')?.textContent || '');
        }, null, { timeout: 6000 });
        const afterOnline = await page.evaluate(() => ({
            paused: examState.paused,
            manualPaused: examState.manualPaused,
            networkPaused: examState.networkPaused,
            timer: examState.timerInterval,
            timeRemaining: examState.timeRemaining
        }));
        assert.equal(afterOnline.paused, true);
        assert.equal(afterOnline.manualPaused, true);
        assert.equal(afterOnline.networkPaused, false);
        assert.equal(afterOnline.timer, null);
        await page.waitForTimeout(1000);
        assert.equal(await page.evaluate(() => examState.timeRemaining), frozen, '网络恢复后仍应保持手动暂停');

        await page.locator('#resume-exam-btn').click();
        await page.waitForSelector('#pause-overlay', { state: 'detached' });
        await waitForSnapshot(page, s => s.paused === false && s.manualPaused === false && s.networkPaused === false);
        await page.waitForTimeout(1150);
        const afterResume = await page.evaluate(() => examState.timeRemaining);
        assert.ok(afterResume < frozen, `继续手动暂停后应恢复计时，实际 ${afterResume}`);
    } finally {
        await context.close();
    }
});

test('网络探测竞态：浏览器离线时进行中的探测返回成功也不得解除暂停', async () => {
    probeOk = true;
    const context = await createContext({ retryMs: 60000 });
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await waitForNetworkProbeIdle(page);

        await page.evaluate(() => {
            window.__probeResolvers = [];
            window.__EXAM_NETWORK_PROBE__ = () => new Promise(resolve => {
                window.__probeResolvers.push(resolve);
            });
            refreshExamNetworkState();
        });
        await page.waitForFunction(() => window.__probeResolvers && window.__probeResolvers.length === 1);

        await context.setOffline(true);
        await page.waitForSelector('#pause-overlay', { timeout: 5000 });
        await waitForSnapshot(page, s => s.paused === true && s.networkPaused === true);
        const frozen = await page.evaluate(() => examState.timeRemaining);

        await page.evaluate(() => {
            window.__probeResolvers.shift()(true);
        });
        await page.waitForTimeout(300);
        const afterStaleProbe = await page.evaluate(() => ({
            paused: examState.paused,
            networkPaused: examState.networkPaused,
            timer: examState.timerInterval,
            timeRemaining: examState.timeRemaining,
            overlay: !!document.getElementById('pause-overlay')
        }));
        assert.equal(afterStaleProbe.paused, true, '离线时旧探测成功不得解除暂停');
        assert.equal(afterStaleProbe.networkPaused, true);
        assert.equal(afterStaleProbe.timer, null);
        assert.equal(afterStaleProbe.overlay, true);
        assert.ok(afterStaleProbe.timeRemaining <= frozen);

        await page.evaluate(() => {
            delete window.__EXAM_NETWORK_PROBE__;
        });
        await context.setOffline(false);
        await page.waitForSelector('#pause-overlay', { state: 'detached', timeout: 6000 });
        await waitForSnapshot(page, s => s.paused === false && s.networkPaused === false);
        await page.waitForTimeout(1150);
        assert.ok(await page.evaluate(() => examState.timeRemaining) < frozen, '恢复在线后应继续计时');
    } finally {
        probeOk = true;
        await context.close();
    }
});

test('旧 schema/题库变化：不匹配快照清理且不恢复不交卷，可从有效备份回退', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        const raw = await page.evaluate(key => localStorage.getItem(key), SNAPSHOT_KEY);
        await page.close();

        await withBlankPage(context, async blank => {
            await blank.evaluate(keys => {
                keys.slice(0, 3).forEach(key => localStorage.removeItem(key));
            }, [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        });

        const pageErrors = [];
        page = await openApp(context, pageErrors);
        await page.waitForSelector('#home-page.active');

        const variants = [
            { name: 'schemaVersion 旧版本', mutate: s => { s.schemaVersion = 0; } },
            { name: 'schemaVersion 缺失', mutate: s => { delete s.schemaVersion; } },
            { name: 'questionBankVersion 变化', mutate: s => { s.questionBankVersion = 0; } },
            { name: '考试标题变化', mutate: s => { s.examTitle = '旧版考试标题'; } },
            { name: '考试时长变化', mutate: s => { s.timeLimit = 3600; } },
            { name: '答案越界', mutate: s => { s.answers[0] = 99; } }
        ];
        for (const variant of variants) {
            const mutated = JSON.parse(raw);
            variant.mutate(mutated);
            await page.evaluate(({ current, backup }) => {
                localStorage.setItem('innovationTeamExamSnapshot', current);
                localStorage.setItem('innovationTeamExamSnapshotBackup', backup);
                localStorage.removeItem('innovationTeamExamSnapshotPending');
            }, { current: JSON.stringify(mutated), backup: JSON.stringify(mutated) });
            pageErrors.length = 0;
            await page.reload({ waitUntil: 'load' });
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
            assert.equal(state.current, null, `${variant.name}: 当前快照应清理`);
            assert.equal(state.backup, null, `${variant.name}: 备份快照应清理`);
            assert.equal(state.pending, null);
            assert.equal(state.examActive, false, `${variant.name}: 不应恢复考试页`);
            assert.equal(state.resultActive, false, `${variant.name}: 不应自动交卷`);
            assert.equal(state.history, 0);
            assert.equal(state.status, false);
            assert.deepEqual(pageErrors, [], `${variant.name}: 不应出现页面异常`);
        }

        const invalidCurrent = JSON.parse(raw);
        invalidCurrent.schemaVersion = 0;
        await page.evaluate(({ bad, good }) => {
            localStorage.setItem('innovationTeamExamSnapshot', bad);
            localStorage.setItem('innovationTeamExamSnapshotBackup', good);
            localStorage.removeItem('innovationTeamExamSnapshotPending');
        }, { bad: JSON.stringify(invalidCurrent), good: raw });
        pageErrors.length = 0;
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#exam-page.active');
        const restored = await page.evaluate(() => ({
            answers: examState.answers.slice(0, 2),
            currentQuestion: examState.currentQuestion,
            currentRaw: localStorage.getItem('innovationTeamExamSnapshot'),
            pending: localStorage.getItem('innovationTeamExamSnapshotPending')
        }));
        assert.deepEqual(restored.answers, [1, null]);
        assert.equal(restored.currentQuestion, 0);
        assert.equal(JSON.parse(restored.currentRaw).schemaVersion, 1);
        assert.equal(restored.pending, null);
        assert.deepEqual(pageErrors, []);
    } finally {
        await context.close();
    }
});

test('旧版字段兼容：数字 savedAt 与缺省暂停字段可恢复为手动暂停', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        const raw = await page.evaluate(key => localStorage.getItem(key), SNAPSHOT_KEY);
        await page.close();

        const legacy = JSON.parse(raw);
        delete legacy.manualPaused;
        delete legacy.networkPaused;
        delete legacy.startTime;
        legacy.paused = true;
        legacy.timeRemaining = 123;
        legacy.savedAt = Date.now() - 60 * 1000;

        await withBlankPage(context, async blank => {
            await blank.evaluate(({ legacyRaw, keys }) => {
                localStorage.setItem(keys[0], legacyRaw);
                localStorage.removeItem(keys[1]);
                localStorage.removeItem(keys[2]);
            }, { legacyRaw: JSON.stringify(legacy), keys: [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY] });
        });

        page = await openApp(context);
        await page.waitForSelector('#exam-page.active');
        await page.waitForSelector('#pause-overlay');
        const restored = await page.evaluate(() => ({
            answers: examState.answers.slice(0, 2),
            paused: examState.paused,
            manualPaused: examState.manualPaused,
            networkPaused: examState.networkPaused,
            timer: examState.timerInterval,
            timeRemaining: examState.timeRemaining,
            heading: document.querySelector('#pause-overlay h2')?.textContent || '',
            currentSnapshot: JSON.parse(localStorage.getItem('innovationTeamExamSnapshot'))
        }));
        assert.deepEqual(restored.answers, [1, null]);
        assert.equal(restored.paused, true);
        assert.equal(restored.manualPaused, true);
        assert.equal(restored.networkPaused, false);
        assert.equal(restored.timer, null);
        assert.equal(restored.timeRemaining, 123);
        assert.match(restored.heading, /考试已暂停/);
        assert.equal(restored.currentSnapshot.manualPaused, true);
        assert.equal(restored.currentSnapshot.networkPaused, false);
        assert.equal(typeof restored.currentSnapshot.savedAt, 'string');
    } finally {
        await context.close();
    }
});

test('快照暂存键清理：仅遗留 Pending 或恢复有效快照后都不残留', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        const raw = await page.evaluate(key => localStorage.getItem(key), SNAPSHOT_KEY);
        await page.close();

        await withBlankPage(context, async blank => {
            await blank.evaluate(({ pendingRaw, keys }) => {
                localStorage.removeItem(keys[0]);
                localStorage.removeItem(keys[1]);
                localStorage.setItem(keys[2], pendingRaw);
            }, { pendingRaw: raw, keys: [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY] });
        });

        page = await openApp(context);
        await page.waitForSelector('#home-page.active');
        let keysState = await readKeys(page);
        assert.equal(keysState.current, null);
        assert.equal(keysState.backup, null);
        assert.equal(keysState.pending, null, '仅遗留 Pending 时应清理，不恢复');

        await page.evaluate(({ current, keys }) => {
            localStorage.setItem(keys[0], current);
            localStorage.setItem(keys[2], current);
        }, { current: raw, keys: [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY] });
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#exam-page.active');
        keysState = await readKeys(page);
        assert.equal(keysState.pending, null, '恢复有效快照后应清理遗留 Pending');
        assert.ok(keysState.current);
    } finally {
        await context.close();
    }
});

test('时间到自动交卷：清理快照并保留成绩记录', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        await page.evaluate(() => {
            examState.timeRemaining = 1;
        });
        await page.waitForSelector('#result-page.active', { timeout: 5000 });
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

test('暂停浮层放弃：清除快照且不记成绩/完成/缺考', async () => {
    const context = await createContext();
    try {
        const page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        await page.locator('#exam-pause-btn').click();
        await page.waitForSelector('#pause-overlay');
        await waitForSnapshot(page, s => s.paused === true && s.manualPaused === true);

        await page.locator('#pause-abandon-btn').click();
        await page.waitForSelector('#home-page.active');
        const state = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            history: userData.examHistory.length,
            completedExams: userData.completedExams,
            status: userData.examStatus.main,
            wrongQuestions: userData.wrongQuestions.length,
            examProgress: userData.examProgress
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(state.current, null);
        assert.equal(state.backup, null);
        assert.equal(state.pending, null);
        assert.equal(state.history, 0);
        assert.equal(state.completedExams, 0);
        assert.equal(state.status, false);
        assert.equal(state.wrongQuestions, 0);
        assert.equal(state.examProgress.currentExam, null);
    } finally {
        await context.close();
    }
});

test('过期优先：timeRemaining=0 的过期快照清理而不交卷', async () => {
    const context = await createContext();
    try {
        let page = await openApp(context);
        await startMainExam(page);
        await page.locator('#options-container .option').nth(1).click();
        await waitForSnapshot(page, s => s.answers[0] === 1);
        await page.close();

        await withBlankPage(context, async blank => {
            await blank.evaluate(() => {
                const snap = JSON.parse(localStorage.getItem('innovationTeamExamSnapshot'));
                snap.timeRemaining = 0;
                snap.savedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
                snap.paused = false;
                snap.manualPaused = false;
                snap.networkPaused = false;
                localStorage.setItem('innovationTeamExamSnapshot', JSON.stringify(snap));
            });
        });

        page = await openApp(context);
        await page.waitForSelector('#home-page.active');
        const state = await page.evaluate(keys => ({
            current: localStorage.getItem(keys[0]),
            backup: localStorage.getItem(keys[1]),
            pending: localStorage.getItem(keys[2]),
            resultActive: document.getElementById('result-page').classList.contains('active'),
            history: userData.examHistory.length,
            status: userData.examStatus.main
        }), [SNAPSHOT_KEY, BACKUP_KEY, PENDING_KEY]);
        assert.equal(state.current, null);
        assert.equal(state.backup, null);
        assert.equal(state.pending, null);
        assert.equal(state.resultActive, false);
        assert.equal(state.history, 0);
        assert.equal(state.status, false);
    } finally {
        await context.close();
    }
});
