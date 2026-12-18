-- UTC 时间区间，结束时间不包含在内。账号为空时查看全部。
DECLARE @from datetime2(3) = DATEADD(day, -7, SYSUTCDATETIME());
DECLARE @until datetime2(3) = SYSUTCDATETIME();
DECLARE @user nvarchar(128) = NULL, @request uniqueidentifier = NULL, @objectId bigint = NULL;

DROP TABLE IF EXISTS #Calls;
SELECT Id, RequestId, RunId, UserLoginId, ChannelId, ChannelName, SentModel, ImageModel, Status,
       ReceivedAt, DispatchedAt, FirstByteAt, FinishedAt, OutputCount, ErrorCode
INTO #Calls FROM dbo.PlaygroundApiRequest
WHERE ReceivedAt >= @from AND ReceivedAt < @until AND (@user IS NULL OR UserLoginId = @user);

-- 调用明细（包含未转发请求）
SELECT r.* FROM #Calls c JOIN dbo.PlaygroundApiRequest r ON c.Id = r.Id
WHERE @request IS NULL OR c.RequestId = @request ORDER BY c.Id DESC;

-- 每日用量，按执行去重，分开统计模型请求数和已产出张数
SELECT UserLoginId, CAST(ReceivedAt AS date) AS UtcDay, COUNT(DISTINCT RunId) AS Runs,
       COUNT_BIG(*) AS Calls, SUM(CONVERT(bigint,OutputCount)) AS Images
FROM #Calls WHERE DispatchedAt IS NOT NULL
GROUP BY UserLoginId, CAST(ReceivedAt AS date) ORDER BY UtcDay DESC;

-- 模型表现，成功率只计算已结束的上游调用，部分成功单列
SELECT ChannelId, SentModel, ImageModel, COUNT_BIG(*) AS Calls,
       SUM(IIF(Status='partial',1,0)) AS PartialCalls,
       AVG(CASE WHEN Status IN ('succeeded','partial','failed','timed_out') THEN IIF(Status='succeeded',100.0,0.0) END) AS SuccessPercent
FROM #Calls WHERE DispatchedAt IS NOT NULL GROUP BY ChannelId, SentModel, ImageModel;

-- 图片明细和存储位置
SELECT c.RequestId, c.UserLoginId, i.Role, i.Ordinal, i.RevisedPrompt, i.ActualParamsJson, i.ArchiveStatus,
       o.Id AS ObjectId, o.Bucket, o.ObjectKey, o.MimeType, o.Width, o.Height, o.ByteSize
FROM #Calls c JOIN dbo.PlaygroundApiRequestImage i ON i.ApiRequestId=c.Id
LEFT JOIN dbo.PlaygroundImageObject o ON o.Id=i.ObjectId
WHERE @request IS NULL OR c.RequestId=@request ORDER BY c.Id DESC, i.Role, i.Ordinal;

-- 图片跨请求复用情况，按对象 ID 查询所有时间的生成、编辑和引用记录
SELECT r.UserLoginId, r.RequestId, r.ReceivedAt, i.Role, i.Ordinal, r.UserPrompt
FROM dbo.PlaygroundApiRequestImage i JOIN dbo.PlaygroundApiRequest r ON r.Id=i.ApiRequestId
WHERE i.ObjectId=@objectId AND (@user IS NULL OR r.UserLoginId=@user) ORDER BY r.ReceivedAt;

-- 错误统计
SELECT ChannelId, Status, ErrorCode, COUNT_BIG(*) AS Calls
FROM #Calls WHERE Status NOT IN ('succeeded','running','received','waiting_provider')
GROUP BY ChannelId, Status, ErrorCode ORDER BY Calls DESC;

-- 请求耗时，毫秒
SELECT ChannelId, SentModel, AVG(1.0*DATEDIFF_BIG(millisecond,DispatchedAt,FirstByteAt)) AS FirstByteMs,
       AVG(1.0*DATEDIFF_BIG(millisecond,DispatchedAt,FinishedAt)) AS TotalMs
FROM #Calls WHERE DispatchedAt IS NOT NULL GROUP BY ChannelId, SentModel;

-- 按账号汇总所有时间内的实际存储空间
SELECT OwnerLoginId, COUNT_BIG(*) AS Objects, SUM(ByteSize) AS BytesStored
FROM dbo.PlaygroundImageObject WHERE StorageStatus='ready' AND (@user IS NULL OR OwnerLoginId=@user)
GROUP BY OwnerLoginId ORDER BY BytesStored DESC;

-- 所有尚未完成或失败的归档
SELECT r.RequestId, r.UserLoginId, i.Role, i.Ordinal, i.ArchiveStatus, i.ArchiveError, i.RetryCount, i.NextRetryAt
FROM dbo.PlaygroundApiRequestImage i JOIN dbo.PlaygroundApiRequest r ON i.ApiRequestId=r.Id
WHERE i.ArchiveStatus IN ('pending','failed') AND (@user IS NULL OR r.UserLoginId=@user)
ORDER BY i.CreatedAt;
DROP TABLE #Calls;
