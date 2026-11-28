# 跨时区仲裁开庭的口译席与密封证物

远程庭审联络点使用模拟案件、双方参加时段、口译确认和分隔证据库。所有案号和参与者代号均为虚构。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- connection CO-1
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)

## 后端服务

`lib/app.mjs` 提供只依赖标准库的 JSON HTTP 接口，`lib/domain.mjs` 是不依赖传输层的业务规则。
服务可用内存状态运行，也可以先用 `load-fixtures` 读入合成资料：

```shell
npm start            # 监听 127.0.0.1:8080，可用 PORT 覆盖
```

请求体用 `action` 指明动作；当事方和联络点身份也可以放在 `X-Party`、`X-Link` 头里。
服务端仍会按角色再检查，不把授权交给传输层。

| action | 作用 |
| --- | --- |
| `load-fixtures` | 读入四类来源资料 |
| `configure-agenda` | 约定某议程的必需成员、语言对、时长、先后条件、共同或单独性质 |
| `submit-availability` | 当事方按本时区申报可出席区间 |
| `availability` | 当事方查看本方所在地的已约定时段（不含对方的申报） |
| `secretariat-availability` | 秘书处查看全体必需成员的交集和各时区换算 |
| `schedule` | 锁定口译和远程房间，并返回每方当地时间 |
| `cancel-segment` | 取消议程；只释放尚未开始的该议程时段 |
| `propose-alternative` / `accept-alternative` / `reject-alternative` | 候补时段与明确接受流程 |
| `room-event` | 开启、关闭、结束、重开、续排的会务回执 |
| `record-receipt` / `record-inspection` / `issue-evidence` | 证物回执、旧房查阅记录、按议程发件 |
| `record-handover` | 记录口译接手确认 |
| `readiness` / `open-session` | 开场前检查与真正开场 |
| `secretariat` | 实际开过的房间、未完片段、交接与阻塞 |
| `contact` | 某一联络点看到的交接状态 |
| `party` | 某一当事方看到的当地日程、可读证物和是否需要再确认 |
| `room` / `runnable` | 单房间账本、逐议程可运行状态 |

核心规则由测试覆盖：

- 必需成员的时间取真实交集；同一时刻按 `zones` 换回每方当地时间，不带偏移的本地时间必须能解析出时区。
- 同一口译不能在重叠区间承担两场；参加过一方私密会商的口译仍可做共同议程，但不能进入对方单独询问。
- 某议程取消后，已开始的其它议程和仍在岗的口译不因此释放。
- 给当事方的新时段先是候选；必需人员和新联络点都明确接受后才替代未开始的旧时段。
- 已记录完成的片段不能重开；共用房间须由原主持方证实关闭后才能转给另一议程。
- 远程房间以（联络点，房间号）为键，同一房间号在不同联络点互不相干。
- 晚送的旧开场确认留在事件史，但不把已转移议程和证物带回旧房。
- 证物按案件、议程和可读范围取；只用于证人询问的原件不进共用清单。
- 改给不同人员时，先前整案证物包不能继续用于开新房。
- 开场阻塞明确区分材料、口译接手、旧会务未终止，无关且就绪的议程仍可继续。

## 接口示例

```shell
curl -s localhost:8080 -H 'content-type: application/json' \
  -d '{"action":"load-fixtures"}'
curl -s localhost:8080 -H 'content-type: application/json' -H 'X-Party: side-x' \
  -d '{"action":"availability","hearingId":"H-77"}'
curl -s localhost:8080 -H 'content-type: application/json' \
  -d '{"action":"schedule","hearingId":"H-77","segment":"presentation","interpreterId":"IT-4","link":"link-AU","room":"R91"}'
```

服务只监听本机回环地址，不包含持久化存储或身份认证；它演示的是业务规则和接口形状。
