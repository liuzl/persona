# persona

一组「思维框架」Agent Skill 合集 —— 把公众人物的**心智模型、决策启发式、表达 DNA** 蒸馏成可运行的角色视角。
不是复制一个人，而是提炼 **HOW they think**：用另一个人的镜片看你自己的问题。

> 基于开放的 [Agent Skills 规范](https://agentskills.io)，可在 Claude Code / Codex / Cursor / Pi 等 40+ runtime 通用。
> 造 skill 的方法论参考 [女娲 · Skill 造人术](https://github.com/alchaincyf/nuwa-skill)。

## 已收录

| 角色 | 领域 | 触发例 |
|---|---|---|
| **程乐松** cheng-lesong | 北大哲学系主任 · 焦虑/意义/内卷/活得具体 | 「用程乐松的视角看…」「北大反卷教授」「善待自己」 |

## 安装

### Claude Code（推荐，带版本 / 命名空间 / 自动更新）
```
/plugin marketplace add liuzl/persona
/plugin install persona@persona
```
之后角色以命名空间激活，如 `/persona:cheng-lesong`，或直接说「用程乐松的视角…」。

### Codex / Cursor / OpenCode 等（跨 runtime CLI）
```
npx skills add liuzl/persona
```
自动识别本机 agent 并放到对应 `skills/` 目录，按 description 自动触发。

### Pi（本地 coding agent）
```
git clone https://github.com/liuzl/persona ~/.pi/agent/skills/persona
# 或 npx skills add liuzl/persona -a pi
```
Pi 会扫描 `~/.pi/agent/skills/`、`~/.agents/skills/` 等路径并自动加载。
注意：本地小模型（如 Gemma4）对复杂角色规则的遵循度弱于 Opus，效果会打折。

### 手动（任意支持 SKILL.md 的 runtime）
把 `skills/<角色>/` 目录拷到该 runtime 的 skills 路径即可（每个 skill 自包含，含调研资料）。

## 仓库结构

```
persona/
├── skills/<角色>/SKILL.md   # 跨 runtime 主体；自包含（含 references/ 调研与逐字稿）
├── templates/private-persona/ # 私有 Persona 通用模板；不含真实人物数据
├── tools/                     # 私域抽样、盲化和 pilot manifest 校验
├── schemas/                   # 私有 pilot 的公开结构合同
├── .claude-plugin/
│   ├── marketplace.json     # Claude Code 插件市场编目
│   └── plugin.json          # 插件元数据 + 版本
└── README.md
```

## 私有 Persona 研究工具

真实 bundle、样本、答案、评分、音频和 manifest 必须保存在 Git 外。仓库只提供通用工具与
合成测试：

```sh
bun tools/sample-private-corpus.mjs /private/config/sample.json
bun tools/build-blind-eval.mjs /private/config/blind.json
bun tools/build-decision-holdout.mjs /private/config/holdout.json
bun tools/build-decision-fidelity-eval.mjs /private/config/fidelity.json
bun tools/summarize-decision-fidelity.mjs /private/config/fidelity-result.json
bun tools/validate-pilot-manifest.mjs /private/pilot-manifest.json
bun test
```

`sample-private-corpus` 分开抽取按年份分层的直聊本人文本、跨群自包含文本和少量直聊上下文
窗口，并过滤常见通知、会议邀请、链接和凭据样式。可选的 `group_context_files`
与 `target_sender_id` 会从明确物化的主要群中抽取带相邻对话的决策链，按群设置上限并避免
重叠窗口。它按 `target_direction` 再次过滤输入，并按
工具自身位置解析真实仓库根目录，拒绝把输出写进仓库。

`build-blind-eval` 使用固定 seed 生成平衡 A/B 与独立答案键；模型调用和评分仍由上层私有流程
负责。决策链评测先从预留、未参与 Persona 提炼的群聊上下文中隐藏目标回复，
分离保存预测题与真实参考；然后与平衡 A/B 答案组合为忠实度评分包，最后按预先声明的
最低 Persona 胜场和最大硬门失败数解盲。真实参考、A/B 映射和私有输出始终留在 Git 外。
配置中可用 `redact_terms` 在生成题目和参考前将已知人名、公司和项目词替换为通用占位符。
`pilot-manifest.schema.json` 定义从 `source-ready` 到 `published` 的最小状态机，
validator 额外检查每个状态所需的人类确认和评测证据。
`published` 状态必须同时提供已发布标志和不可变 Agent version。

模板只定义证据结构，不提供人物规则。公开/私域证据、群聊污染、关系偏差和诚实边界必须针对
每个案例重新判断。

设计说明与跨 runtime 兼容边界见 oplog guide：`agent-skills-distribution.md`。

## 免责声明

每个角色 skill 基于**公开信息**提炼，是思维框架的模拟，**非本人观点**，也不替代原创思考。
每个 SKILL.md 内含「诚实边界」一节，标注了信息来源、调研时间与该视角的局限。

## License

MIT
