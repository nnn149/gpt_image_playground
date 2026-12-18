using System.Data;
using Microsoft.Data.SqlClient;

internal sealed partial class GatewayDatabase
{
  private async Task<object?> QueryAsync(string sql, CancellationToken ct, params (string Key, object? Value)[] values)
  {
#if DEBUG
    if (configuration["GatewayTestFixture"] is { Length: > 0 } fixture)
      return TestRecording(fixture, values);
#endif
    await using var connection = CreateConnection();
    await connection.OpenAsync(ct);
    await using var cmd = connection.CreateCommand();
    cmd.CommandText = sql;
    foreach (var (key, value) in values)
    {
      var type = value switch
      {
        Guid => SqlDbType.UniqueIdentifier, int => SqlDbType.Int, bool => SqlDbType.Bit,
        DateTime => SqlDbType.DateTime2, long => SqlDbType.BigInt, byte[] => SqlDbType.Binary,
        _ => SqlDbType.NVarChar,
      };
      var param = cmd.Parameters.Add("@" + key, type);
      if (type == SqlDbType.NVarChar) param.Size = -1;
      param.Value = value ?? DBNull.Value;
    }
    return await cmd.ExecuteScalarAsync(ct);
  }

  internal Task InsertAsync(ApiCall call, CancellationToken ct)
  {
    var c = call.Channel;
    var p = call.Parameters;
    return QueryAsync("""
      INSERT dbo.PlaygroundApiRequest
        (RequestId, RunId, BatchId, RetryOfRunId, UserLoginId, ClientTaskId, ConversationId, RoundId,
         RequestIndex, ParentRequestId, ToolCallId, SourceMode, Operation, ChannelId, ChannelName,
         Provider, ApiMode, Endpoint, UpstreamHost, IsStreaming, IsGatewayAsync, RequestedModel,
         SentModel, ImageModel, SvgModel, UserPrompt, SentPrompt, Size, AspectRatio, Resolution,
         Quality, OutputFormat, RequestedCount, ClientParamsJson, SentParamsJson, GatewayTaskId,
         ReceivedAt, Status, GatewayStatus)
      VALUES
        (@id,@run,@batch,@retry,@owner,@task,@conversation,@round,@idx,
         (SELECT Id FROM dbo.PlaygroundApiRequest WHERE RequestId=@parent AND UserLoginId=@owner AND RunId=@run),
         @tool,@mode,@operation,@channel,@name,@provider,@api,@endpoint,@host,@stream,@async,
         @requested,@sent,@image,@svg,@userPrompt,@prompt,@size,@ratio,@resolution,@quality,@format,
         @count,@client,@params,@gatewayTask,@received,'received',@gateway)
      """, ct,
      ("id", call.Result.RequestId), ("run", call.RunId), ("batch", call.BatchId), ("retry", call.RetryOfRunId),
      ("owner", call.Owner), ("task", call.TaskId), ("conversation", call.ConversationId), ("round", call.RoundId),
      ("idx", call.Index), ("parent", call.ParentId), ("tool", call.ToolId), ("mode", call.SourceMode),
      ("operation", call.Operation), ("channel", c.Id), ("name", c.Profile.GetProperty("name").GetString()),
      ("provider", c.Provider), ("api", c.Mode), ("endpoint", call.Endpoint), ("host", c.BaseUri.Host),
      ("stream", call.Streaming), ("async", call.TaskGuid.HasValue), ("requested", call.RequestedModel),
      ("sent", call.Map(call.RequestedModel)), ("image", call.Map(call.ImageModel)), ("svg", call.Map(call.SvgModel)),
      ("userPrompt", call.UserPrompt), ("prompt", call.SentPrompt), ("size", p.Text("size", 32)),
      ("ratio", p.Text("aspect_ratio", 24) ?? p.Text("aspectRatio", 24)),
      ("resolution", p.Text("resolution", 24) ?? p.Text("imageSize", 24) ?? p.Text("image_size", 24)),
      ("quality", p.Text("quality", 32)), ("format", p.Text("output_format", 24)),
      ("count", call.Count), ("client", call.ClientParams), ("params", p.ToJsonString()),
      ("gatewayTask", call.TaskGuid), ("received", call.Received), ("gateway", call.TaskGuid.HasValue ? 202 : null));
  }

  internal Task DispatchAsync(Guid id, CancellationToken ct) => QueryAsync("""
    UPDATE dbo.PlaygroundApiRequest SET DispatchedAt=SYSUTCDATETIME(), Status='running', UpdatedAt=SYSUTCDATETIME()
    WHERE RequestId=@id AND Status='received';
    IF @@ROWCOUNT <> 1 THROW 50001, 'Missing API request', 1;
    """, ct, ("id", id));

  internal async Task<Guid?> FindJobAsync(string owner, string channel, string job, CancellationToken ct) =>
    await QueryAsync("""
      SELECT TOP (1) RequestId FROM dbo.PlaygroundApiRequest
      WHERE ChannelId=@channel AND UserLoginId=@owner AND ProviderJobId=@job
        AND Status IN ('waiting_provider','unknown') ORDER BY Id DESC
      """, ct, ("owner", owner), ("channel", channel), ("job", job)) as Guid?;

  internal Task ExpireAsync(CancellationToken ct) => QueryAsync("""
    UPDATE dbo.PlaygroundApiRequest SET Status='unknown', UpdatedAt=SYSUTCDATETIME(), ErrorCode='interrupted'
    WHERE (Status IN ('running','received') AND UpdatedAt < DATEADD(minute,-15,SYSUTCDATETIME()))
       OR (Status='waiting_provider' AND UpdatedAt < DATEADD(day,-1,SYSUTCDATETIME()))
    """, ct);

  internal Task FinishAsync(CallResult r, CancellationToken ct) => QueryAsync("""
    UPDATE dbo.PlaygroundApiRequest SET
      Status=@status, FinishedAt=@finished, FirstByteAt=COALESCE(FirstByteAt,@first),
      GatewayStatus=COALESCE(GatewayStatus,@gateway), HttpStatus=@http,
      ProviderJobId=COALESCE(@job,ProviderJobId), UpstreamRequestId=COALESCE(UpstreamRequestId,@upstream),
      ReportedModel=COALESCE(@model,ReportedModel), UsageJson=COALESCE(@usage,UsageJson),
      OutputCount=@outputs, FailedCount=@failed, ErrorStage=@stage, ErrorCode=@code, ErrorMessage=@message,
      CaptureStatus=@capture, UpdatedAt=SYSUTCDATETIME()
    WHERE RequestId=@id AND Status IN ('received','running','waiting_provider','unknown')
    """, ct, ("status", r.Status), ("finished", r.Finished), ("first", r.FirstByte), ("gateway", r.GatewayStatus),
    ("http", r.HttpStatus), ("job", r.JobId), ("upstream", r.UpstreamId), ("model", r.Model), ("usage", r.Usage),
    ("outputs", r.Outputs), ("failed", r.Failed), ("stage", r.Stage), ("code", r.Error), ("message", r.Message),
    ("capture", r.Capture), ("id", r.RequestId));

  internal Task SaveImageAsync(ImageWork item, CancellationToken ct) => QueryAsync("""
    SET XACT_ABORT ON;
    BEGIN TRANSACTION;
    DECLARE @request bigint, @task nvarchar(128), @owner nvarchar(128);
    SELECT @request=Id,@task=ClientTaskId,@owner=UserLoginId FROM dbo.PlaygroundApiRequest WHERE RequestId=@id;
    IF NOT EXISTS (SELECT 1 FROM dbo.PlaygroundApiRequestImage WITH (UPDLOCK,HOLDLOCK)
                   WHERE ApiRequestId=@request AND Role=@role AND Ordinal=@idx)
      INSERT dbo.PlaygroundApiRequestImage
        (ApiRequestId, Role, Ordinal, ToolCallId, ClientTaskId, ResultStatus, ArchiveStatus, RevisedPrompt, ActualParamsJson)
      VALUES (@request,@role,@idx,@tool,@task,IIF(@role='output','produced','received'),'pending',@prompt,@params);
    IF @state='stored'
      UPDATE dbo.PlaygroundImageObject SET StorageStatus='ready', StoredAt=COALESCE(StoredAt,SYSUTCDATETIME())
      WHERE OwnerLoginId=@owner AND Sha256=@hash;
    UPDATE dbo.PlaygroundApiRequestImage SET
      ArchiveStatus=@state, ArchiveError=@error, RetryCount=@retry, NextRetryAt=@next,
      ObjectId=(SELECT Id FROM dbo.PlaygroundImageObject WHERE OwnerLoginId=@owner AND Sha256=@hash),
      ArchivedAt=IIF(@state='stored',SYSUTCDATETIME(),NULL)
    WHERE ApiRequestId=@request AND Role=@role AND Ordinal=@idx AND ArchiveStatus<>'stored';
    UPDATE a SET RelatedImageId=b.Id FROM dbo.PlaygroundApiRequestImage a
    JOIN dbo.PlaygroundApiRequestImage b ON a.ApiRequestId=b.ApiRequestId AND b.Role='reference' AND b.Ordinal=0
    WHERE a.ApiRequestId=@request AND a.Role IN ('mask','markup') AND a.RelatedImageId IS NULL;
    COMMIT TRANSACTION;
    """, ct, ("id", item.RequestId), ("role", item.Role), ("idx", item.Ordinal), ("tool", item.Tool),
    ("prompt", item.Prompt), ("params", item.Parameters), ("state", item.State), ("error", item.Error),
    ("retry", item.Retry), ("next", item.Next), ("hash", item.Hash));

  internal async Task<string> ReserveObjectAsync(Guid? requestId, string? syncOwner, byte[] hash,
    ImageInfo info, long length, string bucket, string key, CancellationToken ct) => (string?)await QueryAsync("""
      SET XACT_ABORT ON;
      BEGIN TRANSACTION;
      DECLARE @owner nvarchar(128)=COALESCE(@syncOwner,(SELECT UserLoginId FROM dbo.PlaygroundApiRequest WHERE RequestId=@id));
      IF NOT EXISTS (SELECT 1 FROM dbo.PlaygroundImageObject WITH (UPDLOCK,HOLDLOCK)
                     WHERE OwnerLoginId=@owner AND Sha256=@hash)
        INSERT dbo.PlaygroundImageObject
          (OwnerLoginId,Sha256,ByteSize,Bucket,ObjectKey,MimeType,Width,Height,StorageStatus)
        VALUES (@owner,@hash,@length,@bucket,@key,@mime,@w,@h,'uploading');
      SELECT CASE WHEN Bucket<>@bucket THEN NULL WHEN StorageStatus='ready' THEN '' ELSE ObjectKey END
        FROM dbo.PlaygroundImageObject WHERE OwnerLoginId=@owner AND Sha256=@hash;
      COMMIT TRANSACTION;
      """, ct, ("id", requestId), ("syncOwner", syncOwner), ("hash", hash), ("length", length), ("bucket", bucket),
      ("key", key), ("mime", info.Mime), ("w", info.Width), ("h", info.Height)) ?? throw new InvalidDataException();
}
