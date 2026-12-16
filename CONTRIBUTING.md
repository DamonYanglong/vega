# 参与 DingRelay

项目处于 Alpha 开发阶段。请使用 Node.js 22.16+ 或 24，提交前运行 `npm ci`、`npm test`、`npm run demo` 和 `npm run package`。欢迎在 [Issues](https://github.com/DamonYanglong/dingrelay/issues) 讨论事件处理、会话隔离和宿主适配。

## 如何描述问题

1. 写明操作系统、DWS 和宿主版本。
2. 用虚构的账号、会话和消息复现问题，说明期望结果与实际结果。
3. 涉及路由时，请覆盖同名群、账号切换和重复投递。涉及断线时，请区分宿主已接收和结果未知两种情况。

请勿提交真实聊天记录、私有链接、身份标识、令牌或原始调试日志。请在本地检查提交差异，确保示例和测试数据可以公开。

## Contributing

Use [Issues](https://github.com/DamonYanglong/dingrelay/issues) to discuss the design. Include relevant versions, a minimal example with fictional data, and the expected and observed results. Test duplicate delivery, account changes, and groups with identical names when changing routing.

Keep private links, real messages, account identifiers, credentials, and raw diagnostic logs out of issues, commits, and pull requests.
