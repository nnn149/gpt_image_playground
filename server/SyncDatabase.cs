internal sealed partial class GatewayDatabase
{
  internal async Task<long> SyncRevisionAsync(string owner, CancellationToken ct) =>
    (long)(await QueryAsync("SELECT Revision FROM dbo.PlaygroundSyncAccount WHERE UserLoginId=@owner",
      ct, ("owner", owner)) ?? 0L);

  internal async Task<string> PullSyncAsync(string owner, string known, bool recording, CancellationToken ct) =>
    (string)(await QueryAsync($"""
      SET XACT_ABORT ON;
      DECLARE @seen TABLE (Kind varchar(24), K nvarchar(128) COLLATE Latin1_General_100_BIN2,
        Rev bigint, Token uniqueidentifier, RunId uniqueidentifier, PRIMARY KEY (Kind,K));
      INSERT @seen SELECT [type],id,revision,token,TRY_CONVERT(uniqueidentifier,runId) FROM OPENJSON(@known)
        WITH ([type] varchar(24), id nvarchar(128), revision bigint, token uniqueidentifier, runId varchar(36));
      BEGIN TRANSACTION;
      DECLARE @rev bigint=COALESCE((SELECT Revision FROM dbo.PlaygroundSyncAccount WITH (HOLDLOCK)
                                    WHERE UserLoginId=@owner),0);
      DECLARE @recent TABLE (Id bigint PRIMARY KEY);
      INSERT @recent SELECT TOP (100) Id FROM dbo.PlaygroundSyncEntity
        WHERE UserLoginId=@owner AND EntityType='task' AND IsDeleted=0 ORDER BY SortAt DESC,EntityId DESC;
      INSERT @recent SELECT TOP (100) Id FROM dbo.PlaygroundSyncEntity
        WHERE UserLoginId=@owner AND EntityType='conversation' AND IsDeleted=0 ORDER BY SortAt DESC,EntityId DESC;
      INSERT @recent SELECT Id FROM dbo.PlaygroundSyncEntity
        WHERE UserLoginId=@owner AND EntityType IN ('favoriteCollection','favoriteMeta') AND IsDeleted=0;
      DECLARE @changes TABLE (Id bigint PRIMARY KEY);
      INSERT @changes SELECT e.Id FROM @recent r JOIN dbo.PlaygroundSyncEntity e ON e.Id=r.Id
        LEFT JOIN @seen s ON s.Kind=e.EntityType AND s.K=e.EntityId
        WHERE s.Rev IS NULL OR s.Rev<>e.Revision
      UNION
        SELECT e.Id FROM @seen s JOIN dbo.PlaygroundSyncEntity e ON e.UserLoginId=@owner
          AND e.EntityType=s.Kind AND e.EntityId=s.K
        WHERE e.Revision<>s.Rev AND (e.IsDeleted=1 OR (s.Rev>0 AND s.Token=e.SyncToken));
      DECLARE @pending nvarchar(max)=N'[]';
      {(recording ? PendingGallerySql : "")}
      SELECT (SELECT @rev AS revision, JSON_QUERY(@pending) AS pending, JSON_QUERY(ISNULL((
        SELECT e.EntityType AS [type], e.EntityId AS id, e.Revision AS revision, e.ClientHlc AS hlc,
          CASE WHEN e.IsDeleted=0 THEN e.SyncToken END AS token, e.IsDeleted AS deleted, JSON_QUERY(CASE WHEN e.IsDeleted=0 THEN e.PayloadJson END) AS [value],
          JSON_QUERY(ISNULL((SELECT i.ImageId AS id, LOWER(CONVERT(varchar(64),o.Sha256,2)) AS hash,
            o.MimeType AS mime, o.Width AS width, o.Height AS height, i.Role AS role
            FROM dbo.PlaygroundSyncEntityImage i JOIN dbo.PlaygroundImageObject o ON o.Id=i.ObjectId
            WHERE i.EntityId=e.Id AND i.IsDeleted=0 AND o.OwnerLoginId=@owner AND o.StorageStatus='ready'
            ORDER BY i.Role,i.Ordinal FOR JSON PATH), N'[]')) AS images
        FROM @changes c JOIN dbo.PlaygroundSyncEntity e ON e.Id=c.Id
        WHERE e.UserLoginId=@owner ORDER BY e.SortAt DESC,e.EntityId DESC FOR JSON PATH
      ), N'[]')) AS changes FOR JSON PATH, WITHOUT_ARRAY_WRAPPER);
      COMMIT TRANSACTION;
      """, ct, ("owner", owner), ("known", known)))!;

  // 只比较已知 ID 的内容指纹，导入旧备份时不必拉取窗口外的任务和图片。
  internal async Task<string> LookupSyncAsync(string owner, string keys, CancellationToken ct) =>
    (string)(await QueryAsync("""
      SELECT ISNULL((SELECT e.EntityType AS [type], e.EntityId AS id, e.Revision AS revision, e.IsDeleted AS deleted,
        LOWER(CONVERT(varchar(64),e.ContentHash,2)) AS hash
        FROM OPENJSON(@keys) WITH ([type] varchar(24),id nvarchar(128)) k
        JOIN dbo.PlaygroundSyncEntity e ON e.UserLoginId=@owner AND e.EntityType=k.[type]
          AND e.EntityId=k.id COLLATE Latin1_General_100_BIN2 FOR JSON PATH), N'[]')
      """, ct, ("owner", owner), ("keys", keys)))!;

  internal async Task<string> PushSyncAsync(string owner, long revision, string changes, CancellationToken ct) =>
    (string)(await QueryAsync("""
      SET XACT_ABORT ON;
      DECLARE @items TABLE (Kind varchar(24), K nvarchar(128) COLLATE Latin1_General_100_BIN2,
        Hlc varchar(64), Deleted bit, Payload nvarchar(max), Digest binary(32), Created datetime2(3),
        SortAt datetime2(3), Images nvarchar(max), PRIMARY KEY (Kind,K));
      INSERT @items SELECT [type],id,hlc,deleted,payload,CONVERT(binary(32),hash,2),created,sortAt,images
        FROM OPENJSON(@changes) WITH ([type] varchar(24),id nvarchar(128),hlc varchar(64),deleted bit,
          payload nvarchar(max),hash varchar(64),created datetime2(3),sortAt datetime2(3),images nvarchar(max) AS JSON);
      BEGIN TRANSACTION;
      DECLARE @prev bigint=(SELECT Revision FROM dbo.PlaygroundSyncAccount WITH (UPDLOCK,HOLDLOCK) WHERE UserLoginId=@owner);
      IF COALESCE(@prev,0)<>@revision OR EXISTS (
        SELECT 1 FROM @items x JOIN dbo.PlaygroundSyncEntity e
          ON e.UserLoginId=@owner AND e.EntityType=x.Kind AND e.EntityId=x.K
        WHERE e.IsDeleted=1 AND x.Deleted=0)
      BEGIN
        ROLLBACK;
        SELECT 'conflict';
        RETURN;
      END;
      DECLARE @rev bigint=@revision+1, @now datetime2(3)=SYSUTCDATETIME();
      IF @prev IS NULL INSERT dbo.PlaygroundSyncAccount (UserLoginId,Revision) VALUES (@owner,@rev);
      ELSE UPDATE dbo.PlaygroundSyncAccount SET Revision=@rev,UpdatedAt=@now WHERE UserLoginId=@owner;
      UPDATE e SET PayloadJson=COALESCE(x.Payload,e.PayloadJson), ContentHash=COALESCE(x.Digest,e.ContentHash),
        SortAt=COALESCE(x.SortAt,e.SortAt), Revision=@rev, ClientHlc=x.Hlc, UpdatedAt=@now, IsDeleted=x.Deleted,
        DeletedAt=IIF(x.Deleted=1,@now,NULL)
        FROM dbo.PlaygroundSyncEntity e JOIN @items x ON x.Kind=e.EntityType AND x.K=e.EntityId
        WHERE e.UserLoginId=@owner AND e.IsDeleted=0;
      INSERT dbo.PlaygroundSyncEntity
        (UserLoginId,EntityType,EntityId,PayloadJson,ContentHash,ClientHlc,Revision,CreatedAt,SortAt,IsDeleted,DeletedAt)
        SELECT @owner,Kind,K,Payload,Digest,Hlc,@rev,COALESCE(Created,@now),COALESCE(SortAt,@now),Deleted,IIF(Deleted=1,@now,NULL)
        FROM @items x WHERE NOT EXISTS (SELECT 1 FROM dbo.PlaygroundSyncEntity e
          WHERE e.UserLoginId=@owner AND e.EntityType=x.Kind AND e.EntityId=x.K);

      DECLARE @links TABLE (EntityId bigint, ImageId nvarchar(128) COLLATE Latin1_General_100_BIN2,
        ObjectId bigint, Role varchar(24), Ordinal int, PRIMARY KEY(EntityId,Role,Ordinal));
      INSERT @links
        SELECT e.Id,i.id,o.Id,i.role,i.ordinal FROM @items x JOIN dbo.PlaygroundSyncEntity e
          ON e.UserLoginId=@owner AND e.EntityType=x.Kind AND e.EntityId=x.K
        CROSS APPLY OPENJSON(x.Images) WITH (id nvarchar(128),hash varchar(64),role varchar(24),ordinal int) i
        LEFT JOIN dbo.PlaygroundImageObject o ON o.OwnerLoginId=@owner AND o.Sha256=CONVERT(binary(32),i.hash,2)
          AND o.StorageStatus='ready';
      IF EXISTS (SELECT 1 FROM @links WHERE ObjectId IS NULL)
        OR EXISTS (SELECT ImageId FROM @links GROUP BY ImageId HAVING MIN(ObjectId)<>MAX(ObjectId))
        OR EXISTS (SELECT 1 FROM @links l JOIN dbo.PlaygroundSyncEntityImage i ON i.ImageId=l.ImageId
          JOIN dbo.PlaygroundSyncEntity e ON e.Id=i.EntityId
          WHERE e.UserLoginId=@owner AND i.IsDeleted=0 AND i.ObjectId<>l.ObjectId)
      BEGIN
        ROLLBACK;
        SELECT 'missingImage';
        RETURN;
      END;
      UPDATE i SET IsDeleted=1,DeletedAt=@now,Revision=@rev
        FROM dbo.PlaygroundSyncEntityImage i JOIN dbo.PlaygroundSyncEntity e ON e.Id=i.EntityId
        WHERE e.UserLoginId=@owner AND e.Revision=@rev AND i.IsDeleted=0
          AND NOT EXISTS (SELECT 1 FROM @links l WHERE l.EntityId=i.EntityId AND l.Role=i.Role AND l.Ordinal=i.Ordinal
            AND l.ImageId=i.ImageId AND l.ObjectId=i.ObjectId);
      INSERT dbo.PlaygroundSyncEntityImage (EntityId,ImageId,ObjectId,Role,Ordinal,Revision)
        SELECT EntityId,ImageId,ObjectId,Role,Ordinal,@rev FROM @links l
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PlaygroundSyncEntityImage i WHERE l.EntityId=i.EntityId
          AND l.Role=i.Role AND l.Ordinal=i.Ordinal AND i.IsDeleted=0);
      DECLARE @result nvarchar(max)=(SELECT @rev AS revision, JSON_QUERY(ISNULL((
        SELECT e.EntityType AS [type],e.EntityId AS id,e.SyncToken AS token
        FROM dbo.PlaygroundSyncEntity e WHERE e.UserLoginId=@owner AND e.Revision=@rev AND e.IsDeleted=0
        FOR JSON PATH),N'[]')) AS saved FOR JSON PATH, WITHOUT_ARRAY_WRAPPER);
      COMMIT TRANSACTION;
      SELECT @result;
      """, ct, ("owner", owner), ("revision", revision), ("changes", changes)))!;

  internal async Task<string> CheckSyncImagesAsync(string owner, string hashes, string bucket, CancellationToken ct) =>
    (string)(await QueryAsync("""
      SELECT ISNULL((SELECT LOWER(CONVERT(varchar(64),o.Sha256,2)) AS hash
        FROM OPENJSON(@hashes) h JOIN dbo.PlaygroundImageObject o ON o.OwnerLoginId=@owner
          AND o.Sha256=CONVERT(binary(32),h.[value],2) AND o.StorageStatus='ready' AND o.Bucket=@bucket FOR JSON PATH), N'[]')
      """, ct, ("owner", owner), ("hashes", hashes), ("bucket", bucket)))!;

  internal Task ReadySyncImageAsync(string owner, byte[] hash, CancellationToken ct) => QueryAsync("""
    UPDATE dbo.PlaygroundImageObject SET StorageStatus='ready',StoredAt=COALESCE(StoredAt,SYSUTCDATETIME())
    WHERE OwnerLoginId=@owner AND Sha256=@hash;
    IF @@ROWCOUNT <> 1 THROW 50002, 'Missing image', 1;
    """, ct, ("owner", owner), ("hash", hash));

  internal async Task<string?> RecentOutputKeyAsync(string owner, Guid requestId, int ordinal, string bucket, CancellationToken ct) =>
    await QueryAsync("""
      SELECT o.ObjectKey FROM dbo.PlaygroundApiRequest r
        JOIN dbo.PlaygroundApiRequestImage i ON i.ApiRequestId=r.Id
        JOIN dbo.PlaygroundImageObject o ON o.Id=i.ObjectId
      WHERE r.UserLoginId=@owner AND o.OwnerLoginId=@owner AND r.RequestId=@requestId
        AND i.Role='output' AND i.Ordinal=@ordinal AND i.ArchiveStatus='stored'
        AND o.StorageStatus='ready' AND o.Bucket=@bucket
        AND NOT EXISTS (SELECT 1 FROM dbo.PlaygroundSyncEntity e
          WHERE e.UserLoginId=@owner AND e.EntityType='task' AND e.EntityId=r.ClientTaskId COLLATE Latin1_General_100_BIN2
            AND (e.IsDeleted=1 OR EXISTS (SELECT 1 FROM dbo.PlaygroundSyncEntityImage s
              WHERE s.EntityId=e.Id AND s.ObjectId=o.Id AND s.IsDeleted=1)))
      """, ct, ("owner", owner), ("requestId", requestId), ("ordinal", ordinal), ("bucket", bucket)) as string;

  internal async Task<string?> SyncImageKeyAsync(string owner, string id, string bucket, CancellationToken ct) =>
    await QueryAsync("""
      SELECT TOP (1) o.ObjectKey FROM dbo.PlaygroundSyncEntityImage i
        JOIN dbo.PlaygroundSyncEntity e ON e.Id=i.EntityId JOIN dbo.PlaygroundImageObject o ON o.Id=i.ObjectId
      WHERE e.UserLoginId=@owner AND o.OwnerLoginId=@owner AND e.IsDeleted=0 AND i.IsDeleted=0
        AND i.ImageId=@imageId AND o.StorageStatus='ready' AND o.Bucket=@bucket
      """, ct, ("owner", owner), ("imageId", id), ("bucket", bucket)) as string;
}
