using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

internal sealed class GalleryHistory(GatewayDatabase database, MinioStorage storage, ApiRecording recording,
  ILogger<GalleryHistory> logger) : BackgroundService
{
  // 同步记录只保留画廊可用的参数，供应商请求、临时地址和内部编号留在归档中。
  private static JsonObject Parameters(JsonElement source, bool actual)
  {
    var result = actual ? new JsonObject() : new JsonObject
    {
      ["size"] = "auto", ["quality"] = "auto", ["complexity"] = "auto", ["output_format"] = "png",
      ["output_compression"] = null, ["moderation"] = "auto", ["n"] = 1, ["transparent_output"] = false,
      ["background"] = "auto", ["google_search"] = false, ["image_search"] = false,
      ["frame_count"] = 9, ["frame_duration_ms"] = 200,
    };
    if (source.ValueKind != JsonValueKind.Object) return result;
    foreach (var p in source.EnumerateObject())
    {
      if (actual && p.Name is "size" or "aspect_ratio" or "resolution") continue;
      if (p.Name is not ("size" or "aspect_ratio" or "resolution" or "google_search" or "image_search"
        or "thinking_level" or "quality" or "complexity" or "output_format" or "output_compression" or "moderation"
        or "safety_tolerance" or "n" or "transparent_output" or "background" or "watermark" or "frame_count" or "frame_duration_ms")) continue;
      if (p.Value.ValueKind == JsonValueKind.String) result[p.Name] = Clean(p.Value.GetString()!);
      else if (p.Value.ValueKind is JsonValueKind.True or JsonValueKind.False or JsonValueKind.Number ||
        (p.Name == "output_compression" && p.Value.ValueKind == JsonValueKind.Null)) result[p.Name] = JsonValue.Create(p.Value);
    }
    return result;
  }

  private static string Clean(string text)
  {
    const RegexOptions options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
    text = Regex.Replace(text, """https?://[^\s"<>]*[?&](x-amz-signature|x-goog-signature|signature|sig|token|api_key|access_token)=[^\s"<>]*""", "[URL]", options);
    text = Regex.Replace(text, @"data:image/[^;,\s]+;base64,[a-z0-9+/=]+", "[image]", options);
    return Regex.Replace(text, @"\bBearer\s+[\w.\-~+/]+=*", "[credential]", options);
  }

  // 与前端 stableStringify 使用一致的键顺序，备份导入时可识别同一份历史。
  private static void WriteSorted(Utf8JsonWriter writer, JsonNode? value)
  {
    if (value is JsonObject obj)
    {
      writer.WriteStartObject();
      foreach (var pair in obj.OrderBy(p => p.Key, StringComparer.Ordinal))
      {
        writer.WritePropertyName(pair.Key);
        WriteSorted(writer, pair.Value);
      }
      writer.WriteEndObject();
    }
    else if (value is JsonArray array)
    {
      writer.WriteStartArray();
      foreach (var item in array) WriteSorted(writer, item);
      writer.WriteEndArray();
    }
    else if (value is JsonValue field && field.TryGetValue<string>(out var text))
    {
      // JSON.stringify 保留表情等非 BMP 字符，直接复用默认编码器会生成不同的内容指纹。
      var escaped = Regex.Replace(text, "[\"\\\\\\x00-\\x1f]", m => m.Value[0] switch
      {
        '"' => "\\\"", '\\' => "\\\\", '\b' => "\\b", '\f' => "\\f", '\n' => "\\n", '\r' => "\\r", '\t' => "\\t",
        var c => $"\\u{(int)c:x4}",
      });
      writer.WriteRawValue($"\"{escaped}\"");
    }
    else if (value == null) writer.WriteNullValue();
    else value.WriteTo(writer);
  }

  internal static JsonObject? BuildChange(string id, JsonElement data, bool backfill)
  {
    if (data.Field("deleted").ValueKind == JsonValueKind.True || !CloudSync.IsId(id)) return null;
    var requests = data.Field("requests").Items().ToArray();
    if (requests.Length == 0 || requests.Any(r => r.Text("status") is "received" or "running" or "waiting_provider")) return null;
    var first = requests[0];
    var client = first.Field("params");
    var received = requests.Min(r => r.GetProperty("receivedAt").GetInt64());
    var finished = requests.Max(r => r.GetProperty("finishedAt").GetInt64());
    var started = client.Field("startedAt") is { ValueKind: JsonValueKind.Number } start ? start.GetInt64() : received;
    var created = client.Field("createdAt") is { ValueKind: JsonValueKind.Number } date ? date.GetInt64() : received;
    var previous = data.Field("previous");
    if (previous.ValueKind == JsonValueKind.Object)
    {
      if (backfill || client.Field("overwrite").ValueKind != JsonValueKind.True || previous.Text("sourceMode") == "agent") return null;
      var last = previous.Field("startedAt") is { ValueKind: JsonValueKind.Number } t ? t : previous.Field("createdAt");
      if (last.GetInt64() >= started) return null;
      created = previous.GetProperty("createdAt").GetInt64();
    }
    // 浏览器中途关闭可能导致部分子请求未发出，宽限期结束后保留已完成的结果。
    var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    if (client.Field("requestCount") is { ValueKind: JsonValueKind.Number } count
      && requests.Length < count.GetInt32() && now - finished < 120_000) return null;

    var inputs = new JsonArray();
    var outputs = new JsonArray();
    var errors = new JsonArray();
    var hashes = new JsonObject();
    var actual = new JsonObject();
    var prompts = new JsonObject();
    string? mask = null, markup = null;
    // 并发请求共用参考图，只需一组完整的输入。整组取用可保留重复图片和原始顺序。
    var inputCount = requests.Max(r => r.Field("params").Field("inputCount") is { ValueKind: JsonValueKind.Number } expected
      ? expected.GetInt32() : r.Field("images").Items().Count(i => i.Text("role") != "output"));
    var inputsReady = inputCount == 0;
    foreach (var r in requests)
    {
      var images = r.Field("images").Items().ToArray();
      if (images.Count(i => i.Text("role") == "output") < r.GetProperty("outputCount").GetInt32()) return null;
      var takeInputs = !inputsReady && images.Count(i => i.Text("role") != "output"
        && i.Text("status") == "stored" && i.Text("hash") is { Length: 64 }) == inputCount;
      var before = outputs.Count;
      foreach (var image in images)
      {
        var role = image.Text("role");
        if (role != "output" && (!takeInputs || role is not ("reference" or "mask" or "markup"))) continue;
        if (image.Text("status") != "stored" || image.Text("hash") is not { Length: 64 } hash) return null;
        var imageId = "sha256-" + hash;
        hashes[imageId] = hash;
        if (role == "output")
        {
          outputs.Add((JsonNode)imageId);
          var values = Parameters(image.Field("actualParams"), true);
          if (values.Count > 0) actual[imageId] = values;
          if (image.Field("revisedPrompt") is { ValueKind: JsonValueKind.String } prompt && !string.IsNullOrWhiteSpace(prompt.GetString()))
            prompts[imageId] = Clean(prompt.GetString()!);
        }
        else if (role == "reference") inputs.Add((JsonNode)imageId);
        else if (role == "mask") mask = imageId;
        else if (role == "markup") markup = imageId;
      }
      inputsReady |= takeInputs;
      if (outputs.Count == before)
        errors.Add((JsonNode)new JsonObject
        {
          ["requestIndex"] = outputs.Count + errors.Count,
          ["error"] = Clean(r.Text("errorCode") ?? r.Text("status") ?? "failed"),
        });
    }
    if (!inputsReady) return null;
    var task = new JsonObject
    {
      ["id"] = id, ["prompt"] = Clean(first.GetProperty("prompt").GetString()!), ["params"] = Parameters(client, false),
      ["sourceMode"] = "gallery", ["createdAt"] = created, ["startedAt"] = started, ["finishedAt"] = finished,
      ["elapsed"] = Math.Max(0, finished - received), ["status"] = outputs.Count > 0 ? "done" : "error",
      ["error"] = outputs.Count > 0 ? null : errors[0]!["error"]!.GetValue<string>(),
      ["inputImageIds"] = inputs, ["outputImages"] = outputs, ["maskImageId"] = mask, ["markupImageId"] = markup,
      ["maskTargetImageId"] = mask != null && inputs.Count > 0 ? inputs[0]!.GetValue<string>() : null,
      ["isFavorite"] = previous.Field("isFavorite").ValueKind == JsonValueKind.True,
      ["favoriteCollectionIds"] = previous.Field("favoriteCollectionIds") is { ValueKind: JsonValueKind.Array } favorites
        ? JsonArray.Create(favorites) : new JsonArray(),
    };
    foreach (var key in new[] { "apiProfileId", "apiProfileName", "apiProvider", "apiMode", "apiModel" })
      if (first.Text(key) is { } value) task[key] = Clean(value);
    if (outputs.Count > 0)
    {
      var parameters = actual[outputs[0]!.GetValue<string>()]?.DeepClone().AsObject() ?? new JsonObject();
      parameters["n"] = outputs.Count;
      task["actualParams"] = parameters;
      if (errors.Count > 0) task["outputErrors"] = errors;
    }
    if (actual.Count > 0) task["actualParamsByImage"] = actual;
    if (prompts.Count > 0) task["revisedPromptByImage"] = prompts;
    var change = new JsonObject
    {
      ["type"] = "task", ["id"] = id, ["value"] = task, ["hashes"] = hashes, ["hlc"] = $"{now:D13}-0000-archive",
    };
    using var stream = new MemoryStream();
    using (var writer = new Utf8JsonWriter(stream))
      WriteSorted(writer, change);
    using var doc = JsonDocument.Parse(stream.GetBuffer().AsMemory(0, (int)stream.Length));
    return CloudSync.ReadChange(doc.RootElement);
  }

  internal async Task<long> ReconcileAsync(string? owner, long after, bool preview, CancellationToken ct)
  {
    var seen = new HashSet<(string, string)>();
    var tasks = 0;
    var outputs = 0;
    var failed = 0;
    var retry = long.MaxValue;
    for (;;)
    {
      using var page = JsonDocument.Parse(await database.GalleryCandidatesAsync(owner, after, ct));
      var candidates = page.RootElement.Field("candidates");
      foreach (var item in candidates.Items())
      {
        after = item.GetProperty("cursorId").GetInt64();
        var user = item.GetProperty("account").GetString()!;
        var id = item.GetProperty("task").GetString()!;
        if (!CloudSync.IsId(id) || !seen.Add((user, id))) continue;
        try
        {
          using var doc = JsonDocument.Parse(await database.ReadGalleryAsync(user, id, storage.Bucket, ct));
          var data = doc.RootElement;
          var change = BuildChange(id, data, owner != null);
          if (change == null)
          {
            var latest = data.Field("requests").Items().Max(r => (long?)r.GetProperty("finishedAt").GetInt64());
            if (latest > DateTimeOffset.UtcNow.AddMinutes(-15).ToUnixTimeMilliseconds()) retry = Math.Min(retry, after - 1);
            continue;
          }
          if (!preview)
          {
            var result = await database.PushSyncAsync(user, data.GetProperty("revision").GetInt64(), new JsonArray(change).ToJsonString(), ct);
            if (result is "conflict" or "missingImage") throw new InvalidOperationException(result);
          }
          tasks++;
          outputs += change["images"]!.AsArray().Count(i => i!["role"]!.GetValue<string>() == "output");
        }
        catch (Exception err) when (!ct.IsCancellationRequested)
        {
          failed++;
          retry = Math.Min(retry, after - 1);
          logger.LogWarning("画廊历史写入失败 {TaskId} {Reason}", id, err.GetType().Name);
        }
      }
      if (candidates.ValueKind == JsonValueKind.Array && candidates.GetArrayLength() == 100) continue;
      after = page.RootElement.GetProperty("lastId").GetInt64();
      break;
    }
    if (owner != null)
    {
      Console.WriteLine($"{(preview ? "预览" : "补录")} {owner}，任务 {tasks}，结果图 {outputs}，跳过 {seen.Count - tasks - failed}，失败 {failed}");
      if (failed > 0) Environment.ExitCode = 1;
    }
    return Math.Min(after, retry);
  }

  protected override async Task ExecuteAsync(CancellationToken ct)
  {
    if (!recording.Enabled) return;
    var sweep = DateTime.MinValue;
    long after = 0;
    while (!ct.IsCancellationRequested)
    {
      try
      {
        // 常规检查只读增量。定期从头核对，覆盖重启、事务乱序提交和延迟完成的归档。
        if (DateTime.UtcNow >= sweep)
        {
          after = 0;
          sweep = DateTime.UtcNow.AddMinutes(10);
        }
        after = await ReconcileAsync(null, after, false, ct);
      }
      catch (Exception err) when (!ct.IsCancellationRequested)
      {
        logger.LogWarning("画廊历史检查失败 {Reason}", err.GetType().Name);
      }
      await Task.Delay(5000, ct);
    }
  }
}
