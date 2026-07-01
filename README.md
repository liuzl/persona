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
├── .claude-plugin/
│   ├── marketplace.json     # Claude Code 插件市场编目
│   └── plugin.json          # 插件元数据 + 版本
└── README.md
```

设计说明与跨 runtime 兼容边界见 oplog guide：`agent-skills-distribution.md`。

## 免责声明

每个角色 skill 基于**公开信息**提炼，是思维框架的模拟，**非本人观点**，也不替代原创思考。
每个 SKILL.md 内含「诚实边界」一节，标注了信息来源、调研时间与该视角的局限。

## License

MIT
