-- 在 AIGC 库先执行 initApiRecording.sql。运行账号仅需 SELECT、INSERT、UPDATE。
SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF OBJECT_ID('dbo.PlaygroundSyncAccount', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.PlaygroundSyncAccount (
    UserLoginId nvarchar(128) NOT NULL PRIMARY KEY,
    Revision bigint NOT NULL DEFAULT 0,
    UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME()
  );
END;

IF OBJECT_ID('dbo.PlaygroundSyncEntity', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.PlaygroundSyncEntity (
    Id bigint IDENTITY PRIMARY KEY,
    UserLoginId nvarchar(128) NOT NULL REFERENCES dbo.PlaygroundSyncAccount(UserLoginId),
    EntityType varchar(24) NOT NULL CHECK (EntityType IN ('task','conversation','favoriteCollection','favoriteMeta')),
    EntityId nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
    PayloadJson nvarchar(max) NULL CHECK (ISJSON(PayloadJson) = 1),
    ContentHash binary(32) NULL,
    ClientHlc varchar(64) NOT NULL,
    Revision bigint NOT NULL,
    SyncToken uniqueidentifier NOT NULL DEFAULT NEWID(),
    CreatedAt datetime2(3) NOT NULL,
    SortAt datetime2(3) NOT NULL,
    UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
    IsDeleted bit NOT NULL DEFAULT 0,
    DeletedAt datetime2(3) NULL,
    UNIQUE (UserLoginId, EntityType, EntityId),
    CHECK (IsDeleted = 1 OR (PayloadJson IS NOT NULL AND ContentHash IS NOT NULL))
  );
  CREATE INDEX IX_PlaygroundSyncEntity_Recent
    ON dbo.PlaygroundSyncEntity(UserLoginId, EntityType, SortAt DESC, EntityId DESC)
    INCLUDE (Revision) WHERE IsDeleted = 0;
  CREATE INDEX IX_PlaygroundSyncEntity_Changes ON dbo.PlaygroundSyncEntity(UserLoginId, Revision);
END;

IF COL_LENGTH('dbo.PlaygroundSyncEntity', 'SyncToken') IS NULL
  ALTER TABLE dbo.PlaygroundSyncEntity ADD SyncToken uniqueidentifier NOT NULL DEFAULT NEWID() WITH VALUES;

IF OBJECT_ID('dbo.PlaygroundSyncEntityImage', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.PlaygroundSyncEntityImage (
    Id bigint IDENTITY PRIMARY KEY,
    EntityId bigint NOT NULL REFERENCES dbo.PlaygroundSyncEntity(Id),
    ImageId nvarchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
    ObjectId bigint NOT NULL REFERENCES dbo.PlaygroundImageObject(Id),
    Role varchar(24) NOT NULL,
    Ordinal int NOT NULL,
    IsDeleted bit NOT NULL DEFAULT 0,
    DeletedAt datetime2(3) NULL,
    Revision bigint NOT NULL
  );
  CREATE UNIQUE INDEX UX_PlaygroundSyncEntityImage_Slot ON dbo.PlaygroundSyncEntityImage(EntityId, Role, Ordinal)
    INCLUDE (ImageId, ObjectId) WHERE IsDeleted = 0;
  CREATE INDEX IX_PlaygroundSyncEntityImage_Image ON dbo.PlaygroundSyncEntityImage(ImageId, EntityId)
    INCLUDE (ObjectId) WHERE IsDeleted = 0;
  CREATE INDEX IX_PlaygroundSyncEntityImage_Object ON dbo.PlaygroundSyncEntityImage(ObjectId);
END;
COMMIT TRANSACTION;
