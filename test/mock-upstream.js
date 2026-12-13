// 테스트용 가짜 Fish Audio + Groq 서버 (실제 API 키 없이 흐름을 검사)
import http from 'http';

export function startMock(port) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    log.push({ method: req.method, url: req.url, headers: req.headers, body });
    const auth = req.headers.authorization || '';

    // ---- Fish Audio ----
    if (req.url === '/model' && req.method === 'POST') {
      if (auth !== 'Bearer fish-test') return send(res, 401, { message: 'bad key' });
      const voices = (body.toString('latin1').match(/name="voices"/g) || []).length;
      const texts = (body.toString('latin1').match(/name="texts"/g) || []).length;
      return send(res, 201, { _id: 'fishmodel123', state: 'trained', title: 'x', voicesCount: voices, textsCount: texts });
    }
    if (req.url.startsWith('/model/') && req.method === 'GET') return send(res, 200, { _id: 'fishmodel123', state: 'trained' });
    if (req.url.startsWith('/model/') && req.method === 'DELETE') return send(res, 200, {});
    if (req.url === '/v1/tts' && req.method === 'POST') {
      const j = JSON.parse(body.toString());
      if (j.reference_id !== 'fishmodel123') return send(res, 404, { message: 'no model' });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(Buffer.from('ID3FAKEMP3:' + j.text));
    }

    // ---- Groq ----
    if (req.url === '/audio/transcriptions') {
      if (auth !== 'Bearer groq-test') return send(res, 401, { error: { message: 'bad key' } });
      return send(res, 200, { text: ' 안녕 오늘 기분 어때? ', duration: 2.1, language: 'ko' });
    }
    if (req.url === '/chat/completions') {
      const j = JSON.parse(body.toString());
      const reply = '나는 아주 좋아! 오늘 날씨가 정말 맑아서 기분이 상쾌하거든. 너는 3.5시간 동안 뭐 했어?';
      if (!j.stream) return send(res, 200, { choices: [{ message: { content: reply } }] });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const parts = reply.match(/.{1,4}/gsu);
      for (const p of parts) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 5));
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    send(res, 404, { error: 'not found ' + req.url });
  });
  return new Promise((r) => server.listen(port, () => r({ server, log })));
}

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
