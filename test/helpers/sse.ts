import type request from 'supertest';

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

// Reads a server-sent-events body into its events.
export function readEvents(test: request.Test): Promise<SseEvent[]> {
  return new Promise((resolve, reject) => {
    void test
      .buffer(true)
      .parse((res, done) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => done(null, body));
      })
      .then((res) => {
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        const events = (res.body as string)
          .split('\n\n')
          .filter(Boolean)
          .map((block) => {
            const [eventLine, dataLine] = block.split('\n');
            return {
              event: eventLine.replace('event: ', ''),
              data: JSON.parse(dataLine.replace('data: ', '')) as Record<
                string,
                unknown
              >,
            };
          });
        resolve(events);
      }, reject);
  });
}
