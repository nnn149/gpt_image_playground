using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Runtime.InteropServices;

internal sealed class CallResult
{
  public Guid RequestId { get; set; } = Guid.NewGuid();
  public string Status { get; set; } = "running";
  public DateTime? Finished { get; set; }
  public DateTime? FirstByte { get; set; }
  public int? HttpStatus { get; set; }
  public int? GatewayStatus { get; set; }
  public string? JobId { get; set; }
  public string? UpstreamId { get; set; }
  public string? Model { get; set; }
  public string? Usage { get; set; }
  public int Outputs { get; set; }
  public int? Failed { get; set; }
  public string? Stage { get; set; }
  public string? Error { get; set; }
  public string? Message { get; set; }
  public string Capture { get; set; } = "complete";
}

internal sealed class ImageWork
{
  public Guid RequestId { get; set; }
  public string Role { get; set; } = "";
  public int Ordinal { get; set; }
  public string? Tool { get; set; }
  public string? Prompt { get; set; }
  public string? Parameters { get; set; }
  public string State { get; set; } = "pending";
  public string? Error { get; set; }
  public int Retry { get; set; }
  public DateTime? Next { get; set; }
  public byte[]? Hash { get; set; }
  public string? Url { get; set; }
}

[JsonSerializable(typeof(CallResult))]
[JsonSerializable(typeof(ImageWork))]
internal partial class RecordingJson : JsonSerializerContext;

internal static class RecordingFields
{
  internal static JsonElement Field(this JsonElement obj, string name) =>
    obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var field) ? field : default;

  internal static IEnumerable<JsonElement> Items(this JsonElement value) =>
    value.ValueKind == JsonValueKind.Array ? value.EnumerateArray() : [];

  internal static string? Text(this JsonElement obj, string key, int max = 512)
  {
    var field = obj.Field(key);
    if (field.ValueKind != JsonValueKind.String || JsonMarshal.GetRawUtf8Value(field).Length > max * 6L) return null;
    var text = field.GetString()!;
    return text.Length <= max && !text.Contains(";base64,", StringComparison.OrdinalIgnoreCase) ? text : null;
  }

  internal static string? Text(this JsonObject obj, string key, int max) =>
    obj[key]?.ToString() is { } text && text.Length <= max ? text : null;
}

internal sealed partial class ApiCall(GatewayChannel channel, string owner, string path, bool queued, ApiRecording recording)
{
  internal readonly GatewayChannel Channel = channel;
  internal readonly string Owner = owner.ToLowerInvariant();
  internal readonly string Endpoint = channel.Provider == "google" ? "models/{model}" + path[path.IndexOf(':')..] : path;
  internal readonly DateTime Received = DateTime.UtcNow;
  internal readonly Guid? TaskGuid = queued ? Guid.NewGuid() : null;
  internal readonly CallResult Result = new();
  internal Guid RunId = Guid.NewGuid();
  internal Guid? BatchId, RetryOfRunId, ParentId;
  internal int? Index, Count;
  internal string? TaskId, ConversationId, RoundId, ToolId, UserPrompt, SentPrompt, RequestedModel, ImageModel, SvgModel, ClientParams;
  internal string SourceMode = "unknown", Operation = "generate";
  internal bool Streaming = path.EndsWith(":streamGenerateContent", StringComparison.Ordinal);
  internal readonly JsonObject Parameters = new() { ["schemaVersion"] = 1 };
  internal bool Poll;
  internal bool Inserted;
  internal bool Dispatched;
  internal string? StopReason;
  private readonly Dictionary<string, int> ordinals = new();
  private readonly List<(ImageWork Item, JsonElement Value, IFormFile? File)> inputs = [];
  private const int MaxText = 1024 * 1024;

  internal string? Map(string? model) => model == Channel.Model ? Channel.UpstreamModel ?? model : model;

  private static void ReadParams(JsonObject target, JsonElement obj)
  {
    if (obj.ValueKind != JsonValueKind.Object) return;
    foreach (var field in obj.EnumerateObject())
    {
      if (field.Name is not ("size" or "aspect_ratio" or "aspectRatio" or "resolution" or "imageSize" or "image_size"
        or "google_search" or "image_search" or "thinking_level" or "thinkingLevel" or "quality" or "complexity"
        or "output_format" or "output_compression" or "moderation" or "safety_tolerance" or "n" or "transparent_output"
        or "background" or "watermark" or "frame_count" or "frame_duration_ms" or "partial_images" or "action"
        or "stream" or "response_format" or "task" or "effort" or "includeThoughts" or "model")) continue;
      if (field.Value.ValueKind is JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null ||
          obj.Text(field.Name) is not null)
        target[field.Name] = JsonValue.Create(field.Value);
    }
  }

  internal void ReadRequest(JsonElement root, IFormCollection? form = null)
  {
    var ctx = root.Field("_gatewayContext");
    JsonObject? client = null;
    if (ctx.ValueKind == JsonValueKind.Object)
    {
      if (Guid.TryParse(ctx.Text("runId"), out var run)) RunId = run;
      if (Guid.TryParse(ctx.Text("batchId"), out var batch)) BatchId = batch;
      if (Guid.TryParse(ctx.Text("retryOfRunId"), out var retry)) RetryOfRunId = retry;
      if (Guid.TryParse(ctx.Text("parentRequestId"), out var parent)) ParentId = parent;
      if (ctx.Field("requestIndex") is { ValueKind: JsonValueKind.Number } idx && idx.TryGetInt32(out var i) && i >= 0) Index = i;
      SourceMode = ctx.Text("sourceMode") is "agent" or "gallery" ? ctx.Text("sourceMode")! : "unknown";
      TaskId = ctx.Text("clientTaskId", 128);
      ConversationId = ctx.Text("conversationId", 128);
      RoundId = ctx.Text("roundId", 128);
      ToolId = ctx.Text("toolCallId", 256);
      UserPrompt = ctx.Text("userPrompt", MaxText);
      client = new JsonObject { ["schemaVersion"] = 1 };
      ReadParams(client, ctx.Field("params"));
    }
    Index ??= 0;
    RequestedModel = Channel.Provider == "google" ? path[7..path.IndexOf(':')] : root.Text("model");
    SentPrompt = root.Text("prompt", MaxText);
    SvgModel = root.Field("svg").Text("model") ?? root.Text("svg[model]");
    ReadParams(Parameters, root);
    Parameters["model"] = Map(RequestedModel);
    ReadParams(Parameters, root.Field("reasoning"));
    var generation = root.Field("generationConfig");
    ReadParams(Parameters, generation.Field("imageConfig"));
    ReadParams(Parameters, generation.Field("thinkingConfig"));
    Streaming |= Parameters.Text("stream", 8)?.Equals("true", StringComparison.OrdinalIgnoreCase) == true;
    foreach (var tool in root.Field("tools").Items())
    {
      if (tool.Text("type") == "image_generation")
      {
        ImageModel = tool.Text("model");
        SvgModel = tool.Field("svg").Text("model");
        ReadParams(Parameters, tool);
        Parameters["model"] = Map(RequestedModel);
        Parameters["image_generation_model"] = Map(ImageModel);
        AddInput("mask", tool.Field("input_image_mask").Field("image_url"));
      }
      if (tool.Field("googleSearch").ValueKind == JsonValueKind.Object)
      {
        var types = tool.Field("googleSearch").Field("searchTypes");
        Parameters["google_search"] = types.ValueKind == JsonValueKind.Undefined || types.Field("webSearch").ValueKind == JsonValueKind.Object;
        Parameters["image_search"] = types.Field("imageSearch").ValueKind == JsonValueKind.Object;
      }
      if (tool.Text("type") is "web_search_preview" or "web_search") Parameters["web_search"] = true;
    }
    if (SvgModel != null) Parameters["svg_model"] = Map(SvgModel);
    if (form is not null)
      foreach (var file in form.Files.Where(f => f.Name is "image" or "image[]" or "mask" or "markup"))
        AddInput(file.Name is "mask" or "markup" ? file.Name : "reference", default, file);

    foreach (var key in new[] { "image", "images" })
    {
      var value = root.Field(key);
      if (value.ValueKind == JsonValueKind.Array)
        foreach (var part in value.EnumerateArray()) AddInput("reference", part);
      else AddInput("reference", value);
    }
    AddInput("mask", root.Field("mask"));
    AddInput("markup", root.Field("markup"));
    var input = root.Field("input");
    if (input.ValueKind == JsonValueKind.String) SentPrompt = root.Text("input", MaxText);
    var messages = input.Items().Concat(root.Field("contents").Items()).ToArray();
    for (var i = 0; i < messages.Length; i++)
    {
      var message = messages[i];
      var current = i == messages.Length - 1 && message.Text("role") is "user" or null;
      var texts = new List<string>();
      if (current && message.Text("content", MaxText) is { } content) texts.Add(content);
      foreach (var part in message.Field("content").Items().Concat(message.Field("parts").Items()).Append(message))
      {
        if (current && part.Field("thought").ValueKind != JsonValueKind.True && part.Text("text", MaxText) is { } text) texts.Add(text);
        var role = current ? "reference" : "context";
        if (part.Field("imageMetadata").Text("referenceType") == "MASK") role = "mask";
        if (part.Text("type") == "input_image") AddInput(role, part.Field("image_url"));
        AddInput(role, part.Field("inlineData").Field("data"));
        AddInput(role, part.Field("inline_data").Field("data"));
      }
      if (texts.Count > 0) SentPrompt = string.Join('\n', texts);
    }

    Operation = SourceMode == "agent" && ToolId is null ? "agent_turn" :
      path == "images/edits" || ordinals.ContainsKey("reference") ? "edit" : "generate";
    Count = int.TryParse(Parameters.Text("n", 10), out var n) && n > 0 ? n : Operation == "agent_turn" ? null : 1;
    if (client != null && SourceMode == "gallery" && CloudSync.IsId(TaskId))
    {
      // 并发出图与单次返回多张图的请求数不同。输入文件也可能晚于调用结束才归档。
      client["requestCount"] = ctx.Field("requestCount") is { ValueKind: JsonValueKind.Number } count
        && count.TryGetInt32(out var total) && total is > 0 and <= 1000 ? total : 1;
      client["inputCount"] = inputs.Count;
      foreach (var key in new[] { "createdAt", "startedAt" })
        if (ctx.Field(key) is { ValueKind: JsonValueKind.Number } field && field.TryGetInt64(out var ms)
          && ms is > 0 and <= 9999999999999) client[key] = ms;
      if (ctx.Field("overwrite").ValueKind == JsonValueKind.True) client["overwrite"] = true;
    }
    ClientParams = client?.ToJsonString();
  }

  private void AddInput(string role, JsonElement value, IFormFile? file = null)
  {
    if (value.ValueKind == JsonValueKind.Object) value = value.Field("url");
    if (file is null && value.ValueKind != JsonValueKind.String) return;
    var index = ordinals.GetValueOrDefault(role);
    ordinals[role] = index + 1;
    inputs.Add((new ImageWork { RequestId = Result.RequestId, Role = role, Ordinal = index, Tool = ToolId }, value, file));
  }

  internal async Task StartAsync(CancellationToken ct)
  {
    await recording.Database.InsertAsync(this, ct);
    Inserted = true;
    foreach (var input in inputs) await recording.StageAsync(input.Item, input.Value, input.File, ct);
    inputs.Clear();
    await recording.Database.DispatchAsync(Result.RequestId, ct);
    Dispatched = true;
  }
}
