export const escapeHtml=value=>value.replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[char]));

export function page(res,{title,heading,bodyHtml,status=200,label,refreshUrl}){
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('Cache-Control','no-store');
  return res.status(status).send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#0e0d13">
  <meta name="color-scheme" content="dark">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="/consent.css">
  ${refreshUrl?`<meta http-equiv="refresh" content="0;url=${escapeHtml(refreshUrl)}">`:''}
</head>
<body>
  <div class="shell">
    <header><img src="/factory-192.png" width="24" height="24" alt=""> Software Factory</header>
    <main>
      ${label?`<p class="label">${escapeHtml(label)}</p>`:''}
      <h1>${escapeHtml(heading)}</h1>
      ${bodyHtml}
    </main>
  </div>
</body>
</html>`);
}
