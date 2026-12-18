using System.Buffers.Binary;
using System.Xml;

internal sealed record ImageInfo(string Extension, string Mime, int? Width, int? Height)
{
  internal static ImageInfo Read(Stream file)
  {
    var buffer = new byte[Math.Min(file.Length, 65536)];
    file.ReadExactly(buffer);
    file.Position = 0;
    ReadOnlySpan<byte> b = buffer;
    if (b.Length < 10) throw new InvalidDataException();
    if (b.Length >= 24 && b[0] == 0x89 && b[1..8].SequenceEqual("PNG\r\n\x1a\n"u8) && b[12..16].SequenceEqual("IHDR"u8))
      return new("png", "image/png", BinaryPrimitives.ReadInt32BigEndian(b[16..]), BinaryPrimitives.ReadInt32BigEndian(b[20..]));
    if (b.Length >= 26 && b.StartsWith("BM"u8) && BinaryPrimitives.ReadInt32LittleEndian(b[14..]) >= 40)
    {
      var height = BinaryPrimitives.ReadInt32LittleEndian(b[22..]);
      if (height == int.MinValue) throw new InvalidDataException();
      return new("bmp", "image/bmp", BinaryPrimitives.ReadInt32LittleEndian(b[18..]), Math.Abs(height));
    }
    if (b.Length >= 16 && b[4..].StartsWith("ftyp"u8) && (b[8..].StartsWith("avif"u8) || b[8..].StartsWith("avis"u8)))
    {
      var offset = b.IndexOf("ispe"u8);
      if (offset >= 4 && b.Length >= offset + 16)
        return new("avif", "image/avif", BinaryPrimitives.ReadInt32BigEndian(b[(offset + 8)..]),
          BinaryPrimitives.ReadInt32BigEndian(b[(offset + 12)..]));
      return new("avif", "image/avif", null, null);
    }
    if (b.StartsWith("GIF89a"u8) || b.StartsWith("GIF87a"u8))
      return new("gif", "image/gif", BinaryPrimitives.ReadUInt16LittleEndian(b[6..]), BinaryPrimitives.ReadUInt16LittleEndian(b[8..]));
    if (b.Length >= 30 && b.StartsWith("RIFF"u8) && b[8..].StartsWith("WEBP"u8))
    {
      if (b[12..].StartsWith("VP8X"u8))
        return new("webp", "image/webp", 1 + (BinaryPrimitives.ReadInt32LittleEndian(b[24..]) & 0xffffff),
          1 + (b[27] | (b[28] << 8) | (b[29] << 16)));
      if (b[12..].StartsWith("VP8L"u8))
      {
        var bits = BinaryPrimitives.ReadInt32LittleEndian(b[21..]);
        return new("webp", "image/webp", 1 + (bits & 16383), 1 + ((bits >> 14) & 16383));
      }
      if (b[12..].StartsWith("VP8 "u8))
        return new("webp", "image/webp", BinaryPrimitives.ReadUInt16LittleEndian(b[26..]) & 16383,
          BinaryPrimitives.ReadUInt16LittleEndian(b[28..]) & 16383);
    }
    if (b[0] == 255 && b[1] == 216)
    {
      file.Position = 2;
      Span<byte> segment = stackalloc byte[4];
      while (file.Position + 9 <= file.Length)
      {
        file.ReadExactly(segment);
        if (segment[0] != 255) break;
        var length = BinaryPrimitives.ReadUInt16BigEndian(segment[2..]);
        if (length < 2) break;
        if (segment[1] is >= 0xc0 and <= 0xcf and not (0xc4 or 0xc8 or 0xcc))
        {
          file.ReadByte();
          file.ReadExactly(segment);
          return new("jpg", "image/jpeg", BinaryPrimitives.ReadUInt16BigEndian(segment[2..]), BinaryPrimitives.ReadUInt16BigEndian(segment));
        }
        file.Position += length - 2;
      }
    }
    if (b.Contains((byte)'<'))
    {
      using var xml = XmlReader.Create(new MemoryStream(buffer), new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
      if (xml.MoveToContent() == XmlNodeType.Element && xml.LocalName == "svg")
        return new("svg", "image/svg+xml", int.TryParse(xml.GetAttribute("width"), out var w) ? w : null,
          int.TryParse(xml.GetAttribute("height"), out var h) ? h : null);
    }
    throw new InvalidDataException();
  }
}
