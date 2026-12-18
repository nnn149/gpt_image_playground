using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;

internal sealed class MinioStorage(HttpClient client, IConfiguration configuration)
{
  private readonly IConfiguration config = configuration.GetSection("ApiRecording:Minio");
  internal string Bucket => config["Bucket"] ?? "aigc";

  internal string NewKey(string extension) =>
    $"{(config["Prefix"] ?? "gpt-image-playground").Trim('/')}/images/{DateTime.UtcNow:yyyy/MM/dd}/{Guid.NewGuid():N}.{extension}";

  private static byte[] Sign(byte[] key, string value) => HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(value));

  private async Task<HttpResponseMessage> SendAsync(HttpMethod method, string key, Stream? file, string? mime,
    byte[] hash, CancellationToken ct)
  {
    var endpoint = new Uri(config["Endpoint"] ?? throw new InvalidDataException("未配置 MinIO 地址"));
    if (endpoint.Scheme is not ("https" or "http") || endpoint.UserInfo != "" || endpoint.PathAndQuery != "/" ||
        key.Split('/').Any(p => p is "" or "." or "..")) throw new InvalidDataException("MinIO 路径无效");
    var path = "/" + Uri.EscapeDataString(Bucket) + "/" + string.Join('/', key.Split('/').Select(Uri.EscapeDataString));
    var access = config["AccessKey"];
    var secret = config["SecretKey"];
    if (string.IsNullOrWhiteSpace(access) || string.IsNullOrWhiteSpace(secret))
      throw new InvalidOperationException("请配置 MinIO 的 AccessKey 和 SecretKey");
    var region = config["Region"] ?? "us-east-1";
    var time = DateTime.UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);
    var date = time[..8];
    var scope = $"{date}/{region}/s3/aws4_request";
    var payload = Convert.ToHexStringLower(hash);
    const string headers = "host;x-amz-content-sha256;x-amz-date";
    var canonical = $"{method}\n{path}\n\nhost:{endpoint.Authority}\nx-amz-content-sha256:{payload}\nx-amz-date:{time}\n\n{headers}\n{payload}";
    var digest = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)));
    var signingKey = Encoding.UTF8.GetBytes("AWS4" + secret);
    foreach (var component in scope.Split('/')) signingKey = Sign(signingKey, component);
    var signature = Convert.ToHexStringLower(Sign(signingKey, $"AWS4-HMAC-SHA256\n{time}\n{scope}\n{digest}"));

    using var request = new HttpRequestMessage(method, new Uri(endpoint, path));
    request.Headers.Add("x-amz-date", time);
    request.Headers.Add("x-amz-content-sha256", payload);
    request.Headers.Authorization = new AuthenticationHeaderValue("AWS4-HMAC-SHA256",
      $"Credential={access}/{scope}, SignedHeaders={headers}, Signature={signature}");
    if (file is not null)
    {
      request.Content = new StreamContent(file);
      request.Content.Headers.ContentType = new MediaTypeHeaderValue(mime!);
    }
    return await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
  }

  internal async Task UploadAsync(string key, Stream file, string mime, byte[] hash, CancellationToken ct)
  {
    using var response = await SendAsync(HttpMethod.Put, key, file, mime, hash, ct);
    response.EnsureSuccessStatusCode();
  }

  internal async Task<bool> ExistsAsync(string key, long length, CancellationToken ct)
  {
    using var response = await SendAsync(HttpMethod.Head, key, null, null, SHA256.HashData([]), ct);
    if (response.StatusCode == System.Net.HttpStatusCode.NotFound) return false;
    response.EnsureSuccessStatusCode();
    return response.Content.Headers.ContentLength == length;
  }

  internal async Task<byte[]> ReadHashAsync(string key, CancellationToken ct)
  {
    using var response = await SendAsync(HttpMethod.Get, key, null, null, SHA256.HashData([]), ct);
    response.EnsureSuccessStatusCode();
    await using var stream = await response.Content.ReadAsStreamAsync(ct);
    return await SHA256.HashDataAsync(stream, ct);
  }

  internal async Task DownloadAsync(string key, HttpResponse destination, CancellationToken ct)
  {
    using var response = await SendAsync(HttpMethod.Get, key, null, null, SHA256.HashData([]), ct);
    response.EnsureSuccessStatusCode();
    destination.ContentLength = response.Content.Headers.ContentLength;
    await response.Content.CopyToAsync(destination.Body, ct);
  }
}
