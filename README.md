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
