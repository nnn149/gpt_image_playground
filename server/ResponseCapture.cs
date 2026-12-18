using System.Buffers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

internal sealed partial class ApiCall
{
  private readonly HashSet<string> results = new();
  private bool textResult;
  private bool waiting;
  private bool failed;
  private bool ended;

  internal async Task RelayAsync(HttpResponseMessage response, Stream destination, bool flush, CancellationToken ct)
  {
    Result.GatewayStatus = TaskGuid.HasValue ? 202 : (int)response.StatusCode;
    if (!response.IsSuccessStatusCode) Fail("http_" + (int)response.StatusCode);
    await using var input = await response.Content.ReadAsStreamAsync(ct);
    using var capture = new ResponseCapture(recording, this,
      response.Content.Headers.ContentType?.MediaType?.Equals("text/event-stream", StringComparison.OrdinalIgnoreCase) == true);
    var buffer = ArrayPool<byte>.Shared.Rent(32768);
    try
    {
      int read;
      while ((read = await input.ReadAsync(buffer, ct)) > 0)
      {
        Result.FirstByte ??= DateTime.UtcNow;
        await destination.WriteAsync(buffer.AsMemory(0, read), ct);
        if (flush) await destination.FlushAsync(ct);
        await capture.FeedAsync(buffer.AsMemory(0, read));
      }
      await capture.FeedAsync(default);
      await EndAsync();
    }
    finally { ArrayPool<byte>.Shared.Return(buffer); }
  }

  internal async Task EndAsync(string? status = null)
  {
    if (ended) return;
    ended = true;
    if (Poll && (status != null || Result.HttpStatus >= 400 || waiting || Result.Capture != "complete"))
    {
      Result.Status = "waiting_provider";
      return;
    }
    var missing = Count.GetValueOrDefault() - Result.Outputs;
    if (status == null)
    {
      if (Poll && StopReason == "cancelled") status = "cancelled";
      else if (waiting && !failed && Result.Outputs == 0) status = "waiting_provider";
      else if (Result.Outputs > 0) status = failed || missing > 0 ? "partial" : "succeeded";
      else if (failed) status = "failed";
      else if (Result.Capture != "complete") status = "unknown";
      else if (textResult && (Operation == "agent_turn" || SourceMode == "unknown")) status = "succeeded";
      else status = "failed";
    }
    Result.Status = status;
    Result.GatewayStatus ??= TaskGuid.HasValue && Dispatched ? 202 : status == "cancelled" ? 499 : 502;
    if (status is "failed" or "partial" or "rejected" or "cancelled" or "timed_out" or "unknown")
    {
      Result.Stage = Dispatched ? "upstream" : "gateway";
      Result.Error ??= status == "failed" && Result.HttpStatus is >= 200 and < 300 ? "missing_result" : status;
      Result.Message = Result.Error;
      if (missing > 0 && status is "failed" or "partial") Result.Failed = missing;
    }
    await recording.FinishAsync(Result);
  }

  private void Fail(string? code)
  {
    failed = true;
    Result.Error = code is { Length: > 0 and <= 128 } && code.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.')
      ? code : "provider_error";
  }

  private static JsonObject Usage(JsonElement obj)
  {
    var usage = new JsonObject();
    foreach (var pair in obj.EnumerateObject())
    {
      if (pair.Name.Length > 80) continue;
      if (pair.Value.ValueKind == JsonValueKind.Number) usage[pair.Name] = JsonValue.Create(pair.Value);
      if (pair.Value.ValueKind == JsonValueKind.Object) usage[pair.Name] = Usage(pair.Value);
    }
    return usage;
  }

  internal async Task ConsumeAsync(JsonElement root, Dictionary<string, string> files)
  {
    if (root.ValueKind == JsonValueKind.Array)
    {
      foreach (var item in root.EnumerateArray()) await ConsumeAsync(item, files);
      return;
    }
    var type = root.Text("type");
    if (type is "image_generation.partial_image" or "image_edit.partial_image" or "response.image_generation_call.partial_image") return;
    var payload = root.Field("response") is { ValueKind: JsonValueKind.Object } response ? response : root;
    Result.Model ??= payload.Text("model") ?? payload.Text("modelVersion");
    Result.UpstreamId ??= payload.Text("id", 256) ?? payload.Text("responseId", 256);
    foreach (var key in new[] { "usage", "usageMetadata", "usage_metadata" })
      if (payload.Field(key) is { ValueKind: JsonValueKind.Object } usage) Result.Usage = Usage(usage).ToJsonString();

    var error = payload.Field("error");
    if (error.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined) || type is "error" or "response.failed" ||
        payload.Text("status") is "failed" or "incomplete" || type?.EndsWith(".failed", StringComparison.Ordinal) == true)
      Fail(error.Text("code") ?? payload.Text("code") ?? type);
    var data = payload.Field("data");
    var job = data.Items().FirstOrDefault().Text("task_id", 256) ??
      (data.Text("object") == "generation.task" ? data.Text("id", 256) : null);
    if (job != null) { Result.JobId = job; waiting = true; }
    if (Poll)
    {
      var state = data.Text("status");
      if (state == "cancelled") StopReason = "cancelled";
      else if (state == "failed") Fail(data.Field("error").Text("code") ?? state);
      else if (state != "completed") waiting = true;
      data = data.Field("result").Field("images");
    }
    var index = 0;
    foreach (var entry in data.Items())
      await OutputAsync(entry, "image-" + index++, files, payload);

    if (type is "image_generation.completed" or "image_edit.completed" ||
        root.Text("object") is "image.generation.result" or "image.edit.result" ||
        root.Field("b64_json").ValueKind == JsonValueKind.String || root.Field("url").ValueKind == JsonValueKind.String)
      await OutputAsync(root, "image-" + (root.Field("index").ValueKind == JsonValueKind.Number
        ? root.Field("index").GetInt32() : Result.Outputs), files);

    if (type == "response.output_item.done")
      await ToolAsync(root.Field("item"), root.Field("output_index").ValueKind == JsonValueKind.Number
        ? root.Field("output_index").GetInt32() : Result.Outputs, files);
    index = 0;
    foreach (var item in payload.Field("output").Items()) await ToolAsync(item, index++, files);
    if (payload.Field("output_text").ValueKind == JsonValueKind.String || type == "response.output_text.delta")
      textResult = true;

    var feedback = payload.Field("promptFeedback").Text("blockReason") ?? payload.Field("prompt_feedback").Text("block_reason");
    if (feedback != null) Fail(feedback);
    foreach (var candidate in payload.Field("candidates").Items())
    {
      var finish = candidate.Text("finishReason") ?? candidate.Text("finish_reason");
      if (finish is "SAFETY" or "IMAGE_SAFETY" or "BLOCKLIST" or "PROHIBITED_CONTENT" or "IMAGE_PROHIBITED_CONTENT" or "RECITATION")
        Fail(finish);
      foreach (var part in candidate.Field("content").Field("parts").Items())
      {
        if (part.Field("thought").ValueKind == JsonValueKind.True) continue;
        if (part.Field("text").ValueKind == JsonValueKind.String || part.Field("functionCall").ValueKind == JsonValueKind.Object)
          textResult = true;
        var inline = part.Field("inlineData");
        if (inline.ValueKind != JsonValueKind.Object) inline = part.Field("inline_data");
        if ((inline.Text("mimeType") ?? inline.Text("mime_type"))?.StartsWith("image/") == true)
        {
          await OutputAsync(inline, "gemini-" + Result.Outputs, files);
          continue;
        }

        var file = part.Field("fileData");
        if (file.ValueKind != JsonValueKind.Object) file = part.Field("file_data");
        var mime = file.Text("mimeType") ?? file.Text("mime_type");
        var uri = file.Text("fileUri", 16384) ?? file.Text("file_uri", 16384);
        if ((mime == null || mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase)) &&
            Uri.TryCreate(uri, UriKind.Absolute, out var link) && link.Scheme is "http" or "https")
          await OutputAsync(file, "gemini-" + Result.Outputs, files);
      }
    }
  }

  private async Task ToolAsync(JsonElement item, int index, Dictionary<string, string> files)
  {
    if (item.Text("type") is "message" or "function_call") textResult = true;
    if (item.Text("type") != "image_generation_call") return;
    if (item.Text("status") == "failed") Fail(item.Field("error").Text("code"));
    await OutputAsync(item, item.Text("id", 256) ?? "tool-" + index, files);
  }

  private async Task OutputAsync(JsonElement item, string key, Dictionary<string, string> files, JsonElement defaults = default)
  {
    if (item.Field("error").ValueKind == JsonValueKind.Object) Fail(item.Field("error").Text("code"));
    var result = item.Field("result");
    var source = result.ValueKind == JsonValueKind.Object ? result : item;
    JsonElement value = default;
    foreach (var field in new[] { "b64_json", "result", "base64", "image", "data", "url", "fileUri", "file_uri", "image_url" })
    {
      value = source.Field(field);
      if (value.ValueKind == JsonValueKind.Object && field == "image_url") value = value.Field("url");
      if (value.ValueKind == JsonValueKind.String && !value.ValueEquals("")) break;
    }
    if (value.ValueKind != JsonValueKind.String || value.ValueEquals("") || !results.Add(key)) return;
    var parameters = new JsonObject();
    ReadParams(parameters, defaults);
    ReadParams(parameters, item);
    var work = new ImageWork
    {
      RequestId = Result.RequestId, Role = "output", Ordinal = Result.Outputs++,
      Tool = item.Text("id", 256) ?? ToolId, Prompt = item.Text("revised_prompt", MaxText),
      Parameters = parameters.ToJsonString(),
    };
    string? file = null;
    if (files.Count > 0 && System.Runtime.InteropServices.JsonMarshal.GetRawUtf8Value(value).Length < 64)
      files.Remove(value.GetString()!, out file);
    await recording.StageAsync(work, value, null, CancellationToken.None, file, Owner);
  }
}

// 大图字段按块解码，事件结束后仅解析剩下的 JSON 元数据。
internal sealed class ResponseCapture(ApiRecording recording, ApiCall call, bool sse) : IDisposable
{
  private readonly MemoryStream json = new();
  private readonly Dictionary<string, string> files = new();
  private readonly byte[] chunk = new byte[16384];
  private int count;
  private bool quoted, escaped, skipLine, skipPreview;
  private int start = -1;
  private int line;
  private FileStream? output;
  private string? activeToken;

  internal async Task FeedAsync(ReadOnlyMemory<byte> bytes)
  {
    if (call.Result.Capture != "complete") return;
    try
    {
      for (var i = 0; i < bytes.Length; i++)
      {
        var c = bytes.Span[i];
        if (sse)
        {
          if (c == '\r') continue;
          if (c == '\n')
          {
            if (line == 0) await ParseAsync();
            else if (!skipLine) json.WriteByte((byte)'\n');
            line = 0;
            skipLine = false;
            continue;
          }
          if (line++ < 5)
          {
            if ("data:"u8[line - 1] != c) skipLine = true;
            continue;
          }
          if (skipLine) continue;
        }
        try { Consume(c); }
        catch (Exception err) when (activeToken != null && err is IOException or InvalidDataException or UnauthorizedAccessException)
        {
          output?.Dispose();
          output = null;
          if (files.TryGetValue(activeToken, out var file)) recording.Delete(file);
          files[activeToken] = "";
          count = 0;
          if (c == '"')
          {
            json.WriteByte(c);
            quoted = false;
            start = -1;
          }
          else skipPreview = true;
          activeToken = null;
        }
      }
      if (bytes.IsEmpty) await ParseAsync();
    }
    catch (Exception err)
    {
      recording.WarnCapture(call.Result.RequestId, err);
      call.Result.Capture = "incomplete";
      Cleanup();
    }
  }

  private void Consume(byte c)
  {
    if (json.Length > 8 << 20) throw new InvalidDataException();
    var close = c == '"' && !escaped;
    if (quoted && start >= 0 && output == null && !skipPreview && json.Length - start >= 65536)
    {
      var before = json.GetBuffer().AsSpan(0, start - 1).TrimEnd(" \r\n\t:"u8);
      skipPreview = before.EndsWith("\"partial_image_b64\""u8);
      if (skipPreview || before.EndsWith("\"b64_json\""u8) || before.EndsWith("\"result\""u8)
        || before.EndsWith("\"data\""u8) || before.EndsWith("\"base64\""u8) || before.EndsWith("\"image\""u8)
        || (before.EndsWith("\"url\""u8) && json.GetBuffer().AsSpan(start, 5).SequenceEqual("data:"u8)))
      {
        var raw = json.GetBuffer().AsSpan(start, (int)json.Length - start);
        if (!skipPreview)
        {
          activeToken = Guid.NewGuid().ToString("N");
          var pos = start;
          start = -1;
          try
          {
            output = File.Create(recording.TemporaryPath());
            files.Add(activeToken, output.Name);
            if (raw.StartsWith("data:"u8)) raw = raw[(raw.IndexOf((byte)',') + 1)..];
            foreach (var b in raw) AddByte(b);
          }
          finally
          {
            json.SetLength(pos);
            json.Write(Encoding.ASCII.GetBytes(activeToken));
          }
        }
        else json.SetLength(start);
      }
      start = -1;
    }
    if (close)
    {
      quoted = !quoted;
      if (output != null)
      {
        recording.WriteBase64(output, chunk.AsSpan(0, count));
        output.Dispose();
        output = null;
        activeToken = null;
        count = 0;
      }
      skipPreview = false;
      start = quoted ? (int)json.Length + 1 : -1;
    }
    escaped = c == '\\' && !escaped;
    if (output != null) AddByte(c);
    else if (!skipPreview) json.WriteByte(c);
  }

  private void AddByte(byte c)
  {
    if (c is (byte)'\\' or (byte)' ') return;
    chunk[count++] = c;
    if (count != chunk.Length) return;
    recording.WriteBase64(output!, chunk);
    count = 0;
  }

  private async Task ParseAsync()
  {
    var data = json.GetBuffer().AsMemory(0, (int)json.Length);
    if (data.Length != 0 && !data.Span.Trim(" \n\r\t"u8).SequenceEqual("[DONE]"u8))
    {
      using var doc = JsonDocument.Parse(data);
      await call.ConsumeAsync(doc.RootElement, files);
    }
    json.SetLength(0);
    Cleanup();
  }

  private void Cleanup()
  {
    output?.Dispose();
    foreach (var file in files.Values) if (file.Length > 0) recording.Delete(file);
    files.Clear();
  }

  public void Dispose()
  {
    Cleanup();
    json.Dispose();
  }
}
