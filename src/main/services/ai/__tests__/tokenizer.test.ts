import { afterEach, expect, it, vi } from 'vitest'
import { countLlamaTokens } from '../tokenizer'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
afterEach(() => vi.unstubAllGlobals())
it('uses the pinned runtime token-special protocol and preserves final UTF-8 input verbatim', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ tokens: [2, 100, 101] }))
  vi.stubGlobal('fetch', fetch)
  const text = 'title: <bos>测试😀 | text: <start_of_turn>user\n尾部'
  expect(await countLlamaTokens('http://127.0.0.1:12345', text)).toEqual({ state: 'known', value: 3, unit: 'tokens' })
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ content: text, add_special: true, with_pieces: false })
})
it('rejects unknown tokenizer output and does not expose provider error bodies', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ tokens: [1, 'fake'] }))
    .mockResolvedValueOnce(new Response('sensitive response body', { status: 500 }))
  vi.stubGlobal('fetch', fetch)
  await expect(countLlamaTokens('http://127.0.0.1:12345', 'synthetic')).rejects.toThrow('EMBEDDING_TOKENIZER_RESPONSE_INVALID')
  await expect(countLlamaTokens('http://127.0.0.1:12345', 'synthetic')).rejects.toThrow(/^EMBEDDING_TOKENIZER_HTTP_500$/)
})

it('keeps the next tokenizer request valid when the runtime retires the previous connection', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const http=require('node:http');
    const used=new WeakSet();
    const server=http.createServer((req,res)=>{
      if(used.has(req.socket)){req.socket.destroy();return}
      used.add(req.socket);
      let body='';req.on('data',c=>body+=c);req.on('end',()=>{
        const input=JSON.parse(body);
        if(input.content!=='LOCAL_TOKENIZER_完整尾部') { res.writeHead(400).end();return }
        const close=req.headers.connection==='close';
        res.writeHead(200,{'Content-Type':'application/json','Connection':close?'close':'keep-alive',...(close?{}:{'Keep-Alive':'timeout=30'})});
        res.end(JSON.stringify({tokens:[1,2,3]}));
      });
    });
    server.keepAliveTimeout=5000;server.keepAliveTimeoutBuffer=0;
    server.listen(0,'127.0.0.1',()=>process.stdout.write(String(server.address().port)+'\\n'));
  `
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  try {
    const [buffer] = await once(child.stdout!, 'data'),
      url = 'http://127.0.0.1:' + String(buffer).trim(),
      text = 'LOCAL_TOKENIZER_完整尾部'
    expect(await countLlamaTokens(url, text)).toMatchObject({ state: 'known', value: 3 })
    await new Promise((done) => setTimeout(done, 25))
    // The independently running runtime retires a reused connection at its
    // next read, while remaining healthy and accepting a fresh connection.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
    expect(await countLlamaTokens(url, text)).toMatchObject({ state: 'known', value: 3 })
  } finally {
    const closed = once(child, 'close')
    child.kill()
    await closed
  }
})
