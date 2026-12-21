internal sealed partial class GatewayDatabase
{
  // 仅在启用归档时拼入拉取查询，普通同步账号无需调用记录表的读取权限。
  private const string PendingGallerySql = """
    IF EXISTS (SELECT 1 FROM @seen WHERE Kind='task' AND RunId IS NOT NULL)
      SET @pending=(SELECT s.K AS id FROM @seen s
        LEFT JOIN dbo.PlaygroundSyncEntity e ON e.UserLoginId=@owner AND e.EntityType='task' AND s.K=e.EntityId
        WHERE s.Kind='task' AND s.RunId IS NOT NULL AND EXISTS (
          SELECT 1 FROM dbo.PlaygroundApiRequest r WHERE r.UserLoginId=@owner AND r.RunId=s.RunId
            AND r.ClientTaskId COLLATE Latin1_General_100_BIN2=s.K AND r.SourceMode='gallery'
            AND r.UserPrompt IS NOT NULL AND (r.Status IN ('received','running','waiting_provider')
              OR r.UpdatedAt>DATEADD(minute,-5,SYSUTCDATETIME()))
            AND JSON_VALUE(r.ClientParamsJson,'$.inputCount') IS NOT NULL
            AND (e.Id IS NULL OR (e.IsDeleted=0 AND JSON_VALUE(r.ClientParamsJson,'$.overwrite')='true'
              AND TRY_CONVERT(bigint,JSON_VALUE(r.ClientParamsJson,'$.startedAt')) >
                COALESCE(TRY_CONVERT(bigint,JSON_VALUE(e.PayloadJson,'$.startedAt')),
                         TRY_CONVERT(bigint,JSON_VALUE(e.PayloadJson,'$.createdAt'))))))
        FOR JSON PATH);
    """;

  // 按调用主键分页。指定账号补录时只填空缺，包含删除标记的任务也算已有记录。
  internal async Task<string> GalleryCandidatesAsync(string? owner, long after, CancellationToken ct) =>
    (string)(await QueryAsync("""
      DECLARE @last bigint=ISNULL((SELECT MAX(Id) FROM dbo.PlaygroundApiRequest),0);
      SELECT (SELECT @last AS lastId, JSON_QUERY((
        SELECT TOP (100) r.Id AS cursorId, r.UserLoginId AS account, r.ClientTaskId AS task
        FROM dbo.PlaygroundApiRequest r
        LEFT JOIN dbo.PlaygroundSyncEntity e ON e.UserLoginId=r.UserLoginId AND e.EntityType='task'
          AND e.EntityId=r.ClientTaskId COLLATE Latin1_General_100_BIN2
        WHERE r.Id>@after AND r.Id<=@last AND r.SourceMode='gallery' AND r.ClientTaskId IS NOT NULL
          AND r.UserPrompt IS NOT NULL AND r.ClientParamsJson IS NOT NULL
          AND ((@owner IS NULL AND JSON_VALUE(r.ClientParamsJson,'$.inputCount') IS NOT NULL) OR r.UserLoginId=@owner)
          AND (e.Id IS NULL OR (@owner IS NULL AND e.IsDeleted=0
            AND JSON_VALUE(r.ClientParamsJson,'$.overwrite')='true'
            AND TRY_CONVERT(bigint,JSON_VALUE(r.ClientParamsJson,'$.startedAt')) >
              COALESCE(TRY_CONVERT(bigint,JSON_VALUE(e.PayloadJson,'$.startedAt')),
                       TRY_CONVERT(bigint,JSON_VALUE(e.PayloadJson,'$.createdAt')))))
        ORDER BY r.Id FOR JSON PATH)) AS candidates FOR JSON PATH, WITHOUT_ARRAY_WRAPPER)
      """, ct, ("owner", owner), ("after", after)))!;

  internal async Task<string> ReadGalleryAsync(string owner, string task, string bucket, CancellationToken ct) =>
    (string)(await QueryAsync("""
      DECLARE @revision bigint=COALESCE((SELECT Revision FROM dbo.PlaygroundSyncAccount WHERE UserLoginId=@owner),0);
      DECLARE @run uniqueidentifier=(SELECT TOP (1) RunId FROM dbo.PlaygroundApiRequest
        WHERE UserLoginId=@owner AND ClientTaskId COLLATE Latin1_General_100_BIN2=@task AND SourceMode='gallery'
        ORDER BY Id DESC);
      SELECT (SELECT @revision AS revision, e.IsDeleted AS deleted, JSON_QUERY(e.PayloadJson) AS previous,
        JSON_QUERY((SELECT r.RequestIndex AS requestIndex, r.Status AS status, r.OutputCount AS outputCount,
          r.ErrorCode AS errorCode, r.ChannelId AS apiProfileId, r.ChannelName AS apiProfileName,
          r.Provider AS apiProvider, r.ApiMode AS apiMode, r.RequestedModel AS apiModel,
          r.UserPrompt AS prompt, JSON_QUERY(r.ClientParamsJson) AS params,
          DATEDIFF_BIG(millisecond,'19700101',r.ReceivedAt) AS receivedAt,
          DATEDIFF_BIG(millisecond,'19700101',COALESCE(r.FinishedAt,r.UpdatedAt)) AS finishedAt,
          JSON_QUERY((SELECT i.Role AS role, i.Ordinal AS ordinal, i.ArchiveStatus AS status,
            LOWER(CONVERT(varchar(64),o.Sha256,2)) AS hash, i.RevisedPrompt AS revisedPrompt,
            JSON_QUERY(i.ActualParamsJson) AS actualParams
            FROM dbo.PlaygroundApiRequestImage i
            LEFT JOIN dbo.PlaygroundImageObject o ON i.ObjectId=o.Id AND o.OwnerLoginId=@owner
              AND o.StorageStatus='ready' AND o.Bucket=@bucket
            WHERE i.ApiRequestId=r.Id ORDER BY i.Role,i.Ordinal FOR JSON PATH)) AS images
          FROM dbo.PlaygroundApiRequest r
          WHERE r.UserLoginId=@owner AND r.RunId=@run AND r.SourceMode='gallery'
            AND r.ClientTaskId COLLATE Latin1_General_100_BIN2=@task
          ORDER BY r.RequestIndex,r.Id FOR JSON PATH)) AS requests
        FROM (SELECT 1 AS x) t LEFT JOIN dbo.PlaygroundSyncEntity e
          ON e.UserLoginId=@owner AND e.EntityType='task' AND e.EntityId=@task
        FOR JSON PATH, WITHOUT_ARRAY_WRAPPER)
      """, ct, ("owner", owner), ("task", task), ("bucket", bucket)))!;
}
