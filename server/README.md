# GPT Image Playground 后端

ASP.NET Core 11 Minimal API 使用 Native AOT 发布。应用在同一个 HTTP 端口提供 Vite 前端和健康检查。`GET /healthz` 返回 `{"status":"ok"}`。

## 功能

- 后端从 SQL Server 读取渠道配置和 API Key。前端从后端读取可选渠道，使用现有配置选择器。返回给前端的配置只包含展示和调用所需的字段，例如渠道名称、供应商类型、模型和同源转发地址。上游地址和 API Key 由服务端管理。
- 前端通过同源 API 调用所选渠道。后端按渠道 ID 找到上游，注入供应商凭据，转发请求和响应，支持图片上传和流式响应。前端复用已有的供应商适配器和图库逻辑。

## 域登录

网关版网页使用 PORTS 域账号登录。可输入短账号、`PORTS\短账号` 或 `短账号@ports.com`。服务端先用短账号查询 `dbo.viewEmployee`。没有匹配的 `UserLoginId` 时提示「账号不存在」。有匹配记录但没有一条 `Recflg` 为大写 `A` 时提示「账号状态异常」。这两种情况均返回 `401`，查询失败时返回 `503`，均不会向域控发送凭据。

员工状态检查通过后，服务端通过 TLS 连接域控，使用 `PORTS\短账号` 绑定，再在 `DC=ports,DC=com` 下查询并核对 `sAMAccountName`。无需服务账号或 Windows 域成员身份。

在 `server/appsettings.json` 的 `ActiveDirectory.Hosts` 中配置域控主机名或 IP，按尝试顺序用逗号分隔。连接、TLS 或目录服务出错时尝试下一台。域控明确拒绝凭据时立即返回 `401`，避免重复累计密码错误次数。地址为空或所有域控均不可用时返回 `503`。

后端通过 LDAPS 或 StartTLS 加密传输。默认验证域控证书。将 `SkipCertificateValidation` 设为 `true` 会跳过所有已配置域控的证书验证。此时无法确认服务器身份，网络被劫持时域密码可能泄露。此开关仅影响域登录连接。

| 环境变量 | 默认值与用途 |
|---|---|
| `ActiveDirectory__Hosts` | 必填，无默认地址 |
| `ActiveDirectory__StartTls` | 默认 `false` 使用 LDAPS，设为 `true` 使用 StartTLS |
| `ActiveDirectory__Port` | LDAPS 默认 `636`，StartTLS 默认 `389`，可指定其他端口 |
| `ActiveDirectory__SkipCertificateValidation` | 默认 `false`。设为 `true` 时忽略 `CaCertificate` |
| `ActiveDirectory__CaCertificate` | 默认使用系统信任库。也可指定 PEM 或 DER 格式的企业根证书绝对路径，容器中需挂载该文件并允许应用读取 |

修改配置后重启后端。

登录支持任意主机名和 IP 地址。HTTP 会明文传输密码和会话，仅建议在可信内网使用。后端收到 HTTPS 请求时会为登录 Cookie 设置 Secure。若反向代理终止 TLS 并通过 HTTP 转发，请在代理端为 playground-session Cookie 添加 Secure 属性。

登录接口按后端看到的来源 IP 每分钟允许 20 次请求，超过限制返回 `429`。使用反向代理时，同一代理地址的用户共享此限制。

- `POST /api/auth/login` 接收 JSON 字段 `userName` 和 `password`。验证成功后返回短账号，浏览器通过 HttpOnly、SameSite=Strict 的 Cookie 保持会话。服务端只在内存中保存会话标识与账号，8 小时后或服务重启时失效。
- `GET /api/auth/session` 返回当前账号。点击顶栏「退出登录」会调用 `POST /api/auth/logout` 撤销会话。
- 渠道配置、转发和任务接口在未登录时返回 `401`。异步任务仅限提交账号查询和取消。同一浏览器用户配置中的本地图片、历史记录和设置仍由不同域账号共享。

## 单实例异步转发

网关版前后端一起部署后，生成、编辑和 Agent 请求自动使用异步转发，支持流式预览。上游生成可以超过 60 秒，前端仍受渠道的 `Timeout` 限制。无需修改 Nginx 超时或增加数据库表。

- 前端向渠道提交带 `X-Gateway-Async: 1` 的 POST 请求。网关返回 `202` 和 `X-Gateway-Task` 任务标识。未带异步标记的请求沿用直接转发。
- 前端携带该标识请求 `GET /api/gateway/tasks`，每次最多等待 20 秒。`X-Gateway-State` 为 `pending` 时继续等待，为 `more` 时读取当前分段，为 `done` 时读取最后一段。取消任务使用同一路径的 DELETE 请求。
- 任务只保存在进程内存中，取完或取消后释放，连续 2 分钟无人查询自动清理。上游请求最长运行 11 分钟。服务重启会丢失未取完的任务。
- 最多同时保留 16 个任务，请求体合计预留上限为 600 MiB，超限返回 `429`。每个任务的响应缓冲达到约 2 MiB 时暂停读取上游，待前端取走数据后继续。

## 渠道配置

在目标 SQL Server 数据库首次执行 [sql/initGateway.sql](sql/initGateway.sql)，创建 `dbo.PlaygroundApiConfig` 并写入四条示例渠道。已有此表时无需重复执行。网关数据库账号需有该表和 `dbo.viewEmployee` 视图的 SELECT 权限。密钥以明文保存，请限制表和备份的访问权限。

在本地创建 `server/appsettings.json`，填写域控地址和 SQL Server 连接字符串。此文件已加入 Git 忽略列表。

```json
{
  "ActiveDirectory": {
    "Hosts": "xm1-ad5.ports.com,xm1-ad1.ports.com",
    "SkipCertificateValidation": false
  },
  "ConnectionStrings": {
    "AIGC": ""
  }
}
```

每行配置一个模型。使用前填写 `ApiKey`，核对 `BaseUrl` 和 `UpstreamModel` 中的示例值。配置相同的上游可用不同的 `Id` 增加模型。[前端预置配置](../README.md#preset-config)

- `GET /api/gateway/config` 向已登录用户返回渠道信息。前端登录后用现有预置逻辑合并配置，并通过同源的 `/api/channels/<id>/` 调用上游。
- 网关在加载配置和提交渠道请求时读取数据库。保存修改后刷新页面即可查看最新渠道。配置不可用时接口返回 `503`，前端保留上一次加载成功的配置。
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

映射仅替换与 `Model` 相同的模型 ID，适用于 JSON、图片编辑表单、Responses 绘图工具、SVG 模型和 Gemini 请求路径。其他模型 ID 原样转发。网关会移除浏览器传来的鉴权头和 Cookie。所有通过员工状态检查和域验证的账号均可使用服务端额度，请按需限制访问范围。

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

普通的 `npm run dev` 和 `npm run build` 沿用上游配置，与桌面客户端一样不启用域登录。Vite 已限制访问本地连接文件和部署目录。

## 同步上游

网关联调、本机发布和 Docker 使用 [server/vite.config.ts](vite.config.ts)。它加载根目录的 Vite 配置，通过模块别名接入 [网关预置](gatewayPreset.ts) 和 [异步请求](gatewayFetch.ts)。页面启动时请求同源配置，继续使用上游导入器和预置合并逻辑。网关模式忽略 `VITE_DEFAULT_API_URL`。设置环境变量 `VITE_GATEWAY_PRESETS=false` 可恢复上游构建时预置，网关版仍需域登录。

### 合并后检查

合并上游 `main` 后，优先在 `server/` 内适配网关。浏览器提交请求时，[gatewayFetch.ts](gatewayFetch.ts) 调用 [上游 apiFetch](../src/lib/platform.ts)，并重新导出该模块的其他接口。上游函数内部的改动会随合并生效，无需复制实现。查询和取消任务直接使用浏览器 `fetch`。

| 上游变更 | 检查与处理 |
|---|---|
| 预置加载入口或配置格式变化 | 核对 [App.tsx](../src/App.tsx) 对 `./lib/customProviderConfigUrl` 的导入，按需更新 Vite 别名和 [gatewayPreset.ts](gatewayPreset.ts) 的配置转换。 |
| `apiFetch` 移动或签名变化 | 核对供应商的 `../lib/platform` 和 Agent 的 `./platform` 导入。同步调整别名及包装函数的参数、返回值和取消信号。包装层自身导入原模块的路径应避开别名，防止循环引用。 |
| 新增供应商、接口或改用原生 `fetch`、SDK | 逐个确认耗时请求经过网关包装层。当前仅接管同源 `/api/channels/` 下的 POST 请求。接口路径变化时同步核对 [GatewayProxy.cs](GatewayProxy.cs) 的 `IsAllowed` 和模型映射。 |
| 超时、重试或流式解析变化 | 检查长任务是否被提前中止，轮询是否会重复提交生成请求，以及 SSE 预览和取消是否正常。 |

### 验证网关

在仓库根目录运行以下命令。确保未设置 `VITE_GATEWAY_PRESETS=false` 或 `TAURI_ENV_PLATFORM`，以启用网关版构建。

```sh
npm run build -- --config server/vite.config.ts
npm test
```

以下命令用 OpenSSL 生成临时证书，通过 Debug 版后端、本机模拟域控和模拟上游验证登录、会话与转发逻辑，无需真实域账号、数据库或 API Key。

```sh
(cd server && dotnet build)
node server/scripts/checkGateway.mjs
```

运行 `node server/scripts/checkGateway.mjs --slow` 可额外验证上游静默 65 秒后的结果和闲置任务清理，约需 2 分钟。

**构建检查只能确认两个网关模块已打包，个别调用仍可能绕过别名。** 请求入口变化时，按[本地开发](#本地开发)启动网关版，在浏览器开发者工具的「网络」面板逐项验证受影响的生成、编辑和 Agent 请求。

1. 登录后刷新页面，确认 `GET /api/gateway/config` 成功且渠道列表正确。
2. 确认渠道 POST 带有 `X-Gateway-Async: 1`，并收到 `202` 和 `X-Gateway-Task`。
3. 确认后续通过 `GET /api/gateway/tasks` 查询同一任务。上游静默时，每轮等待约 20 秒，等待期间不重复提交同一 POST。
4. 对流式请求检查预览和最终结果。生成中途取消时，应看到 `DELETE /api/gateway/tasks`，随后停止轮询。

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

启动本机产物或容器后，可用以下命令验证首页、静态资源、健康检查和未知路由。最后两条命令应分别输出 `401`（未登录）和 `404`（未知路由）。

```sh
curl -fsS http://127.0.0.1:8080/ -o /dev/null
curl -fsS http://127.0.0.1:8080/en/ -o /dev/null
curl -fsS http://127.0.0.1:8080/manifest.webmanifest -o /dev/null
curl -fsS http://127.0.0.1:8080/healthz
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/gateway/config
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/missing
```

停止容器时运行 `docker compose -f deploy/nnn/compose.yaml down`。
