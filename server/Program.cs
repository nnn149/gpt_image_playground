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
