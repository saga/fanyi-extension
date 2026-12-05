# 文学电子书翻译架构

## 执行边界

EPUB/PDF 的正式文学翻译以本机 Literature Service 的 Project Workspace 为唯一执行入口。阅读器负责解析文件、展示正文和选择当前任务范围；启用 Literature Service 后，开始翻译、继续翻译、重试和强制重译都通过项目 Run API 交给服务端执行。阅读器不再维护另一套章节文学分析、跨章记忆合并和模型调用流程。

网页翻译和单次结构化片段翻译仍是独立的轻量路径。它们可以使用文学 Prompt，但不具备全书预处理、项目记忆、Run 恢复和整书质量审计能力。

## 工作流

```mermaid
flowchart TD
  A[EPUB/PDF 解析与导入] --> B[建立不可变原文版本]
  B --> C[服务端 Context Graph 预处理]
  C --> D[按当前批次生成 TranslationBrief]
  D --> E[Project Run 分批初译]
  E --> F[双语文学审校与覆盖核验]
  F --> G[采纳译文并合并 context_delta]
  G --> H[保存事件、记忆版本与审计状态]
  H --> D
```

Context Graph 负责有原文证据和时间边界的实体、人物、关系、章节信息及原作风格事实。TranslationBrief 根据当前批次、上下文和可见性规则投影所需信息，不把整本书的全部图谱塞进每次请求。

LiteraryMemory 保存需要跨 Run 延续的记忆版本和人工决策，包括规范译名状态、拒绝记录、目标语言表达画像等。它与 Context Graph 不是同一个数据模型；人物声音、关系表达规则和声音锚点等字段必须保留各自语义，不能为了减少字段而扁平化。

## 渐次翻译

- 原文按稳定 segment ID 和章节上下文组织；每次模型调用受批次大小和上下文预算约束，不把整本书拼成单个 Prompt。
- Project Run 负责批次调度、初译、审校、缺失片段追踪、失败恢复和可追溯的候选/采纳状态。
- 默认文学审校同时检查双语准确性、术语与称谓、人物声音、叙述视角、中文自然度和文学节奏。结构化响应通过 Schema 校验后，还要核实段落 ID、审校覆盖和证据引用。
- 初译 Thinking 保持启用；模型生成的 context_delta 先经过确定性校验和采纳策略，再进入长期记忆。模型输出不能直接伪装成人工确认。
- 部分失败不得抹掉已完成结果；修复任务应继承父 Run 的来源版本、Prompt/Memory revision 和相关 TranslationBrief 快照。

## Reviewer 的职责与边界

Reviewer 不是重新直译一遍。它要检查原文细节、否定、视角、指代和人物关系是否准确；核对规范译名与称谓；识别翻译腔、人物声音趋同、节奏失衡和不必要的解释性补句。

审校以必要修改为原则。不能为了表面流畅而补写事实、消除原文有意的沉默/重复/反讽，或把所有角色润色成同一种声音。输出必须保留逐段 reviewed/missing 状态；Schema 合规不代表已经完整审校。

## 持久化

Literature Service 项目的原始文件、来源版本、片段、已采纳译文、人工修订、候选结果、LiteraryMemory、Context Graph、Prompt revision、Runs、审校记录和事件全部由本机服务 SQLite 持久化。

阅读器只保留运行时 UI 投影和轻量阅读位置。当前 Project Workspace 不把文档、译文或 LiteraryMemory 写入 IndexedDB，也不会从旧阅读器快照迁移这些业务数据。历史 non-Local-Agent 阅读会话属于独立兼容路径，不是 Project Agent 的数据来源。

## API 与兼容边界

当前阅读器的正常文学工作流使用 `/api/documents/projects/*` 项目 API：导入建立来源版本，Context Graph 工作流负责预处理，Runs API 负责翻译与审校生命周期。

旧的 `POST /api/translate/document/literary/analyze` 不再由当前扩展 UI 调用。服务端暂时保留该入口，是为了核查已发布旧扩展版本的兼容承诺和实际调用量；在兼容窗口及调用观测确认前，不删除旧 endpoint、分析实现或相关 Prompt preview。旧接口的保留不代表它仍是当前项目翻译管线的一部分。

Cloudflare Worker 的 `POST /api/translate/document/segments` 只处理当前请求中的结构化片段，做一次有界翻译并返回缺失 ID。它不解析上传文件、不维护项目记忆、不启动 Project Run，也不负责长文档状态、导出和恢复。普通单次请求可选择文学 Prompt，但这不等于启用书籍级文学工作流。
