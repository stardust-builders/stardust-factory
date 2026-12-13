import {dashboardOrigin,verify} from '../../lib/auth.mjs';
import {authorizeIntent,chatgptClient,createIntent,isCimdClient,oauthEnabled,ownerEmail,readIntent} from '../../lib/mcp-oauth.mjs';

const consentSessionAge=15*60;
const escapeHtml=value=>value.replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[char]));

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  // same-origin keeps the form's Origin header; no-referrer makes browsers send "Origin: null" on the POST.
  res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  const issuer=dashboardOrigin(req);
  if(!issuer||!oauthEnabled())return res.status(404).end();
  if(req.method!=='GET'&&req.method!=='POST')return res.status(405).end();
  const sameOrigin=req.headers.origin===issuer||(req.headers.origin==='null'&&req.headers['sec-fetch-site']==='same-origin');
  if(req.method==='POST'&&!sameOrigin)return res.status(403).end();

  try {
    const body=Buffer.isBuffer(req.body)?req.body.toString('utf8'):req.body;
    const form=typeof body==='string'?Object.fromEntries(new URLSearchParams(body)):body;
    const request=req.method==='POST'?form?.intent:req.query.intent ?? await createIntent(req.query,issuer);
    const intent=await readIntent(request,issuer);
    if(!intent)return res.status(400).send('Invalid or expired authorization request.');
    const session=await verify(req,'session',issuer);
    const age=Math.floor(Date.now()/1000)-session?.iat;
    if(session?.email!==ownerEmail()||!Number.isInteger(session?.iat)||age<0||age>=consentSessionAge){
      if(req.method==='POST')return res.status(401).send('Sign in to Factory and try connecting again.');
      return res.redirect(302,'/api/auth/login?mcp='+encodeURIComponent(request));
    }
    if(req.method==='POST'){
      return res.redirect(303,await authorizeIntent(intent,issuer,form.choice==='allow'));
    }
    const host=new URL(intent.redirect_uri).host;
    const cimd=isCimdClient(intent.client_id);
    const clientHost=cimd?new URL(intent.client_id).host:host;
    const client=escapeHtml(intent.client_id===chatgptClient?`ChatGPT (${clientHost})`:clientHost);
    const clientName=!cimd&&intent.client_name
      ?`<p>The app calls itself &quot;${escapeHtml(intent.client_name)}&quot; (not verified).</p>`:'';
    res.setHeader('Content-Type','text/html; charset=utf-8');
    return res.send(`<!doctype html><html lang="en"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Connect ${client} to Software Factory</title>
      <main><h1>Connect ${client} to Software Factory</h1>
      <p>Allow ${client} to create tickets and read ticket details and statuses.</p>
      ${clientName}
      <p>You will be sent back to <strong>${escapeHtml(host)}</strong>.</p>
      <p>Only allow this if you just started connecting an app to Factory yourself.</p>
      <form method="post" action="/api/mcp-oauth/authorize">
      <input type="hidden" name="intent" value="${escapeHtml(request)}">
      <button name="choice" value="allow">Allow</button>
      <button name="choice" value="deny">Deny</button></form></main></html>`);
  } catch(error) {
    console.error('Factory MCP OAuth authorize failed',error.name);
    return res.status(503).send('Factory authorization is temporarily unavailable.');
  }
}
