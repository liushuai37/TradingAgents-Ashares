# 原图复核

本流程供研究资料中的原课图例时选用。投研助手日常自动画线；要观察更换起点或增加历史对结构的影响，可直接在工作台使用[缠论范围对照](../chanlun-engine.md#在同一张-k-线图对照两个起点)。

资料 06 收录了第 54 课原图的阅读索引，证券、周期、复权口径和逐结构标注仍待核对。随仓库提供的 `original-054.json` 保留这一状态。第 67、71、78、81 课的线段边界图例也可以按同一格式单独建档。先记录图号、原图来源和版本，再由两位研究者各自独立标注；程序能够比较提交的记录，独立性由复核人负责。

在项目根目录运行以下命令。它只读取本地文件。

```powershell
.\.venv\Scripts\python.exe scripts/validate-chanlun-cases.py docs/chanlun-cases/original-054.json
```

1. 在案例 JSON 填写图号、证券、周期、价格口径、运行的规则版本。把 `bars_file` 指向冻结行情 JSON，`raw_data_hash` 填该文件原始字节的 SHA-256 小写十六进制摘要。所有文件路径相对案例 JSON。行情是按时间记录的数组，每行含 `id, ts, available_at, low, high, open, close`。价格可用十进制字符串，所有时间须有时区，行情包含产生图例结构所需的前序数据。
2. 在 `checkpoints` 写入要复核的观察时刻，包含候选初现、确认前后或撤销前后。每一时刻均只使用当时可见的行情。
3. `annotations` 填两份不同的本地 JSON 文件名。每份标注填写同一 `case_id, raw_data_hash, rule_version`，自己的 `reviewer`，`complete_for` 为 `["strokes","segments"]`。每个观察时点提交完整可见结构，例如没有笔和线段时为 `{"as_of":"2007-05-24T15:00:00+08:00","structures":[]}`。将这些记录作为标注文件的 `checkpoints` 数组。
4. 每项结构填写以下字段。人工标注无需知道程序分配的结构 ID。

| 字段 | 含义 |
| --- | --- |
| `group, direction, status` | `strokes` 或 `segments`，`up` 或 `down`，`candidate` 或 `confirmed` |
| `start_at, start_price, endpoint_at, end_price` | 实际起点和终点的时间与价格 |
| `available_at, revision_available_at, confirmed_at` | 首次可见、本次修订可见、确认时间。候选的确认时间填 `null` |
| `rule_ids` | 适用规则 ID 数组，如笔的 `["A03","F09"]`；顺序可不同 |
| `boundary_case` | 线段分界情形 `1`、`2`；尚无分界候选时填 `null` |

输出按观察时刻、结构类别和起点对照。两位人工标注有分歧的起点进入 `disputed`，排除出一致样本。程序遗漏、多报、时间或规则不符都会列入 `mismatches`。缺资料为 `awaiting_manual_annotation`。退出码 0 表示所提交案例在所有观察时点匹配，1 表示等待、分歧或不匹配，2 表示文件、哈希、标注人或格式无效。匹配结果只适用于这份输入、规则版本、两份标注和选定的观察时点。
