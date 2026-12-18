using Microsoft.Extensions.Caching.Memory;
using System.Buffers;
using System.Buffers.Text;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Runtime.InteropServices;

internal sealed class ApiRecording(IConfiguration config, GatewayDatabase database, MinioStorage storage,
  IMemoryCache cache, ILogger<ApiRecording> logger) : BackgroundService
{
  internal GatewayDatabase Database => database;
  internal readonly bool Enabled = bool.TryParse(config["ApiRecording:Enabled"], out var enabled) && enabled;
  private readonly string directory = Path.GetFullPath(config["ApiRecording:SpoolPath"] ?? "data/archive", AppContext.BaseDirectory);
  private readonly long limit = long.TryParse(config["ApiRecording:MaxSpoolBytes"], out var max) ? max : 10L << 30;
  private readonly SemaphoreSlim wake = new(0, 1);
  private readonly object gate = new();
  private long used;
  private const int MaxDownload = 100 * 1024 * 1024;

  public override Task StartAsync(CancellationToken ct)
  {
    if (!Enabled) return Task.CompletedTask;
    if (limit <= 0 || directory == Environment.CurrentDirectory || directory == Path.GetPathRoot(directory) ||
        directory.StartsWith(Path.Combine(AppContext.BaseDirectory, "wwwroot"), StringComparison.OrdinalIgnoreCase))
      throw new InvalidDataException("请配置独立的私有归档暂存目录和正数容量");
    Directory.CreateDirectory(directory);
    if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    foreach (var file in new DirectoryInfo(directory).EnumerateFiles())
    {
      if (Guid.TryParseExact(file.Name.Split('.')[0], "N", out _) &&
          (file.Extension == ".tmp" || (file.Extension == ".bin" && !File.Exists(Path.ChangeExtension(file.FullName, ".image")))))
        file.Delete();
      else used += file.Length;
    }
    return base.StartAsync(ct);
  }

  private void Save(string path, byte[] bytes)
  {
    lock (gate)
    {
      var original = File.Exists(path) ? new FileInfo(path).Length : 0;
      if (used + bytes.Length - original > limit) throw new IOException("暂存空间不足");
      try
      {
        File.WriteAllBytes(path + ".tmp", bytes);
        File.Move(path + ".tmp", path, true);
      }
      finally { File.Delete(path + ".tmp"); }
      used += bytes.Length - original;
      if (wake.CurrentCount == 0) wake.Release();
    }
  }

  internal void Delete(string path)
  {
    lock (gate)
    {
      if (!File.Exists(path)) return;
      var length = new FileInfo(path).Length;
      File.Delete(path);
      used -= length;
    }
  }

  internal void Write(FileStream file, ReadOnlySpan<byte> data)
  {
    lock (gate)
    {
      // 给状态补写和图片元数据留出空间。
      if (used + data.Length > limit - Math.Min(limit / 10, 16 << 20)) throw new IOException("图片暂存空间不足");
      file.Write(data);
      used += data.Length;
    }
  }

  internal string TemporaryPath() => Path.Combine(directory, Guid.NewGuid().ToString("N") + ".tmp");

  internal async Task StageAsync(ImageWork item, JsonElement value, IFormFile? upload, CancellationToken ct,
    string? staged = null, string? outputOwner = null)
  {
    var file = string.IsNullOrEmpty(staged) ? TemporaryPath() : staged;
    var binary = Path.ChangeExtension(file, ".bin");
    var manifest = Path.ChangeExtension(file, ".image");
    try
    {
      if (staged == "")
      {
        item.State = "failed";
        item.Error = "staging_failed";
      }
      else if (staged is null)
      {
        if (upload is not null)
        {
          using var stream = upload.OpenReadStream();
          await CopyFileAsync(stream, file, long.MaxValue, ct);
        }
        else
        {
          var raw = JsonMarshal.GetRawUtf8Value(value)[1..^1];
          if (raw.Length >= 5 && Ascii.EqualsIgnoreCase(raw[..5], "http:"u8) ||
              raw.Length >= 6 && Ascii.EqualsIgnoreCase(raw[..6], "https:"u8))
          {
            if (raw.Length > 16384) throw new InvalidDataException();
            item.Url = value.GetString();
            if (outputOwner != null && item.Url is not null)
            {
              // 短期内允许原登录账号取回刚生成的结果，客户端无需提交供应商临时地址。
              var digest = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(item.Url)));
              var ready = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
              var lifetime = TimeSpan.FromMinutes(5);
              cache.Set((outputOwner, digest), (item.RequestId, item.Ordinal, ready.Task), lifetime);
              cache.Set((item.RequestId, item.Ordinal), ready, lifetime);
            }
          }
          else
          {
            using var output = File.Create(file);
            if (raw.Contains((byte)'\\')) raw = Encoding.UTF8.GetBytes(value.GetString()!);
            if (raw.StartsWith("data:"u8)) raw = raw[(raw.IndexOf((byte)',') + 1)..];
            if (raw.StartsWith("<"u8)) Write(output, raw);
            else WriteBase64(output, raw);
          }
        }
      }
      if (item.Url is null && item.State != "failed") File.Move(file, binary);
      Save(manifest, JsonSerializer.SerializeToUtf8Bytes(item, RecordingJson.Default.ImageWork));
    }
    catch (Exception err)
    {
      logger.LogWarning("图片暂存失败 {RequestId} {Reason}", item.RequestId, err.GetType().Name);
      Delete(file);
      Delete(binary);
      item.State = "failed";
      item.Url = null;
      item.Error = err.GetType().Name;
      try { Save(manifest, JsonSerializer.SerializeToUtf8Bytes(item, RecordingJson.Default.ImageWork)); }
      catch (Exception saveError) when (saveError is IOException or UnauthorizedAccessException)
      {
        await database.SaveImageAsync(item, ct);
      }
    }
  }

  internal void WriteBase64(FileStream file, ReadOnlySpan<byte> raw)
  {
    Span<byte> buffer = stackalloc byte[12288];
    while (!raw.IsEmpty)
    {
      var part = raw[..Math.Min(16384, raw.Length)];
      if (Base64.DecodeFromUtf8(part, buffer, out _, out var written) != OperationStatus.Done) throw new InvalidDataException();
      Write(file, buffer[..written]);
      raw = raw[part.Length..];
    }
  }

  private async Task CopyFileAsync(Stream input, string path, long maxBytes, CancellationToken ct)
  {
    using var file = File.Create(path);
    var buffer = ArrayPool<byte>.Shared.Rent(65536);
    try
    {
      int read;
      while ((read = await input.ReadAsync(buffer, ct)) > 0)
      {
        if (file.Position + read > maxBytes) throw new InvalidDataException();
        Write(file, buffer.AsSpan(0, read));
      }
    }
    finally { ArrayPool<byte>.Shared.Return(buffer); }
  }

  internal void WarnCapture(Guid id, Exception err) =>
    logger.LogWarning("响应提取不完整 {RequestId} {Reason}", id, err.GetType().Name);

  internal async Task FinishAsync(CallResult result)
  {
    if (result.Status != "waiting_provider") result.Finished = DateTime.UtcNow;
    try
    {
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(4));
      await database.FinishAsync(result, timeout.Token);
    }
    catch (Exception err)
    {
      logger.LogWarning("请求记录等待补写 {RequestId} {Reason}", result.RequestId, err.GetType().Name);
      try
      {
        Save(Path.Combine(directory, $"{result.RequestId:N}-{DateTime.UtcNow.Ticks}.result"),
          JsonSerializer.SerializeToUtf8Bytes(result, RecordingJson.Default.CallResult));
      }
      catch (Exception ex) { logger.LogError("请求记录暂存失败 {RequestId} {Reason}", result.RequestId, ex.GetType().Name); }
    }
  }

  // 校验解析后的地址并直接连接该 IP，避免再次解析域名跳转到内网。
  private static readonly HttpClient downloads = new(new SocketsHttpHandler
  {
    AllowAutoRedirect = false, UseCookies = false, UseProxy = false,
    ConnectCallback = async (ctx, ct) =>
    {
      var addresses = await Dns.GetHostAddressesAsync(ctx.DnsEndPoint.Host, ct);
      var ip = addresses.FirstOrDefault(a =>
      {
        var b = a.GetAddressBytes();
        if (b.Length == 16) return (b[0] & 0xe0) == 0x20 && !(b[0] == 32 && b[1] is 1 or 2);
        return b[0] is not (0 or 10 or 127 or >= 224) && !(b[0] == 169 && b[1] == 254)
          && !(b[0] == 172 && b[1] is >= 16 and <= 31) && !(b[0] == 192 && b[1] == 168)
          && !(b[0] == 100 && b[1] is >= 64 and <= 127) && !(b[0] == 198 && b[1] is 18 or 19);
      }) ?? throw new InvalidDataException();
      var socket = new Socket(ip.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
      try
      {
        await socket.ConnectAsync(ip, ctx.DnsEndPoint.Port, ct);
        return new NetworkStream(socket, ownsSocket: true);
      }
      catch { socket.Dispose(); throw; }
    },
  }) { Timeout = Timeout.InfiniteTimeSpan };

  private async Task DownloadAsync(ImageWork item, string file, CancellationToken ct)
  {
    if (!Uri.TryCreate(item.Url, UriKind.Absolute, out var url) || url.Scheme is not ("http" or "https") ||
        !url.IsDefaultPort || url.UserInfo != "")
      throw new InvalidDataException("仅支持标准端口的公网 HTTP 或 HTTPS 图片地址");
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
    timeout.CancelAfter(TimeSpan.FromSeconds(180));
    using var response = await downloads.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
    response.EnsureSuccessStatusCode();
    if (response.Content.Headers.ContentLength > MaxDownload) throw new InvalidDataException();
    var temp = Path.ChangeExtension(file, ".tmp");
    try
    {
      await CopyFileAsync(await response.Content.ReadAsStreamAsync(timeout.Token), temp, MaxDownload, timeout.Token);
      File.Move(temp, file);
    }
    finally { Delete(temp); }
  }

  private async Task ArchiveAsync(string path, CancellationToken ct)
  {
    var item = JsonSerializer.Deserialize(await File.ReadAllBytesAsync(path, ct), RecordingJson.Default.ImageWork)!;
    if (item.Next > DateTime.UtcNow) return;
    var file = Path.ChangeExtension(path, ".bin");
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
    timeout.CancelAfter(TimeSpan.FromMinutes(2));
    var token = timeout.Token;
    try
    {
      await database.SaveImageAsync(item, token);
      if (item.State != "failed")
      {
        if (item.Url is not null && !File.Exists(file))
        {
          // 下载有独立的 180 秒期限，上传从下载完成时开始计时。
          timeout.CancelAfter(Timeout.InfiniteTimeSpan);
          await DownloadAsync(item, file, ct);
          timeout.CancelAfter(TimeSpan.FromMinutes(2));
        }
        item.Url = null;
        await using var input = File.OpenRead(file);
        var info = ImageInfo.Read(input);
        if (info.Width <= 0 || info.Height <= 0) throw new InvalidDataException();
        input.Position = 0;
        item.Hash = await SHA256.HashDataAsync(input, token);
        input.Position = 0;
        var key = await database.ReserveObjectAsync(item.RequestId, null, item.Hash, info, input.Length, storage.Bucket, storage.NewKey(info.Extension), token);
        if (key != "" && (item.Retry == 0 || !await storage.ExistsAsync(key, input.Length, token)
            || !(await storage.ReadHashAsync(key, token)).SequenceEqual(item.Hash)))
          await storage.UploadAsync(key, input, info.Mime, item.Hash, token);
        item.State = "stored";
        item.Next = null;
        item.Error = null;
        await database.SaveImageAsync(item, token);
        if (item.Role == "output")
          cache.Get<TaskCompletionSource<string?>>((item.RequestId, item.Ordinal))?.TrySetResult(info.Mime);
      }
    }
    catch (Exception err) when (!ct.IsCancellationRequested)
    {
      if (item.Role == "output")
        cache.Get<TaskCompletionSource<string?>>((item.RequestId, item.Ordinal))?.TrySetResult(null);
      logger.LogWarning("归档失败 {RequestId} {Role} {Ordinal} {Reason}", item.RequestId, item.Role, item.Ordinal, err.GetType().Name);
      item.Error = err.GetType().Name;
      if (err is InvalidDataException or System.Xml.XmlException or HttpRequestException { InnerException: InvalidDataException }
          || (err is FileNotFoundException && !File.Exists(file)))
      {
        item.State = "failed";
        item.Next = null;
      }
      else
      {
        if (item.State != "failed") item.State = "pending";
        var delay = item.Retry++ switch { 0 => 30, 1 => 120, 2 => 600, 3 => 1800, _ => 3600 };
        item.Next = DateTime.UtcNow.AddSeconds(delay);
      }
      Save(path, JsonSerializer.SerializeToUtf8Bytes(item, RecordingJson.Default.ImageWork));
      await database.SaveImageAsync(item, ct);
      if (item.Next is not null) return;
    }
    Delete(path);
    Delete(file);
  }

  protected override async Task ExecuteAsync(CancellationToken ct)
  {
    var sweep = DateTime.MinValue;
    while (!ct.IsCancellationRequested)
    {
      try
      {
        foreach (var file in Directory.EnumerateFiles(directory, "*.result"))
        {
          var result = JsonSerializer.Deserialize(await File.ReadAllBytesAsync(file, ct), RecordingJson.Default.CallResult)!;
          await database.FinishAsync(result, ct);
          Delete(file);
        }
        if (sweep < DateTime.UtcNow)
        {
          await database.ExpireAsync(ct);
          sweep = DateTime.UtcNow.AddMinutes(5);
        }
        foreach (var file in Directory.EnumerateFiles(directory, "*.image"))
        {
          ct.ThrowIfCancellationRequested();
          await ArchiveAsync(file, ct);
        }
      }
      catch (Exception err) when (!ct.IsCancellationRequested)
      {
        logger.LogError("归档队列处理失败 {Reason}", err.GetType().Name);
        await Task.Delay(5000, ct);
      }
      await wake.WaitAsync(TimeSpan.FromSeconds(5), ct);
    }
  }
}
