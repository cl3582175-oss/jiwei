# E2E 本地资源

知识健康和 RAG 测试可使用已安装的本地组件或指定的离线资源目录。请使用绝对路径。

| 环境变量 | 选择规则 | 内容 |
| --- | --- | --- |
| `JIWEI_E2E_LLAMA_RUNTIME` | `JIWEI_TEST_LLAMA_RUNTIME_DIR` 优先。均未设置时依次查找模型缓存中的 `jiwei-models/llama-b11491` 和仓库的 `.superpowers/m0/llama-runtime/llama-b11491` | 含 `llama-server` 的 llama.cpp b11491 目录 |
| `JIWEI_E2E_REAL_FIXTURES` | `JIWEI_HEALTH_REAL_MANIFEST` 可直接指定清单。默认目录为 `.superpowers/sdd/sdd-plan/fixtures` | 含 `real-manifest.json` 和 `real/` 的冻结副本目录 |
| `JIWEI_E2E_SPEECH_RUNTIME` | `JIWEI_NATIVE_SPEECH_COMPONENT` 优先。默认查找 `.superpowers/sdd/sdd-plan/task-30-speech-runtime` | 含 sherpa-onnx 运行时、模型与 ffmpeg 的组件目录 |
| `JIWEI_SYNTAX_COMPONENT_SOURCE` | 默认查找本机平台对应的 `.superpowers/sdd/sdd-plan/task-27-runtime/components/docling/<inventoryHash>` | 含 `inventory.json` 和 `runtime/bin/python3.12` 的固定版本 tree-sitter 组件 |

模型测试仍需各自的显式开关，例如 `JIWEI_INGEST_MODEL_TEST=1` 或 `JIWEI_PROJECTION_MODEL_TEST=1`。EmbeddingGemma 从 `JIWEI_TEST_MODEL_CACHE_ROOT/jiwei-models` 或系统应用数据目录下的 `jiwei-models` 读取。投影缓存测试也接受旧变量 `JIWEI_PROJECTION_CACHE_RUNTIME`。

冻结文件测试只处理显式选中的样本。迁移清单时可以把冻结副本放在同目录的 `real/` 中，文件名、字节数和 SHA-256 必须与授权记录相符。测试先把文件复制到独立工作目录。设置 `JIWEI_HEALTH_REAL_ACCEPTANCE=1` 显式运行真实样本验收时，缺少清单或样本会导致失败。

CST 单元测试在组件存在时调用真实解析器并检查清单哈希。没有本地组件的检出使用仓库内按源码 SHA-256 绑定的解析器记录，仍会执行所有断言。显式指定了无效组件路径时，测试报错。
