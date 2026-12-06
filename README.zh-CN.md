# Step Thesis for Magpie

非官方 Magpie 插件：固定连接 `https://co.air-outer.com/v1` 的 `step-5` 模型。登录只需填写专属 API Key，不需要手填模型名、Base URL 或额外提供商配置。

## 安装与登录

在 Magpie 的 **Plugins → Discover → GitHub** 中搜索 `magpie-step5`，或运行：

```sh
magpie plugin add github:sukuangllp/magpie-step5
magpie plugin login step5-airouter
```

粘贴你的专属 API Key。插件会先通过 `GET /v1/models` 验证该模型，然后以 OpenAI Chat Completions 提供 `step5-airouter/step-5`。

```sh
magpie models
magpie provider test step5-airouter step-5
magpie quota step5-airouter
```

选择模型不会自动改变任何 Agent 的当前路由；在 Agents 页面按需选用 `Step 5`。

## 功能

- 固定 `step-5`，1,000,000 tokens 上下文和最高 64,000 tokens 输出。
- 文本、图片、视频输入；支持工具调用及 `minimal`、`low`、`medium`、`high`、`xhigh`、`max` 推理档位。
- 使用同一 API Key 查询账户数据，并在 Magpie 官方 Usage 页面显示原生额度卡。
- 支持 New API `quota` / `used_quota` 余额字段、钱包余额字段及 OpenAI `total_usage` 消耗字段。
- 有余额和累计消耗时，卡片直接显示剩余金额、已用金额和已用百分比；服务端只返回消耗时，明确显示“累计消耗”及“剩余余额暂不可读”，不把消耗当余额。
- 无论服务端余额是否可读，官方卡片始终显示“本地 API 用量”：只读 Magpie 自己的 `usage.jsonl`，按 Magpie 当前识别的输入、输出及缓存费率估算经过 Magpie 的 API 金额。0-token 连通性测试不计作实际调用。余额不可用时不再设置卡片级错误，以免错误提示遮住本地金额窗口。

本地金额不等于完整历史账单：它不覆盖其他软件、其他电脑或迁移前的调用，也不等于服务端扣款。本地累计读取失败时，卡片会说明用量日志暂不可读，不会把失败当成零用量。

赠送的 1,000 元人民币及一个月有效期不用于推算美元余额；邮件发出日期未配置，因此插件不填写有效期或到期日。后续动态追加或延期仍以服务端返回为准。

## 凭据与边界

- API Key 由 Magpie 的凭据存储管理，不写入本仓库、README 或错误消息。
- 插件只访问 `co.air-outer.com`，不经过作者或其他第三方服务器。
- 余额能否读取取决于服务端是否向这个专属 Key 开放账号字段。模型可用与余额可读分别验证；未获得实际余额响应前不能承诺卡片一定显示剩余金额。
- 当前费率来自 Magpie 的 `magpie model price step5-airouter/step-5`：输入 $1 / 1M tokens，输出 $2.7 / 1M tokens，缓存读取 $0.1 / 1M tokens，缓存写入 $0。费率变化需要更新插件。
- 插件不会自动签到、创建或轮换 Key，也不会修改现有模型路由。

## 开发与测试

需要 Node.js 22 或更高版本，无第三方运行时依赖：

```sh
npm test
```

## 项目

- [English README](README.md)
- [更新、问题与建议](https://github.com/sukuangllp/magpie-step5/issues)
- MIT 许可；余额接口的 New API 约定参考见 [NOTICE](NOTICE)。
