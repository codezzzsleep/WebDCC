# 回答问题：局部交互设计

本 PR 只交付“回答问题”的设计资料。原有侧栏、会话信息、消息列表、输入框、导航、配色及原生执行协议均不在本次改版范围。它替代之前扩大到整个工作台的设计草案。

## 如何预览

下载或检出本目录，直接用浏览器打开 [prototype.html](prototype.html)。它包含所有底图，可离线打开；GitHub 文件页显示的是源码，可用 Raw / Download 下载后打开。也可以在仓库根运行 `python3 -m http.server 8080`，访问 `/docs/design/question-answer/prototype.html`。

只操作“回答问题”浮层。底图来自现有 WebDCC 的受控场景截图，表示保留原设计；其他功能在此原型中不交互。没有调用真实模型、提交真实答案或修改服务器数据。原型使用独立本地存储键保留普通问题草稿。

其他用例通过文件地址片段选择：`prototype.html#multi`（多题）、`#long`（长题/长选项/长地址）、`#failure`（失败后保留）、`#uncertain`（结果未知先查询）、`#blocking`（原生阻塞）。无片段为单题、非阻塞问题。模拟逻辑仅用于演示，正式代码必须继续使用既有状态机。

## 唯一设计变化

点击原来“在这里回答”，把原回答区展开为有独立高度的浮层；关闭后返回原按钮和原阅读位置。题干、选项、补充说明、原有按钮用语与本题/整组语义沿用现有设计。

```text
回答问题                                      收起回答区  ← 固定
问题 1    问题 2（仅多题显示）                           ← 固定
─────────────────────────────────────────────────────────
交付形式
请选择一项 / 可多选
原生阻塞或非阻塞说明

完整题干、选项、补充说明                                 ← 唯一滚动区
─────────────────────────────────────────────────────────
真实提交状态                   原有本题/整组操作          ← 固定
```

桌面宽度上限720px，高度上限720px、距视口上下各32px；窄屏为全屏回答浮层，适配安全区域。尺寸属于此版设计参数，可按现有字号/实机复核，但固定头尾、正文不受外部聊天布局压缩是必须满足的行为。

[桌面效果](question-desktop.png) · [手机效果](question-mobile.png) · [亮色效果](question-light.png)

## 可以直接据此开发

接入目标是现有 `packages/web/src/components/Timeline.tsx` 内的 `QuestionAnswerSurface`、`focusAnswer`、`QuestionCardContent`，以及 `packages/web/src/index.css` 中的 `.question-answer-*` 规则。无需修改 App、Sidebar、AgentSidePanel、SessionResources、Composer、路由、数据库或后端接口。

1. **保留入口和选择器。** 仍由 `answeringQuestion` 决定是否展开、`focusAnswer(questionId)` 定位题目。`pendingQuestions`、`answeringGroup` 和原生分组身份不重新计算。
2. **把回答容器放入 Portal。** 仅把展开的 `.question-answer-surface` 渲染到 `document.body` 下；加遮罩、`role="dialog"`、`aria-modal="true"` 和标题关联。复用 `useModalFocus` 的 Esc、Tab约束和返回焦点能力，不新增依赖。收起只清理展开状态，不能清题目草稿。
3. **正文一次显示当前题。** 多题导航调用既有 `focusAnswer`；当前题的草稿继续由 `question-drafts` 读取/保存。未保存内容切题、关闭、刷新后恢复。组内其他题不会被悄悄当成已提交。
4. **动作栏从原组件移动到固定底部。** `QuestionCardContent` 里的 `.approval-actions` 提取为局部 JSX 变量，向它增加可选 `actionsTarget: HTMLElement | null`。在回答浮层里，`createPortal(actions, actionsTarget)`；在历史/原始位置仍原样渲染。保留按钮所有 `disabled` 条件、`submitAnswer`、分组核对、`next` 与排队意图，不复制提交逻辑或另造状态。
5. **布局只限制浮层。** 下面的CSS骨架只应用于新的展开容器；保留内层现有 `.question-card`、`.question-option`、`.text-input`、`.btn` tokens。不得全局改 `.main`、`.timeline`、`.composer-area` 的高度/滚动规则。
6. **继续遵守 `canMoveQuestion`。** 本次普通文本/选项问题可进入浮层。秘密输入、Elicitation、DSH foreground/定时问题原本不可搬动的，继续走现有路径；不能为了套用设计移走或重挂这些原生表面。它们不是本 PR 已验收的能力。

以下是可以用于实现的容器结构；`children` 和 `actions` 均取自现有问题组件，不是新的表单/提交实现：

```tsx
// Proposed shape inside the existing Timeline answer-surface branch.
createPortal(
  <div className="question-answer-backdrop">
    <section ref={dialogRef} role="dialog" aria-modal="true"
      aria-labelledby={titleId} tabIndex={-1}
      className="question-answer-dialog">
      <header className="question-answer-heading">
        <strong id={titleId}>回答问题</strong>
        <button type="button" className="btn ghost" onClick={closeAnswer}>
          收起回答区
        </button>
      </header>
      {navigation /* existing question buttons, not a new route */}
      <div ref={answerRef} className="question-answer-body">
        {currentQuestionCard /* uses existing state/drafts */}
      </div>
      <footer className="question-answer-footer" ref={setActionsTarget} />
    </section>
  </div>, document.body,
);
// useModalFocus(dialogRef, closeAnswer, true, () => originalAnswerButton);
// Existing actions remain owned by QuestionCardContent:
// actionsTarget ? createPortal(actions, actionsTarget) : actions;
```

```css
.question-answer-backdrop {
  position: fixed; inset: 0; z-index: 100;
  display: grid; place-items: center;
  background: var(--bg-mask);
}
.question-answer-dialog {
  width: min(720px, calc(100vw - 48px));
  height: min(720px, calc(100dvh - 64px));
  display: flex; flex-direction: column;
  min-width: 0; min-height: 0; overflow: hidden;
  border: 1px solid var(--border-l2);
  border-radius: var(--radius-lg);
  background: var(--bg); color: var(--text);
}
.question-answer-dialog > .question-answer-heading,
.question-answer-dialog > .question-answer-navigation,
.question-answer-dialog > .question-answer-footer { flex: none; }
.question-answer-dialog > .question-answer-body {
  flex: 1; min-height: 0; overflow-y: auto;
  overscroll-behavior: contain;
}
.question-answer-footer {
  border-top: 1px solid var(--border-l2);
  padding: 12px 16px max(12px, env(safe-area-inset-bottom));
  background: var(--bg);
}
@media (max-width: 600px) {
  .question-answer-dialog {
    width: 100vw; height: 100dvh; border: 0; border-radius: 0;
  }
}
```

实现还要把既有 `InteractionStatus` / 分组错误等与操作有关的说明放在固定区域，避免滚动到底才知道为何不能提交。不能只复制CSS就声称交互完成。页面变窄和软键盘弹出时还需根据 `visualViewport` 核对可见高度；原型已有相应处理，实际应用要在目标浏览器验证。

## 原生行为不变

| 情况 | 显示与操作要求 |
| --- | --- |
| 单题 | 仍是“提交”；选择选项不自动提交，自由文本单独可答 |
| 多题 | 保留“保存本题答案 / 更新本题答案 / 提交本组回答”；保存本题不代表发往原生 |
| 题目未阻塞 | 可以回答，但不能显示Agent已暂停 |
| 提交中/排队 | 依据既有真实回执禁用重复提交，显示实际状态 |
| 明确失败 | 保留填写；遵循既有重试前检查，禁止自行另发请求 |
| 结果未知 | 核对原提交身份；不能自动重发或伪造成功 |
| 外部回答/已过期 | 同步为原状态，关闭编辑能力，保留必要回看内容 |
| 收起/切题/普通工具输出 | 不丢普通问题草稿、不移动原对话阅读位置、不把聊天正文当结构化回答 |

## 验证和交接

`verify.mjs` 可在仓库依赖安装后从根目录运行：

```sh
node docs/design/question-answer/verify.mjs /tmp/question-design-results
```

它验证1440×900、840×900、390×844、390×420、长中文/长选项/无空格长地址、关闭/重开/刷新草稿、多题先保存再提交、失败保留与未知结果只查询，截图与JSON写入传入的输出目录。它验证的是离线原型，不代表真实Harness提交、双标签冲突、手机输入法或生产部署通过。

正式实现的验收还必须覆盖：真实pointer不使用force点击；Tab不逃到遮罩后；Esc返回原入口；原生工具输出期间填写不丢；同组迟到/重复回执；外部回答；重连；原来不可搬动的题型不回归。截图对比应使用相同会话数据；浮层收起时，不应改变任何其他组件。

参考过 [Claude](https://mobbin.com/screens/34aa9592-2138-4be6-95f6-4aa7410e9bb9) 和 [Emergent](https://mobbin.com/screens/99a1a63e-01dc-4310-b836-f110b0fc30a3) 的题目与操作集中展示。仅回答区的尺寸、浮层和固定尾部是针对本次裁切问题的设计判断，其他产品区域不沿用此前整页方案。
