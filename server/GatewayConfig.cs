using System.Buffers;
using System.Text.Json;
using System.Text.RegularExpressions;

internal sealed partial class GatewayConfig(ILogger<GatewayConfig> logger)
{
  private static readonly string[] PublicProfileFields =
  [
    "id", "name", "provider", "apiMode", "model", "selectedModel", "showInModelList", "description",
    "timeout", "streamImages", "streamPartialImages", "responseFormatB64Json",
    "reasoningEffort", "imageGenerationModel", "svgModel", "svgReasoningEffort",
    "transparentBackgroundMethod", "codexCli"
  ];

  private static readonly string[] PublicAgentFields = ["apiConfigMode", "textProfileId", "imageProfileId"];

  private readonly string configPath = Environment.GetEnvironmentVariable("PLAYGROUND_GATEWAY_CONFIG_PATH")
    ?? Path.Combine(AppContext.BaseDirectory, "gateway", "appsettings.json");

  internal async Task<IResult> GetPresetAsync(HttpContext context)
  {
    context.Response.Headers.CacheControl = "no-store";
    var snapshot = await ReadAsync(context.RequestAborted);
    if (snapshot is null) return Results.Text("网关配置不可用", statusCode: StatusCodes.Status503ServiceUnavailable);

    var bytes = new ArrayBufferWriter<byte>();
    using var json = new Utf8JsonWriter(bytes);
    json.WriteStartObject();
    json.WriteStartArray("profiles");
    foreach (var channel in snapshot.Channels.Values)
    {
      json.WriteStartObject();
      WriteFields(json, channel.Profile, PublicProfileFields);
      if (channel.Id == snapshot.DefaultChannelId) json.WriteBoolean("isDefault", true);
      json.WriteString("baseUrl", $"/api/channels/{channel.Id}/");
      json.WriteString("apiKey", "gateway-managed");
      json.WriteBoolean("apiProxy", false);
      json.WriteEndObject();
    }
    json.WriteEndArray();
    if (snapshot.Agent is { } agent)
    {
      json.WriteStartObject("agent");
      WriteFields(json, agent, PublicAgentFields);
      json.WriteEndObject();
    }
    json.WriteEndObject();
    json.Flush();
    return Results.Bytes(bytes.WrittenSpan.ToArray(), "application/json");
  }

  internal async Task<GatewaySnapshot?> ReadAsync(CancellationToken cancellationToken)
  {
    try
    {
      // 配置文件可在请求期间被重新发布，每次请求只使用打开时的文件快照。
      await using var stream = File.Open(configPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
      using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
      var config = doc.RootElement.GetProperty("ApiGateway");
      var profiles = config.GetProperty("profiles");
      var channels = new Dictionary<string, GatewayChannel>(StringComparer.Ordinal);
      var configuredIds = new HashSet<string>(StringComparer.Ordinal);
      string? defaultChannelId = null;
      foreach (var profile in profiles.EnumerateArray())
      {
        var id = RequiredString(profile, "id");
        if (!ChannelId().IsMatch(id)) throw new InvalidDataException("渠道 ID 格式无效。");
        if (!configuredIds.Add(id)) throw new InvalidDataException("渠道 ID 重复。");
        if (profile.TryGetProperty("enabled", out var enabled) && !enabled.GetBoolean()) continue;

        var provider = RequiredString(profile, "provider");
        var mode = RequiredString(profile, "apiMode");
        var upstream = profile.GetProperty("upstream");
        var auth = upstream.TryGetProperty("auth", out var configuredAuth)
          ? configuredAuth.GetString()
          : provider == "google" ? "googleApiKey" : "bearer";
        var keyEnv = RequiredString(upstream, "apiKeyEnv");
        var baseUrl = RequiredString(upstream, "baseUrl");
        RequiredString(profile, "name");
        RequiredString(profile, "model");

        if (!EnvironmentName().IsMatch(keyEnv)) throw new InvalidDataException("环境变量名格式无效。");
        if (auth is not ("bearer" or "googleApiKey"))
          throw new InvalidDataException($"渠道 {id} 的 upstream.auth 只支持 bearer 和 googleApiKey。");
        if (provider is not ("openai" or "google" or "bytedance")
            || (mode != "images" && !(provider == "openai" && mode == "responses")))
          throw new InvalidDataException($"渠道 {id} 的供应商或 API 模式不受支持。");
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")
            || uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0)
          throw new InvalidDataException("上游地址必须是 HTTP 或 HTTPS API 基址。");

        var modelMap = new Dictionary<string, string>(StringComparer.Ordinal);
        if (upstream.TryGetProperty("modelMap", out var mapping))
        {
          foreach (var entry in mapping.EnumerateObject())
          {
            var source = entry.Name;
            var target = entry.Value.GetString();
            if (string.IsNullOrWhiteSpace(target) || target != target.Trim())
              throw new InvalidDataException($"渠道 {id} 的上游模型 ID 无效。");
            if (provider == "google")
            {
              if (source.StartsWith("models/", StringComparison.Ordinal)) source = source["models/".Length..];
              if (target.StartsWith("models/", StringComparison.Ordinal)) target = target["models/".Length..];
              if (!GeminiModelId().IsMatch(source) || !GeminiModelId().IsMatch(target))
                throw new InvalidDataException("Gemini 模型映射必须使用模型 ID。");
            }
            if (string.IsNullOrWhiteSpace(source) || source != source.Trim() || !modelMap.TryAdd(source, target))
              throw new InvalidDataException("模型映射包含空白或重复的模型 ID。");
          }
        }

        channels.Add(id, new GatewayChannel(id, provider, mode, uri, auth, keyEnv, modelMap, profile.Clone()));
        if (profile.TryGetProperty("isDefault", out var isDefault) && isDefault.GetBoolean())
        {
          if (defaultChannelId is not null) throw new InvalidDataException("只能指定一个启用的默认渠道。");
          defaultChannelId = id;
        }
      }

      defaultChannelId ??= channels.Keys.FirstOrDefault();
      if (!config.TryGetProperty("agent", out var agent)) return new GatewaySnapshot(channels, defaultChannelId, null);
      if (agent.ValueKind != JsonValueKind.Object)
        throw new InvalidDataException("Agent 配置必须是对象。");
      if (agent.TryGetProperty("apiConfigMode", out var agentMode) && agentMode.GetString() is not ("off" or "native" or "hybrid"))
        throw new InvalidDataException("Agent 模式无效。");
      var agentAvailable = true;
      foreach (var field in PublicAgentFields.AsSpan(1))
      {
        if (!agent.TryGetProperty(field, out _)) continue;
        var id = RequiredString(agent, field);
        if (!configuredIds.Contains(id)) throw new InvalidDataException("Agent 引用的渠道不存在。");
        if (!channels.ContainsKey(id)) agentAvailable = false;
      }
      return new GatewaySnapshot(channels, defaultChannelId, agentAvailable ? agent.Clone() : null);
    }
    catch (Exception err) when (err is IOException or UnauthorizedAccessException or JsonException
      or InvalidOperationException or KeyNotFoundException or InvalidDataException)
    {
      logger.LogWarning("网关配置读取或校验失败（{Reason}）", err is InvalidDataException ? err.Message : err.GetType().Name);
      return null;
    }
  }

  private static string RequiredString(JsonElement item, string name)
  {
    if (item.TryGetProperty(name, out var field) && field.ValueKind == JsonValueKind.String
        && field.GetString() is { } value && !string.IsNullOrWhiteSpace(value) && value == value.Trim())
      return value;
    throw new InvalidDataException($"配置字段 {name} 缺少有效值。");
  }

  private static void WriteFields(Utf8JsonWriter json, JsonElement source, string[] fields)
  {
    foreach (var field in fields)
    {
      if (!source.TryGetProperty(field, out var value)) continue;
      json.WritePropertyName(field);
      value.WriteTo(json);
    }
  }

  [GeneratedRegex(@"\A[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\z")]
  private static partial Regex ChannelId();

  [GeneratedRegex(@"\A[A-Za-z_][A-Za-z0-9_]*\z")]
  private static partial Regex EnvironmentName();

  [GeneratedRegex(@"\A[A-Za-z0-9._-]+\z")]
  private static partial Regex GeminiModelId();
}

internal sealed record GatewaySnapshot(
  Dictionary<string, GatewayChannel> Channels, string? DefaultChannelId, JsonElement? Agent);

internal sealed record GatewayChannel(
  string Id, string Provider, string Mode, Uri BaseUri, string Auth, string KeyEnv,
  IReadOnlyDictionary<string, string> ModelMap, JsonElement Profile);
