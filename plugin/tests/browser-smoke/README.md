# browser-smoke

真实浏览器里的界面 smoke：把 \`plugin/client.js\` 渲染成页面，用本机 Chrome/Edge 打开，
再通过 CDP 读真实布局与计算样式。零 npm 依赖，不联网、不碰真实数据与凭据。

\`\`\`powershell
node plugin/tests/browser-smoke.mjs                       # 全部页面
node plugin/tests/browser-smoke.mjs --only=reading,palette
node plugin/tests/browser-smoke.mjs --viewport=900x800 --no-shots
\`\`\`

在 \`plugin/\` 目录下跑 \`node tests/browser-smoke.mjs\` 等价。

## 它验证什么

| 检查 | 判据 |
|---|---|
| 横向溢出 | \`scrollWidth <= clientWidth + 1\`：document、\`.bn-root\`、\`.bn-workspace\`、各 pane、sheet、drawer、KB、settings |
| 文本裁切 | 标题/正文/设置项等关键容器的 rect 在视口与最近裁剪祖先内，且 \`scrollWidth <= clientWidth + 1\` |
| 字号下限 | 可见文本 >= 11px |
| 对比度 | 实际计算色 + 逐层合成背景；正文（\`.bn-claim-text\` / \`.bn-body-text\` / \`.bn-read-title\`）>= 7:1，其余信息性文本 >= 4.5:1 |
| 命中区 | 可交互元素 >= 24x24；拖拽/分割线、句内 inline 链接（WCAG 2.5.8）走白名单并注明理由 |
| 可访问名 | 图标按钮/输入框必须有 aria-label、label 或 title |
| 键盘 | 模态 DOM 的 role/aria-modal/可聚焦数量；Tab 陷阱与 Esc 归还需实时宿主，**SKIP**（见下） |

页面覆盖：主阅读（选中结论 + 证据，含亮/暗）、知识库（亮/暗，1440/1024/900）、
设置面板、命令面板、项目管理、窄屏笔记库抽屉、空态、失败态。

## 渲染方式

\`browser-smoke/runtime.mjs\` 是极小的 React 兼容运行时：useState 真的重渲染、useEffect
在提交后执行、ref 拿到能回答几何查询的替身节点。因此页面走的是组件自己的 \`api('bootstrap')\`
/ \`api('get_note')\` 加载路径，而不是把 props 硬塞进去；弹层也是点开触发器打开的
（\`STEPS.openSettings\` 点顶栏 settings 按钮）。

\`fixtures.mjs\` 提供合成数据（一条带锚点的笔记、两个收藏夹、轮询规则、已登录账号），
\`createApi\` 是假 transport：无网络、无凭据、无真实数据根。

## 结果怎么读

- \`PASS\` / \`FAIL\` / \`SKIP\` 逐页打印；同一 (check, class) 的重复项合并成 \`×N\`。
- \`runtime.render\` / \`runtime.effect\` 是渲染期真实异常（组件抛错、effect 抛错），算 FAIL；
  \`--soft-runtime\` 可降级为警告（仅在确认是旧宿主差异时用）。
- \`harness.landmark\`：页面里找不到预期标记 = harness 与 client 结构漂移，记 SKIP 并打印原因，
  不会静默通过；改 \`pages.mjs\` 的 \`expect\` 即可。
- 缺 i18n key 会以 key 原文渲染并单独列出（真实界面也会显示原文），不因此跳过整页。
- 产物（HTML、截图、\`browser-smoke-report.json\`）写在系统临时目录，路径会打印出来。

## 已知 SKIP：键盘

静态 HTML 没有挂载 React 事件，Tab 陷阱 / Esc 栈不会运行，所以发送 Tab/Esc 只会"什么都没发生"，
把它当通过就是假验证。当前记录模态的 role、aria-modal、内外可聚焦数量作为证据，并明确 SKIP。
要做真键盘验收，需要 client 侧任选其一：

1. 暴露 \`__test.helpers.trapTabKey\` 与 \`focusFirstIn\`，让 harness 在渲染好的弹层 DOM 上
   用同一套 trap 逻辑跑 Tab/Shift+Tab（能覆盖陷阱语义，仍不覆盖 Esc 归还的 wiring）；或
2. 提供一个可挂载入口（\`__test.mount(container)\`，宿主 React 由调用方注入），
   让页面在浏览器里真正跑 effects —— 这样 Tab/Esc/焦点归还都能用 \`Input.dispatchKeyEvent\` 断言。

## 维护约定

- 不加依赖、不加构建；纯 ESM，Windows 优先。
- \`client.js\` 变化后先跑一遍：\`harness.landmark\` SKIP 说明 class 或结构改名，更新 \`pages.mjs\`。
- 白名单只加"能说清理由"的项：拖拽条、句内 inline 链接、禁用控件、纯装饰（\`aria-hidden\`）。
  新增白名单要在 \`audit.mjs\` 的注释里写明属于哪一类。
- 阈值不要为了让某页变绿而调整；要改就一起改 README 与报告里的判据。
- 字体来自系统：本机为 Microsoft YaHei UI / Noto Sans SC。缺中文字体的机器上换行、
  裁切与命中区都会不同，报告里的尺寸不能直接跨机器比较。