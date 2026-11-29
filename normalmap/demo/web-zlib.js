// 浏览器端的 zlib 适配：用 CompressionStream/DecompressionStream（deflate-raw）
// 包成 png-codec 需要的异步 Uint8Array 函数。PNG 的 zlib 流带 2 字节头和
// 4 字节 Adler-32 尾，这里在 raw deflate 之外手工补上/剥掉。
// 仅现代浏览器（Chrome/Edge/Firefox/Safari 16.4+）支持这些流 API。

const ZLIB_HEADER = Uint8Array.from([0x78, 0x9c]);

function adler32(bytes) {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

async function streamCollect(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function deflate(bytes) {
  const compressor = new CompressionStream('deflate-raw');
  const writer = compressor.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const raw = await streamCollect(compressor.readable);
  const checksum = adler32(bytes);
  const out = new Uint8Array(2 + raw.length + 4);
  out.set(ZLIB_HEADER, 0);
  out.set(raw, 2);
  const view = new DataView(out.buffer);
  view.setUint32(2 + raw.length, checksum);
  return out;
}

export async function inflate(bytes) {
  // 跳过 2 字节 zlib 头，剥掉末尾 4 字节 Adler-32，只把 raw deflate 喂给解压器。
  const raw = bytes.subarray(2, bytes.length - 4);
  const decompressor = new DecompressionStream('deflate-raw');
  const writer = decompressor.writable.getWriter();
  writer.write(raw);
  writer.close();
  return streamCollect(decompressor.readable);
}
