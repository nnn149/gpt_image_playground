-- 在 AIGC 库执行。时间为 UTC，按需指定域账号。
DECLARE @login nvarchar(128) = N'employee';

SELECT a.UserLoginId,a.Revision,a.UpdatedAt,e.EntityType,
       COUNT_BIG(*) AS Total,SUM(CONVERT(bigint,e.IsDeleted)) AS Deleted
FROM dbo.PlaygroundSyncAccount a
JOIN dbo.PlaygroundSyncEntity e ON e.UserLoginId=a.UserLoginId
WHERE a.UserLoginId=@login
GROUP BY a.UserLoginId,a.Revision,a.UpdatedAt,e.EntityType;

-- 新设备可见的任务及其图片数
SELECT TOP (100) e.EntityId,e.Revision,e.CreatedAt,JSON_VALUE(e.PayloadJson,'$.status') AS TaskStatus,
       (SELECT COUNT_BIG(*) FROM dbo.PlaygroundSyncEntityImage i WHERE i.EntityId=e.Id AND i.IsDeleted=0) AS Images
FROM dbo.PlaygroundSyncEntity e
WHERE e.UserLoginId=@login AND e.EntityType='task' AND e.IsDeleted=0
ORDER BY e.SortAt DESC,e.EntityId DESC;

-- 实际存储及 API 归档复用
SELECT o.StorageStatus,COUNT_BIG(*) AS Objects,SUM(o.ByteSize) AS TotalBytes,
       SUM(CASE WHEN a.Id IS NOT NULL THEN 1 ELSE 0 END) AS AlsoArchived
FROM dbo.PlaygroundImageObject o
OUTER APPLY (SELECT TOP (1) i.Id FROM dbo.PlaygroundApiRequestImage i WHERE i.ObjectId=o.Id) a
WHERE o.OwnerLoginId=@login AND EXISTS (
  SELECT 1 FROM dbo.PlaygroundSyncEntityImage s WHERE s.ObjectId=o.Id AND s.IsDeleted=0)
GROUP BY o.StorageStatus;

-- 任务或单张图片的逻辑删除
SELECT TOP (100) e.EntityType,e.EntityId,e.DeletedAt AS EntityDeletedAt,
       i.Role,i.Ordinal,i.ImageId,i.ObjectId,i.DeletedAt AS LinkDeletedAt
FROM dbo.PlaygroundSyncEntity e
LEFT JOIN dbo.PlaygroundSyncEntityImage i ON i.EntityId=e.Id AND i.IsDeleted=1
WHERE e.UserLoginId=@login AND (e.IsDeleted=1 OR i.Id IS NOT NULL)
ORDER BY COALESCE(i.DeletedAt,e.DeletedAt) DESC;
