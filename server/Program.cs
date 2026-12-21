using System.Text.Json.Serialization;

var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions
{
  Args = args,
  ContentRootPath = AppContext.BaseDirectory
});

builder.Services.ConfigureHttpJsonOptions(options =>
  options.SerializerOptions.TypeInfoResolverChain.Insert(0, AppJsonSerializerContext.Default));
builder.Services.AddDomainLogin();
builder.Services.AddSingleton<GatewayDatabase>();
builder.Services.AddSingleton<GatewayConfig>();
builder.Services.AddSingleton<GatewayProxy>();
builder.Services.AddSingleton<MinioStorage>();
builder.Services.AddSingleton<ApiRecording>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<ApiRecording>());
builder.Services.AddSingleton<GalleryHistory>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<GalleryHistory>());
builder.Services.AddSingleton(_ => new HttpClient(new SocketsHttpHandler
{
  AllowAutoRedirect = false,
  UseCookies = false,
  PooledConnectionLifetime = TimeSpan.FromMinutes(5)
})
{
  Timeout = Timeout.InfiniteTimeSpan
});

var app = builder.Build();

if (args.Length > 0 && args[0] is "--preview-gallery" or "--backfill-gallery")
{
  if (args.Length != 2 || string.IsNullOrWhiteSpace(args[1]) || args[1].StartsWith('-'))
    throw new ArgumentException("请指定一个域短账号");
  await app.Services.GetRequiredService<GalleryHistory>().ReconcileAsync(
    args[1].Trim().ToLowerInvariant(), 0, args[0] == "--preview-gallery", CancellationToken.None);
  return;
}

if (Directory.Exists(app.Environment.WebRootPath))
{
  app.UseDefaultFiles();
  app.UseStaticFiles();
}

app.MapGet("/healthz", () => TypedResults.Ok(new HealthResponse("ok")));
var api = app.MapDomainLogin();
api.MapCloudSync();
api.MapGet("/gateway/config", (GatewayConfig config, HttpContext context) => config.GetPresetAsync(context));
api.MapMethods("/gateway/tasks", ["GET", "DELETE"], (GatewayProxy proxy, HttpContext context) => proxy.PollAsync(context));
api.MapMethods("/channels/{id}/{**path}", ["GET", "POST"],
  (GatewayProxy proxy, HttpContext context, string id, string? path) => proxy.ForwardAsync(context, id, path));

app.Run();

internal sealed record HealthResponse(string Status);

[JsonSerializable(typeof(LoginRequest))]
[JsonSerializable(typeof(HealthResponse))]
[JsonSerializable(typeof(string))]
internal partial class AppJsonSerializerContext : JsonSerializerContext
{
}
