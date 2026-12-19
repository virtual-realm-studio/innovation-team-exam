# innovation-team-exam

创新队考核页面（单文件 `index.html`）。静态托管在 Cloudflare Workers，无后端、无构建步骤；考试页在普通浏览器中独立完整可用，不依赖桌面客户端，也不包含客户端检测、桥接、`postMessage`、自定义协议或客户端专用逻辑。

## 本地存储键

| 键 | 用途 |
| --- | --- |
| `innovationTeamExamData` | 原有用户数据（考试币、历史成绩、错题、设置、`examProgress` 等），保持兼容 |
| `innovationTeamExamSnapshot` | 独立未完成考试快照（当前版本） |
| `innovationTeamExamSnapshotBackup` | 上一份通过校验的有效快照备份，当前快照损坏时回退 |
| `innovationTeamExamSnapshotPending` | 原子写入暂存键；写入校验完成后才切换到正式键，成功/失败后清理；页面加载时也会清理遗留的暂存键 |

快照字段：

- `schemaVersion`（当前为 `1`）、`examId`、`examTitle`
- `questionBankVersion`（题库版本，当前为 `1`；题库变更时递增）、`timeLimit`
- `answers`、`currentQuestion`、`markedQuestions`（键为 `${examId}_${题号}`）
- `timeRemaining`（秒）、`paused`、`manualPaused`、`networkPaused`
- `savedAt`（ISO 时间；读取时兼容毫秒时间戳）
- `completed`、`abandoned`（恒为 `false`，用于识别终态并清理）

## 行为

- **节流保存**：答题、切题、标记、暂停/继续、断网/恢复时按 300ms 节流写快照；页面隐藏、`pagehide`、`beforeunload` 时立即刷新写入。
- **原子写入与损坏回退**：新快照先写入 `Pending` 键并校验，再写正式键；写入前把上一份有效正式快照复制到备份键。加载时正式快照无法解析或校验失败，则回退备份；两者都无效时清理全部快照键（含遗留 `Pending`），不恢复也不交卷。有效快照加载后会清除遗留 `Pending`。
- **兼容性判定**：快照的 `schemaVersion`、`questionBankVersion`、`examId`/`examTitle`、`timeLimit`、答案数组长度与取值范围、`currentQuestion`、`markedQuestions`、`timeRemaining`、`paused`、`savedAt`、终态标记任一校验失败即视为无效：先尝试回退有效备份，否则清理且不恢复、不交卷。`schemaVersion = 1` 的旧版字段仍兼容：缺少 `manualPaused`/`networkPaused` 时若 `paused = true` 按手动暂停恢复，`startTime` 缺失时以当前时间开始，`savedAt` 兼容毫秒时间戳数字。
- **自动续考**：页面加载时自动读取 24 小时内的未完成快照，恢复原答案、当前题号、标记题和剩余时间，并进入考试页。剩余时间从快照原值继续计时，不按墙钟补扣。
- **过期与清理**：`savedAt` 超过 24 小时的快照直接删除，不恢复、不交卷（即使记录 `timeRemaining = 0` 也先按过期清理）；快照标记 `completed`/`abandoned` 时只清理不恢复。正常交卷（含时间到交卷）和放弃考试都会清理快照。
- **时间到规则**：只有快照明确记录 `timeRemaining = 0` 时，重开页面才按页面“时间到”规则交卷；关闭页面、断网等停机本身不会触发交卷。
- **手动暂停**：保留原暂停/继续与“保存并退出”；暂停期间计时停止、作答禁用，暂停状态（手动/网络原因）会持久化到快照，重开后保持暂停。
- **网络暂停**：监听浏览器 `online`/`offline` 事件，并对考试源执行轻量探测（默认请求同源 `favicon.ico`，`no-store`）。断网或探测失败时冻结计时与作答并显示网络暂停浮层；恢复后经探测确认自动继续（若同时处于手动暂停，则回到手动暂停浮层等待用户继续）。浏览器处于离线状态时，即使进行中的探测返回成功也不会解除暂停；离线时点击“立即重试”只更新状态并继续等待网络恢复。
- **放弃本次考试**：考试页及暂停浮层提供“放弃本次考试”，确认后清除快照与遗留进度，不写成绩、完成状态或任何缺考记录，也不影响题库、计分与证书逻辑。

### 探测配置（测试/排障可控）

可在页面脚本执行前覆盖默认配置，或替换探测实现：

```js
window.__EXAM_NETWORK_CONFIG__ = {
    probeUrl: '/probe',      // 默认 'favicon.ico'
    timeoutMs: 4000,         // 默认 4000
    retryMs: 3000,           // 网络暂停后的自动重试间隔，默认 3000
    healthCheckMs: 30000     // 在线期间周期性探测间隔，默认 30000；设为 0 可关闭
};
window.__EXAM_NETWORK_PROBE__ = async () => true; // 可选：自定义轻量探测，返回布尔值
```

## 浏览器测试

测试使用 Node 内置测试运行器与 `playwright-core`（仅开发依赖，不进入页面运行时），通过系统已有的 Chrome/Chromium/Edge 启动无头浏览器，不会额外下载浏览器包。会自动查找 Linux、macOS、Windows 的常见安装路径，也可用 `CHROME_PATH` 指定可执行文件；测试不依赖桌面客户端，只通过本地 HTTP 服务与普通浏览器完成。

```bash
npm install
npm test
```

覆盖场景：刷新恢复、卸载/刷新/导航离开即时保存、关闭重开恢复（含不按墙钟扣时与手动暂停持久化）、手动暂停交互与断网叠加后回到手动暂停、断网暂停/恢复、可控考试源探测失败与重试、离线时进行中探测成功的竞态、24 小时过期与过期优先于 `timeRemaining=0`、正常交卷/时间到自动交卷清理、快照 `timeRemaining=0` 重开交卷、考试页与暂停浮层放弃清理、快照损坏回退备份/双损坏清理、终态快照清理、旧 schema/题库变化清理与有效备份回退、旧版字段与数字时间戳兼容、遗留 `Pending` 暂存键清理、无客户端依赖与普通浏览器独立可用。

环境判定：Linux 上的测试结果仅作参考；最终以 Windows GitHub Actions 或 Windows 实机（装好 Chrome/Edge 或设置 `CHROME_PATH`）的运行结果为准。

## 限制

- 快照仅保存在当前浏览器与当前站点的 `localStorage`，不跨设备/浏览器同步；浏览器清理站点数据或处于禁用本地存储的隐私模式时无法续考。
- 24 小时有效期与到期判断依赖本机系统时间，用户手动修改系统时间会影响过期判定。
- 每次快照写入会占用少量 `localStorage` 空间；存储空间不足等写入失败会记录控制台警告并保留已有有效快照，不阻断当前作答。
- 断网恢复依赖 `online` 事件与同源探测均可达；若考试源本身不可达，会持续保持在网络暂停状态并自动重试。
- 同一浏览器多个标签页同时打开考试页时共享 `localStorage` 快照，未实现多标签互斥或合并，后写入者生效。
- 页面仍为单文件静态形态，不引入后端、真实账号或构建体系；`package.json` 仅用于开发测试。
