using System.Buffers;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http.Features;

internal sealed partial class GatewayProxy(HttpClient client, GatewayConfig config, ApiRecording recording, ILogger<GatewayProxy> logger)
{
  private const long MaxRequestBodySize = 600L * 1024 * 1024;

  private static readonly string[] HopByHopHeaders =
  [
    "Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Proxy-Connection",
    "TE", "Trailer", "Transfer-Encoding", "Upgrade"
  ];

  internal async Task ForwardAsync(HttpContext context, string id, string? path)
  {
    var ct = context.RequestAborted;
    var snapshot = await config.ReadAsync(id, ct);
    if (snapshot is null)
    {
      await Results.Text("网关配置不可用", statusCode: StatusCodes.Status503ServiceUnavailable).ExecuteAsync(context);
      return;
    }

    var request = context.Request;
    if (!snapshot.Channels.TryGetValue(id, out var channel) || path is null || !IsAllowed(channel, request.Method, path))
    {
      context.Response.StatusCode = StatusCodes.Status404NotFound;
      return;
    }

    var queued = HttpMethods.IsPost(request.Method) && request.Headers["X-Gateway-Async"] == "1";
    var reserved = request.ContentLength ?? MaxRequestBodySize;
    var owner = context.User.Identity!.Name!;
    var call = recording.Enabled && HttpMethods.IsPost(request.Method)
      ? new ApiCall(channel, owner, path, queued, recording) : null;
    if (call != null) context.Response.Headers["X-Gateway-Request-Id"] = call.Result.RequestId.ToString();
    var key = channel.ApiKey;
    if (string.IsNullOrWhiteSpace(key) || key.Contains('\r') || key.Contains('\n'))
    {
      if (call != null) await RejectAsync(call, 503);
      await Results.Text("该渠道的凭据不可用", statusCode: StatusCodes.Status503ServiceUnavailable).ExecuteAsync(context);
      return;
    }

    if (request.ContentLength > MaxRequestBodySize)
    {
      if (call != null) await RejectAsync(call, 413);
      context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
      return;
    }
    if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } bodySize)
      bodySize.MaxRequestBodySize = MaxRequestBodySize;

    if (recording.Enabled && HttpMethods.IsGet(request.Method) && path.StartsWith("tasks/", StringComparison.Ordinal))
    {
      try
      {
        var job = path["tasks/".Length..];
        var original = await recording.Database.FindJobAsync(owner.ToLowerInvariant(), id, job, ct);
        if (original is null)
        {
          context.Response.StatusCode = StatusCodes.Status404NotFound;
          return;
        }
        call = new ApiCall(channel, owner, path, false, recording) { Poll = true, Inserted = true, Dispatched = true };
        call.Result.RequestId = original.Value;
        call.Result.JobId = job;
        context.Response.Headers["X-Gateway-Request-Id"] = call.Result.RequestId.ToString();
      }
      catch (Exception err) when (!ct.IsCancellationRequested)
      {
        logger.LogWarning("任务关联查询失败 {Reason}", err.GetType().Name);
        context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
        return;
      }
    }
    if (queued && !TryReserve(reserved))
    {
      if (call != null) await RejectAsync(call, 429);
      await Results.Text("网关任务已满，请稍后重试", statusCode: StatusCodes.Status429TooManyRequests).ExecuteAsync(context);
      return;
    }

    HttpRequestMessage? outbound = null;
    var started = false;
    try
    {
      if (queued)
      {
        // 表单文件和流式请求体会在提交请求结束后继续使用，必须脱离 Kestrel 的请求流。
        var body = new MemoryStream((int)(request.ContentLength ?? 0));
        await request.Body.CopyToAsync(body, ct);
        body.Position = 0;
        request.Body = body;
      }
      outbound = await CreateRequestAsync(request, path, channel, key, queued, call, ct);
      if (queued)
      {
        ct.ThrowIfCancellationRequested();
        var taskId = StartTask(outbound, id, reserved, owner, call);
        started = true;
        context.Response.StatusCode = StatusCodes.Status202Accepted;
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["X-Gateway-Task"] = taskId;
        return;
      }
      await RelayAsync(context, outbound, id, call, ct);
    }
    catch (BadHttpRequestException err)
    {
      context.Response.StatusCode = err.StatusCode;
      if (call is { Inserted: false }) await RejectAsync(call, err.StatusCode);
    }
    catch (Exception err) when (err is JsonException or InvalidDataException or FormatException)
    {
      if (call is { Inserted: false }) await RejectAsync(call, 400);
      await Results.Text("无法读取请求中的模型字段", statusCode: StatusCodes.Status400BadRequest).ExecuteAsync(context);
    }
    catch (Exception err) when (call is { Dispatched: false } && !ct.IsCancellationRequested)
    {
      logger.LogWarning("请求记录写入失败 {Reason}", err.GetType().Name);
      await Results.Text("请求记录服务不可用", statusCode: StatusCodes.Status503ServiceUnavailable).ExecuteAsync(context);
    }
    finally
    {
      if (!started && call is { Inserted: true } && call.Result.Status == "running")
      {
        if (!context.Response.HasStarted) call.Result.GatewayStatus = context.Response.StatusCode;
        await call.EndAsync(ct.IsCancellationRequested ? "cancelled" : "rejected");
      }
      if (!started)
      {
        outbound?.Dispose();
        if (queued) Release(reserved);
      }
    }
  }

  private async Task RejectAsync(ApiCall call, int status)
  {
    try
    {
      await recording.Database.InsertAsync(call, CancellationToken.None);
      call.Result.GatewayStatus = status;
      await call.EndAsync("rejected");
    }
    catch (Exception err) { logger.LogWarning("拒绝请求记录失败 {Reason}", err.GetType().Name); }
  }

  private static async Task<HttpRequestMessage> CreateRequestAsync(HttpRequest request, string path,
    GatewayChannel channel, string key, bool queued, ApiCall? call, CancellationToken ct)
  {
    if (channel.Provider == "google" && HttpMethods.IsPost(request.Method) && channel.UpstreamModel is not null)
    {
      var action = path.IndexOf(':');
      var model = path["models/".Length..action];
      if (model == channel.Model) path = "models/" + channel.UpstreamModel + path[action..];
    }
    var upstreamUrl = new Uri(channel.BaseUri.AbsoluteUri.TrimEnd('/') + "/" + path + request.QueryString);
    var outbound = new HttpRequestMessage(new HttpMethod(request.Method), upstreamUrl);
    if (request.HttpContext.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody == true)
    {
      if (HttpMethods.IsPost(request.Method) &&
          (call != null || request.Headers.ContainsKey("X-Gateway-Context") || (channel.Provider != "google" && channel.UpstreamModel != null)))
        outbound.Content = await RewriteModelAsync(request, channel.Model, channel.Provider == "google" ? null : channel.UpstreamModel, call, ct);
      if (outbound.Content is null)
      {
        outbound.Content = new StreamContent(request.Body);
        outbound.Content.Headers.ContentLength = request.ContentLength;
      }
    }

    if (call is { Poll: false, Dispatched: false }) throw new InvalidDataException();
    var excluded = ExcludedHeaders(request.Headers.Connection);
    excluded.UnionWith(["Host", "Content-Length", "Cookie", "Authorization", "X-Goog-Api-Key", "X-Api-Key",
      "Origin", "Referer", "Forwarded", "X-Real-IP"]);
    if (queued || call != null) excluded.Add("Accept-Encoding");
    foreach (var header in request.Headers)
    {
      if (excluded.Contains(header.Key) || header.Key.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase)
          || header.Key.StartsWith("X-Gateway-", StringComparison.OrdinalIgnoreCase)) continue;
      if (header.Key.Equals("Content-Type", StringComparison.OrdinalIgnoreCase)
          && outbound.Content?.Headers.ContentType is not null) continue;
      if (!outbound.Headers.TryAddWithoutValidation(header.Key, header.Value.ToArray()))
        outbound.Content?.Headers.TryAddWithoutValidation(header.Key, header.Value.ToArray());
    }
    if (queued || call != null) outbound.Headers.AcceptEncoding.ParseAdd("identity");
    if (channel.Auth == "bearer")
      outbound.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key.Trim());
    else
      outbound.Headers.TryAddWithoutValidation("x-goog-api-key", key.Trim());

    return outbound;
  }

  private async Task<HttpResponseMessage> SendAsync(HttpRequestMessage outbound, string id,
    IHeaderDictionary headers, ApiCall? call, CancellationToken ct)
  {
    var upstream = await client.SendAsync(outbound, HttpCompletionOption.ResponseHeadersRead, ct);
    if (call != null)
    {
      call.Result.HttpStatus = (int)upstream.StatusCode;
      if (upstream.Headers.TryGetValues("x-request-id", out var ids) && ids.FirstOrDefault() is { Length: <= 256 } requestId)
        call.Result.UpstreamId = requestId;
    }
    if (upstream.Content.Headers.ContentType?.MediaType?.Equals("text/html", StringComparison.OrdinalIgnoreCase) == true)
    {
      logger.LogWarning("渠道 {ChannelId} 的上游返回 HTML（HTTP {StatusCode}）", id, (int)upstream.StatusCode);
      var status = upstream.IsSuccessStatusCode ? HttpStatusCode.BadGateway : upstream.StatusCode;
      upstream.Dispose();
      upstream = new HttpResponseMessage(status) { Content = new StringContent("上游返回了网页，请检查渠道的 BaseUrl 和 API 版本路径") };
    }
    var excluded = ExcludedHeaders(upstream.Headers.Connection);
    excluded.UnionWith(["Set-Cookie", "Location", "Alt-Svc", "Strict-Transport-Security",
      "Authorization", "X-Goog-Api-Key", "X-Api-Key", "Clear-Site-Data"]);
    foreach (var header in upstream.Headers.Concat(upstream.Content.Headers))
    {
      if (!excluded.Contains(header.Key) && !header.Key.StartsWith("Access-Control-", StringComparison.OrdinalIgnoreCase)
          && !header.Key.StartsWith("X-Gateway-", StringComparison.OrdinalIgnoreCase))
        headers[header.Key] = header.Value.ToArray();
    }
    return upstream;
  }

  private async Task RelayAsync(HttpContext context, HttpRequestMessage outbound, string id, ApiCall? call, CancellationToken ct)
  {
    try
    {
      var response = context.Response;
      using var upstream = await SendAsync(outbound, id, response.Headers, call, ct);
      response.StatusCode = (int)upstream.StatusCode;
      if (call != null)
      {
        var sse = upstream.Content.Headers.ContentType?.MediaType == "text/event-stream";
        if (sse)
        {
          context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
          await response.StartAsync(ct);
        }
        await call.RelayAsync(upstream, response.Body, sse, ct);
        return;
      }
      await using var body = await upstream.Content.ReadAsStreamAsync(ct);
      if (upstream.Content.Headers.ContentType?.MediaType?.Equals("text/event-stream", StringComparison.OrdinalIgnoreCase) == true)
      {
        // 首段和后续事件及时下发，避免预览等待缓冲区填满。
        context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
        await response.StartAsync(ct);
        var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
        try
        {
          int read;
          while ((read = await body.ReadAsync(buffer.AsMemory(), ct)) > 0)
          {
            await response.Body.WriteAsync(buffer.AsMemory(0, read), ct);
            await response.Body.FlushAsync(ct);
          }
        }
        finally
        {
          ArrayPool<byte>.Shared.Return(buffer);
        }
        return;
      }
      await body.CopyToAsync(response.Body, ct);
    }
    catch (OperationCanceledException) when (ct.IsCancellationRequested)
    {
      return;
    }
    catch (Exception err) when (err is HttpRequestException or IOException)
    {
      if (call != null) await call.EndAsync("failed");
      logger.LogWarning("渠道 {ChannelId} 的上游请求失败（{ErrorType}）", id, err.GetType().Name);
      if (context.Response.HasStarted)
      {
        context.Abort();
        return;
      }
      context.Response.Clear();
      await Results.Text("上游请求失败", statusCode: StatusCodes.Status502BadGateway).ExecuteAsync(context);
    }
  }

  private static async Task<HttpContent?> RewriteModelAsync(
    HttpRequest request, string source, string? target, ApiCall? call, CancellationToken ct)
  {
    if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var type)) return null;

    if (type.MediaType?.Equals("application/json", StringComparison.OrdinalIgnoreCase) == true)
    {
      // 只替换命中的模型字节，保留提示词、历史消息和大图的原始 JSON。
      if (request.Body is not MemoryStream body)
      {
        body = new MemoryStream((int)Math.Min(request.ContentLength ?? 0, 1024 * 1024));
        await request.Body.CopyToAsync(body, ct);
      }
      ReadOnlyMemory<byte> bytes = body.GetBuffer().AsMemory(0, (int)body.Length);
      using var json = JsonDocument.Parse(bytes);
      var root = json.RootElement;
      var edits = new List<(int Start, int End, byte[] Value)>();

      void MapModel(JsonElement obj)
      {
        if (target is null || obj.ValueKind != JsonValueKind.Object || !obj.TryGetProperty("model", out var model)
            || model.ValueKind != JsonValueKind.String || !model.ValueEquals(source)) return;

        var raw = JsonMarshal.GetRawUtf8Value(model);
        if (!bytes.Span.Overlaps(raw, out var offset)) throw new InvalidDataException();
        edits.Add((offset, offset + raw.Length, JsonSerializer.SerializeToUtf8Bytes(target, AppJsonSerializerContext.Default.String)));
      }

      if (root.ValueKind == JsonValueKind.Object)
      {
        // 定位顶层上下文字段的字节范围，复用原始图像缓冲区。
        var fields = root.EnumerateObject().ToArray();
        var contextIndex = Array.FindIndex(fields, field => field.NameEquals("_gatewayContext"));
        if (contextIndex >= 0)
        {
          if (fields.Count(field => field.NameEquals("_gatewayContext")) != 1) throw new InvalidDataException();
          var raw = JsonMarshal.GetRawUtf8Value(fields[contextIndex].Value);
          if (!bytes.Span.Overlaps(raw, out var offset)) throw new InvalidDataException();
          var previous = contextIndex == 0 ? bytes.Span.IndexOf((byte)'{') : bytes.Span[..offset].LastIndexOf((byte)',');
          var end = offset + raw.Length;
          if (contextIndex == 0 && fields.Length > 1) end += bytes.Span[end..].IndexOf((byte)',') + 1;
          edits.Add((contextIndex == 0 ? previous + 1 : previous, end, []));
        }
        if (call != null)
        {
          call.ReadRequest(root);
          await call.StartAsync(ct);
        }
        MapModel(root);
        if (root.TryGetProperty("svg", out var svg)) MapModel(svg);
        if (root.TryGetProperty("tools", out var tools) && tools.ValueKind == JsonValueKind.Array)
        {
          foreach (var tool in tools.EnumerateArray())
          {
            if (tool.ValueKind != JsonValueKind.Object || !tool.TryGetProperty("type", out var kind)
                || kind.ValueKind != JsonValueKind.String || !kind.ValueEquals("image_generation")) continue;
            MapModel(tool);
            if (tool.TryGetProperty("svg", out var toolSvg)) MapModel(toolSvg);
          }
        }
      }

      if (edits.Count == 0) return new ReadOnlyMemoryContent(bytes);
      var parts = new List<ReadOnlyMemory<byte>>();
      var start = 0;
      foreach (var edit in edits.OrderBy(edit => edit.Start))
      {
        parts.Add(bytes[start..edit.Start]);
        parts.Add(edit.Value);
        start = edit.End;
      }
      parts.Add(bytes[start..]);
      return new JsonPartsContent(parts);
    }

    if (type.MediaType?.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase) != true) return null;
    request.EnableBuffering();
    var form = await new FormFeature(request, new FormOptions { MultipartBodyLengthLimit = MaxRequestBodySize })
      .ReadFormAsync(ct);
    request.Body.Position = 0;
    if (call != null)
    {
      var fields = new System.Text.Json.Nodes.JsonObject();
      foreach (var pair in form)
        fields[pair.Key] = pair.Key == "_gatewayContext"
          ? System.Text.Json.Nodes.JsonNode.Parse(pair.Value.ToString()) : System.Text.Json.Nodes.JsonValue.Create(pair.Value.ToString());
      using var json = JsonDocument.Parse(fields.ToJsonString());
      call.ReadRequest(json.RootElement, form);
      await call.StartAsync(ct);
    }
    if (!form.ContainsKey("_gatewayContext") && !form.Any(field => field.Key is "model" or "svg[model]"
        && field.Value.Contains(source)))
      return null;

    var multipart = new MultipartFormDataContent();
    try
    {
      foreach (var field in form)
      {
        if (field.Key == "_gatewayContext") continue;
        foreach (var value in field.Value)
        {
          var text = value ?? "";
          if (target != null && field.Key is ("model" or "svg[model]") && text == source) text = target;
          multipart.Add(new StringContent(text), field.Key);
        }
      }
      foreach (var file in form.Files)
      {
        var content = new FormFileContent(file);
        multipart.Add(content, file.Name, file.FileName);
        if (!string.IsNullOrEmpty(file.ContentType))
          content.Headers.TryAddWithoutValidation("Content-Type", file.ContentType);
      }
      return multipart;
    }
    catch
    {
      multipart.Dispose();
      throw;
    }
  }

  private static bool IsAllowed(GatewayChannel channel, string method, string path)
  {
    if (HttpMethods.IsGet(method))
      return path == "models" || (channel.Provider != "google" && channel.Mode == "images" && TaskPath().IsMatch(path));
    if (!HttpMethods.IsPost(method)) return false;

    return channel.Provider switch
    {
      "google" => GeminiPath().IsMatch(path),
      "bytedance" => path == "images/generations",
      "openai" when channel.Mode == "responses" => path == "responses",
      "openai" => path is "images/generations" or "images/edits",
      _ => false
    };
  }

  private static HashSet<string> ExcludedHeaders(IEnumerable<string?> connection)
  {
    var excluded = new HashSet<string>(HopByHopHeaders, StringComparer.OrdinalIgnoreCase);
    foreach (var value in connection)
    {
      if (value is not null) excluded.UnionWith(value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries));
    }
    return excluded;
  }

  // 分段发送，避免为含 base64 图片的请求再分配整份缓冲区。
  private sealed class JsonPartsContent(List<ReadOnlyMemory<byte>> parts) : HttpContent
  {
    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
      SerializeToStreamAsync(stream, context, CancellationToken.None);

    protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken ct)
    {
      foreach (var part in parts) await stream.WriteAsync(part, ct);
    }

    protected override bool TryComputeLength(out long length)
    {
      length = parts.Sum(part => (long)part.Length);
      return true;
    }
  }

  // 文件可能共享请求缓冲流，序列化单个部分时再定位到文件内容。
  private sealed class FormFileContent(IFormFile file) : HttpContent
  {
    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
      file.CopyToAsync(stream);

    protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken cancellationToken) =>
      file.CopyToAsync(stream, cancellationToken);

    protected override bool TryComputeLength(out long length)
    {
      length = file.Length;
      return true;
    }
  }

  [GeneratedRegex(@"\Atasks/[A-Za-z0-9_-][A-Za-z0-9._-]*\z")]
  private static partial Regex TaskPath();

  [GeneratedRegex(@"\Amodels/[A-Za-z0-9._-]+:(?:generateContent|streamGenerateContent)\z")]
  private static partial Regex GeminiPath();
}
