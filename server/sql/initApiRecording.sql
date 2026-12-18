-- 在 AIGC 库执行。应用账号仅需这三张表的 SELECT、INSERT、UPDATE 权限。
SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF OBJECT_ID('dbo.PlaygroundApiRequest', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.PlaygroundApiRequest (
    Id bigint IDENTITY PRIMARY KEY,
    RequestId uniqueidentifier NOT NULL UNIQUE,
    RunId uniqueidentifier NOT NULL,
    BatchId uniqueidentifier NULL,
    RetryOfRunId uniqueidentifier NULL,
    UserLoginId nvarchar(128) NOT NULL,
    ClientTaskId nvarchar(128) NULL,
    ConversationId nvarchar(128) NULL,
    RoundId nvarchar(128) NULL,
    RequestIndex int NULL,
    ParentRequestId bigint NULL REFERENCES dbo.PlaygroundApiRequest(Id),
    ToolCallId nvarchar(256) NULL,
    SourceMode varchar(24) NOT NULL,
    Operation varchar(32) NOT NULL,
    ChannelId varchar(80) COLLATE Latin1_General_100_BIN2 NOT NULL,
    ChannelName nvarchar(200) NOT NULL,
    Provider varchar(32) NOT NULL,
    ApiMode varchar(16) NOT NULL,
    Endpoint nvarchar(256) NOT NULL,
    UpstreamHost nvarchar(255) NOT NULL,
    IsStreaming bit NOT NULL,
    IsGatewayAsync bit NOT NULL,
    RequestedModel nvarchar(512) NULL,
    SentModel nvarchar(512) NULL,
    ReportedModel nvarchar(512) NULL,
    ImageModel nvarchar(512) NULL,
    SvgModel nvarchar(512) NULL,
    UserPrompt nvarchar(max) NULL,
    SentPrompt nvarchar(max) NULL,
    Size nvarchar(32) NULL,
    AspectRatio varchar(24) NULL,
    Resolution varchar(24) NULL,
    Quality varchar(32) NULL,
    OutputFormat varchar(24) NULL,
    RequestedCount int NULL,
    ClientParamsJson nvarchar(max) NULL CHECK (ISJSON(ClientParamsJson) = 1),
    SentParamsJson nvarchar(max) NULL CHECK (ISJSON(SentParamsJson) = 1),
    UsageJson nvarchar(max) NULL CHECK (ISJSON(UsageJson) = 1),
    GatewayTaskId uniqueidentifier NULL,
    ProviderJobId nvarchar(256) COLLATE Latin1_General_100_BIN2 NULL,
    UpstreamRequestId nvarchar(256) NULL,
    ReceivedAt datetime2(3) NOT NULL,
    DispatchedAt datetime2(3) NULL,
    FirstByteAt datetime2(3) NULL,
    FinishedAt datetime2(3) NULL,
    Status varchar(24) NOT NULL,
    HttpStatus smallint NULL,
    GatewayStatus smallint NULL,
    OutputCount int NOT NULL DEFAULT 0,
    FailedCount int NULL,
    ErrorStage varchar(32) NULL,
    ErrorCode nvarchar(128) NULL,
    ErrorMessage nvarchar(1024) NULL,
    CaptureStatus varchar(24) NOT NULL DEFAULT 'pending',
    UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX IX_PlaygroundRequest_User ON dbo.PlaygroundApiRequest(UserLoginId, ReceivedAt DESC);
  CREATE INDEX IX_PlaygroundRequest_Channel ON dbo.PlaygroundApiRequest(ChannelId, ReceivedAt DESC);
  CREATE INDEX IX_PlaygroundRequest_Run ON dbo.PlaygroundApiRequest(UserLoginId, RunId, RequestIndex);
  CREATE INDEX IX_PlaygroundRequest_Job ON dbo.PlaygroundApiRequest(UserLoginId, ChannelId, ProviderJobId)
    WHERE ProviderJobId IS NOT NULL;
END;

IF OBJECT_ID('dbo.PlaygroundImageObject', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.PlaygroundImageObject (
    Id bigint IDENTITY PRIMARY KEY,
    OwnerLoginId nvarchar(128) NOT NULL,
    Sha256 binary(32) NOT NULL,
    ByteSize bigint NOT NULL,
    Bucket varchar(63) COLLATE Latin1_General_100_BIN2 NOT NULL,
    ObjectKey varchar(512) COLLATE Latin1_General_100_BIN2 NOT NULL,
    MimeType varchar(100) NOT NULL,
    Width int NULL,
    Height int NULL,
    StorageStatus varchar(24) NOT NULL,
    CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
    StoredAt datetime2(3) NULL,
    UNIQUE(OwnerLoginId, Sha256),
    UNIQUE(Bucket, ObjectKey)
  );
END;

IF OBJECT_ID('dbo.PlaygroundApiRequestImage', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.PlaygroundApiRequestImage (
    Id bigint IDENTITY PRIMARY KEY,
    ApiRequestId bigint NOT NULL REFERENCES dbo.PlaygroundApiRequest(Id),
    ObjectId bigint NULL REFERENCES dbo.PlaygroundImageObject(Id),
    Role varchar(32) NOT NULL,
    Ordinal int NOT NULL,
    RelatedImageId bigint NULL REFERENCES dbo.PlaygroundApiRequestImage(Id),
    Source varchar(24) NOT NULL DEFAULT 'gateway',
    ToolCallId nvarchar(256) NULL,
    ClientTaskId nvarchar(128) NULL,
    ResultStatus varchar(24) NOT NULL,
    ArchiveStatus varchar(24) NOT NULL,
    RevisedPrompt nvarchar(max) NULL,
    ActualParamsJson nvarchar(max) NULL CHECK (ISJSON(ActualParamsJson) = 1),
    ErrorCode nvarchar(128) NULL,
    ArchiveError nvarchar(512) NULL,
    RetryCount int NOT NULL DEFAULT 0,
    NextRetryAt datetime2(3) NULL,
    CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
    ArchivedAt datetime2(3) NULL,
    ExpiresAt datetime2(3) NULL,
    UNIQUE(ApiRequestId, Role, Ordinal)
  );
  CREATE INDEX IX_PlaygroundRequestImage_Object ON dbo.PlaygroundApiRequestImage(ObjectId);
  CREATE INDEX IX_PlaygroundRequestImage_Retry ON dbo.PlaygroundApiRequestImage(ArchiveStatus, NextRetryAt);
END;
COMMIT TRANSACTION;
