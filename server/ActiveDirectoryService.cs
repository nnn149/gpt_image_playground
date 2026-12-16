using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using Novell.Directory.Ldap;

internal sealed class ActiveDirectoryService(IConfiguration configuration, ILogger<ActiveDirectoryService> logger)
{
  private readonly string[] hosts = (configuration["ActiveDirectory:Hosts"] ?? "")
    .Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
  private readonly bool startTls = configuration.GetValue<bool>("ActiveDirectory:StartTls");
  private readonly bool skipCertificateValidation = configuration.GetValue<bool>("ActiveDirectory:SkipCertificateValidation");
  private readonly string? caPath = configuration["ActiveDirectory:CaCertificate"];

  internal async Task<bool> AdLogonAsync(string userName, string password, CancellationToken ct)
  {
    if (hosts.Length == 0)
    {
      logger.LogError("未配置域控地址 ActiveDirectory:Hosts");
      throw new IOException("未配置域控地址");
    }
    var port = configuration.GetValue("ActiveDirectory:Port", startTls ? 389 : 636);
    foreach (var host in hosts)
    {
      using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
      timeout.CancelAfter(TimeSpan.FromSeconds(6));
      var token = timeout.Token;
      try
      {
        var options = new LdapConnectionOptions();
        if (!startTls) options.UseSsl();
        if (skipCertificateValidation)
          options.ConfigureRemoteCertificateValidationCallback(static (_, _, _, _) => true);
        else if (caPath is { Length: > 0 })
          options.ConfigureRemoteCertificateValidationCallback(ValidateCertificate);
        using var ldap = new LdapConnection(options) { ConnectionTimeout = 4000 };
        await ldap.ConnectAsync(host, port, token);
        if (startTls) await ldap.StartTlsAsync(token);
        // 按域和短账号绑定，避免 UPN 前缀与 sAMAccountName 不同导致验证了其他用户。
        await ldap.BindAsync($@"PORTS\{userName}", password, token);
        var escaped = userName.Replace("\\", "\\5c").Replace("*", "\\2a")
          .Replace("(", "\\28").Replace(")", "\\29").Replace("\0", "\\00");
        var results = await ldap.SearchAsync("DC=ports,DC=com", LdapConnection.ScopeSub,
          $"(&(objectCategory=person)(objectClass=user)(sAMAccountName={escaped}))", ["sAMAccountName"], false, token);
        if (!await results.HasMoreAsync(token)) return false;
        var entry = await results.NextAsync(token);
        return string.Equals(entry.GetStringValueOrDefault("sAMAccountName"), userName, StringComparison.OrdinalIgnoreCase);
      }
      catch (LdapException err) when (err.ResultCode == LdapException.InvalidCredentials)
      {
        // 域控明确拒绝后不再尝试备用域控，以免重复计算密码错误次数。
        return false;
      }
      catch (Exception err) when (err is LdapException or SocketException or IOException or AuthenticationException or OperationCanceledException or TimeoutException)
      {
        ct.ThrowIfCancellationRequested();
        logger.LogWarning("域控 {Host} 不可用（{ErrorType}）", host, err.GetType().Name);
      }
    }
    throw new IOException("域控不可用");
  }

  private bool ValidateCertificate(object sender, X509Certificate? certificate, X509Chain? chain, SslPolicyErrors errors)
  {
    if (certificate is not X509Certificate2 leaf || chain is null || (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != 0)
      return false;

    using var root = X509CertificateLoader.LoadCertificateFromFile(caPath!);
    chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
    chain.ChainPolicy.CustomTrustStore.Add(root);
    return chain.Build(leaf);
  }
}
