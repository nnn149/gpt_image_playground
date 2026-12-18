using System.Text.Json;
using Microsoft.Data.SqlClient;

internal sealed partial class GatewayDatabase(IConfiguration configuration)
{
  private SqlConnection CreateConnection()
  {
    var connectionString = configuration.GetConnectionString("AIGC");
    if (string.IsNullOrWhiteSpace(connectionString))
      throw new InvalidDataException("缺少 AIGC 数据库连接字符串。");
    return new SqlConnection(connectionString);
  }

  internal async Task<bool?> IsActiveEmployeeAsync(string userName, CancellationToken cancellationToken)
  {
#if DEBUG
    if (configuration["GatewayTestFixture"] is { Length: > 0 })
    {
      using var doc = await ReadAsync(null, cancellationToken);
      if (!doc.RootElement.TryGetProperty("employees", out var employees))
        throw new InvalidDataException("缺少员工测试数据。");
      return employees.TryGetProperty(userName, out var status) ? status.GetString() == "A" : null;
    }
#endif
    await using var connection = CreateConnection();
    await connection.OpenAsync(cancellationToken);
    await using var command = connection.CreateCommand();
    command.Parameters.Add("@userName", System.Data.SqlDbType.NVarChar, 128).Value = userName;
    // 无记录时 MAX 返回 NULL。同一账号有多条记录时，任一条为 A 即可登录。
    command.CommandText = """
      SELECT CAST(MAX(CASE WHEN Recflg COLLATE Latin1_General_100_BIN2 = 'A' THEN 1 ELSE 0 END) AS bit)
      FROM dbo.viewEmployee
      WHERE UserLoginId = @userName
      """;
    return await command.ExecuteScalarAsync(cancellationToken) as bool?;
  }

  internal async Task<JsonDocument> ReadAsync(string? channelId, CancellationToken cancellationToken)
  {
#if DEBUG
    // 本机代理测试使用隔离的模拟渠道，避免读写部署数据库。
    if (configuration["GatewayTestFixture"] is { Length: > 0 } fixture)
      return JsonDocument.Parse(await File.ReadAllTextAsync(fixture, cancellationToken));
#endif
    await using var connection = CreateConnection();
    await connection.OpenAsync(cancellationToken);
    await using var command = connection.CreateCommand();
    // 预置请求不读取密钥，转发时只取目标渠道的密钥。
    command.Parameters.Add("@channelId", System.Data.SqlDbType.VarChar, 80).Value = (object?)channelId ?? DBNull.Value;
    // 最外层 SELECT 将 FOR JSON 的分段结果合并为一个 nvarchar(max) 值。
    command.CommandText = """
      SELECT (
        SELECT (
          SELECT c.Id AS id, c.Enabled AS enabled, c.IsDefault AS isDefault, c.Name AS name,
            c.Provider AS provider, c.ApiMode AS apiMode, c.Model AS model,
            c.ShowInModelList AS showInModelList,
            c.Description AS description, c.Timeout AS timeout, c.StreamImages AS streamImages,
            c.StreamPartialImages AS streamPartialImages, c.ResponseFormatB64Json AS responseFormatB64Json,
            c.ReasoningEffort AS reasoningEffort, c.ImageGenerationModel AS imageGenerationModel,
            c.SvgModel AS svgModel, c.SvgReasoningEffort AS svgReasoningEffort,
            c.TransparentBackgroundMethod AS transparentBackgroundMethod, c.CodexCli AS codexCli,
            c.BaseUrl AS [upstream.baseUrl], c.Auth AS [upstream.auth],
            c.UpstreamModel AS [upstream.model],
            CASE WHEN c.Id = @channelId AND c.Enabled = 1 THEN c.ApiKey END AS [upstream.apiKey]
          FROM dbo.PlaygroundApiConfig c
          ORDER BY c.SortOrder, c.Id
          FOR JSON PATH
        ) AS profiles, JSON_QUERY((
          SELECT AgentConfig FROM dbo.PlaygroundApiConfig WHERE AgentConfig IS NOT NULL
        )) AS agent
        FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
      )
      """;
    return JsonDocument.Parse((string)(await command.ExecuteScalarAsync(cancellationToken))!);
  }
}
