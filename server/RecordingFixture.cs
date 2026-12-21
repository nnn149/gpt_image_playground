#if DEBUG
using System.Text.Json.Nodes;

internal sealed partial class GatewayDatabase
{
  private readonly object fixtureLock = new();
  private readonly Dictionary<Guid, string> owners = [];
  private readonly Dictionary<(string, string), Guid> jobs = [];
  private readonly HashSet<(string, string)> objects = [];

  // 网关测试隔离真实数据库，只输出模拟请求的标量参数。
  private object? TestRecording(string fixture, (string Key, object? Value)[] values)
  {
    var row = new JsonObject();
    foreach (var (key, value) in values)
      if (value != null) row[key] = value is byte[] bytes ? Convert.ToHexString(bytes) : value.ToString();
    lock (fixtureLock)
    {
      if (row.ContainsKey("run") && File.Exists(fixture + ".fail")) throw new IOException();
      if (row.ContainsKey("status") && File.Exists(fixture + ".offline")) throw new IOException();
      File.AppendAllText(fixture + ".rows", row.ToJsonString() + "\n");
      if (row.ContainsKey("after") || row.ContainsKey("task") && !row.ContainsKey("run"))
      {
        var history = JsonNode.Parse(File.ReadAllText(fixture))?["gallery"];
        return row.ContainsKey("after") ? history?["page"]?.ToJsonString() ?? """{"lastId":0}"""
          : history?[row["task"]!.ToString()]?.ToJsonString();
      }
      if (row.ContainsKey("changes")) return "{}";
      if (row["id"] is null)
        return row["job"] != null && jobs.TryGetValue((row["owner"]!.ToString(), row["job"]!.ToString()), out var job) ? job : null;
      var id = Guid.Parse(row["id"]!.ToString());
      if (row["owner"] != null) owners[id] = row["owner"]!.ToString();
      var user = owners.GetValueOrDefault(id, "restored");
      if (row["job"] != null) jobs[(user, row["job"]!.ToString())] = id;
      if (row["hash"] != null)
      {
        var obj = (user, row["hash"]!.ToString());
        if (row["state"]?.ToString() == "stored") objects.Add(obj);
        if (row["key"] != null) return objects.Contains(obj) ? "" : row["key"]!.ToString();
      }
      return null;
    }
  }
}
#endif
