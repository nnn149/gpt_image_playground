using System.Security.Claims;
using System.Security.Cryptography;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Caching.Memory;

internal sealed record LoginRequest(string? UserName, string? Password);

internal static class DomainLogin
{
  private const string Cookie = "playground-session";
  private static readonly TimeSpan Lifetime = TimeSpan.FromHours(8);

  internal static void AddDomainLogin(this IServiceCollection services)
  {
    services.AddSingleton<ActiveDirectoryService>();
    services.AddMemoryCache();
    services.AddRateLimiter(options =>
    {
      options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
      options.AddPolicy("login", (HttpContext ctx) => RateLimitPartition.GetFixedWindowLimiter(
        ctx.Connection.RemoteIpAddress, _ => new FixedWindowRateLimiterOptions
        {
          PermitLimit = 20,
          Window = TimeSpan.FromMinutes(1)
        }));
    });
  }

  internal static RouteGroupBuilder MapDomainLogin(this WebApplication app)
  {
    app.UseRateLimiter();
    app.Use(async (ctx, next) =>
    {
      if (ctx.Request.Path.StartsWithSegments("/api"))
      {
        ctx.Response.Headers.CacheControl = "no-store";
        if (ctx.Request.Headers["Sec-Fetch-Site"].ToString() is "cross-site" or "same-site")
        {
          ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
          return;
        }
        if (ctx.Request.Path.StartsWithSegments("/api/auth") &&
          ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
          limit.MaxRequestBodySize = 16384;
      }
      await next(ctx);
    });
    var sessions = app.Services.GetRequiredService<IMemoryCache>();
    var api = app.MapGroup("/api");
    api.AddEndpointFilter(async (context, next) =>
    {
      var ctx = context.HttpContext;
      if (ctx.Request.Cookies[Cookie] is not { } id || !sessions.TryGetValue<string>(id, out var user))
      {
        ctx.Response.Headers["X-Gateway-Session"] = "expired";
        return Results.Unauthorized();
      }
      // Cookie 在标签页之间共享。绑定打开页面时的会话，阻止旧页面向新账号提交数据。
      var binding = Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(id)));
      var presented = ctx.Request.Headers["X-Gateway-Binding"].ToString();
      if ((ctx.Request.Path.StartsWithSegments("/api/sync") || presented.Length > 0) && presented != binding)
      {
        ctx.Response.Headers["X-Gateway-Session"] = "expired";
        return Results.Unauthorized();
      }
      if (ctx.Request.Path == "/api/auth/session") ctx.Response.Headers["X-Gateway-Binding"] = binding;
      ctx.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.Name, user!)], "AD"));
      return await next(context);
    });

    api.MapGet("/auth/session", (HttpContext ctx) => TypedResults.Text(ctx.User.Identity!.Name!));
    app.MapPost("/api/auth/logout", (HttpContext ctx) =>
    {
      if (!ctx.Request.HasJsonContentType())
        return Results.StatusCode(StatusCodes.Status403Forbidden);
      if (ctx.Request.Cookies[Cookie] is { } id)
      {
        var presented = ctx.Request.Headers["X-Gateway-Binding"].ToString();
        if (presented.Length > 0 && presented != Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(id))))
          return Results.Unauthorized();
        sessions.Remove(id);
      }
      ctx.Response.Cookies.Delete(Cookie, new CookieOptions { Path = "/api" });
      return Results.NoContent();
    });
    app.MapPost("/api/auth/login", async (LoginRequest input, HttpContext ctx, ActiveDirectoryService directory, GatewayDatabase database) =>
    {
      var name = input.UserName?.Trim() ?? "";
      if (name.StartsWith(@"PORTS\", StringComparison.OrdinalIgnoreCase)) name = name[6..];
      else if (name.EndsWith("@ports.com", StringComparison.OrdinalIgnoreCase)) name = name[..^10];
      if (string.IsNullOrWhiteSpace(name) || name.Length > 128 || name.Any(char.IsControl) || name.IndexOfAny(['\\', '@', '/', '*', '(', ')']) >= 0
        || string.IsNullOrEmpty(input.Password) || input.Password.Length > 1024 || input.Password.Contains('\0'))
        return Results.Unauthorized();
      try
      {
        var active = await database.IsActiveEmployeeAsync(name, ctx.RequestAborted);
        if (active is null) return Results.Text("accountNotFound", statusCode: StatusCodes.Status401Unauthorized);
        if (active is false) return Results.Text("accountInactive", statusCode: StatusCodes.Status401Unauthorized);
      }
      catch (Exception err) when (err is System.Data.Common.DbException or TimeoutException or InvalidOperationException
        or ArgumentException or InvalidDataException or IOException or System.Text.Json.JsonException or UnauthorizedAccessException)
      {
        app.Logger.LogWarning("员工登录权限查询失败（{ErrorType}）", err.GetType().Name);
        return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
      }

      try
      {
        if (!await directory.AdLogonAsync(name, input.Password, ctx.RequestAborted)) return Results.Unauthorized();
      }
      catch (IOException)
      {
        return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
      }

      if (ctx.Request.Cookies[Cookie] is { } previous) sessions.Remove(previous);
      var id = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
      sessions.Set(id, name.ToLowerInvariant(), Lifetime);
      ctx.Response.Cookies.Append(Cookie, id, new CookieOptions
      {
        Path = "/api",
        HttpOnly = true,
        SameSite = SameSiteMode.Strict,
        Secure = ctx.Request.IsHttps,
        MaxAge = Lifetime
      });
      return Results.Text(name);
    }).RequireRateLimiting("login");
    return api;
  }
}
