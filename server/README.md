# GPT Image Playground 后端

ASP.NET Core 11 Minimal API 使用 Native AOT 发布。应用在同一个 HTTP 端口提供 Vite 前端和健康检查。`GET /healthz` 返回 `{"status":"ok"}`。

## 第一阶段目标

- 后端在运行时读取渠道配置，包括供应商类型、模型、上游地址和 API Key。前端从后端读取可选渠道，使用现有配置选择器。返回给前端的配置只包含展示和调用所需的字段，例如渠道名称、供应商类型、模型和同源转发地址。上游地址和 API Key 由服务端管理。
- 前端通过同源 API 调用所选渠道。后端按渠道 ID 找到上游，注入供应商凭据，转发请求和响应，支持图片上传和流式响应。前端复用已有的供应商适配器和图库逻辑。
- SQL Server 持久化、MinIO 资源归档和 Windows 域账号登录留到后续阶段。

## 渠道配置

编辑 [appsettings.json](appsettings.json) 的 `ApiGateway`。文件包含 GPT Image、Nano Banana、Seedream 和 Agent 文本四条示例渠道，已启用供本地预览。实际调用前需配置可用的上游地址和 API Key 环境变量。

- 将需要的渠道设为 `"enabled": true`，按实际渠道填写上游地址和模型 ID。用 `apiKeyEnv` 指定保存真实 API Key 的环境变量。旧配置省略 `enabled` 时按启用处理。
- 配置接口只返回启用的渠道，关闭的渠道停止转发。用 `isDefault` 指定默认渠道。未指定启用的默认渠道时，使用第一条启用的渠道。同一模型的多条渠道使用各自的 `id` 和 `name`。[前端预置配置](../README.md#preset-config)
- 示例的 Agent 混合模式使用 Agent 文本和 GPT Image 两条渠道。启用两条渠道后，配置接口会返回对应的 Agent 预置。
- `GET /api/gateway/config` 返回公开的渠道信息。前端启动时用现有预置逻辑合并配置，并通过同源的 `/api/channels/<id>/` 调用上游。
- 后端每次请求都读取配置文件。可原子替换该文件，刷新页面查看最新渠道。配置不可用时接口返回 `503`，前端保留上一次加载成功的配置。
- 网关版启用 `VITE_SHOW_PRESET_CONFIG_ONLY`、`VITE_LOCK_PRESET_CONFIG_PARAMS` 和 `VITE_PREVENT_PRESET_CONFIG_DELETION`。加载到至少一条预置后，用户只能选择预置渠道和模型，不能新增、复制、删除渠道或编辑预置参数。API Key 输入框仍可编辑，网关始终使用服务端凭据。

### 上游鉴权

`provider` 选择前端请求协议。`upstream.auth` 可省略，也可对任意渠道指定 `bearer` 或 `googleApiKey`。例如兼容 Gemini 原生协议的中转服务要求 Bearer 鉴权时，保留 `"provider": "google"`，在 `upstream` 中添加 `"auth": "bearer"`。

| provider | 默认 auth | 网关注入的请求头 |
|---|---|---|
| `openai`、`bytedance` | `bearer` | `Authorization: Bearer <Key>` |
| `google` | `googleApiKey` | `x-goog-api-key: <Key>` |

网关会移除浏览器传来的鉴权头和 Cookie。当前没有用户登录，能访问网关的客户端可以使用服务端额度。请仅开放给可信网络或放在带鉴权的反向代理后。

### 模型映射

四条示例渠道都在 `upstream.modelMap` 中配置了「前端模型 ID → 上游模型 ID」。右侧的值是占位符，使用前请替换为渠道提供的模型 ID。两者相同时可删除 `modelMap`。以下是 GPT Image 渠道的示例。

```json
{
  "modelMap": {
    "gpt-image-2.6-sunburst": "image-prod-01"
  }
}
```

前端继续显示和使用 `model`。多模型渠道可用逗号分隔模型 ID，用 `selectedModel` 指定初始选择。映射按渠道独立生效，覆盖 JSON 顶层模型、Responses 绘图工具、SVG 模型、图片编辑表单和 Gemini 请求路径。提示词和历史消息保持原样。

未命中的模型原样转发。`modelMap` 不限制可调用的模型。网关透传上游响应，模型列表或错误信息可能包含真实模型 ID。

## 本地开发

安装 Node.js 24 LTS 和 .NET SDK 11.0.101。macOS 原生发布需要 Xcode Command Line Tools，Linux 原生发布需要 Clang 和 zlib 开发包。[.NET Native AOT 文档](https://learn.microsoft.com/dotnet/core/deploying/native-aot/)

在仓库根目录运行 `npm ci`，然后在 VS Code 选择「调试前后端」。后端监听 `127.0.0.1:8080` 后启动 Vite，浏览器打开 `http://127.0.0.1:5174/`。编辑 `server/appsettings.json` 后刷新页面即可。

也可在仓库根目录分两个终端依次运行以下命令。

```sh
(cd server && PLAYGROUND_GATEWAY_CONFIG_PATH="$PWD/appsettings.json" dotnet run -- --urls http://127.0.0.1:8080)
npm run dev -- --config server/vite.config.ts --port 5174 --strictPort
```

普通的 `npm run dev` 和 `npm run build` 沿用上游配置。开发时请将密钥文件放在仓库外。网关联调配置会阻止 Vite 直接提供后端配置和部署文件。

## 同步上游

网关联调、本机发布和 Docker 使用 [server/vite.config.ts](vite.config.ts)。它加载根目录的 Vite 配置，通过模块别名让上游的预置加载入口使用 [gatewayPreset.ts](gatewayPreset.ts)。页面启动时请求同源配置，继续使用上游导入器和预置合并逻辑。网关模式忽略 `VITE_DEFAULT_API_URL`。设置环境变量 `VITE_GATEWAY_PRESETS=false` 可恢复上游构建时预置。

合并 `main` 后，在仓库根目录运行以下命令。若上游移动了预置加载入口，网关构建会报错。请检查 `src/App.tsx` 对 `customProviderConfigUrl` 的导入路径并调整服务端 Vite 别名。

```sh
npm run build -- --config server/vite.config.ts
npm test
```

在仓库根目录执行以下命令，使用本机模拟上游验证网关，无需真实 Key。也可将已发布的可执行文件路径作为脚本参数。

```sh
(cd server && dotnet build)
node server/scripts/checkGateway.mjs
```

## 本机原生发布

从仓库根目录运行 `./server/scripts/publish.sh`。脚本构建前端并发布后端，将前端复制到原生可执行文件旁的 `wwwroot/`。发布路径按系统和架构区分，Apple Silicon Mac 的启动命令如下。

```sh
ASPNETCORE_URLS=http://127.0.0.1:8080 ./server/artifacts/osx-arm64/Playground.Server
```

## Docker 部署

在仓库根目录运行以下命令。Docker 使用目标架构的 .NET SDK 构建原生可执行文件，运行镜像支持 `linux/amd64` 和 `linux/arm64`。

```sh
docker compose -f deploy/nnn/compose.yaml up --build -d
docker compose -f deploy/nnn/compose.yaml logs app
```

默认访问 `http://127.0.0.1:8080`。通过环境变量 `APP_BIND_ADDRESS` 和 `APP_PORT` 修改宿主机监听地址和端口。

Compose 默认只读挂载 `server/`，在容器内读取 `/config/appsettings.json`。也可通过 `PLAYGROUND_GATEWAY_CONFIG_DIR` 指向自己的配置目录。将示例中的 Key 环境变量写入本地 `deploy/nnn/gateway.env`，或用 `PLAYGROUND_GATEWAY_ENV_FILE` 指定环境变量文件。更新文件中的 Key 后重建容器实例即可。渠道 JSON 修改后刷新页面即可。

启动本机产物或容器后，可用以下命令验证首页、静态资源、健康检查和未知路由。最后一条命令应输出 `404`。

```sh
curl -fsS http://127.0.0.1:8080/ -o /dev/null
curl -fsS http://127.0.0.1:8080/en/ -o /dev/null
curl -fsS http://127.0.0.1:8080/manifest.webmanifest -o /dev/null
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/api/gateway/config
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/missing
```

停止容器时运行 `docker compose -f deploy/nnn/compose.yaml down`。

## 后续 SQL Server 选型

优先验证 `Microsoft.Data.SqlClient` 8.x 和参数化 ADO.NET。渠道配置和调用归档可以用显式 SQL 实现，模板目前零数据库包依赖。SqlClient 8 改进了部分裁剪和 AOT 路径，完整的驱动支持仍在推进。[SqlClient 8 发布说明](https://github.com/dotnet/SqlClient/releases/tag/v8.0.0)

EF Core 的 Native AOT 查询预编译仍属于实验功能。若后续对象映射增多，可以评估 Dapper.AOT 的编译期映射，仍需验证它使用的 SQL Server 驱动。[EF Core Native AOT](https://learn.microsoft.com/ef/core/performance/nativeaot-and-precompiled-queries) · [Dapper.AOT](https://aot.dapperlib.dev/)

接入前使用与生产镜像一致的 Linux Native AOT 产物测试真实 SQL Server。验收包括发布无裁剪或 AOT 警告、TLS 证书校验、参数化读写、中文文本和事务回滚。通过后再确定驱动依赖。
