# GPT Image Playground 后端

ASP.NET Core 11 Minimal API 使用 Native AOT 发布。应用在同一个 HTTP 端口提供 Vite 前端和健康检查。`GET /healthz` 返回 `{"status":"ok"}`。

## 功能

- 后端从 SQL Server 读取渠道配置和 API Key。前端从后端读取可选渠道，使用现有配置选择器。返回给前端的配置只包含展示和调用所需的字段，例如渠道名称、供应商类型、模型和同源转发地址。上游地址和 API Key 由服务端管理。
- 前端通过同源 API 调用所选渠道。后端按渠道 ID 找到上游，注入供应商凭据，转发请求和响应，支持图片上传和流式响应。前端复用已有的供应商适配器和图库逻辑。

## 渠道配置

在目标 SQL Server 数据库首次执行 [sql/initGateway.sql](sql/initGateway.sql)，创建 `dbo.PlaygroundApiConfig` 并写入四条示例渠道。已有此表时无需重复执行。网关账号只需该表的 SELECT 权限。密钥以明文保存，请限制表和备份的访问权限。

在本地创建 `server/appsettings.json`，将 SQL Server 连接字符串填入 `ConnectionStrings.AIGC`。此文件已加入 Git 忽略列表。

```json
{
  "ConnectionStrings": {
    "AIGC": ""
  }
}
```

每行配置一个模型。使用前填写 `ApiKey`，核对 `BaseUrl` 和 `UpstreamModel` 中的示例值。配置相同的上游可用不同的 `Id` 增加模型。[前端预置配置](../README.md#preset-config)

- `GET /api/gateway/config` 返回公开的渠道信息。前端启动时用现有预置逻辑合并配置，并通过同源的 `/api/channels/<id>/` 调用上游。
- 网关每次请求读取数据库。保存修改后刷新页面即可查看最新渠道。配置不可用时接口返回 `503`，前端保留上一次加载成功的配置。
- 网关版启用 `VITE_SHOW_PRESET_CONFIG_ONLY`、`VITE_LOCK_PRESET_CONFIG_PARAMS` 和 `VITE_PREVENT_PRESET_CONFIG_DELETION`。加载到至少一条预置后，用户只能选择预置渠道和模型，不能新增、复制、删除渠道或编辑预置参数。API Key 输入框仍可编辑，网关始终使用服务端凭据。

### 字段说明

| 常用字段 | 用途 |
|---|---|
| `Id` | 渠道唯一标识，用于转发路径和 Agent 引用。最长 80 位，限英文字母、数字、下划线和连字符，以字母或数字开头。 |
| `Name` | 前端显示的配置名称。 |
| `Provider` | 上游协议，支持 `openai`、`google`、`bytedance`。 |
| `ApiMode` | 图像接口填 `images`。OpenAI 协议还支持 `responses`。 |
| `BaseUrl` | 上游 API 基址，网关直接拼接接口路径。使用 DMXAPI 时，OpenAI 兼容接口填 `https://www.dmxapi.cn/v1`，Gemini 原生接口填 `https://www.dmxapi.cn/v1beta`。 |
| `ApiKey` | 直接填写密钥，不加 Bearer 前缀。留空仍可展示，调用该渠道返回 503。 |
| `Auth` | 留空自动选择鉴权方式。OpenAI 和火山方舟默认用 `bearer`，发送 `Authorization: Bearer <Key>`。Google 默认用 `googleApiKey`，发送 `x-goog-api-key: <Key>`。中转服务有特殊要求时可手动指定。 |
| `Model` | 前端识别和请求的单个模型 ID，决定可用的模型参数。 |
| `UpstreamModel` | 直接填写对应的上游模型 ID，例如 `image-prod-01`。两边相同可留空。 |
| `Enabled` | 1 启用，0 隐藏并停止转发。默认 1。 |
| `SortOrder` | 升序排列，默认 0。同值按 Id 排序。 |
| `IsDefault` | 1 表示默认渠道。最多一个启用的默认渠道，未指定时取第一条启用的渠道。 |
| `ShowInModelList` | 1 允许在首页模型列表中切换到此渠道。当前渠道仍会显示。 |
| `Description` | 前端展示的配置说明，支持 Markdown。 |

映射仅替换与 `Model` 相同的模型 ID，适用于 JSON、图片编辑表单、Responses 绘图工具、SVG 模型和 Gemini 请求路径。其他模型 ID 原样转发。网关会移除浏览器传来的鉴权头和 Cookie。能访问网关的客户端可以使用服务端额度，请仅开放给可信网络或放在带鉴权的反向代理后。

| 可选字段 | 用途 |
|---|---|
| `Timeout` | 前端单次请求等待上限，单位为秒，默认 600，界面范围 10–600。 |
| `StreamImages` | 1 启用流式响应。Google 和 OpenAI Responses 默认开启，具体支持取决于模型。 |
| `StreamPartialImages` | 流式生成时请求的中间预览图数量，0–3，默认 1。 |
| `ResponseFormatB64Json` | 1 请求上游以 `b64_json` 返回图片。 |
| `ReasoningEffort` | 文本模型推理强度，可选 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，以模型支持为准。 |
| `ImageGenerationModel` | Responses 的 `image_generation` 工具调用的绘图模型 ID。 |
| `SvgModel` | 输出 SVG 时将位图转换成 SVG 的文本模型 ID。 |
| `SvgReasoningEffort` | 编写 SVG 时使用的推理强度。 |
| `TransparentBackgroundMethod` | `api` 请求上游生成透明背景，`local` 在本地抠图。 |
| `CodexCli` | 1 使用 Codex CLI 兼容参数。普通 API 留空。 |
| `AgentConfig` | 全局 Agent 预置，仅一行填写 JSON，其余留空。引用的渠道停用时隐藏预置。 |

`AgentConfig` 的 `apiConfigMode` 支持 `off`（关闭）、`native`（Responses 原生绘图工具）和 `hybrid`（分别指定文本和绘图渠道）。`textProfileId`、`imageProfileId` 引用表中的 `Id`。示例配置放在 Agent 文本行。

```json
{"apiConfigMode":"hybrid","textProfileId":"gateway-agent-text","imageProfileId":"gateway-gpt-image"}
```

## 本地开发

安装 Node.js 24 LTS 和 .NET SDK 11.0.101。macOS 原生发布需要 Xcode Command Line Tools，Linux 原生发布需要 Clang 和 zlib 开发包。[.NET Native AOT 文档](https://learn.microsoft.com/dotnet/core/deploying/native-aot/)

配置好 `server/appsettings.json` 后，在仓库根目录运行 `npm ci`，然后在 VS Code 选择「调试前后端」。后端监听 `127.0.0.1:8080` 后启动 Vite，浏览器打开 `http://127.0.0.1:5174/`。

也可在仓库根目录分两个终端依次运行以下命令。

```sh
(cd server && dotnet run -- --urls http://127.0.0.1:8080)
npm run dev -- --config server/vite.config.ts --port 5174 --strictPort
```

普通的 `npm run dev` 和 `npm run build` 沿用上游配置。Vite 已限制访问本地连接文件和部署目录。

## 同步上游

网关联调、本机发布和 Docker 使用 [server/vite.config.ts](vite.config.ts)。它加载根目录的 Vite 配置，通过模块别名让上游的预置加载入口使用 [gatewayPreset.ts](gatewayPreset.ts)。页面启动时请求同源配置，继续使用上游导入器和预置合并逻辑。网关模式忽略 `VITE_DEFAULT_API_URL`。设置环境变量 `VITE_GATEWAY_PRESETS=false` 可恢复上游构建时预置。

合并 `main` 后，在仓库根目录运行以下命令。若上游移动了预置加载入口，网关构建会报错。请检查 `src/App.tsx` 对 `customProviderConfigUrl` 的导入路径并调整服务端 Vite 别名。

```sh
npm run build -- --config server/vite.config.ts
npm test
```

在仓库根目录执行以下命令，使用本机模拟上游验证网关，使用 Debug 版隔离测试数据，无需数据库和真实 Key。

```sh
(cd server && dotnet build)
node server/scripts/checkGateway.mjs
```

## 本机原生发布

从仓库根目录运行 `./server/scripts/publish.sh`。脚本构建前端并发布后端，将前端复制到原生可执行文件旁的 `wwwroot/`。发布目录包含本地 `appsettings.json`，分发前请移除凭据。发布路径按系统和架构区分，Apple Silicon Mac 的启动命令如下。

```sh
ASPNETCORE_URLS=http://127.0.0.1:8080 ./server/artifacts/osx-arm64/Playground.Server
```

## Docker 部署

Compose 将本地 `server/appsettings.json` 只读挂载到容器。构建镜像时会排除此文件。

在仓库根目录运行以下命令。Docker 使用目标架构的 .NET SDK 构建原生可执行文件，运行镜像支持 `linux/amd64` 和 `linux/arm64`。

```sh
docker compose -f deploy/nnn/compose.yaml up --build -d
docker compose -f deploy/nnn/compose.yaml logs app
```

默认访问 `http://127.0.0.1:8080`。通过环境变量 `APP_BIND_ADDRESS` 和 `APP_PORT` 修改宿主机监听地址和端口。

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
