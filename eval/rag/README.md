# 检索质量评测（RAG eval）

在固定的自制样本库上量化检索质量，用来比较 RAG 改造各阶段（M1 关键词开箱可用、M2 本地/云端向量可选、M3 质量提升）前后的效果。

## 运行

```bash
npm run eval:rag            # 先 electron-vite build，再跑基准（默认 keyword 模式）
npm run eval:rag:run        # 已构建 out/ 时直接跑
npm run eval:rag:typecheck  # 类型检查 eval/rag
```

结果写到 `eval/rag/results/<时间戳>-<模式>/report.json` 与 `report.md`（该目录不进仓库）。

### 三种配置

| 模式 | 环境变量 | 说明 |
| --- | --- | --- |
| 仅关键词（默认） | `JIWEI_RAG_EVAL_MODE=keyword` | 不配置任何 AI 服务商或向量模型 |
| 本地向量 | `JIWEI_RAG_EVAL_MODE=local` | `settings.ai.localCompute='cpu'` + `embedding.installLocal()`。可设 `JIWEI_RAG_EVAL_MODEL_SOURCE` 指向已下载模型的 appData 目录，只复制模型文件，避免重新下载 |
| 云端向量 | `JIWEI_RAG_EVAL_MODE=cloud` | 需要 `JIWEI_RAG_EVAL_CLOUD_API_KEY`，缺省则跳过（仍写一份 skipped 报告）。可选 `JIWEI_RAG_EVAL_CLOUD_KIND`（默认 openai）、`JIWEI_RAG_EVAL_CLOUD_BASE_URL`、`JIWEI_RAG_EVAL_CLOUD_MODEL`（默认 text-embedding-3-small） |

其他：`JIWEI_RAG_EVAL_INDEX_TIMEOUT_MS`（等待索引就绪上限，keyword 默认 3 分钟、向量默认 20 分钟；超时记入结果，不算脚本失败）、`JIWEI_RAG_EVAL_LIMIT`（只跑前 N 题）、`JIWEI_RAG_EVAL_OUT`（结果根目录）。

## 流程

1. 从当前检出的 `out/` 启动应用，userData 与 appData 都放在临时目录。关键词模式使用空模型缓存，启动时即拦截 Electron 默认会话的 HTTP(S) 请求。报告分别记录项目的应用版本与实际 Electron 版本。
2. 生成并导入样本库：纯文本类原样导入；PDF 用 Electron 的 `printToPDF` 打印出带文字层的中文 PDF；DOCX / XLSX 由原稿打包；两篇康奈尔笔记通过 `window.jiwei.notes.create` + `pushUpdate` 写入。
3. 轮询每份资料的 `window.jiwei.sources.indexStatus(id).serving`，直到全部 `ready` 或超时。
4. 每题调用 `window.jiwei.knowledge.search(query, { type: 'all' }, 8, {})`；追问题先用 `knowledge.queryFor(text, prev)` 构造与线上一致的检索文字。调用报错时记录错误码，该题计为未命中。
5. 计算 Recall@1/5/8、MRR、nDCG@8、来源命中@8 与延迟 p50/p95，按题型、语言分组。

## 样本库（`corpus/`，全部为虚构内容）

| 来源名 | 格式 | 内容 |
| --- | --- | --- |
| 星桥计划章程.md | md | 项目目标、角色、里程碑表、预算科目、风险、范围外事项 |
| 雾港水系规划白皮书.pdf | pdf（运行时生成） | 分区策略、海绵城市指标、咸潮、实施阶段、不适用范围 |
| 2026Q2技术评审会议纪要.docx | docx（运行时生成） | 方案取舍（含否决理由）、行动项表 |
| 设备台账.csv | csv | 190 行设备，含 XJ-017 / XJ-0177 干扰对与表尾行 |
| budget-2026.xlsx | xlsx（运行时生成） | 61 行英文预算，含 BX-4410 / BX-441 干扰对与表尾 Contingency reserve |
| field-log-aurora-station.txt | txt | 英文按日期的野外日志 |
| tide_scheduler.py | 代码 | 常量、函数、错误码 TS-E404 / TS-E40 |
| 播客第12期-城市里的萤火虫.srt | 字幕（录音转写） | 中文对谈 |
| 康奈尔笔记：海藻电池实验 | 康奈尔笔记 | 中文实验笔记 |
| Cornell notes: Orbital Greenhouse Botany | 康奈尔笔记 | 英文课堂笔记 |

## 题集（`questions.json`，150 题）

题型：single_hop 30、number_id 20、multi_hop 15、negation 15、temporal 15、follow_up 15、short_zh 14（两字中文词）、english_term 14、table_tail 12。

每题的 `gold` 是若干 `{ source, snippet }`：命中条目必须来自该来源，且正文（去空白、NFKC、小写后）包含该片段。`need: "any"` 命中任一即可；`need: "all"`（多跳）每个都要命中，Recall 按命中比例计。

- **Recall@k**：any 题前 k 名有命中记 1；all 题为前 k 名命中的金标准比例。
- **MRR**：第一个相关命中名次的倒数。
- **nDCG@8**：二元增益，每个金标准只计一次。
- **来源命中@8**：前 8 名出现金标准来源即可（不看片段），用于区分“找错段”和“找错文件”。

改题或改样本后，`题集金标准片段都存在于样本原稿` 这个检查会核对每个片段确实出现在原稿里：

```bash
npx playwright test -c playwright.rag-eval.config.ts -g 金标准
```

比较不同阶段时，请保持题集和样本不变；如必须修改，在 `questions.json` 的 `version` 上加一，避免跨版本比较。
