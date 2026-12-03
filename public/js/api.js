/** Small fetch wrapper: JSON in/out, timeout, errors carry .status (0 = network). */
export async function api(path, { method = 'GET', body, token, timeout = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['X-Alert-Token'] = token;
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw Object.assign(new Error(data?.error || `Server error ${res.status}`), { status: res.status, data });
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw Object.assign(new Error('Request timed out'), { status: 0 });
    if (e.status === undefined) e.status = 0;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Uploads a Blob with progress (fetch has no upload progress). */
export function uploadPhoto(alertId, token, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/alerts/${encodeURIComponent(alertId)}/photo`);
    xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
    xhr.setRequestHeader('X-Alert-Token', token);
    xhr.timeout = 120000;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.min(99, Math.round((100 * e.loaded) / e.total))); };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(Object.assign(new Error(data?.error || `Upload failed (${xhr.status})`), { status: xhr.status }));
    };
    const fail = () => reject(Object.assign(new Error('Connection lost'), { status: 0 }));
    xhr.onerror = fail;
    xhr.ontimeout = fail;
    xhr.onabort = fail;
    xhr.send(blob);
  });
}
