using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Caching.Memory;

internal static class CloudSync
{
  private const int MaxImageBytes = 100 * 1024 * 1024;

  internal static void MapCloudSync(this RouteGroupBuilder api)
  {
    var sync = api.MapGroup("/sync");
    sync.AddEndpointFilter(async (context, next) =>
    {
      var ctx = context.HttpContext;
      try
      {
        return await next(context);
      }
      catch (Exception err) when (err is JsonException or InvalidDataException or KeyNotFoundException
        or FormatException or ArgumentException or System.Xml.XmlException or InvalidOperationException && !ctx.Response.HasStarted)
      {
        return Results.BadRequest();
      }
      catch (Exception err) when (err is System.Data.Common.DbException or IOException or HttpRequestException
        or TimeoutException or OperationCanceledException && !ctx.Response.HasStarted)
      {
        if (!ctx.RequestAborted.IsCancellationRequested)
          ctx.RequestServices.GetRequiredService<ILogger<GatewayDatabase>>().LogWarning("云同步暂不可用（{ErrorType}）", err.GetType().Name);
        return Results.StatusCode(503);
      }
    });
    sync.MapGet("/status", async (HttpContext ctx, GatewayDatabase db) =>
      Json($$"""{"revision":{{await db.SyncRevisionAsync(ctx.User.Identity!.Name!, ctx.RequestAborted)}}}"""));
    sync.MapPost("/pull", async (HttpContext ctx, GatewayDatabase db, ApiRecording recording) =>
    {
      using var doc = await ReadAsync(ctx);
      var known = doc.RootElement.GetProperty("known");
      ValidateKeys(known, true);
      return Json(await db.PullSyncAsync(ctx.User.Identity!.Name!, known.GetRawText(), recording.Enabled, ctx.RequestAborted));
    });
    sync.MapPost("/lookup", async (HttpContext ctx, GatewayDatabase db) =>
    {
      using var doc = await ReadAsync(ctx);
      var keys = doc.RootElement.GetProperty("keys");
      ValidateKeys(keys, false);
      return Json(await db.LookupSyncAsync(ctx.User.Identity!.Name!, keys.GetRawText(), ctx.RequestAborted));
    });
    sync.MapPost("/push", async (HttpContext ctx, GatewayDatabase db) =>
    {
      using var doc = await ReadAsync(ctx);
      var revision = doc.RootElement.GetProperty("revision").GetInt64();
      var changes = doc.RootElement.GetProperty("changes");
      if (revision < 0 || changes.GetArrayLength() is 0 or > 100) return Results.BadRequest();
      ValidateKeys(changes, false);
      var rows = new JsonArray();
      foreach (var change in changes.EnumerateArray()) rows.Add((JsonNode)ReadChange(change));
      var result = await db.PushSyncAsync(ctx.User.Identity!.Name!, revision, rows.ToJsonString(), ctx.RequestAborted);
      return result switch
      {
        "conflict" => Results.Conflict(),
        "missingImage" => Results.UnprocessableEntity(),
        _ => Json(result)
      };
    });
    sync.MapPost("/images/check", async (HttpContext ctx, GatewayDatabase db, MinioStorage storage) =>
    {
      using var doc = await ReadAsync(ctx);
      var hashes = doc.RootElement.GetProperty("hashes");
      if (hashes.GetArrayLength() > 1000 || hashes.EnumerateArray().Any(h => !IsHash(h.GetString())))
        return Results.BadRequest();
      return Json(await db.CheckSyncImagesAsync(ctx.User.Identity!.Name!, hashes.GetRawText(), storage.Bucket, ctx.RequestAborted));
    });
    sync.MapPut("/images/{hash}", UploadAsync);
    sync.MapGet("/images/{id}", async (HttpContext ctx, GatewayDatabase db, MinioStorage storage, string id) =>
    {
      if (!IsId(id)) return Results.BadRequest();
      var key = await db.SyncImageKeyAsync(ctx.User.Identity!.Name!, id, storage.Bucket, ctx.RequestAborted);
      return await DownloadAsync(ctx, storage, key);
    });
    sync.MapGet("/results/{digest}", async (HttpContext ctx, GatewayDatabase db, MinioStorage storage, IMemoryCache cache, string digest) =>
    {
      var owner = ctx.User.Identity!.Name!;
      if (!IsHash(digest) || !cache.TryGetValue<(Guid Request, int Ordinal, Task<string?> Ready)>((owner, digest), out var result))
        return Results.NotFound();
      var mime = await result.Ready.WaitAsync(TimeSpan.FromSeconds(180), ctx.RequestAborted);
      if (mime is null) return Results.NotFound();
      var key = await db.RecentOutputKeyAsync(owner, result.Request, result.Ordinal, storage.Bucket, ctx.RequestAborted);
      ctx.Response.Headers["X-Gateway-Image-Type"] = mime;
      return await DownloadAsync(ctx, storage, key);
    });
  }

  private static async Task<IResult> DownloadAsync(HttpContext ctx, MinioStorage storage, string? key)
  {
    if (key == null) return Results.NotFound();
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted);
    timeout.CancelAfter(TimeSpan.FromSeconds(180));
    // 文件只允许作为字节读取，禁止在同源页面内执行 SVG 等主动内容。
    ctx.Response.ContentType = "application/octet-stream";
    ctx.Response.Headers.ContentDisposition = "attachment";
    ctx.Response.Headers.XContentTypeOptions = "nosniff";
    ctx.Response.Headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
    await storage.DownloadAsync(key, ctx.Response, timeout.Token);
    return Results.Empty;
  }

  private static IResult Json(string json) => Results.Content(json, "application/json");

  private static Task<JsonDocument> ReadAsync(HttpContext ctx)
  {
    if (!ctx.Request.HasJsonContentType()) throw new InvalidDataException();
    return JsonDocument.ParseAsync(ctx.Request.Body, new() { MaxDepth = 40 }, ctx.RequestAborted);
  }

  internal static bool IsId(string? id) => id is { Length: > 0 and <= 128 } and not ("__proto__" or "constructor" or "prototype")
    && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.' or ':');

  private static bool IsHash(string? hash) => hash?.Length == 64 && hash.All(char.IsAsciiHexDigit);

  private static void ValidateKeys(JsonElement items, bool requireRevision)
  {
    var seen = new HashSet<(string, string)>();
    foreach (var item in items.EnumerateArray())
    {
      var type = item.GetProperty("type").GetString();
      var id = item.GetProperty("id").GetString();
      if (type is not ("task" or "conversation" or "favoriteCollection" or "favoriteMeta") ||
          !IsId(id) || !seen.Add((type, id!)) || (type == "favoriteMeta" && id != "default") ||
          (requireRevision && item.GetProperty("revision").GetInt64() < 0) ||
          (item.TryGetProperty("token", out var token) && !token.TryGetGuid(out _))) throw new InvalidDataException();
    }
  }

  private static void ValidatePayload(JsonElement value)
  {
    switch (value.ValueKind)
    {
      case JsonValueKind.Object:
        foreach (var p in value.EnumerateObject())
        {
          if (p.Name.ToLowerInvariant() is "settings" or "apikey" or "secretkey" or "authorization" or "userloginid"
            or "ownerloginid" or "objectkey" or "runid" or "retryofrunid" or "rawresponsepayload" or "rawimageurls"
            or "downloadedimageurls" or "remoteoutputs" or "responseoutput" or "dataurl" or "b64_json"
            or "__proto__" or "constructor" or "prototype") throw new InvalidDataException();
          ValidatePayload(p.Value);
        }
        break;
      case JsonValueKind.Array:
        foreach (var child in value.EnumerateArray()) ValidatePayload(child);
        break;
      case JsonValueKind.String:
        var text = value.GetString()!;
        if (text.Contains("data:image/", StringComparison.OrdinalIgnoreCase) && text.Contains(";base64,", StringComparison.OrdinalIgnoreCase)
          || text.Contains("X-Amz-Signature=", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        break;
    }
  }

  internal static JsonObject ReadChange(JsonElement item)
  {
    var type = item.GetProperty("type").GetString();
    var id = item.GetProperty("id").GetString();
    var hlc = item.GetProperty("hlc").GetString();
    if (hlc is not { Length: >= 20 and <= 64 } || !hlc.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
      throw new InvalidDataException();
    var deleted = item.TryGetProperty("deleted", out var del) && del.GetBoolean();
    var images = new JsonArray();
    var row = new JsonObject { ["type"] = type, ["id"] = id, ["hlc"] = hlc, ["deleted"] = deleted, ["images"] = images };
    if (deleted) return row;
    var value = item.GetProperty("value");
    if (value.ValueKind != JsonValueKind.Object || (type != "favoriteMeta" && value.GetProperty("id").GetString() != id))
      throw new InvalidDataException();
    ValidatePayload(value);
    var payload = value.GetRawText();
    row["payload"] = payload;
    row["hash"] = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payload)));
    if (type != "favoriteMeta")
    {
      var created = DateTimeOffset.FromUnixTimeMilliseconds(value.GetProperty("createdAt").GetInt64()).UtcDateTime;
      row["created"] = created;
      row["sortAt"] = type == "conversation"
        ? DateTimeOffset.FromUnixTimeMilliseconds(value.GetProperty("updatedAt").GetInt64()).UtcDateTime : created;
    }
    var hashes = item.TryGetProperty("hashes", out var map) ? map : default;
    var ordinals = new Dictionary<string, int>();
    void AddImage(string role, JsonElement image)
    {
      if (image.ValueKind == JsonValueKind.Null) return;
      var imageId = image.GetString();
      if (!IsId(imageId)) throw new InvalidDataException();
      if (hashes.ValueKind != JsonValueKind.Object || !hashes.TryGetProperty(imageId!, out var digest))
      {
        // 导入缺图的旧备份仍保留会话中的原始编号。
        if (type == "conversation") return;
        throw new InvalidDataException();
      }
      var hash = digest.GetString();
      if (!IsHash(hash) || (imageId!.StartsWith("sha256-", StringComparison.Ordinal) && IsHash(imageId[7..]) && imageId != "sha256-" + hash))
        throw new InvalidDataException();
      var ordinal = ordinals.GetValueOrDefault(role);
      images.Add((JsonNode)new JsonObject { ["id"] = imageId, ["hash"] = hash, ["role"] = role, ["ordinal"] = ordinal });
      ordinals[role] = ordinal + 1;
    }
    void References(JsonElement source)
    {
      if (source.TryGetProperty("inputImageIds", out var inputs))
        foreach (var image in inputs.EnumerateArray()) AddImage("input", image);
      if (source.TryGetProperty("maskTargetImageId", out var target)) AddImage("maskTarget", target);
      if (source.TryGetProperty("maskImageId", out var mask)) AddImage("mask", mask);
    }
    if (type == "task")
    {
      if (value.GetProperty("status").GetString() is not ("done" or "error") ||
          value.GetProperty("params").ValueKind != JsonValueKind.Object ||
          value.GetProperty("prompt").ValueKind != JsonValueKind.String ||
          value.GetProperty("inputImageIds").ValueKind != JsonValueKind.Array) throw new InvalidDataException();
      References(value);
      foreach (var image in value.GetProperty("outputImages").EnumerateArray()) AddImage("output", image);
      if (value.TryGetProperty("transparentOriginalImages", out var orig))
        foreach (var image in orig.EnumerateArray())
          if (image.GetString() != "") AddImage("orig", image);
      if (value.TryGetProperty("markupImageId", out var markup)) AddImage("markup", markup);
    }
    if (type == "conversation")
    {
      foreach (var round in value.GetProperty("rounds").EnumerateArray())
      {
        if (round.GetProperty("status").GetString() is not ("done" or "error")) throw new InvalidDataException();
        References(round);
      }
      foreach (var msg in value.GetProperty("messages").EnumerateArray()) References(msg);
    }
    if (type == "favoriteCollection" && string.IsNullOrWhiteSpace(value.GetProperty("name").GetString()))
      throw new InvalidDataException();
    if (type == "favoriteMeta" && value.GetProperty("defaultFavoriteCollectionId").ValueKind is not (JsonValueKind.Null or JsonValueKind.String))
      throw new InvalidDataException();
    return row;
  }

  private static async Task<IResult> UploadAsync(HttpContext ctx, GatewayDatabase db, MinioStorage storage, string hash)
  {
    if (!IsHash(hash) || ctx.Request.ContentLength is null or <= 0 or > MaxImageBytes) return Results.BadRequest();
    if (ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit) limit.MaxRequestBodySize = MaxImageBytes;
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted);
    timeout.CancelAfter(TimeSpan.FromSeconds(180));
    var ct = timeout.Token;
    // 校验内容再签名，使用请求结束自动释放的临时文件，避免大图常驻内存。
    var options = new FileStreamOptions
    {
      Mode = FileMode.CreateNew, Access = FileAccess.ReadWrite, Share = FileShare.None,
      Options = FileOptions.Asynchronous | FileOptions.DeleteOnClose,
    };
    if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    await using var file = new FileStream(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName()), options);
    await ctx.Request.Body.CopyToAsync(file, ct);
    file.Position = 0;
    var digest = await SHA256.HashDataAsync(file, ct);
    if (!digest.AsSpan().SequenceEqual(Convert.FromHexString(hash))) return Results.BadRequest();
    file.Position = 0;
    var info = ImageInfo.Read(file);
    if (info.Width <= 0 || info.Height <= 0) return Results.BadRequest();
    file.Position = 0;
    var owner = ctx.User.Identity!.Name!;
    var key = await db.ReserveObjectAsync(null, owner, digest, info, file.Length, storage.Bucket, storage.NewKey(info.Extension), ct);
    if (key != "")
    {
      await storage.UploadAsync(key, file, info.Mime, digest, ct);
      await db.ReadySyncImageAsync(owner, digest, ct);
    }
    return Results.NoContent();
  }
}
