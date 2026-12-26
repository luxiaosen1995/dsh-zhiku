# 设置页持久化只读审计（dsh-zhiku / dsh-bili-notes）

- 审计人：settings-auditor（只读，未改任何源文件、未打包、未安装）
- 审计日期：2026-12 轮次（tree=tree-73f148985c23e030，任务 audit）
- 范围：`plugin/client.js` 设置页（SettingsPage 及其子组件）所有用户可改控件 + 它们调用的后端（`plugin/src/http.js` settings/config/autosync/editorial/ASR/watch/gates/workspace 等）
- 方式：代码走查为主；修复后用现有 stateful harness 回归。**没有**打开真实凭据、Cookie、模型 API key；**没有**在没有真实宿主凭据服务的情况下实测登录 Cookie / ASR key 落盘。
- 重要说明：审计期间主代理并发修改了 `plugin/client.js`（修复阅读默认开关回填）。本文行号以**审计结束时**磁盘状态为准，并在关键处写符号名；如继续改动，请以符号名为准。

## 0. 持久化底座（结论：正常）

| 环节 | 证据 | 结论 |
|---|---|---|
| 可持久化的 7 个 section | `plugin/index.js:546` `SETTINGS_SECTIONS = ['reading','snapshot','collections','transcript','versions','visual','editorial']` | — |
| 冷启动读回 | `plugin/index.js:548-558`：`apply()` 里 `safeJsonRead(<paths.localDir>/settings.json)`，逐 section 覆盖到 host config `settings`（editorial 走 `mergeEditorialConfig`，其它 `{...host, ...stored}`） | 正常 |
| 保存 | `plugin/index.js:1087-1127` `saveSettings()`：串行队列 `settingsSaveQueue`，先 `safeJsonWrite(path.join(paths.localDir,'settings.json'), {schemaVersion:1, updatedAt, sections})`（`index.js:1103`），成功后才把 `sections` 写回内存 `settings[section]`（`index.js:1109`）；`safeJsonWrite` 失败会 throw | 正常 |
| 读回 API | `plugin/src/http.js:588-625` `describeSettings(config)` 输出 `reading/snapshot/collections/transcript/versions/visual/editorial`；`bootstrap` 返回它（`http.js:1168`）；`set_settings` 返回 `describeSettings(merged)`（`settings-patch.js:320` 调用链，http.js:2854） | 正常 |
| 校验/写入共享 | `plugin/src/settings-patch.js:25` `applySettingsPatch`：reading 51-103、snapshot 105-183、collections 184-260、transcript 261、versions 266、visual 271、editorial 276-286、saveSettings 293 | 正常（设置页与 `bili_notes.settings` 工具同一入口） |
| 设置页状态来源 | `client.js:23103-23108` 从 `boot.data.settings.*` 派生各 section props，传给 SettingsPage（`client.js:23113`） | 正常 |
| 保存后 UI 同步 | `applySnapshotSettings`（`client.js:21964-21990`）与 `applySettingsSection`（`client.js:21992-22021`）把 `data.settings.<section>` 写回 `boot.data.settings`；失败的 api 返回 `ok:false` 或 throw → notify error，不回填 | 正常 |
| 工具入口 | `plugin/src/tools.js:2245-2251` `bili_notes.settings action:update` 复用同一个 `applySettingsPatch + saveSettings` | 正常（跨入口一致） |

## 1. 设置项矩阵

说明：结论 **正常**=有后端保存动作、写盘/宿主存储、冷启动/重新挂载有读回路径；**缺口**=发现的不一致；**存疑/未验证**=代码路径存在但本次无法实机验证，或只影响即时 UI 刷新而非重启保留。

### 1.1 `account` 分区（AccountSettings，client.js:16277）

| 控件 | 默认值来源 | 控件状态 → 保存动作 | 持久化位置 | 冷启动读回 | 结论 |
|---|---|---|---|---|---|
| B 站登录（扫码轮询 / 粘贴 Cookie） | 无（凭证） | `cookie` state → `set_bili_cookie` / `clear_bili_cookie`（AccountSettings 内） | 宿主 credentials 服务（`BILI_NOTES_BILI_COOKIE` 等，index.js 凭证桥） | `account_status` → `load()` | 正常（仅代码走查；未接触真实凭据） |
| 账号写入总闸 `accountWrites`（GateSettings part=accountWrites，client.js:14415） | `DEFAULT_GATES` 全 false（gates.js:72） | 开关 → `toggle()`：开 → 确认弹窗 → `enable_write_grant`（client 14495）→ `account.enableWriteGrant`；关 → `revoke_write_grant`（client 14522） | 授权账本 `account-write-grants.json`（write-grants.js:159/279，位于 gates 同目录：gates.js:411-415；`local/account-write-grants.json`）+ `gates.json` 镜像（gates.js:190 `writeGates`） | `get_write_grant`（client 14434）+ `bootstrap.gates` 合并决定 `effectiveGates` | 正常 |
| 账号写入表单（建夹/移动/改名/删除/关注分组/批量/回收等，AccountWriteSettings client 14846 起） | — | 全是动作表单（`write_action` / `list_account_groups` / `reconcile_account_write` 等）；改的是账号侧数据，不是插件设置 | 服务端 B 站账号 / 写入日志 | 动作结果重读 | 非设置项（draft 仅内存，符合预期） |
| 自动同步间隔 `collections.autoSyncMinutes`（AccountSettings 内 `saveAutoSync`，client 16688） | `AUTO_SYNC_DEFAULT_MINUTES = 30`（collection-autosync.js:28） | `autoSyncDraft`（number，0 关 / 1..4320）→ 保存按钮 → `set_settings {collections:{autoSyncMinutes}}`（client 16699） | `local/settings.json` → `sections.collections.autoSyncMinutes`（validate: settings-patch.js 的 collections，0 或 1..4320；保存后 `saveSettings` + `autoSync.reconfigure` settings-patch 尾部） | `apply()` 用合并后的 `settings.collections` 调 `createCollectionAutoSync({collections: settings.collections})`（index.js:827-831；初值 collection-autosync.js:274）；`bootstrap.autoSync`/`account_status.autoSync` 是 `getStatus()`（collection-autosync.js:1008，读 `intervalMinutes`）；UI `load()` 取 `account_status.autoSync || bootstrap.autoSync`（client 16330-16334） | 正常 |
| 收藏夹轮询 `account.watch`（WatchSettings，client 13657）调度：`intervalMinutes` 数字 + 启用开关 + `maxPerRun` 数字 | `defaultWatchRules`：intervalMinutes 0（默认关），maxPerRun 2（watch.js:131-146 附近） | 本地 `draft`（`changeDraft`，只置 dirty）；**保存按钮** → `set_watch_rules {patch: watchPatchOf(draft)}`（client 13906） | `local/watch-rules.json`（watch.js:1295 `writeRulesFile`；getRules/setRules 1598/1603） | `get_watch_rules`（client 13684）→ `service.getRules()` 未启动时 `loadRules()` 读文件（watch.js:1254 `readRulesFile`）→ `normalizeWatchRules` → `watchDraftOf` 进 draft | 正常（显式保存；未点保存的 draft 不持久化属设计） |
| 轮询：按收藏夹勾选 `folders.<sourceId>.autoNote` + 全选 | 未配置的 folder 有效值 `autoNote !== false`（watch.js `selectedFor`） | 每次点击立即 `queueFolderSelection` → `set_watch_rules {folders}`（client 13789，串行队列，失败回滚到最近一次已确认 rules） | `local/watch-rules.json` 的 `folders` | `get_watch_rules` → `folders[]`（service.listFolders 返回有效 `autoNote`）→ `normalizeWatchFolders` → draft | 正常 |
| 轮询：预览 / Run now / 刷新 | — | `preview_watch` / `run_watch_now` 动作，不保存设置 | — | — | 非设置项 |

### 1.2 `notes` 分区（EditorialSettings / 阅读 / 转写 / 画面 / 快照 / 工作区）

| 控件 | 默认值来源 | 控件状态 → 保存动作 | 持久化位置 | 冷启动读回 | 结论 |
|---|---|---|---|---|---|
| `noteMaking` 闸（ EditorialSettings 内 `GateSettings part='noteMaking'`，client 20834 起） | `DEFAULT_GATES`（gates.js:72） | `set_gate`（GateSettings 内 `applyGate`，client 14475） | `local/gates.json`（gates.js writeGates 190；setGate 写盘） | `bootstrap.gates` → `normalizeGates` | 正常 |
| 成文流水线 `editorial.assessment.enabled` 开关 | `DEFAULT_EDITORIAL_SETTINGS.assessment.enabled=true`（model-profiles.js:25-42；normalizeEditorialSettings 76） | 受控于已保存 props，无本地 draft；`toggleAssessment` → `onSave({assessment:{enabled}})` → `applySettingsSection('editorial', patch)` → `set_settings {editorial:…}`（client 21995） | `local/settings.json` → `sections.editorial.assessment.enabled`（validateEditorialProfilePatch/validateEditorialPatch model-profiles.js:451/203；mergeEditorialConfig 115） | `apply()` merge → `bootstrap.settings.editorial`（describeSettings→editorialSettingsOf http.js:619）→ props | 正常 |
| `editorial.assessment.threshold` 数字 + 保存 | `ASSESSMENT_THRESHOLD=60`（editorial-schema.js:6） | `thresholdDraft`（0..100 整数，回车/保存按钮）；`saveThreshold` → `onSave({assessment:{threshold}})` → `set_settings editorial` | `local/settings.json` → `sections.editorial.assessment.threshold` | 同上；`EditorialSettings` 从 props 取 threshold，`useEffect` 同步 draft | 正常 |
| `editorial.synthesis.enabled` 开关 | 默认 true（同上） | `toggleSynthesis` → `onSave({synthesis:{enabled}})` | 同上 | 同上 | 正常 |
| `editorial.synthesis.tier` 三选一（basic/community/web） | 默认 `basic`（normalize 校验 EDITORIAL_TIERS） | 受控 radio；`chooseTier` → `onSave({synthesis:{tier}})` | 同上 | 同上 | 正常 |
| 阶段模型配置：`AiFeatureProfile` assessment / synthesis（client 20502）provider 下拉、model 下拉、reasoning 下拉 | 默认跟随宿主：model `{provider:null, model:null, reasoningEffort:null}`（DEFAULT_EDITORIAL_SETTINGS），宿主默认来自 `get_ai_settings` catalog | 打开 `<details>` 时 `loadProfile()` → `get_ai_settings`（client 20540）→ `hydrate()` 填本地 draft（customDraft/providerDraft/modelDraft/effortDraft）；**保存模型按钮** → `onSave({[feature]:{model:{provider,model,reasoningEffort}}})` → `set_settings editorial` | `local/settings.json` → `sections.editorial.<stage>.model`（validateModel model-profiles.js:163；`validateEditorialProfilePatch` 451 会向宿主 catalog 解析校验 provider/model/effort） | 重新打开详情：`get_ai_settings` → `editorialRuntimeInfo`（model-profiles.js:540）→ `normalizeEditorialSettings` → `aiViewOf`。**不是从 bootstrap 取**，但每次展开都读服务端，重启/换浏览器等效读回 | 正常（保存后 `aiMergeSaved` 即时更新本地 data） |
| 阶段团队协作 checkbox `teamCollaboration` | 默认 false；`teamAvailable` 来自 capability | 仅改本地 `teamDraft`；**随“保存模型”一起提交**（仅 `view.teamAvailable` 时写入 stagePatch） | `sections.editorial.<stage>.teamCollaboration` | `get_ai_settings` → aiViewOf `team` | 正常（注意：单独勾选不点保存模型不会持久化，属显式保存交互） |
| 阶段提示词 `editorial.<stage>.prompt.system` / `.user` 文本域（自定义模板） | 默认来自 `editorialTemplateDefaults()`（模板包）；未覆盖时 `prompt: {system:null,user:null}` | 平时只读展示；点“编辑”才进入 `promptEdit[field]` draft；**保存提示词** → `onSave({[feature]:{prompt:{[field]:value}}})` → `set_settings editorial`；重置 → 提交 `null` | `local/settings.json` → `sections.editorial.<stage>.prompt.<field>`（validatePrompt model-profiles.js:145；模板体检 `inspectEditorialTemplate`，required/长度 ≤32768） | `get_ai_settings` → normalize(`promptOr` 重新体检) → `aiViewOf` 有值即 custom | 正常（>32768 客户端先拦；服务端规则不一致时返回错误，不落盘） |
| 阅读：收据默认展开 `receiptDefaultOpen` | 后端默认 true（http.js:593-596）；前端 ui 默认 true（client 191；normalizeUiState 259） | `receiptOn = ui.receiptDefaultOpen !== false`（client 21016，来自 localStorage 的 ui）；`toggleReceipt`（21249）→ `set_settings {receiptDefaultOpen}`（21261）+ `onPatchUi({receiptDefaultOpen})` 写 localStorage | 双写：`local/settings.json` → `sections.reading.receiptDefaultOpen`；`localStorage['bili-notes.ui.v1'].receiptDefaultOpen` | **审计开始：缺口**（只读 localStorage，不读 bootstrap.settings.reading）。审计期间主代理已修复：`loadBoot` 成功后（client 22132-22143）取 `data.settings.receiptDefaultOpen`（兼容 nested reading）与 `uiRef.current` 比，有变化放进 `uiPatch` → `patchUi` 同步写 localStorage | **已修复并通过回归**（见 §2） |
| 阅读：对话默认展开 `chatDefaultOpen` | 后端默认 true（http.js:596-597）；ui 默认 true（client 192；260） | `chatOn = ui.chatDefaultOpen !== false`（21021）；`toggleChatDefault`（21224）→ `set_settings {chatDefaultOpen}`（21235）+ `onPatchUi` | 双写：`sections.reading.chatDefaultOpen` + localStorage | 同上一行（22140-22143 的循环同时处理两个 key） | **已修复并通过回归** |
| “管理正文模板”按钮 | — | `onOpenTemplates` → 导航到 templates 页；模板持久化属模板模块（不在本次范围） | — | — | 非设置项 |
| 转写来源顺序 `transcript.order`（上移/下移/停用/启用） | `DEFAULT_TRANSCRIPT_ORDER=['bilibili','local','cloud']`（speech.js:24-25,47） | 本地 `order` state（`useEffect [orderKey]` 跟 props 同步）；`move`/停用/启用 → `saveOrder` → `props.onSave({order})` → `applySettingsSection('transcript')` → `set_settings {transcript:{order}}` | `local/settings.json` → `sections.transcript.order`（validateTranscriptPatch speech.js:60） | `bootstrap.settings.transcript`（describeSettings → `transcriptSettingsOf` speech.js:47）→ `TranscriptSettings` 的 `saved` → `initialOrder`/`validOrder` | 正常 |
| 本地 / 云端 ASR 模型下拉 `transcript.localProviderId` / `cloudProviderId` | 默认 `''`（speech.js `transcriptSettingsOf`）；UI 无匹配时回退首个可用 provider | `selectedLocal/selectedCloud` 选中值来自 `props.settings`；`chooseProvider(kind,value)` → `props.onSave({[field]:value})` → `set_settings transcript`；同时 `setTick` 重拉 `speech_status` | `local/settings.json` → `sections.transcript.localProviderId|cloudProviderId` | `bootstrap.settings.transcript.*` → props；provider 列表来自 `speech_status`（client 19952 轮询） | 正常 |
| 转写语言 `transcript.language` | 默认 'auto'（speech.js） | **设置页无此控件**（只有后端校验/存储支持，grep 确认 TranscriptSettings 无 language 输入） | 可被 settings 工具写入 `sections.transcript.language` | `transcriptSettingsOf` 会读回 | 无 UI 控件，不算持久化缺口（信息项） |
| 云端 ASR API Key 输入（password）、保存 / 更换 / 清除 | 无（凭证）；configured/writable 来自 `speech_status.providers[].credential` | `keyDraft` 仅内存；`saveKey` → `speech_set_api_key`（client 20031）→ http.js:1744 → `speechHub.setApiKey`（speech-hub.js:168）→ `credentials.set(credentialRef, key)`；清除 → `speech_clear_api_key`（client 20045）→ `credentials.unset` | 宿主 credentials 服务（插件云预设 credentialRef 指向 host credentials；插件自身不写 settings.json；`index.js:640-663` 把 host credentials 包装给 speechHub） | `speech_status`（client 19952）→ http.js:1721 `refreshSpeechCredentials` → speech-hub.js:149 `refreshCredentials` → credentials.describe/resolve → `credential.configured` → 显示“已保存/更换/清除” | 正常（代码路径）；**未实机验证真实宿主 credentials 落盘**（不允许打开真实凭据） |
| 本地模型 下载/预热/取消/移除（`speech_prepare` / `speech_cancel` / `speech_remove_model`） | — | 非“设置值”；模型产物/状态由 speechHub + localEngine 管理（`asr-models` 目录，DEFAULT_DATA_PARENT/asr-models，index.js:675） | 模型文件目录 + 引擎状态 | `speech_status` 轮询（client 19952）读 `preparation` | 非 settings 项；未实测下载/移除（只读代码） |
| 画面证据 `visual.enabled` 开关 | `VISUAL_DEFAULTS={enabled:true,maxWidth:640}`（frames.js:26-29,27） | `toggleVisual`（client 21175）→ `onSetVisual({enabled:!visualEnabled})` → `applySettingsSection('visual')` → `set_settings {visual:{enabled}}` | `local/settings.json` → `sections.visual.enabled`（validateVisualPatch frames.js:35） | `bootstrap.settings.visual` → props；`visualSettingsOf` frames.js:27 | 正常 |
| `visual.maxWidth` 下拉（480/640/960/1280） | 默认 640（同上） | `chooseVisualWidth`（21192）→ `onSetVisual({maxWidth})` → `set_settings visual` | `sections.visual.maxWidth` | 同上 | 正常 |
| 历史版本保留数 `versions.keep` 数字 + 保存 | `VERSIONS_KEEP_DEFAULT=10`（versions.js:11） | `verDraft`；`commitVersionKeep`（21152）客户端校验 0..50 整数 → `onSetVersions({keep})` → `set_settings {versions:{keep}}`；保存后 `setVerDraft(String(saved.keep))` | `local/settings.json` → `sections.versions.keep`（versions.js:19） | `bootstrap.settings.versions` → `versionsSettingsOf` | 正常 |
| `allowDownloads` 闸（快照区内 `GateSettings part='allowDownloads'`） | `DEFAULT_GATES`（gates.js:72） | `set_gate allowDownloads`（同一 GateSettings `applyGate`） | `local/gates.json` | `bootstrap.gates` | 正常 |
| 快照 HTML 存档 `snapshot.enabled` 开关 | `SNAPSHOT_SETTINGS_DEFAULTS.enabled=true`（snapshot-collect.js:71-83） | `toggleSnapshot('enabled')`（21276）→ `onSetSnapshot({enabled})` → `applySnapshotSettings`（21964）→ `set_settings {snapshot:{enabled}}`（21968）；返回 `data.settings.snapshot` 写回 boot | `local/settings.json` → `sections.snapshot.enabled`（validate snapshot settings-patch 105 起；`snapshotSettingsOf` 192） | `bootstrap.settings.snapshot` → props → `snap.enabled` | 正常 |
| 原片备份 `snapshot.videoBackup` 开关 | 默认 true（同上） | `toggleSnapshot('videoBackup')` → 同上 | `sections.snapshot.videoBackup` | 同上 | 正常 |
| 快照画质 `snapshot.videoQuality` 下拉（space/balanced/hd/ultra） | 默认 `space`（VIDEO_QUALITY_PROFILES snapshot-collect.js:64；profile: space 480/700 等） | `chooseQuality`（21217）→ `onSetSnapshot({videoQuality})` | `sections.snapshot.videoQuality`（validate 白名单）；派生 videoMaxHeight/videoBitrateKbps 在 `snapshotSettingsOf` 由 quality 计算 | `bootstrap.settings.snapshot`（describeSettings 返回 normalized，含 quality 及派生值） | 正常 |
| 快照热评上限 `snapshot.hotCommentsLimit` 数字 + 保存 | 默认 100（SNAPSHOT_SETTINGS_DEFAULTS；HOT_COMMENTS_LIMIT） | `hotDraft`；`commitHotLimit`（21192 附近）校验 1..100 整数 → `onSetSnapshot({hotCommentsLimit})` → `set_settings snapshot` | `sections.snapshot.hotCommentsLimit` | `bootstrap.settings.snapshot.hotCommentsLimit`；useEffect 同步 hotDraft | 正常 |
| `snapshot.retentionDays` / `videoMaxHeight` / `videoBitrateKbps` | retentionDays 30；后两者由 quality 派生或旧值（snapshot-collect.js:71-83,202-232） | **设置页没有这三个的写入控件**：retentionDays 只在 CleanupModal 里作为 prune_snapshots 响应的 `retentionDays` 展示（client 21536）；videoMaxHeight/Bitrate 只随 quality 变化 | 可被 settings 工具写入 `sections.snapshot.*` | `bootstrap.settings.snapshot` 会返回；prune_snapshots 也读用 config | 无 UI 编辑，不算控件缺口（信息项） |
| 清理快照按钮（CleanupModal） | — | `prune_snapshots` dryRun / confirm 动作，不保存设置 | 删快照目录 | — | 非设置项 |
| 工作区位置：路径输入 + 选择文件夹 + 文件夹名 + 保存（WorkspaceLocationSettings client 13357） | `props.workspace` 来自 bootstrap 的 `workspace`（dataParent/dataDirName/path/title）；主机 config row 的 workspacePath/dataDirName/workspaceTitle 经 resolvePaths 生效 | 本地 `parent`/`name` state（`useEffect([workspace])` 初始化）；保存 → `update_workspace_location {path,name}`（client 13388）→ http.js:1958 → `index.js:1016 relocateWorkspace` → `configEditor.edit(entry, …)`（1040/1052）写 host config row（workspacePath/dataDirName/workspaceTitle），必要时先 moveDataRoot | **宿主 configEditor 配置行**（cordis 配置，不写 settings.json） | 下次 `apply()` → `resolvePaths(settings)` 读 host config → 新 `paths` → `bootstrap.workspace` → `GateSettings.load()` 读 `data.workspace` → props | 持久化正常；**保存后本组件不再拉 bootstrap，`workspace` prop/“当前”行要等下一次 bootstrap 或宿主重载才更新**（即时 UI 刷新存疑，非重启丢失） |

### 1.3 全局杂项

| 项 | 存储 | 结论 |
|---|---|---|
| 设置页分区展开状态 `settingsOpen`、页面 `page`、视图 `activeView`、栏宽等 | 仅 `localStorage['bili-notes.ui.v1']`（client `normalizeUiState` 239；`writeStoredUi` 436；`defaultUiState`） | UI 偏好，本地持久化正常；不属于后端设置 |
| 设置页滚动定位 `activeJump`、保存 toast `savedKey`、各类 draft（verDraft/hotDraft/thresholdDraft/autoSyncDraft/watch draft/workspace parent+name/prompt edit/keyDraft） | React state only | 有保存按钮的均为显式保存设计；未保存 draft 重启丢失属预期 |
| `BundleSettingsCell` / `PluginSettingsAction`（host 插件设置页，client 17418 起） | 内嵌同一个 `GateSettings`（workspace + watch + gates + AccountSettings） | 同一批控件/存储，无新增持久化值 |

## 2. 高置信真实缺口

### G1（已在审计期间由主代理修复）阅读默认开关后端已保存、冷启动不回填 UI

- 涉及控件：设置页“阅读”区 `receiptDefaultOpen`（收据默认展开）与 `chatDefaultOpen`（对话默认展开）。
- 原缺陷（审计开始时）：
  - 两个开关显示值来自 `ui.receiptDefaultOpen` / `ui.chatDefaultOpen`（原 client.js 21016 / 21021，`normalizeUiState` 239/259-260），`ui` 只从 `localStorage['bili-notes.ui.v1']` 读（`readStoredUi` 412-417；`useState(() => entry ? … : readStoredUi())`）。
  - 全 `plugin/client.js` 没有任何地方读取 `boot.data.settings.reading` / `settings.receiptDefaultOpen` 来回填 `ui`。
  - 实际阅读行为也用 `ui.*`：`defaultExpandPatch(note, cur.receiptDefaultOpen)`（原 22253 / 22433）与 chat auto-open 判断（原 22842）。
  - 保存链路本身没问题：`toggleReceipt`/`toggleChatDefault` → `api('set_settings', {receiptDefaultOpen|chatDefaultOpen})`（原 21261 / 21235）→ `plugin/src/settings-patch.js` → `index.js saveSettings` → `local/settings.json` 的 `sections.reading`；`bootstrap` 也返回 `describeSettings(config).receiptDefaultOpen/chatDefaultOpen`（http.js:593-598）。
- 影响：localStorage 有值的同一浏览器重启看似正常；**空 localStorage（新浏览器/换设备/清缓存）或服务端值被 `bili_notes.settings` 工具/其它设备改动后**，设置页开关仍显示默认 true 并按 true 行为（新开笔记默认选中首条 claim 并展开收据、对话默认打开），后端的 false 被忽略。
- 修复位置（主代理在审计中写入，已在磁盘上）：`plugin/client.js:22132-22143`，在 `loadBoot` 拿到 `data` 后：
  - `const serverSettings = isObject(data && data.settings) ? data.settings : {}`；`const nestedReading = isObject(serverSettings.reading) ? serverSettings.reading : {}`
  - 对 `['receiptDefaultOpen','chatDefaultOpen']` 取 `typeof serverSettings[key] === 'boolean' ? serverSettings[key] : nestedReading[key]`；与 `uiRef.current[key]` 不同则放入 `uiPatch`，随后统一 `patchUi(uiPatch)`（同时写 localStorage）。
- 回归证据：
  - 新增 `plugin/tests/client-smoke.mjs:7587-7627`：`renderReadingWithServer` 在空 localStorage + `bootstrap.settings.receiptDefaultOpen/chatDefaultOpen=false` 下断言两个开关 `aria-checked=false` 且 localStorage 镜像为 false；再测 server=true + 本地缓存 false 时以 server 为准（“Agent 在外部改设置后”）。
  - 我在修复完成后运行 `node plugin/tests/client-smoke.mjs` → **exit 0，`client-smoke: PASS`**（含上述断言）。修复中途曾失败于旧用例 `client-smoke.mjs:4561`，主代理补齐后复跑通过。
  - 后端持久化回归：`node --test plugin/tests/settings-persistence.test.mjs` → **exit 0，1 pass**（“a settings update persists locally and survives re-activation without a config editor reload”）。
- 最小回归测试思路（已由上述用例覆盖）：① 空 UI 缓存 + 服务端 reading=false → 开关 off、localStorage 镜像 false、打开笔记 `activeClaimId=null`/无 `bn-rd-proof`；② 本地缓存 false + 服务端 true（外部改）→ 开关 on；③ 在本浏览器切换 off → 同时断言 `set_settings` 被调用、localStorage 更新、再 bootstrap 后仍 off。
- 结论：**除已修复的 G1 外，本次只读审计未发现其他高置信“后端存了但重启读不回”或“控件改了没保存”的真实缺口。**

## 3. 存疑 / 未验证边界（不当作缺口上报）

1. **未在真实 DSH 宿主浏览器里做冷启动实测**。验证方式为代码走查 + `client-smoke.mjs` 的 stateful fake renderer（fake React/localStorage/api）+ 后端单测；真实宿主重载时序（configEditor.edit 后插件重挂、client 是否自动重 bootstrap）未实测。
2. **ASR API Key / 登录 Cookie / gates 的最终落盘由宿主 credentials/configEditor 服务负责**；本次仅按代码路径确认调用了 `credentials.set/unset/describe/resolve`、`configEditor.edit`、`writeGates`/`GrantStore.persist`；按纪律未打开任何真实凭据文件，未验证宿主的实际持久化实现。
3. **工作区保存后的即时 UI 刷新**：`WorkspaceLocationSettings.save()` 成功后只 `setNotice('saved')`（client 13388-13396），未重新 `bootstrap`/未更新 `state.workspace`；`GateSettings.state.workspace` 只在 mount/`ACCOUNT_EVENT` 时由 `load()` 刷新。持久化在宿主 config row 是确定的；新路径何时显示取决于宿主 `configEditor.edit` 是否触发插件重载/页面重挂。若宿主不重载，可能需手动刷新才看到“当前”路径。**不是重启丢失**，建议主代理视需要让保存成功后重新 `load()` 或回填返回值。
4. **`transcript.language`、`snapshot.retentionDays`、`videoMaxHeight`、`videoBitrateKbps`、`reading.defaultView`**：后端可保存/读取（部分由 describeSettings 暴露），但设置页没有对应写入控件；因此不构成“控件不保留”的缺口。若产品期望可编辑，应另开需求。
5. **`AiFeatureProfile` 团队协作 checkbox**：只改本地 draft，必须再点“保存模型”才随 model patch 落盘；这是显式保存交互，不是静默丢失。
6. **本地 ASR 模型下载/移除（speech_prepare / speech_remove_model）**：非设置值，未实际下载/移除验证；只确认了 UI 调用的 action 名称与成功后 `speech_status` 刷新路径。
7. **并发修改**：审计期间 `client.js` 被主代理改动（模板 + 阅读回填）；行号可能继续漂移，符号名（SettingsPage/toggleReceipt/toggleChatDefault/loadBoot/applySettingsSection/applySnapshotSettings 等）是稳定锚点。
8. 未运行完整 `npm test` / verify 全量套件；只运行了 `client-smoke.mjs`（exit 0）与 `settings-persistence.test.mjs`（exit 0）。

## 4. 附：本次读到的关键文件

- `plugin/client.js`（SettingsPage 21012；AccountSettings 16277；WatchSettings 13657；GateSettings 14415；WorkspaceLocationSettings 13357；TranscriptSettings 19915；AiFeatureProfile 20502；EditorialSettings 20834；loadBoot 22114+，回填 22132-22143）
- `plugin/index.js`（settings.json 读回 546-558；saveSettings 1087-1127；createCollectionAutoSync 827；relocateWorkspace 1016-1070）
- `plugin/src/http.js`（describeSettings 588；bootstrap 1168；get_ai_settings 1208；speech 1721-1790；update_workspace_location 1958；set_gate 1977；write grant 2000-2040；watch 2073-2125；set_settings 2854）
- `plugin/src/settings-patch.js`、`plugin/src/model-profiles.js`、`plugin/src/editorial.js`、`plugin/src/editorial-prompts.js`、`plugin/src/snapshot-collect.js`、`plugin/src/speech.js`、`plugin/src/speech-hub.js`、`plugin/src/collection-autosync.js`、`plugin/src/watch.js`、`plugin/src/gates.js`、`plugin/src/write-grants.js`、`plugin/src/versions.js`、`plugin/src/frames.js`、`plugin/src/tools.js`
- `plugin/tests/client-smoke.mjs`（7587-7627 新回归）、`plugin/tests/settings-persistence.test.mjs`
