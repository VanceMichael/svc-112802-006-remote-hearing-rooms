# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `hearing.json` | segments 是同一庭审各自可独立开始的议程，sideTimes 是双方申报的 UTC 可出席区间 |
| `interpreter.json` | languages 表示可口译语言对，separation 对应已参加过私密会商、不能再接对方会商的当事方 |
| `item.json` | segment 表示证物使用议程，scope 是可交换的人群，v 是馆藏式上传版本 |
| `connection.json` | room、host、segment 是视频方握手回执的议程边界，event 为开启或关闭 |
