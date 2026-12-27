// Only the authenticated local bridge may read the underlying checkout.
export async function reviewRequest(payload) {
  try {
    const response = await fetch('/api/git-review', { method:'POST',
      headers:{ 'content-type':'application/json', 'x-devtonic-token':localStorage.getItem('devtonic-token') || '' },
      body:JSON.stringify(payload) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}
