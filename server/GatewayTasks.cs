using System.IO.Pipelines;

internal sealed partial class GatewayProxy
{
  private static readonly TimeSpan IdleTimeout = TimeSpan.FromMinutes(2);
  private readonly Dictionary<string, GatewayTask> tasks = new();
  private int taskCount;
  private long reservedBytes;

  private sealed class GatewayTask(string owner, ApiCall? call)
  {
    public readonly ApiCall? Call = call;
    public readonly string Owner = owner;
    public readonly CancellationTokenSource Stop = new(IdleTimeout);
    public readonly Pipe Body = new(new PipeOptions(pauseWriterThreshold: 2 * 1024 * 1024, resumeWriterThreshold: 1024 * 1024));
    public readonly HeaderDictionary Headers = new();
    public int Status;
    public bool Reading;
  }

  private bool TryReserve(long bytes)
  {
    lock (tasks)
    {
      if (taskCount >= 16 || reservedBytes + bytes > MaxRequestBodySize) return false;
      taskCount++;
      reservedBytes += bytes;
      return true;
    }
  }

  private void Release(long bytes)
  {
    lock (tasks)
    {
      taskCount--;
      reservedBytes -= bytes;
    }
  }

  private string StartTask(HttpRequestMessage outbound, string channel, long bytes, string owner, ApiCall? call)
  {
    var id = (call?.TaskGuid ?? Guid.NewGuid()).ToString("N");
    var task = new GatewayTask(owner, call);
    lock (tasks) tasks.Add(id, task);
    task.Stop.Token.Register(() =>
    {
      lock (tasks)
      {
        tasks.Remove(id);
        if (!task.Reading) task.Body.Reader.Complete();
      }
      Release(bytes);
    });
    _ = RunTaskAsync(task, outbound, channel);
    return id;
  }

  private async Task RunTaskAsync(GatewayTask task, HttpRequestMessage outbound, string channel)
  {
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(task.Stop.Token);
    timeout.CancelAfter(TimeSpan.FromMinutes(11));
    using (outbound)
    {
      try
      {
        using var upstream = await SendAsync(outbound, channel, task.Headers, task.Call, timeout.Token);
        task.Status = (int)upstream.StatusCode;
        // 浏览器读取较慢时暂停上游读取，避免缓存整张图片。
        if (task.Call != null)
          await task.Call.RelayAsync(upstream, task.Body.Writer.AsStream(), false, timeout.Token);
        else await upstream.Content.CopyToAsync(task.Body.Writer.AsStream(), timeout.Token);
        await task.Body.Writer.CompleteAsync();
      }
      catch (Exception err)
      {
        if (task.Call != null)
          await task.Call.EndAsync(task.Call.StopReason ?? (timeout.IsCancellationRequested ? "timed_out" : "failed"));
        if (!task.Stop.IsCancellationRequested)
          logger.LogWarning("渠道 {ChannelId} 的异步请求失败（{ErrorType}）", channel, err.GetType().Name);
        await task.Body.Writer.CompleteAsync(new IOException("上游请求失败", err));
      }
    }
  }

  internal async Task PollAsync(HttpContext context)
  {
    var request = context.Request;
    var response = context.Response;
    response.Headers.CacheControl = "no-store";

    var id = request.Headers["X-Gateway-Task"].ToString();
    var cancel = HttpMethods.IsDelete(request.Method);
    GatewayTask? task;
    lock (tasks)
    {
      if (!tasks.TryGetValue(id, out task) || !string.Equals(task.Owner, context.User.Identity!.Name, StringComparison.OrdinalIgnoreCase))
      {
        response.StatusCode = StatusCodes.Status404NotFound;
        return;
      }
      if (!cancel)
      {
        if (task.Reading)
        {
          response.StatusCode = StatusCodes.Status409Conflict;
          return;
        }
        task.Reading = true;
        task.Stop.CancelAfter(IdleTimeout);
      }
    }
    if (cancel)
    {
      if (task.Call != null) task.Call.StopReason = "cancelled";
      task.Stop.Cancel();
      response.StatusCode = StatusCodes.Status204NoContent;
      return;
    }

    var reader = task.Body.Reader;
    using var wait = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, task.Stop.Token);
    wait.CancelAfter(TimeSpan.FromSeconds(20));
    try
    {
      var part = await reader.ReadAsync(wait.Token);
      if (!part.IsCompleted && part.Buffer.Length < 1024 * 1024)
      {
        // 合并连续到达的小块，避免每个 SSE 字符或网络包都触发一次查询。
        reader.AdvanceTo(part.Buffer.Start);
        await Task.Delay(50, wait.Token);
        part = await reader.ReadAsync(wait.Token);
      }
      response.StatusCode = task.Status;
      foreach (var header in task.Headers) response.Headers[header.Key] = header.Value;
      response.ContentLength = task.Status is 204 or 304 ? null : part.Buffer.Length;
      response.Headers.CacheControl = "no-store";
      response.Headers["X-Gateway-State"] = part.IsCompleted ? "done" : "more";
      foreach (var segment in part.Buffer) await response.Body.WriteAsync(segment, context.RequestAborted);
      reader.AdvanceTo(part.Buffer.End);
      if (part.IsCompleted) task.Stop.Cancel();
    }
    catch (OperationCanceledException) when (!context.RequestAborted.IsCancellationRequested)
    {
      response.StatusCode = task.Stop.IsCancellationRequested ? StatusCodes.Status410Gone : StatusCodes.Status202Accepted;
      if (response.StatusCode == StatusCodes.Status202Accepted) response.Headers["X-Gateway-State"] = "pending";
    }
    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
    {
      if (task.Call != null) task.Call.StopReason = "cancelled";
      task.Stop.Cancel();
    }
    catch (IOException)
    {
      task.Stop.Cancel();
      if (response.HasStarted) context.Abort();
      else await Results.Text("上游请求失败", statusCode: StatusCodes.Status502BadGateway).ExecuteAsync(context);
    }
    finally
    {
      lock (tasks)
      {
        task.Reading = false;
        if (!tasks.ContainsKey(id)) reader.Complete();
      }
    }
  }
}
