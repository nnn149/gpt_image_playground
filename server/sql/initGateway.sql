-- 在目标库首次部署时执行。
SET XACT_ABORT ON;
BEGIN TRANSACTION;

CREATE TABLE dbo.PlaygroundApiConfig (
  Id varchar(80) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY,
  SortOrder int NOT NULL DEFAULT 0,
  Enabled bit NOT NULL DEFAULT 1,
  IsDefault bit NOT NULL DEFAULT 0,
  Name nvarchar(200) NOT NULL,
  Provider varchar(32) NOT NULL CHECK (Provider IN ('openai', 'google', 'bytedance')),
  ApiMode varchar(16) NOT NULL,
  Model nvarchar(max) NOT NULL CONSTRAINT CK_PlaygroundApiConfig_Model CHECK (Model <> N'' AND Model NOT LIKE N'%[,，]%'),
  BaseUrl nvarchar(2048) NOT NULL,
  ApiKey nvarchar(max) NULL,
  Auth varchar(32) NULL CHECK (Auth IN ('bearer', 'googleApiKey')),
  UpstreamModel nvarchar(512) NULL,
  AgentConfig nvarchar(max) NULL CHECK (ISJSON(AgentConfig) = 1),
  ShowInModelList bit NULL,
  Description nvarchar(max) NULL,
  Timeout int NULL,
  StreamImages bit NULL,
  StreamPartialImages int NULL,
  ResponseFormatB64Json bit NULL,
  ReasoningEffort varchar(32) NULL,
  ImageGenerationModel nvarchar(512) NULL,
  SvgModel nvarchar(512) NULL,
  SvgReasoningEffort varchar(32) NULL,
  TransparentBackgroundMethod varchar(16) NULL,
  CodexCli bit NULL,
  CHECK (ApiMode = 'images' OR (Provider = 'openai' AND ApiMode = 'responses'))
);

CREATE UNIQUE INDEX UX_PlaygroundApiConfig_EnabledDefault
  ON dbo.PlaygroundApiConfig (IsDefault) WHERE Enabled = 1 AND IsDefault = 1;

INSERT INTO dbo.PlaygroundApiConfig
  (Id, SortOrder, IsDefault, Name, Provider, ApiMode, Model, ShowInModelList, ResponseFormatB64Json, BaseUrl, UpstreamModel, AgentConfig)
VALUES
  ('gateway-gpt-image', 10, 1, N'GPT Image', 'openai', 'images', N'gpt-image-2.6-sunburst', 1, NULL,
    N'https://image.example.com/v1', N'image-prod-01', NULL),
  ('gateway-nano-banana', 20, 0, N'Nano Banana · Google', 'google', 'images', N'gemini-nano-banana-3', 1, NULL,
    N'https://generativelanguage.googleapis.com/v1beta', N'gemini-image-prod-01', NULL),
  ('gateway-seedream', 30, 0, N'Seedream · 火山方舟', 'bytedance', 'images', N'doubao-seedream-5-5-261028', 1, 1,
    N'https://ark.cn-beijing.volces.com/api/v3', N'ep-seedream-prod-01', NULL),
  ('gateway-agent-text', 40, 0, N'Agent 文本', 'openai', 'responses', N'gpt-6.2-sol', NULL, NULL,
    N'https://agent.example.com/v1', N'agent-text-prod-01', N'{"apiConfigMode":"hybrid","textProfileId":"gateway-agent-text","imageProfileId":"gateway-gpt-image"}');

COMMIT TRANSACTION;
