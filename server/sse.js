/**
 * Server-Sent Events hub. Citizens subscribe to one alert; dispatchers
 * subscribe to the feed of every alert.
 */
export function createHub() {
  const byAlert = new Map(); // alertId -> Set<res>
  const dispatch = new Set();

  const write = (res, event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const open = (req, res, set) => {
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n\n');
    set.add(res);
    req.on('close', () => set.delete(res));
  };

  const heartbeat = setInterval(() => {
    for (const set of [dispatch, ...byAlert.values()]) for (const res of set) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  return {
    subscribeAlert(id, req, res, initial) {
      if (!byAlert.has(id)) byAlert.set(id, new Set());
      const set = byAlert.get(id);
      open(req, res, set);
      req.on('close', () => { if (!set.size) byAlert.delete(id); });
      if (initial) write(res, 'status', initial);
    },
    subscribeDispatch(req, res) {
      open(req, res, dispatch);
      write(res, 'hello', { at: new Date().toISOString() });
    },
    publishAlert(id, event, data) {
      for (const res of byAlert.get(id) || []) write(res, event, data);
    },
    publishDispatch(event, data) {
      for (const res of dispatch) write(res, event, data);
    },
    count: () => dispatch.size + [...byAlert.values()].reduce((n, s) => n + s.size, 0),
    close() {
      clearInterval(heartbeat);
      for (const set of [dispatch, ...byAlert.values()]) for (const res of set) res.end();
      byAlert.clear();
      dispatch.clear();
    },
  };
}
